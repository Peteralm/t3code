import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ThreadSessionExtras as ThreadSessionExtrasValue,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadSessionExtras from "./ThreadSessionExtras.ts";

const layerTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-thread-session-extras-test-",
}).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

// Each call builds a new store over the same secrets directory, as a restarted server would.
const openStore = ThreadSessionExtras.make.pipe(Effect.provide(ServerSecretStore.layer));

const replaceWith = <A, E, R>(
  store: ThreadSessionExtras.ThreadSessionExtrasStore["Service"],
  id: ThreadId,
  extras: ThreadSessionExtrasValue,
  commit: Effect.Effect<A, E, R>,
  wasRecorded: Effect.Effect<boolean> = Effect.succeed(false),
) => store.replace(id, extras, commit, wasRecorded);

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
    yield* replaceWith(store, threadId, first, Effect.void);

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
    yield* replaceWith(store, threadId, first, Effect.void);
    yield* replaceWith(store, threadId, { mcpServers: [], appendSystemPrompt: "" }, Effect.void);
    assert.isTrue(Option.isNone(yield* (yield* openStore).read(threadId)));

    yield* replaceWith(store, threadId, second, Effect.void);
    yield* store.remove(threadId);
    assert.isTrue(Option.isNone(yield* (yield* openStore).read(threadId)));
    // Removing what is not there is not an error.
    yield* store.remove(threadId);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("restores the previous extras when orchestration refuses the change", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const refused = yield* replaceWith(
      store,
      threadId,
      first,
      Effect.fail("refused" as const),
    ).pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(refused));
    assert.isTrue(Option.isNone(yield* store.read(threadId)));

    yield* replaceWith(store, threadId, first, Effect.void);
    const refusedAgain = yield* replaceWith(
      store,
      threadId,
      second,
      Effect.fail("refused" as const),
    ).pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(refusedAgain));
    assert.deepEqual(yield* (yield* openStore).read(threadId), Option.some(first));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("runs the commit while the new extras are stored", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    // The commit cannot call `read`: reads wait for the replacement, which waits for the commit.
    const seen = yield* replaceWith(
      store,
      threadId,
      first,
      secrets.get(`thread-session-extras-${Buffer.from(threadId, "utf8").toString("base64url")}`),
    );
    assert.isTrue(Option.isSome(Option.getOrThrow(seen)));
  }).pipe(Effect.provide(ServerSecretStore.layer.pipe(Layer.provideMerge(layerTest)))),
);

it.effect("does nothing when the extras equal the stored ones, whatever the header order", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const withHeaders = (headers: Record<string, string>): ThreadSessionExtrasValue => ({
      mcpServers: [{ name: "openbot", type: "http", url: "http://127.0.0.1:4310/mcp", headers }],
    });
    let commits = 0;
    const commit = Effect.sync(() => ++commits);

    const written = yield* replaceWith(store, threadId, withHeaders({ A: "1", B: "2" }), commit);
    assert.deepEqual(written, Option.some(1));
    const repeated = yield* replaceWith(store, threadId, withHeaders({ B: "2", A: "1" }), commit);
    assert.isTrue(Option.isNone(repeated));
    // Clearing what is not set is the same: nothing to record.
    const other = ThreadId.make("thread:never-set");
    assert.isTrue(Option.isNone(yield* replaceWith(store, other, {}, commit)));
    assert.equal(commits, 1);
    // A different header value is a change.
    assert.isTrue(
      Option.isSome(yield* replaceWith(store, threadId, withHeaders({ A: "1", B: "3" }), commit)),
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
      yield* replaceWith(store, threadId, {}, Effect.succeed("cleared")),
      Option.some("cleared"),
    );
    assert.isTrue(Option.isNone(yield* secrets.get(name)));

    yield* secrets.set(name, new TextEncoder().encode("{not json"));
    assert.deepEqual(
      yield* replaceWith(store, threadId, first, Effect.succeed("set")),
      Option.some("set"),
    );
    assert.deepEqual(yield* store.read(threadId), Option.some(first));
  }).pipe(Effect.provide(ServerSecretStore.layer.pipe(Layer.provideMerge(layerTest)))),
);

it.effect("restores damaged bytes byte for byte when orchestration refuses the change", () =>
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const name = `thread-session-extras-${Buffer.from(threadId, "utf8").toString("base64url")}`;
    const damaged = new TextEncoder().encode("{not json");
    yield* secrets.set(name, damaged);
    const store = yield* ThreadSessionExtras.make;
    yield* replaceWith(store, threadId, first, Effect.fail("refused" as const)).pipe(Effect.exit);
    const kept = yield* secrets.get(name);
    assert.isTrue(Option.isSome(kept));
    assert.equal(new TextDecoder().decode(Option.getOrThrow(kept)), "{not json");
  }).pipe(Effect.provide(ServerSecretStore.layer.pipe(Layer.provideMerge(layerTest)))),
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
    const fiber = yield* Effect.forkChild(replaceWith(store, threadId, first, commit));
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
        replaceWith(store, threadId, first, commitAs("first")),
        replaceWith(store, threadId, second, commitAs("second")),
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

