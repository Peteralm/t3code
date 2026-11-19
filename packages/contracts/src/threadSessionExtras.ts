import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** MCP server names T3 injects into every session itself; an extra cannot take one. */
const THREAD_SESSION_EXTRAS_RESERVED_MCP_SERVER_NAMES: ReadonlyArray<string> = ["t3-code"];

function isHttpUrl(value: string): boolean {
  // React Native's URL has no `canParse`.
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.host !== "";
  } catch {
    return false;
  }
}

/** Header values are credentials: the server keeps them in its secret store, never in a projection. */
export const ThreadSessionExtrasMcpServer = Schema.Struct({
  name: TrimmedNonEmptyString.check(
    Schema.isMaxLength(64),
    Schema.isPattern(/^[A-Za-z0-9_-]+$/),
    Schema.makeFilter((name) =>
      THREAD_SESSION_EXTRAS_RESERVED_MCP_SERVER_NAMES.includes(name)
        ? `The MCP server name "${name}" is reserved for T3 Code.`
        : true,
    ),
  ),
  type: Schema.Literal("http"),
  url: TrimmedNonEmptyString.check(
    Schema.makeFilter((url) => (isHttpUrl(url) ? true : "An MCP server url must be http(s).")),
  ),
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
export type ThreadSessionExtrasMcpServer = typeof ThreadSessionExtrasMcpServer.Type;

/**
 * Per-thread additions to a provider session, set by the client that launched the thread.
 * `mcpServers` join T3's own servers in a live session; `appendSystemPrompt` follows T3's
 * own system prompt text from the next time the provider process starts.
 */
export const ThreadSessionExtras = Schema.Struct({
  mcpServers: Schema.optional(
    Schema.Array(ThreadSessionExtrasMcpServer).check(
      Schema.makeFilter((servers) => {
        const names = servers.map((server) => server.name);
        return new Set(names).size === names.length ? true : "MCP server names must be unique.";
      }),
    ),
  ),
  appendSystemPrompt: Schema.optional(Schema.String.check(Schema.isMaxLength(100_000))),
});
export type ThreadSessionExtras = typeof ThreadSessionExtras.Type;

/** True when the extras change anything; an empty value clears a thread's extras. */
export function threadSessionExtrasAreSet(extras: ThreadSessionExtras | undefined): boolean {
  return (
    extras !== undefined &&
    ((extras.mcpServers?.length ?? 0) > 0 || (extras.appendSystemPrompt ?? "").length > 0)
  );
}
