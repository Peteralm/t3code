import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  OrchestrationV2Command,
  OrchestrationV2SetThreadSessionExtrasInput,
  OrchestrationV2ThreadLaunchInput,
} from "./orchestrationV2.ts";
import { ThreadSessionExtras, threadSessionExtrasAreSet } from "./threadSessionExtras.ts";

const decodeExtras = Schema.decodeUnknownSync(ThreadSessionExtras);
const decodeCommand = Schema.decodeUnknownSync(OrchestrationV2Command);
const decodeSetInput = Schema.decodeUnknownSync(OrchestrationV2SetThreadSessionExtrasInput);
const decodeLaunch = Schema.decodeUnknownSync(OrchestrationV2ThreadLaunchInput);
const encodeExtras = Schema.encodeSync(ThreadSessionExtras);

const server = {
  name: "openbot",
  type: "http",
  url: "http://127.0.0.1:4310/mcp",
  headers: { Authorization: "Bearer token-1" },
};

describe("ThreadSessionExtras", () => {
  it("decodes MCP servers and an appended system prompt and encodes them back unchanged", () => {
    const extras = decodeExtras({ mcpServers: [server], appendSystemPrompt: "Be brief." });
    expect(extras).toEqual({ mcpServers: [server], appendSystemPrompt: "Be brief." });
    expect(encodeExtras(extras)).toEqual(extras);
    expect(decodeExtras({ mcpServers: [{ ...server, headers: undefined }] })).toEqual({
      mcpServers: [{ ...server, headers: undefined }],
    });
  });

  it("refuses the name T3 gives its own MCP server", () => {
    expect(() => decodeExtras({ mcpServers: [{ ...server, name: "t3-code" }] })).toThrow(
      'The MCP server name "t3-code" is reserved for T3 Code.',
    );
  });

  it("refuses two servers with one name", () => {
    expect(() =>
      decodeExtras({ mcpServers: [server, { ...server, url: "http://x/mcp" }] }),
    ).toThrow("MCP server names must be unique.");
  });

  it.each([
    ["a non-http url", { url: "file:///etc/passwd" }],
    ["an unparseable url", { url: "not a url" }],
    ["a stdio server", { type: "stdio" }],
    ["a name with spaces", { name: "open bot" }],
    ["an empty name", { name: "  " }],
  ])("refuses %s", (_label, patch) => {
    expect(() => decodeExtras({ mcpServers: [{ ...server, ...patch }] })).toThrow();
  });

  it("treats only servers or non-empty prompt text as set", () => {
    expect(threadSessionExtrasAreSet(undefined)).toBe(false);
    expect(threadSessionExtrasAreSet({})).toBe(false);
    expect(threadSessionExtrasAreSet({ mcpServers: [], appendSystemPrompt: "" })).toBe(false);
    expect(threadSessionExtrasAreSet({ appendSystemPrompt: "x" })).toBe(true);
    expect(threadSessionExtrasAreSet(decodeExtras({ mcpServers: [server] }))).toBe(true);
  });

  it("takes extras through the set input, never through a client command", () => {
    const input = decodeSetInput({
      commandId: "command-1",
      threadId: "thread-1",
      sessionExtras: { mcpServers: [server], appendSystemPrompt: "End with PINEAPPLE." },
    });
    expect(input.sessionExtras.appendSystemPrompt).toBe("End with PINEAPPLE.");
    expect(() =>
      decodeSetInput({
        commandId: "command-1",
        threadId: "thread-1",
        sessionExtras: { mcpServers: [{ ...server, name: "t3-code" }] },
      }),
    ).toThrow();
    // A header value in a command would reach the event log, so no client command takes it.
    expect(() =>
      decodeCommand({
        type: "thread.session-extras.set",
        commandId: "command-1",
        threadId: "thread-1",
        sessionExtras: { mcpServers: [server] },
      }),
    ).toThrow();
  });

  it("keeps the record command out of the client union", () => {
    // No client can mark a thread as having extras that were never stored.
    expect(() =>
      decodeCommand({
        type: "thread.session-extras.record",
        commandId: "command-1",
        threadId: "thread-1",
        sessionExtrasSet: true,
      }),
    ).toThrow();
  });

  it("decodes the launch field", () => {
    const launch = decodeLaunch({
      commandId: "command-2",
      projectId: "project-1",
      title: "Thread",
      modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      sessionExtras: { mcpServers: [server] },
    });
    expect(launch.sessionExtras).toEqual({ mcpServers: [server] });
  });
});