const memorySecrets = (options: { failSets?: () => boolean } = {}) => {
  const entries = new Map<string, Uint8Array>();
  const service = ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.sync(() => Option.fromNullishOr(entries.get(name))),
    set: (name, value) =>
      options.failSets?.() === true
        ? Effect.fail(
            new ServerSecretStore.SecretStorePersistError({ resource: name, cause: "disk full" }),
          )
        : Effect.sync(() => void entries.set(name, value)),
    create: (name, value) => Effect.sync(() => void entries.set(name, value)),
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => entries.get(name) ?? new Uint8Array(bytes)),
    remove: (name) => Effect.sync(() => void entries.delete(name)),
  });
  return { entries, layer: Layer.succeed(ServerSecretStore.ServerSecretStore, service) };
};

const captureLogs = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    const logger = Logger.make(({ message }) => {
      lines.push(JSON.stringify(message));
    });
    yield* effect.pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
    return lines;
  });

it.effect("keeps the new extras when the commit failed after it recorded them", () =>
  Effect.gen(function* () {
    const secrets = memorySecrets();
    const store = yield* ThreadSessionExtras.make.pipe(Effect.provide(secrets.layer));
    yield* replaceWith(store, threadId, first, Effect.void);

    // The commit recorded the change and then failed, so a retry replays its receipt: the thread
    // says it has the new extras, and the store must hold them.
    const failed = yield* replaceWith(
      store,
      threadId,
      second,
      Effect.fail("late failure" as const),
      Effect.succeed(true),
    ).pipe(Effect.flip);
    assert.equal(failed, "late failure");
    assert.deepEqual(yield* store.read(threadId), Option.some(second));

    // A commit that recorded nothing still puts the previous extras back.
    yield* replaceWith(
      store,
      threadId,
      first,
      Effect.fail("early failure" as const),
      Effect.succeed(false),
    ).pipe(Effect.exit);
    assert.deepEqual(yield* store.read(threadId), Option.some(second));
  }),
);

it.effect("logs a restore that failed and still fails with the commit's own error", () =>
  Effect.gen(function* () {
    let failing = false;
    const secrets = memorySecrets({ failSets: () => failing });
    const store = yield* ThreadSessionExtras.make.pipe(Effect.provide(secrets.layer));
    yield* replaceWith(store, threadId, first, Effect.void);

    const lines = yield* captureLogs(
      Effect.gen(function* () {
        // The new extras are written, then the disk starts failing as the commit fails.
        const error = yield* replaceWith(
          store,
          threadId,
          second,
          Effect.sync(() => {
            failing = true;
          }).pipe(Effect.andThen(Effect.fail("refused" as const))),
        ).pipe(Effect.flip);
        assert.equal(error, "refused");
      }),
    );
    const logged = lines.join("\n");
    assert.include(logged, "orchestration-v2.thread-session-extras-restore-failed");
    assert.notInclude(logged, "Bearer first-token");
  }),
);

it.effect("makes a read wait for the replacement of the same thread", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const commit = Deferred.succeed(entered, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
    );
    const replacing = yield* Effect.forkChild(replaceWith(store, threadId, first, commit));
    yield* Deferred.await(entered);
    const reading = yield* Effect.forkChild(store.read(threadId));
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    // The new extras are stored, but the thread has not recorded them: the read must not see them.
    assert.isUndefined(reading.pollUnsafe());
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(replacing);
    assert.deepEqual(yield* Fiber.join(reading), Option.some(first));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("settles and drops stored bytes only when they cannot be decoded", () =>
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const name = `thread-session-extras-${Buffer.from(threadId, "utf8").toString("base64url")}`;
    const store = yield* ThreadSessionExtras.make;
    let settled = 0;
    const settle = Effect.sync(() => ++settled);
    assert.isTrue(Option.isNone(yield* store.removeUndecodable(threadId, settle)));
    yield* replaceWith(store, threadId, first, Effect.void);
    assert.isTrue(Option.isNone(yield* store.removeUndecodable(threadId, settle)));
    assert.deepEqual(yield* store.read(threadId), Option.some(first));
    assert.equal(settled, 0);

    yield* secrets.set(name, new TextEncoder().encode("{not json"));
    assert.deepEqual(yield* store.removeUndecodable(threadId, settle), Option.some(1));
    assert.isTrue(Option.isNone(yield* secrets.get(name)));

    // A settling that fails keeps the bytes, so the next start settles again.
    yield* secrets.set(name, new TextEncoder().encode("{not json"));
    const failed = yield* store
      .removeUndecodable(threadId, Effect.fail("refused" as const))
      .pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(failed));
    assert.isTrue(Option.isSome(yield* secrets.get(name)));
  }).pipe(Effect.provide(ServerSecretStore.layer.pipe(Layer.provideMerge(layerTest)))),
);

