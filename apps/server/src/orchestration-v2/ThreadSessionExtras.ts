// A thread's session extras carry MCP header credentials, so they live in the server secret
// store; orchestration records only that a thread has some (`sessionExtrasSet`). They reach the
// server through `launchThread` and `orchestration.setThreadSessionExtras`, never through a command.
import {
  type CommandId,
  type OrchestrationV2SetThreadSessionExtrasErrorReason,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
  ThreadSessionExtras,
  threadSessionExtrasAreSet,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as EventSink from "./EventSink.ts";
import type * as Orchestrator from "./Orchestrator.ts";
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

export class ThreadSessionExtrasThreadDeletedError extends Schema.TaggedError<ThreadSessionExtrasThreadDeletedError>()(
  "ThreadSessionExtrasThreadDeletedError",
  { threadId: Schema.String },
) {
  override get message(): string {
    return `Thread ${this.threadId} is deleted.`;
  }
}

/**
 * The one provider check for session extras: fails unless the provider instance's adapter declares
 * `sessions.supportsSessionExtras`, and answers that adapter for the checks that need it.
 */
export const assertProviderTakesSessionExtras = Effect.fn(
  "ThreadSessionExtras.assertProviderTakesSessionExtras",
)(function* (instanceId: ProviderInstanceId) {
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const adapter = yield* adapters.get(instanceId).pipe(Effect.option);
  if (Option.isNone(adapter)) {
    return yield* new ThreadSessionExtrasUnsupportedError({ instanceId });
  }
  const capabilities = yield* adapter.value.getCapabilities().pipe(Effect.option);
  if (Option.isNone(capabilities) || capabilities.value.sessions.supportsSessionExtras !== true) {
    return yield* new ThreadSessionExtrasUnsupportedError({
      instanceId,
      driver: adapter.value.driver,
    });
  }
  return adapter.value;
});

const StoredExtras = Schema.fromJsonString(ThreadSessionExtras);
const encodeStored = Schema.encodeEffect(StoredExtras);
const decodeStored = Schema.decodeUnknownEffect(StoredExtras);

// Thread ids are not file-name safe on every platform; the store keys files by name.
const storeName = (threadId: ThreadId) =>
  `thread-session-extras-${Buffer.from(threadId, "utf8").toString("base64url")}`;

/** Header order is not meaning; server order is, so servers keep theirs. */
const canonical = (extras: ThreadSessionExtras) =>
  JSON.stringify({
    mcpServers: (extras.mcpServers ?? []).map((server) => ({
      name: server.name,
      type: server.type,
      url: server.url,
      headers: Object.entries(server.headers ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)),
    })),
    appendSystemPrompt: extras.appendSystemPrompt ?? "",
  });

export class ThreadSessionExtrasStore extends Context.Service<
  ThreadSessionExtrasStore,
  {
    /**
     * Stored extras that no longer decode count as none: nothing can use them. Reads wait for a
     * replacement of the same thread, so none sees the new extras before the thread records them.
     */
    readonly read: (
      threadId: ThreadId,
    ) => Effect.Effect<Option.Option<ThreadSessionExtras>, ThreadSessionExtrasStoreError>;
    /**
     * Runs `settle`, then removes the stored bytes, but only while they no longer decode, and
     * answers none when they do (or there are none). The check, `settle` and the removal share the
     * thread's lock, so a set that lands meanwhile is never removed.
     */
    readonly removeUndecodable: <A, E, R>(
      threadId: ThreadId,
      settle: Effect.Effect<A, E, R>,
    ) => Effect.Effect<Option.Option<A>, E | ThreadSessionExtrasStoreError, R>;
    /**
     * Stores `extras` (empty removes them), then runs `commit`, which records the change. A failed
     * commit restores the old extras unless `wasRecorded` answers true, because the thread then
     * already says it has the new ones. Equal extras run no `commit` and answer none.
     */
    readonly replace: <A, E, R>(
      threadId: ThreadId,
      extras: ThreadSessionExtras,
      commit: Effect.Effect<A, E, R>,
      wasRecorded: Effect.Effect<boolean>,
    ) => Effect.Effect<Option.Option<A>, E | ThreadSessionExtrasStoreError, R>;
    readonly remove: (threadId: ThreadId) => Effect.Effect<void, ThreadSessionExtrasStoreError>;
  }
>()("t3/orchestration-v2/ThreadSessionExtras/ThreadSessionExtrasStore") {}

