// What the Claude adapter does with a thread's session extras: extra MCP servers, which a running
// process takes live, and an appended system prompt, which a conversation records when it starts.
// The adapter keeps only the points where it calls in.
import type { Options as ClaudeQueryOptions } from "@anthropic-ai/claude-agent-sdk";
import type {
  OrchestrationV2ProviderThread,
  ProviderDriverKind,
  ThreadId,
  ThreadSessionExtras,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { compareSemverVersions } from "@t3tools/shared/semver";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- prompt hashes are compared synchronously while building query options.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";

type McpServers = ClaudeQueryOptions["mcpServers"];

/** T3's own servers win a name clash, though the contract already refuses T3's names. */
export function claudeMcpServersWithExtras(
  base: McpServers,
  extras: ThreadSessionExtras | undefined,
): McpServers {
  const servers = extras?.mcpServers ?? [];
  if (servers.length === 0) return base;
  const merged: NonNullable<McpServers> = {};
  for (const server of servers) {
    merged[server.name] = {
      type: "http",
      url: server.url,
      ...(server.headers === undefined ? {} : { headers: { ...server.headers } }),
    };
  }
  return { ...merged, ...base };
}

export const claudeExtraMcpServersKey = (extras: ThreadSessionExtras | undefined) =>
  JSON.stringify(extras?.mcpServers ?? []);

/** Identifies a thread's extras prompt text without keeping it; null when there is none. */
export function claudeExtrasPromptHash(extras: ThreadSessionExtras | undefined): string | null {
  const text = extras?.appendSystemPrompt ?? "";
  return text.length === 0 ? null : NodeCrypto.createHash("sha256").update(text).digest("hex");
}

// The first Claude Code release with `--system-prompt-snapshot`.
const CLAUDE_PROMPT_SNAPSHOT_FLAG_VERSION = "2.1.263";

export const claudeTakesPromptSnapshotFlag = (cliVersion: string | null) =>
  cliVersion !== null &&
  compareSemverVersions(cliVersion, CLAUDE_PROMPT_SNAPSHOT_FLAG_VERSION) >= 0;

/**
 * The extras prompt hash each native session recorded in its first request (null: none). The
 * process's own record wins over the one its provider thread persisted, which lags a start behind.
 */
export function makeClaudeRecordedPrompts() {
  const byNativeThread = new Map<string, string | null>();
  return {
    has: (nativeThreadId: string) => byNativeThread.has(nativeThreadId),
    record: (nativeThreadId: string, hash: string | null) => {
      byNativeThread.set(nativeThreadId, hash);
    },
    /** Checked with `has`, so a record of "none" is not read as a missing one. */
    recordedFor: (
      nativeThreadId: string,
      providerThread: OrchestrationV2ProviderThread | undefined,
    ): string | null =>
      byNativeThread.has(nativeThreadId)
        ? (byNativeThread.get(nativeThreadId) ?? null)
        : (providerThread?.nativeMetadata?.claudeRecordedPromptHash ?? null),
  };
}
export type ClaudeRecordedPrompts = ReturnType<typeof makeClaudeRecordedPrompts>;

/** Shown on a turn whose conversation keeps a system prompt that this start could not change. */
export const CLAUDE_PROMPT_UNCHANGEABLE_NOTICE = `This Claude Code cannot change a started conversation's system prompt (it needs ${CLAUDE_PROMPT_SNAPSHOT_FLAG_VERSION} or newer), so the thread keeps the prompt it started with. Update Claude Code to apply the thread's session extras.`;

export type ClaudePromptStartMode = "recorded" | "fresh" | "blocked";

/**
 * A resume resends the recorded prompt; `--system-prompt-snapshot off` renders it fresh without
 * replacing the record. `recorded`: the record matches. `fresh`: this start passes the flag.
 * `blocked`: the prompt differs and this Claude Code lacks the flag.
 */
export const claudePromptStartMode = Effect.fn("ClaudeSessionExtras.promptStartMode")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly recorded: string | null;
    readonly current: string | null;
    readonly cliVersion: Effect.Effect<string | null> | undefined;
  }): Effect.fn.Return<ClaudePromptStartMode> {
    if (input.recorded === input.current) return "recorded";
    const version = input.cliVersion === undefined ? null : yield* input.cliVersion;
    if (claudeTakesPromptSnapshotFlag(version)) return "fresh";
    yield* Effect.logWarning(
      "orchestration-v2.claude-prompt-snapshot-unsupported: this Claude Code cannot render a changed system prompt; the thread keeps its first one.",
      { threadId: input.threadId },
    );
    return "blocked";
  },
);

