// A thread's session extras carry MCP header credentials, so they live in the server secret
// store; orchestration records only that a thread has some (`sessionExtrasSet`).
import {
  type OrchestrationV2Command,
  type ProviderInstanceId,
  type ThreadId,
  ThreadSessionExtras,
  threadSessionExtrasAreSet,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export class ThreadSessionExtrasStoreError extends Schema.TaggedError<ThreadSessionExtrasStoreError>()(
  "ThreadSessionExtrasStoreError",
  { threadId: Schema.String, operation: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Failed to ${this.operation} the session extras of thread ${this.threadId}.`;
  }
}

export class ThreadSessionExtrasUnsupportedError extends Schema.TaggedError<ThreadSessionExtrasUnsupportedError>()(
  "ThreadSessionExtrasUnsupportedError",
  { instanceId: Schema.String, driver: Schema.optional(Schema.String) },
) {
  override get message(): string {
    return `Session extras are supported only for Claude threads; provider ${this.driver ?? this.instanceId} cannot take them.`;
  }
}

/** Fails unless the provider instance's adapter declares `sessions.supportsSessionExtras`. */
export const assertProviderTakesSessionExtras = Effect.fn(
  "ThreadSessionExtras.assertProviderTakesSessionExtras",
)(function* (instanceId: ProviderInstanceId) {
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const adapter = yield* adapters.get(instanceId).pipe(Effect.option);
  if (Option.isNone(adapter)) {
    return yield* new ThreadSessionExtrasUnsupportedError({ instanceId });
  }
  const capabilities = yield* adapter.value.getCapabilities().pipe(Effect.option);
  if (Option.isSome(capabilities) && capabilities.value.sessions.supportsSessionExtras === true) {
    return;
  }
  return yield* new ThreadSessionExtrasUnsupportedError({
    instanceId,
    driver: adapter.value.driver,
  });
});

const StoredExtras = Schema.fromJsonString(ThreadSessionExtras);
const encodeStored = Schema.encodeEffect(StoredExtras);
const decodeStored = Schema.decodeUnknownEffect(StoredExtras);

// Thread ids are not file-name safe on every platform; the store keys files by name.
const storeName = (threadId: ThreadId) =>
  `thread-session-extras-${Buffer.from(threadId, "utf8").toString("base64url")}`;

export class ThreadSessionExtrasStore extends Context.Service<
  ThreadSessionExtrasStore,
  {
    readonly read: (
      threadId: ThreadId,
    ) => Effect.Effect<Option.Option<ThreadSessionExtras>, ThreadSessionExtrasStoreError>;
    /**
     * Stores `extras` (an empty value removes them), then runs `commit`, which records the change
     * in orchestration. A failed commit restores the previous extras, so the store never holds
     * extras the thread does not record. One replacement per thread runs at a time.
     */
    readonly replace: <A, E, R>(
      threadId: ThreadId,
      extras: ThreadSessionExtras,
      commit: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | ThreadSessionExtrasStoreError, R>;
    readonly remove: (threadId: ThreadId) => Effect.Effect<void, ThreadSessionExtrasStoreError>;
  }
>()("t3/orchestration-v2/ThreadSessionExtras/ThreadSessionExtrasStore") {}

export const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const locks = yield* KeyedLock.make<ThreadId>();

  const storeError = (threadId: ThreadId, operation: string) => (cause: unknown) =>
    new ThreadSessionExtrasStoreError({ threadId, operation, cause });

  const read = Effect.fn("ThreadSessionExtrasStore.read")(function* (threadId: ThreadId) {
    const stored = yield* secrets
      .get(storeName(threadId))
      .pipe(Effect.mapError(storeError(threadId, "read")));
    if (Option.isNone(stored)) return Option.none<ThreadSessionExtras>();
    const extras = yield* decodeStored(new TextDecoder().decode(stored.value)).pipe(
      Effect.mapError(storeError(threadId, "decode")),
    );
    return Option.some(extras);
  });

  const write = Effect.fn("ThreadSessionExtrasStore.write")(function* (
    threadId: ThreadId,
    extras: Option.Option<ThreadSessionExtras>,
  ) {
    if (Option.isNone(extras) || !threadSessionExtrasAreSet(extras.value)) {
      return yield* secrets
        .remove(storeName(threadId))
        .pipe(Effect.mapError(storeError(threadId, "remove")));
    }
    const encoded = yield* encodeStored(extras.value).pipe(
      Effect.mapError(storeError(threadId, "encode")),
    );
    yield* secrets
      .set(storeName(threadId), new TextEncoder().encode(encoded))
      .pipe(Effect.mapError(storeError(threadId, "write")));
  });

  const replace = Effect.fn("ThreadSessionExtrasStore.replace")(function* <A, E, R>(
    threadId: ThreadId,
    extras: ThreadSessionExtras,
    commit: Effect.Effect<A, E, R>,
  ) {
    return yield* locks.withLock(
      threadId,
      Effect.gen(function* () {
        const previous = yield* read(threadId);
        yield* write(threadId, Option.some(extras));
        return yield* commit.pipe(
          Effect.tapError(() => write(threadId, previous).pipe(Effect.ignore)),
        );
      }),
    );
  });

  const remove = Effect.fn("ThreadSessionExtrasStore.remove")(function* (threadId: ThreadId) {
    yield* locks.withLock(threadId, write(threadId, Option.none()));
  });

  return ThreadSessionExtrasStore.of({ read, replace, remove });
});

export const layer = Layer.effect(ThreadSessionExtrasStore, make);

/** Stores the extras, then records them on the thread; the only way a set reaches orchestration. */
export const dispatchSet = Effect.fn("ThreadSessionExtras.dispatchSet")(function* (
  command: Extract<OrchestrationV2Command, { readonly type: "thread.session-extras.set" }>,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  // A retry replays its receipt; storing its extras again would undo a later set.
  if (yield* threads.hasReceipt(command.commandId)) return yield* threads.dispatch(command);
  const store = yield* ThreadSessionExtrasStore;
  // The orchestrator refuses a missing thread or an unsupported provider; `replace` then
  // restores the previous extras.
  return yield* store.replace(command.threadId, command.sessionExtras, threads.dispatch(command));
});
