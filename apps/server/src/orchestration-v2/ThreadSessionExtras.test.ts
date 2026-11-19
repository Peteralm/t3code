import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ThreadSessionExtras as ThreadSessionExtrasValue,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadSessionExtras from "./ThreadSessionExtras.ts";

const layerTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-thread-session-extras-test-",
}).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

// Each call builds a new store over the same secrets directory, as a restarted server would.
const openStore = ThreadSessionExtras.make.pipe(Effect.provide(ServerSecretStore.layer));

const threadId = ThreadId.make("thread:session-extras/with:odd chars");
const first: ThreadSessionExtrasValue = {
  mcpServers: [
    {
      name: "openbot",
      type: "http",
      url: "http://127.0.0.1:4310/mcp",
      headers: { Authorization: "Bearer first-token" },
    },
  ],
  appendSystemPrompt: "End every reply with the word PINEAPPLE.",
};
const second: ThreadSessionExtrasValue = { appendSystemPrompt: "Second prompt." };

it.effect("keeps a thread's extras on disk for the next server process", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    yield* store.replace(threadId, first, Effect.void);

    const restarted = yield* openStore;
    assert.deepEqual(yield* restarted.read(threadId), Option.some(first));
    assert.isTrue(Option.isNone(yield* restarted.read(ThreadId.make("thread:other"))));

    // One file per thread, named without the raw id, in the server's secrets directory.
    const { secretsDir } = yield* ServerConfig.ServerConfig;
    const files = yield* (yield* FileSystem.FileSystem).readDirectory(secretsDir);
    const stored = files.filter((name) => name.startsWith("thread-session-extras-"));
    assert.equal(stored.length, 1);
    assert.notInclude(stored[0], ":");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("removes the stored extras when a thread clears them or is deleted", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    yield* store.replace(threadId, first, Effect.void);
    yield* store.replace(threadId, { mcpServers: [], appendSystemPrompt: "" }, Effect.void);
    assert.isTrue(Option.isNone(yield* (yield* openStore).read(threadId)));

    yield* store.replace(threadId, second, Effect.void);
    yield* store.remove(threadId);
    assert.isTrue(Option.isNone(yield* (yield* openStore).read(threadId)));
    // Removing what is not there is not an error.
    yield* store.remove(threadId);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("restores the previous extras when orchestration refuses the change", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const refused = yield* store
      .replace(threadId, first, Effect.fail("refused" as const))
      .pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(refused));
    assert.isTrue(Option.isNone(yield* store.read(threadId)));

    yield* store.replace(threadId, first, Effect.void);
    const refusedAgain = yield* store
      .replace(threadId, second, Effect.fail("refused" as const))
      .pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(refusedAgain));
    assert.deepEqual(yield* (yield* openStore).read(threadId), Option.some(first));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("runs the commit while the new extras are stored", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const seen = yield* store.replace(threadId, first, store.read(threadId));
    assert.deepEqual(seen, Option.some(first));
  }).pipe(Effect.provide(layerTest)),
);

const fakeAdapter = (
  driver: string,
  capabilities: ProviderAdapter.ProviderAdapterV2["Service"]["getCapabilities"],
) =>
  ({
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    getCapabilities: capabilities,
  }) as ProviderAdapter.ProviderAdapterV2["Service"];

it.effect("accepts only providers that declare session extras support", () =>
  Effect.gen(function* () {
    yield* ThreadSessionExtras.assertProviderTakesSessionExtras(
      ProviderInstanceId.make("claudeAgent"),
    );
    const codex = yield* ThreadSessionExtras.assertProviderTakesSessionExtras(
      ProviderInstanceId.make("codex"),
    ).pipe(Effect.flip);
    assert.equal(
      codex.message,
      "Session extras are supported only for Claude threads; provider codex cannot take them.",
    );
    const missing = yield* ThreadSessionExtras.assertProviderTakesSessionExtras(
      ProviderInstanceId.make("missing"),
    ).pipe(Effect.flip);
    assert.equal(missing._tag, "ThreadSessionExtrasUnsupportedError");
  }).pipe(
    Effect.provide(
      ProviderAdapterRegistry.layerFromAdapters([
        fakeAdapter("claudeAgent", () => Effect.succeed(ClaudeProviderCapabilitiesV2)),
        fakeAdapter("codex", () => Effect.succeed(CodexProviderCapabilitiesV2)),
      ]),
    ),
  ),
);
