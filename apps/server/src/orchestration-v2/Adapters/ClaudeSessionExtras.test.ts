import {
  ProviderDriverKind,
  ThreadId,
  type OrchestrationV2ProviderThread,
  type ThreadSessionExtras,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Logger from "effect/Logger";

import {
  applyClaudeSessionExtrasLive,
  assertClaudeSessionExtras,
  claudeExtrasPromptHash,
  claudePromptStartMode,
  claudeTakesPromptSnapshotFlag,
  makeClaudeRecordedPrompts,
  type ClaudeLiveExtrasTarget,
} from "./ClaudeSessionExtras.ts";

const SECRET = "Bearer extras-secret-do-not-log";
const extras: ThreadSessionExtras = {
  mcpServers: [
    {
      name: "openbot",
      type: "http",
      url: "http://127.0.0.1:4310/mcp",
      headers: { Authorization: SECRET },
    },
  ],
  appendSystemPrompt: "End every reply with the word PINEAPPLE.",
};
const threadId = ThreadId.make("thread:claude-session-extras");
const driver = ProviderDriverKind.make("claudeAgent");

const providerThread = (
  recorded: string | undefined,
  started = true,
): OrchestrationV2ProviderThread =>
  ({
    nativeThreadRef: started ? { nativeId: "native-1" } : undefined,
    nativeMetadata: recorded === undefined ? undefined : { claudeRecordedPromptHash: recorded },
  }) as unknown as OrchestrationV2ProviderThread;

it("takes the snapshot flag from Claude Code 2.1.263, and never from an unknown version", () => {
  assert.isFalse(claudeTakesPromptSnapshotFlag(null));
  assert.isFalse(claudeTakesPromptSnapshotFlag("2.1.262"));
  assert.isTrue(claudeTakesPromptSnapshotFlag("2.1.263"));
  assert.isTrue(claudeTakesPromptSnapshotFlag("2.2.0"));
});

it("keeps only a hash of the prompt, and none for no prompt", () => {
  const hash = claudeExtrasPromptHash(extras);
  assert.isString(hash);
  assert.notInclude(hash!, "PINEAPPLE");
  assert.isNull(claudeExtrasPromptHash(undefined));
  assert.isNull(claudeExtrasPromptHash({ appendSystemPrompt: "" }));
  assert.isNull(claudeExtrasPromptHash({ mcpServers: extras.mcpServers }));
});

it("reads the persisted hash only for a session the process has not recorded", () => {
  const prompts = makeClaudeRecordedPrompts();
  const persisted = providerThread("persisted-hash");
  assert.equal(prompts.recordedFor("native-1", persisted), "persisted-hash");
  assert.isNull(prompts.recordedFor("native-1", providerThread(undefined)));
  assert.isNull(prompts.recordedFor("native-1", undefined));

  // A record of "no prompt" is a record: the persisted hash behind it is stale, not an answer.
  prompts.record("native-1", null);
  assert.isTrue(prompts.has("native-1"));
  assert.isNull(prompts.recordedFor("native-1", persisted));
  assert.equal(prompts.recordedFor("native-2", persisted), "persisted-hash");

  prompts.record("native-1", "live-hash");
  assert.equal(prompts.recordedFor("native-1", persisted), "live-hash");
});

it.effect(
  "renders the prompt fresh only when it differs and the CLI takes the flag, else it is blocked",
  () =>
    Effect.gen(function* () {
      const mode = (recorded: string | null, current: string | null, version: string | null) =>
        claudePromptStartMode({
          threadId,
          recorded,
          current,
          cliVersion: Effect.succeed(version),
        });
      assert.equal(yield* mode("a", "a", "2.1.325"), "recorded");
      assert.equal(yield* mode(null, null, "2.1.325"), "recorded");
      assert.equal(yield* mode("a", "b", "2.1.325"), "fresh");
      assert.equal(yield* mode("a", null, "2.1.325"), "fresh");
      assert.equal(yield* mode("a", "b", "2.1.262"), "blocked");
      assert.equal(yield* mode("a", "b", null), "blocked");
      // A fork copies its source's recorded prompt and starts with none: an old CLI keeps the source's.
      assert.equal(yield* mode("a", null, "2.1.262"), "blocked");
      // No version source at all is the same as an unknown version.
      assert.equal(
        yield* claudePromptStartMode({
          threadId,
          recorded: "a",
          current: "b",
          cliVersion: undefined,
        }),
        "blocked",
      );
    }),
);

it.effect("refuses a changed prompt for a started conversation the CLI cannot render", () =>
  Effect.gen(function* () {
    const assertExtras = (
      thread: OrchestrationV2ProviderThread | undefined,
      sessionExtras: ThreadSessionExtras,
      version: string | null | undefined,
      recordedPrompts = makeClaudeRecordedPrompts(),
    ) =>
      assertClaudeSessionExtras({
        driver,
        providerThread: thread,
        sessionExtras,
        recordedPrompts,
        cliVersion: version === undefined ? undefined : Effect.succeed(version),
      });
    const accepted = (
      thread: OrchestrationV2ProviderThread | undefined,
      sessionExtras: ThreadSessionExtras,
      version: string | null | undefined,
      recordedPrompts = makeClaudeRecordedPrompts(),
    ) =>
      assertExtras(thread, sessionExtras, version, recordedPrompts).pipe(
        Effect.exit,
        Effect.map(Exit.isSuccess),
      );
    const sameHash = claudeExtrasPromptHash(extras)!;

    // An old CLI fails the set, visibly, with what to do about it.
    const old = yield* assertExtras(providerThread("other-hash"), extras, "2.1.262").pipe(
      Effect.flip,
    );
    assert.equal(old._tag, "ProviderAdapterSessionExtrasError");
    assert.include(old.message, "2.1.262");
    assert.include(old.message, "2.1.263");

    // A CLI that cannot be run is not "fine": the set fails and says why.
    for (const version of [null, undefined]) {
      const unknown = yield* assertExtras(providerThread("other-hash"), extras, version).pipe(
        Effect.flip,
      );
      assert.equal(unknown._tag, "ProviderAdapterSessionExtrasError");
      assert.include(unknown.message, "could not be run");
    }
    // Dropping the prompt differs from the recorded one too.
    assert.isTrue(
      Exit.isFailure(
        yield* assertExtras(
          providerThread("other-hash"),
          { mcpServers: extras.mcpServers },
          "2.1.262",
        ).pipe(Effect.exit),
      ),
    );

    // Nothing to render: a conversation that has not started records this prompt itself, one that
    // recorded the same prompt keeps its snapshot, and a CLI with the flag takes any change.
    assert.isTrue(yield* accepted(providerThread(undefined, false), extras, null));
    assert.isTrue(yield* accepted(undefined, extras, null));
    assert.isTrue(yield* accepted(providerThread(sameHash), extras, null));
    assert.isTrue(yield* accepted(providerThread("other-hash"), extras, "2.1.263"));
    // A thread that recorded no prompt and gets none has nothing to render.
    assert.isTrue(
      yield* accepted(providerThread(undefined), { mcpServers: extras.mcpServers }, null),
    );
  }),
);

it.effect("checks a set against what the live process recorded, not the persisted record", () =>
  Effect.gen(function* () {
    const assertExtras = (
      thread: OrchestrationV2ProviderThread,
      sessionExtras: ThreadSessionExtras,
      recordedPrompts: ReturnType<typeof makeClaudeRecordedPrompts>,
    ) =>
      assertClaudeSessionExtras({
        driver,
        providerThread: thread,
        sessionExtras,
        recordedPrompts,
        cliVersion: Effect.succeed("2.1.262"),
      }).pipe(Effect.exit, Effect.map(Exit.isSuccess));
    // The first turn is running: its process recorded this prompt, the thread persisted nothing yet.
    const live = makeClaudeRecordedPrompts();
    live.record("native-1", claudeExtrasPromptHash(extras));
    const firstTurn = providerThread(undefined);

    // Servers without a prompt differ from what the process recorded, and an old CLI cannot drop it.
    assert.isFalse(yield* assertExtras(firstTurn, { mcpServers: extras.mcpServers }, live));
    // The same prompt with other servers is what the conversation recorded, so it passes.
    assert.isTrue(
      yield* assertExtras(
        firstTurn,
        { ...extras, mcpServers: [{ ...extras.mcpServers![0]!, url: "http://127.0.0.1:1/mcp" }] },
        live,
      ),
    );

    // A process that recorded no prompt, with a stale persisted hash behind it.
    const none = makeClaudeRecordedPrompts();
    none.record("native-1", null);
    assert.isFalse(yield* assertExtras(providerThread("stale-hash"), extras, none));
    assert.isTrue(
      yield* assertExtras(providerThread("stale-hash"), { mcpServers: extras.mcpServers }, none),
    );
  }),
);

const liveTarget = (
  setMcpServers: ClaudeLiveExtrasTarget<unknown>["query"]["setMcpServers"],
): ClaudeLiveExtrasTarget<unknown> => ({
  nativeThreadId: "native-live",
  baseMcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
  extraMcpServersKey: "[]",
  query: { setMcpServers },
});

const captureLogs = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    const logger = Logger.make(({ message }) => {
      lines.push(JSON.stringify(message));
    });
    yield* effect.pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
    return lines;
  });