export const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const locks = yield* KeyedLock.make<ThreadId>();

  const storeError = (threadId: ThreadId, operation: string) => (cause: unknown) =>
    new ThreadSessionExtrasStoreError({ threadId, operation, cause });

  const readRaw = (threadId: ThreadId) =>
    secrets.get(storeName(threadId)).pipe(Effect.mapError(storeError(threadId, "read")));

  // Stored bytes that fail to decode were written by an older shape, or damaged; log it and go on.
  const decodeRaw = Effect.fn("ThreadSessionExtrasStore.decode")(function* (
    threadId: ThreadId,
    raw: Option.Option<Uint8Array>,
  ) {
    if (Option.isNone(raw)) return Option.none<ThreadSessionExtras>();
    return yield* decodeStored(new TextDecoder().decode(raw.value)).pipe(
      Effect.asSome,
      Effect.catch(() =>
        Effect.logWarning(
          "orchestration-v2.thread-session-extras-undecodable: the stored extras cannot be read, so the thread runs without them until they are set again.",
          { threadId },
        ).pipe(Effect.as(Option.none<ThreadSessionExtras>())),
      ),
    );
  });

  const read = Effect.fn("ThreadSessionExtrasStore.read")(function* (threadId: ThreadId) {
    return yield* locks.withLock(
      threadId,
      Effect.gen(function* () {
        return yield* decodeRaw(threadId, yield* readRaw(threadId));
      }),
    );
  });

  const writeRaw = (threadId: ThreadId, raw: Option.Option<Uint8Array>) =>
    Option.match(raw, {
      onNone: () =>
        secrets.remove(storeName(threadId)).pipe(Effect.mapError(storeError(threadId, "remove"))),
      onSome: (bytes) =>
        secrets
          .set(storeName(threadId), bytes)
          .pipe(Effect.mapError(storeError(threadId, "write"))),
    });

  const write = Effect.fn("ThreadSessionExtrasStore.write")(function* (
    threadId: ThreadId,
    extras: ThreadSessionExtras,
  ) {
    if (!threadSessionExtrasAreSet(extras)) return yield* writeRaw(threadId, Option.none());
    const encoded = yield* encodeStored(extras).pipe(
      Effect.mapError(storeError(threadId, "encode")),
    );
    yield* writeRaw(threadId, Option.some(new TextEncoder().encode(encoded)));
  });

  const replace = Effect.fn("ThreadSessionExtrasStore.replace")(function* <A, E, R>(
    threadId: ThreadId,
    extras: ThreadSessionExtras,
    commit: Effect.Effect<A, E, R>,
    wasRecorded: Effect.Effect<boolean>,
  ) {
    return yield* locks.withLock(
      threadId,
      Effect.gen(function* () {
        const previousRaw = yield* readRaw(threadId);
        const previous = yield* decodeRaw(threadId, previousRaw);
        // Stored bytes that did not decode are not "the same": setting or clearing replaces them.
        const unchanged =
          Option.isSome(previousRaw) && Option.isNone(previous)
            ? false
            : Option.match(previous, {
                onNone: () => !threadSessionExtrasAreSet(extras),
                onSome: (stored) => canonical(stored) === canonical(extras),
              });
        if (unchanged) return Option.none<A>();
        // One section: an interruption between the store write and the commit would leave stored
        // extras that the thread does not record.
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* write(threadId, extras);
            const committed = yield* Effect.exit(commit);
            if (Exit.isFailure(committed)) {
              if (!(yield* wasRecorded)) {
                yield* writeRaw(threadId, previousRaw).pipe(
                  Effect.catch((error) =>
                    Effect.logWarning(
                      "orchestration-v2.thread-session-extras-restore-failed: the failed set could not put the previous extras back, so the stored extras may differ from what the thread recorded.",
                      { threadId, operation: error.operation },
                    ),
                  ),
                );
              }
              return yield* Effect.failCause(committed.cause);
            }
            return Option.some(committed.value);
          }),
        );
      }),
    );
  });

  const remove = Effect.fn("ThreadSessionExtrasStore.remove")(function* (threadId: ThreadId) {
    yield* locks.withLock(threadId, writeRaw(threadId, Option.none()));
  });

  const removeUndecodable = Effect.fn("ThreadSessionExtrasStore.removeUndecodable")(function* <
    A,
    E,
    R,
  >(threadId: ThreadId, settle: Effect.Effect<A, E, R>) {
    return yield* locks.withLock(
      threadId,
      Effect.gen(function* () {
        const raw = yield* readRaw(threadId);
        if (Option.isNone(raw) || Option.isSome(yield* decodeRaw(threadId, raw))) {
          return Option.none<A>();
        }
        const settled = yield* settle;
        yield* writeRaw(threadId, Option.none());
        return Option.some(settled);
      }),
    );
  });

  return ThreadSessionExtrasStore.of({ read, removeUndecodable, replace, remove });
});