const settleInput = {
  commandId: CommandId.make("command:settle"),
  threadId,
  runId: RunId.make("run:settle"),
};

const settleHarness = (beforeRecord: Effect.Effect<void> = Effect.void) => {
  const calls: Array<string> = [];
  const notices: Array<unknown> = [];
  const layer = Layer.mergeAll(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      dispatch: (command) =>
        beforeRecord.pipe(
          Effect.andThen(
            Effect.sync(() => {
              calls.push(`dispatch:${command.type}`);
              return {} as never;
            }),
          ),
        ),
    }),
    Layer.mock(EventSink.EventSinkV2)({
      write: (input) =>
        Effect.sync(() => {
          calls.push("notice");
          notices.push(...input.events);
          return [];
        }),
    }),
    IdAllocator.layer,
  );
  return { calls, notices, layer };
};

it.effect("settles unreadable extras: clears the flag, warns the run, then drops the bytes", () =>
  Effect.gen(function* () {
    const secrets = memorySecrets();
    const name = `thread-session-extras-${Buffer.from(threadId, "utf8").toString("base64url")}`;
    secrets.entries.set(name, new TextEncoder().encode("{not json"));
    const store = yield* ThreadSessionExtras.make.pipe(Effect.provide(secrets.layer));
    const harness = settleHarness();
    const settle = ThreadSessionExtras.settleUndecodableSessionExtras(settleInput).pipe(
      Effect.provideService(ThreadSessionExtras.ThreadSessionExtrasStore, store),
      Effect.provide(harness.layer),
    );

    yield* settle;
    assert.deepEqual(harness.calls, ["dispatch:thread.session-extras.record", "notice"]);
    const notice = harness.notices[0] as {
      type: string;
      runId: string;
      payload: { type: string; level: string };
    };
    assert.equal(notice.type, "turn-item.updated");
    assert.equal(notice.runId, settleInput.runId);
    assert.equal(notice.payload.type, "system_notice");
    assert.equal(notice.payload.level, "warning");
    // The bytes are gone, so a second start finds nothing to settle.
    assert.isFalse(secrets.entries.has(name));
    yield* settle;
    assert.lengthOf(harness.calls, 2);
  }),
);

it.effect("leaves readable extras and threads without extras alone when settling", () =>
  Effect.gen(function* () {
    const secrets = memorySecrets();
    const store = yield* ThreadSessionExtras.make.pipe(Effect.provide(secrets.layer));
    const harness = settleHarness();
    const settle = ThreadSessionExtras.settleUndecodableSessionExtras(settleInput).pipe(
      Effect.provideService(ThreadSessionExtras.ThreadSessionExtrasStore, store),
      Effect.provide(harness.layer),
    );
    yield* settle;
    yield* replaceWith(store, threadId, first, Effect.void);
    yield* settle;
    assert.deepEqual(harness.calls, []);
    assert.deepEqual(yield* store.read(threadId), Option.some(first));
  }),
);

it.effect("keeps the extras a set stores while unreadable ones are being settled", () =>
  Effect.gen(function* () {
    const secrets = memorySecrets();
    const name = `thread-session-extras-${Buffer.from(threadId, "utf8").toString("base64url")}`;
    secrets.entries.set(name, new TextEncoder().encode("{not json"));
    const store = yield* ThreadSessionExtras.make.pipe(Effect.provide(secrets.layer));
    const recording = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const harness = settleHarness(
      Deferred.succeed(recording, undefined).pipe(Effect.andThen(Deferred.await(release))),
    );
    const settling = yield* ThreadSessionExtras.settleUndecodableSessionExtras(settleInput).pipe(
      Effect.provideService(ThreadSessionExtras.ThreadSessionExtrasStore, store),
      Effect.provide(harness.layer),
      Effect.forkChild,
    );
    // The settling has found the bytes unreadable and is recording that; a set arrives now.
    yield* Deferred.await(recording);
    const setting = yield* replaceWith(store, threadId, first, Effect.void).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    assert.isUndefined(setting.pollUnsafe());
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(settling);
    yield* Fiber.join(setting);
    assert.deepEqual(yield* store.read(threadId), Option.some(first));
    assert.deepEqual(harness.calls, ["dispatch:thread.session-extras.record", "notice"]);
  }),
);

