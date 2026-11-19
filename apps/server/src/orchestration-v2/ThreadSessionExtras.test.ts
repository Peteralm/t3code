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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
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
    assert.deepEqual(seen, Option.some(Option.some(first)));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("does nothing when the extras equal the stored ones, whatever the header order", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const withHeaders = (headers: Record<string, string>): ThreadSessionExtrasValue => ({
      mcpServers: [{ name: "openbot", type: "http", url: "http://127.0.0.1:4310/mcp", headers }],
    });
    let commits = 0;
    const commit = Effect.sync(() => ++commits);

    const written = yield* store.replace(threadId, withHeaders({ A: "1", B: "2" }), commit);
    assert.deepEqual(written, Option.some(1));
    const repeated = yield* store.replace(threadId, withHeaders({ B: "2", A: "1" }), commit);
    assert.isTrue(Option.isNone(repeated));
    // Clearing what is not set is the same: nothing to record.
    const other = ThreadId.make("thread:never-set");
    assert.isTrue(Option.isNone(yield* store.replace(other, {}, commit)));
    assert.equal(commits, 1);
    // A different header value is a change.
    assert.isTrue(
      Option.isSome(yield* store.replace(threadId, withHeaders({ A: "1", B: "3" }), commit)),
    );
    assert.equal(commits, 2);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("treats stored extras that no longer decode as none, and a set replaces them", () =>
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const name = `thread-session-extras-${Buffer.from(threadId, "utf8").toString("base64url")}`;
    yield* secrets.set(name, new TextEncoder().encode("{not json"));
    const store = yield* ThreadSessionExtras.make;
    // A turn start reads the extras; unreadable ones must not fail it.
    assert.isTrue(Option.isNone(yield* store.read(threadId)));
    // Clearing is not "already none": the damaged bytes are removed and the commit runs.
    assert.deepEqual(
      yield* store.replace(threadId, {}, Effect.succeed("cleared")),
      Option.some("cleared"),
    );
    assert.isTrue(Option.isNone(yield* secrets.get(name)));

    yield* secrets.set(name, new TextEncoder().encode("{not json"));
    assert.deepEqual(
      yield* store.replace(threadId, first, Effect.succeed("set")),
      Option.some("set"),
    );
    assert.deepEqual(yield* store.read(threadId), Option.some(first));
  }).pipe(Effect.provide(ServerSecretStore.layer), Effect.provide(layerTest)),
);

it.effect("restores damaged bytes byte for byte when orchestration refuses the change", () =>
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const name = `thread-session-extras-${Buffer.from(threadId, "utf8").toString("base64url")}`;
    const damaged = new TextEncoder().encode("{not json");
    yield* secrets.set(name, damaged);
    const store = yield* ThreadSessionExtras.make;
    yield* store.replace(threadId, first, Effect.fail("refused" as const)).pipe(Effect.exit);
    const kept = yield* secrets.get(name);
    assert.isTrue(Option.isSome(kept));
    assert.equal(new TextDecoder().decode(Option.getOrThrow(kept)), "{not json");
  }).pipe(Effect.provide(ServerSecretStore.layer), Effect.provide(layerTest)),
);

it.effect("finishes the write and the commit together when the caller is interrupted", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let committed = false;
    const commit = Effect.gen(function* () {
      yield* Deferred.succeed(entered, undefined);
      yield* Deferred.await(release);
      committed = true;
    });
    const fiber = yield* Effect.forkChild(store.replace(threadId, first, commit));
    yield* Deferred.await(entered);
    // The interrupt arrives between the store write and the commit's end.
    const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));
    yield* Effect.yieldNow;
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(interrupting);

    // Both happened, so the store and the thread's record agree.
    assert.isTrue(committed);
    assert.deepEqual(yield* (yield* openStore).read(threadId), Option.some(first));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("runs concurrent sets of one thread one after the other", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const log: Array<string> = [];
    const commitAs = (label: string) =>
      Effect.gen(function* () {
        log.push(`${label}:start`);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        log.push(`${label}:end`);
      });
    yield* Effect.all(
      [
        store.replace(threadId, first, commitAs("first")),
        store.replace(threadId, second, commitAs("second")),
      ],
      { concurrency: "unbounded" },
    );
    // No commit starts before the other ends, and the stored extras are the last one's.
    assert.deepEqual(log, ["first:start", "first:end", "second:start", "second:end"]);
    assert.deepEqual(yield* (yield* openStore).read(threadId), Option.some(second));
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