/**
 * Fails a set whose prompt could not reach a conversation that already started, so the client sees
 * it, instead of the thread keeping its first prompt without a word. The live process's record
 * wins over the persisted one, which lags the first turn.
 */
export const assertClaudeSessionExtras = Effect.fn("ClaudeSessionExtras.assert")(function* (input: {
  readonly driver: ProviderDriverKind;
  readonly providerThread: OrchestrationV2ProviderThread | undefined;
  readonly sessionExtras: ThreadSessionExtras;
  readonly recordedPrompts: ClaudeRecordedPrompts;
  readonly cliVersion: Effect.Effect<string | null> | undefined;
}) {
  // Without a conversation, the first start records this prompt.
  const nativeThreadId = input.providerThread?.nativeThreadRef?.nativeId ?? null;
  if (input.providerThread === undefined || nativeThreadId === null) return;
  const recorded = input.recordedPrompts.recordedFor(nativeThreadId, input.providerThread);
  if (recorded === claudeExtrasPromptHash(input.sessionExtras)) return;
  const version = input.cliVersion === undefined ? null : yield* input.cliVersion;
  if (claudeTakesPromptSnapshotFlag(version)) return;
  return yield* new ProviderAdapter.ProviderAdapterSessionExtrasError({
    driver: input.driver,
    detail:
      version === null
        ? "Claude Code could not be run to check its version, so this thread's system prompt cannot be changed now."
        : `Claude Code ${version} cannot change the system prompt of a conversation that has started. Update Claude Code to ${CLAUDE_PROMPT_SNAPSHOT_FLAG_VERSION} or newer.`,
  });
});

/** The part of a live process that takes extra MCP servers. */
export interface ClaudeLiveExtrasTarget<E> {
  readonly nativeThreadId: string;
  // T3's own servers; a thread's extra servers change without a new process.
  readonly baseMcpServers: McpServers;
  // The extra servers the process holds; empty after a failed update, so the next turn retries.
  extraMcpServersKey: string;
  readonly query: {
    readonly setMcpServers: (
      servers: NonNullable<McpServers>,
    ) => Effect.Effect<ReadonlyArray<string>, E>;
  };
}

/**
 * Gives a running process the thread's extra MCP servers; the system prompt waits for a new one.
 * A failure is logged by server name only: the error can echo the credential headers.
 */
export const applyClaudeSessionExtrasLive = Effect.fn("ClaudeSessionExtras.applyLive")(function* <
  E,
>(live: ClaudeLiveExtrasTarget<E>, extras: ThreadSessionExtras | undefined) {
  const key = claudeExtraMcpServersKey(extras);
  if (live.extraMcpServersKey === key) return;
  live.extraMcpServersKey = "";
  const failed = yield* live.query
    .setMcpServers(claudeMcpServersWithExtras(live.baseMcpServers, extras) ?? {})
    .pipe(
      Effect.catch(() =>
        Effect.logWarning("orchestration-v2.claude-live-session-extras-failed", {
          nativeThreadId: live.nativeThreadId,
          servers: (extras?.mcpServers ?? []).map((server) => server.name),
        }).pipe(Effect.as(undefined)),
      ),
    );
  if (failed === undefined) return;
  live.extraMcpServersKey = key;
  if (failed.length > 0) {
    yield* Effect.logWarning("orchestration-v2.claude-mcp-servers-unavailable", {
      nativeThreadId: live.nativeThreadId,
      servers: failed,
    });
  }
});