it("names the refusals a client can act on, and calls everything else failed", () => {
  const deleted = new ThreadSessionExtras.ThreadSessionExtrasThreadDeletedError({ threadId });
  const unsupported = new ThreadSessionExtras.ThreadSessionExtrasUnsupportedError({
    instanceId: "codex",
    driver: "codex",
  });
  assert.equal(ThreadSessionExtras.setSessionExtrasFailureReason(deleted), "thread-deleted");
  assert.equal(
    ThreadSessionExtras.setSessionExtrasFailureReason(unsupported),
    "provider-unsupported",
  );
  // The orchestrator wraps the store's not-found error in its own projection error.
  assert.equal(
    ThreadSessionExtras.setSessionExtrasFailureReason({
      _tag: "OrchestratorProjectionError",
      cause: { _tag: "ProjectionStoreThreadNotFoundError" },
    }),
    "thread-not-found",
  );
  assert.equal(
    ThreadSessionExtras.setSessionExtrasFailureReason({
      _tag: "OrchestratorProjectionError",
      cause: { _tag: "SqlError" },
    }),
    "failed",
  );
  assert.equal(ThreadSessionExtras.setSessionExtrasFailureReason("boom"), "failed");
  assert.equal(ThreadSessionExtras.setSessionExtrasFailureReason(undefined), "failed");
});

const setHarness = (thread: { deletedAt: string | null; instanceId: string }) => {
  const calls: Array<string> = [];
  const secrets = memorySecrets();
  const layer = Layer.mergeAll(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      hasReceipt: () => Effect.succeed(false),
      getThreadRecords: () =>
        Effect.succeed({
          thread: {
            deletedAt: thread.deletedAt,
            modelSelection: { instanceId: ProviderInstanceId.make(thread.instanceId) },
          },
        } as never),
      dispatch: (command) =>
        Effect.sync(() => {
          calls.push(command.type);
          return { sequence: 5 } as never;
        }),
    }),
    ProviderAdapterRegistry.layerFromAdapters([
      fakeAdapter("claudeAgent", () => Effect.succeed(ClaudeProviderCapabilitiesV2)),
      fakeAdapter("codex", () => Effect.succeed(CodexProviderCapabilitiesV2)),
    ]),
    Layer.effect(
      ThreadSessionExtras.ThreadSessionExtrasStore,
      ThreadSessionExtras.make.pipe(Effect.provide(secrets.layer)),
    ),
  );
  return { calls, layer };
};

it.effect("sets a Claude thread's extras and records them, with no check of the Claude Code", () =>
  Effect.gen(function* () {
    const harness = setHarness({ deletedAt: null, instanceId: "claudeAgent" });
    const result = yield* ThreadSessionExtras.setSessionExtras({
      commandId: CommandId.make("command:set-claude"),
      threadId,
      sessionExtras: first,
    }).pipe(Effect.provide(harness.layer));
    assert.deepEqual(result, Option.some({ sequence: 5 }));
    assert.deepEqual(harness.calls, ["thread.session-extras.record"]);
  }),
);

it.effect("refuses a deleted thread and a provider without session extras, and nothing else", () =>
  Effect.gen(function* () {
    const input = {
      commandId: CommandId.make("command:set-refused"),
      threadId,
      sessionExtras: first,
    };
    const deleted = setHarness({
      deletedAt: "2026-01-01T00:00:00.000Z",
      instanceId: "claudeAgent",
    });
    const deletedError = yield* ThreadSessionExtras.setSessionExtras(input).pipe(
      Effect.provide(deleted.layer),
      Effect.flip,
    );
    assert.equal(deletedError._tag, "ThreadSessionExtrasThreadDeletedError");

    const codex = setHarness({ deletedAt: null, instanceId: "codex" });
    const codexError = yield* ThreadSessionExtras.setSessionExtras(input).pipe(
      Effect.provide(codex.layer),
      Effect.flip,
    );
    assert.equal(codexError._tag, "ThreadSessionExtrasUnsupportedError");
    assert.deepEqual([...deleted.calls, ...codex.calls], []);

    // Clearing is allowed for a thread that moved to a provider without extras.
    const cleared = yield* ThreadSessionExtras.setSessionExtras({
      ...input,
      commandId: CommandId.make("command:set-cleared"),
      sessionExtras: {},
    }).pipe(Effect.provide(codex.layer));
    assert.isTrue(Option.isNone(cleared));
  }),
);