export const layer = Layer.effect(ThreadSessionExtrasStore, make);

/**
 * Sets a thread's session extras: checks the thread and its provider, stores the extras, then
 * records on the thread only that it has some. The only way a set reaches orchestration, so no
 * command, receipt or event ever holds a header value. The answer is none when the extras equal
 * the stored ones, and nothing was written, recorded or queued.
 */
export interface SetSessionExtrasInput {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly sessionExtras: ThreadSessionExtras;
}

export const setSessionExtras = Effect.fn("ThreadSessionExtras.setSessionExtras")(function* (
  input: SetSessionExtrasInput,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const record = {
    type: "thread.session-extras.record",
    commandId: input.commandId,
    threadId: input.threadId,
    sessionExtrasSet: threadSessionExtrasAreSet(input.sessionExtras),
  } as const;
  // A retry replays its receipt; storing its extras again would undo a later set.
  if (yield* threads.hasReceipt(input.commandId)) {
    return Option.some(yield* threads.dispatch(record));
  }
  const { thread } = yield* threads.getThreadRecords(input.threadId, []);
  if (thread.deletedAt !== null) {
    return yield* new ThreadSessionExtrasThreadDeletedError({ threadId: input.threadId });
  }
  // Clearing is always allowed, so a thread that moved to another provider can drop its extras.
  if (threadSessionExtrasAreSet(input.sessionExtras)) {
    yield* assertProviderTakesSessionExtras(thread.modelSelection.instanceId);
  }
  const store = yield* ThreadSessionExtrasStore;
  return yield* store.replace(
    input.threadId,
    input.sessionExtras,
    threads.dispatch(record),
    threads.hasReceipt(input.commandId),
  );
});

// A missing thread surfaces as a projection error that carries the store's not-found error.
const causeChainHasTag = (cause: unknown, tag: string): boolean => {
  for (let depth = 0; depth < 6 && Predicate.isObject(cause); depth += 1) {
    if (Predicate.isTagged(cause, tag)) return true;
    cause = (cause as { readonly cause?: unknown }).cause;
  }
  return false;
};

/** The reason a client sees when `setSessionExtras` fails: what the caller can act on, else `failed`. */
export const setSessionExtrasFailureReason = (
  cause: unknown,
): OrchestrationV2SetThreadSessionExtrasErrorReason => {
  if (Predicate.isTagged(cause, "ThreadSessionExtrasThreadDeletedError")) return "thread-deleted";
  if (Predicate.isTagged(cause, "ThreadSessionExtrasUnsupportedError")) {
    return "provider-unsupported";
  }
  if (causeChainHasTag(cause, "ProjectionStoreThreadNotFoundError")) return "thread-not-found";
  return "failed";
};

export type SetSessionExtrasResult = Option.Option<Orchestrator.OrchestratorV2DispatchResult>;
export type SetSessionExtrasError = Effect.Error<ReturnType<typeof setSessionExtras>>;

/**
 * Before a run starts: unreadable stored extras clear the thread's flag, warn the run, then are
 * dropped, in that order so an interrupted attempt repeats from where it stopped. All of it runs
 * under the store's lock, so a set that lands meanwhile waits and is never dropped.
 */
export const settleUndecodableSessionExtras = Effect.fn(
  "ThreadSessionExtras.settleUndecodableSessionExtras",
)(function* (input: {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
}) {
  const store = yield* ThreadSessionExtrasStore;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const settle = Effect.gen(function* () {
    yield* threads.dispatch({
      type: "thread.session-extras.record",
      commandId: input.commandId,
      threadId: input.threadId,
      sessionExtrasSet: false,
    });
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: yield* ids.allocate.event({ threadId: input.threadId }),
          type: "turn-item.updated",
          threadId: input.threadId,
          runId: input.runId,
          occurredAt: now,
          payload: {
            id: ids.derive.runSignalTurnItem({
              runId: input.runId,
              signal: "session-extras-unreadable",
            }),
            threadId: input.threadId,
            runId: input.runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            // EventSink allocates the real position, after the run's existing items.
            ordinal: 0,
            status: "completed",
            title: "Session extras lost",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "system_notice",
            level: "warning",
            message:
              "This thread's session extras (extra MCP servers and appended system prompt) could not be read, so this turn runs without them. Set them again to restore them.",
          },
        },
      ],
    });
  });
  yield* store.removeUndecodable(input.threadId, settle);
});