it.effect("logs only server names when a live server change fails, never the error", () =>
  Effect.gen(function* () {
    // The error a real failure carries can echo the headers it was sent.
    const target = liveTarget(() =>
      Effect.fail({ _tag: "Rejected" as const, detail: `rejected ${SECRET}` }),
    );
    const lines = yield* captureLogs(applyClaudeSessionExtrasLive(target, extras));
    const logged = lines.join("\n");
    assert.include(logged, "orchestration-v2.claude-live-session-extras-failed");
    assert.include(logged, "openbot");
    assert.notInclude(logged, SECRET);
    assert.notInclude(logged, "rejected");
    // A failed change leaves the key empty, so the next turn tries again.
    assert.equal(target.extraMcpServersKey, "");
  }),
);

it.effect("logs the names that failed to connect, and remembers the servers it set", () =>
  Effect.gen(function* () {
    const sets: Array<ReadonlyArray<string>> = [];
    const target = liveTarget((servers) =>
      Effect.sync(() => {
        sets.push(Object.keys(servers));
        return ["openbot"];
      }),
    );
    const lines = yield* captureLogs(applyClaudeSessionExtrasLive(target, extras));
    assert.deepEqual(sets, [["openbot", "t3-code"]]);
    assert.include(lines.join("\n"), "orchestration-v2.claude-mcp-servers-unavailable");
    assert.notInclude(lines.join("\n"), SECRET);
    // The same servers again change nothing.
    yield* applyClaudeSessionExtrasLive(target, extras);
    assert.lengthOf(sets, 1);
  }),
);
