import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
  Layer.provideMerge(Sqlite.layerMemory),
);

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source: OrchestrationV2AppThread = {
      id: sourceId,
      projectId: ProjectId.make("project"),
      title: "Source",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

const providerInstanceId = ProviderInstanceId.make("codex");

const makeThread = (
  id: string,
  projectId: string,
  now: DateTime.Utc,
  groupedUnderThreadId?: string,
): OrchestrationV2AppThread => {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    projectId: ProjectId.make(projectId),
    title: id,
    createdBy: "user",
    creationSource: "web",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    ...(groupedUnderThreadId === undefined
      ? {}
      : { groupedUnderThreadId: ThreadId.make(groupedUnderThreadId) }),
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
  };
};

const threadEvent = (
  type: "thread.created" | "thread.metadata-updated",
  thread: OrchestrationV2AppThread,
  now: DateTime.Utc,
) => ({
  id: EventId.make(
    `${type}:${thread.id}:${thread.projectId}:${thread.groupedUnderThreadId ?? "-"}`,
  ),
  type,
  threadId: thread.id,
  occurredAt: now,
  payload: thread,
});

it.effect("writes a thread without a group when its group sits in another project", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [threadEvent("thread.created", makeThread("group", "project-a", now), now)],
    });
    yield* sink.write({
      events: [
        threadEvent("thread.created", makeThread("elsewhere", "project-b", now, "group"), now),
        threadEvent("thread.created", makeThread("beside", "project-a", now, "group"), now),
      ],
    });
    assert.isNull(
      (yield* projections.getThread(ThreadId.make("elsewhere"))).groupedUnderThreadId ?? null,
    );
    assert.equal(
      (yield* projections.getThread(ThreadId.make("beside"))).groupedUnderThreadId,
      ThreadId.make("group"),
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("releases the threads grouped under a thread that moves to another project", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const later = DateTime.add(now, { minutes: 5 });
    const group = makeThread("group", "project-a", now);
    yield* sink.write({
      events: [
        threadEvent("thread.created", group, now),
        threadEvent("thread.created", makeThread("first", "project-a", now, "group"), now),
        threadEvent("thread.created", makeThread("second", "project-a", now, "group"), now),
        threadEvent("thread.created", makeThread("other", "project-a", now), now),
      ],
    });

    const unrelated = yield* sink.write({
      events: [threadEvent("thread.metadata-updated", { ...group, title: "Renamed" }, later)],
    });
    assert.equal(unrelated.length, 1);

    const moved = yield* sink.write({
      events: [
        threadEvent(
          "thread.metadata-updated",
          { ...group, projectId: ProjectId.make("project-b") },
          later,
        ),
      ],
    });
    assert.deepEqual(
      moved.map((stored) => stored.event.threadId),
      [ThreadId.make("group"), ThreadId.make("first"), ThreadId.make("second")],
    );
    for (const id of ["first", "second"]) {
      const released = yield* projections.getThread(ThreadId.make(id));
      assert.isNull(released.groupedUnderThreadId ?? null);
      assert.equal(released.projectId, ProjectId.make("project-a"));
      assert.isTrue(DateTime.Equivalence(released.updatedAt, now));
    }
    assert.equal((yield* projections.getThread(ThreadId.make("group"))).projectId, "project-b");
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps the threads that move into the same project as their group", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const group = makeThread("group", "project-a", now);
    const child = makeThread("child", "project-a", now, "group");
    yield* sink.write({
      events: [
        threadEvent("thread.created", group, now),
        threadEvent("thread.created", child, now),
      ],
    });
    const written = yield* sink.write({
      events: [
        threadEvent(
          "thread.metadata-updated",
          { ...group, projectId: ProjectId.make("project-b") },
          now,
        ),
        threadEvent(
          "thread.metadata-updated",
          { ...child, projectId: ProjectId.make("project-b") },
          now,
        ),
      ],
    });
    assert.equal(written.length, 2);
    const moved = yield* projections.getThread(ThreadId.make("child"));
    assert.equal(moved.groupedUnderThreadId, ThreadId.make("group"));
    assert.equal(moved.projectId, ProjectId.make("project-b"));
  }).pipe(Effect.provide(layer)),
);

it.effect("releases a thread grouped and moved in the same write, once", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const group = makeThread("group", "project-a", now);
    yield* sink.write({
      events: [
        threadEvent("thread.created", group, now),
        threadEvent("thread.created", makeThread("stored", "project-a", now, "group"), now),
      ],
    });
    const written = yield* sink.write({
      events: [
        threadEvent("thread.created", makeThread("fresh", "project-a", now, "group"), now),
        threadEvent(
          "thread.metadata-updated",
          { ...group, projectId: ProjectId.make("project-b") },
          now,
        ),
        threadEvent(
          "thread.metadata-updated",
          { ...group, projectId: ProjectId.make("project-c") },
          now,
        ),
      ],
    });
    assert.equal(written.length, 4);
    for (const id of ["fresh", "stored"]) {
      assert.isNull((yield* projections.getThread(ThreadId.make(id))).groupedUnderThreadId ?? null);
    }
  }).pipe(Effect.provide(layer)),
);

it.effect("writes a thread ungrouped when its group would close a loop, and keeps chains", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const groupOf = (id: string) =>
      projections
        .getThread(ThreadId.make(id))
        .pipe(Effect.map((thread) => thread.groupedUnderThreadId ?? null));
    const a = makeThread("a", "project-a", now);
    yield* sink.write({
      events: [
        threadEvent("thread.created", a, now),
        threadEvent("thread.created", makeThread("b", "project-a", now, "a"), now),
        threadEvent("thread.created", makeThread("c", "project-a", now, "b"), now),
      ],
    });
    assert.equal(yield* groupOf("c"), ThreadId.make("b"));

    for (const target of ["a", "b", "c"]) {
      yield* sink.write({
        events: [
          threadEvent(
            "thread.metadata-updated",
            { ...a, groupedUnderThreadId: ThreadId.make(target) },
            now,
          ),
        ],
      });
      assert.isNull(yield* groupOf("a"));
    }
  }).pipe(Effect.provide(layer)),
);

it.effect("writes the second of two threads grouped under each other in one write ungrouped", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        threadEvent("thread.created", makeThread("a", "project-a", now), now),
        threadEvent("thread.created", makeThread("b", "project-a", now), now),
      ],
    });
    yield* sink.write({
      events: [
        threadEvent("thread.metadata-updated", makeThread("a", "project-a", now, "b"), now),
        threadEvent("thread.metadata-updated", makeThread("b", "project-a", now, "a"), now),
      ],
    });
    assert.equal(
      (yield* projections.getThread(ThreadId.make("a"))).groupedUnderThreadId,
      ThreadId.make("b"),
    );
    assert.isNull((yield* projections.getThread(ThreadId.make("b"))).groupedUnderThreadId ?? null);
  }).pipe(Effect.provide(layer)),
);

const regroupCommand = (
  thread: OrchestrationV2AppThread,
  now: DateTime.Utc,
  options: { readonly commandId?: string; readonly requested?: boolean } = {},
) => ({
  commandId: CommandId.make(options.commandId ?? "regroup"),
  commandType: "thread.metadata.update",
  threadId: thread.id,
  acceptedAt: now,
  effects: [],
  events: [threadEvent("thread.metadata-updated", thread, now)],
  ...(options.requested === true && thread.groupedUnderThreadId != null
    ? {
        requestedGroup: {
          threadId: thread.id,
          groupedUnderThreadId: thread.groupedUnderThreadId,
        },
      }
    : {}),
});

it.effect(
  "rejects a requested group the write cannot keep with a receipt that gives the reason",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const a = makeThread("a", "project-a", now);
      const target = makeThread("target", "project-b", now);
      yield* sink.write({
        events: [threadEvent("thread.created", a, now), threadEvent("thread.created", target, now)],
      });
      const asked = { ...a, groupedUnderThreadId: target.id };

      const refused = yield* sink.commitCommand(regroupCommand(asked, now, { requested: true }));
      assert.isFalse(refused.committed);
      assert.isFalse(refused.replayed);
      assert.equal(refused.receipt.status, "rejected");
      assert.equal(
        refused.receipt.error,
        "Thread target belongs to another project, so thread a cannot be grouped under it.",
      );
      assert.deepEqual(refused.storedEvents, []);
      assert.isNull((yield* projections.getThread(a.id)).groupedUnderThreadId ?? null);

      // A retry of the same command finds the rejection instead of trying again.
      const replayed = yield* sink.commitCommand(regroupCommand(asked, now, { requested: true }));
      assert.isTrue(replayed.replayed);
      assert.deepEqual(replayed.receipt, refused.receipt);

      // The same row without a requested group (a fork or a launch inherits it) is fixed quietly.
      const inherited = yield* sink.commitCommand(
        regroupCommand(asked, now, { commandId: "inherit" }),
      );
      assert.isTrue(inherited.committed);
      assert.equal(inherited.receipt.status, "accepted");
      assert.isNull((yield* projections.getThread(a.id)).groupedUnderThreadId ?? null);
    }).pipe(Effect.provide(layer)),
);

it.effect("does not reject an update that leaves an old bad group as it was", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const a = makeThread("a", "project-a", now);
    yield* sink.write({
      events: [
        threadEvent("thread.created", a, now),
        threadEvent("thread.created", makeThread("target", "project-b", now), now),
      ],
    });
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.groupedUnderThreadId', 'target')
      WHERE thread_id = 'a'
    `;
    const stale = yield* projections.getThread(a.id);
    assert.equal(stale.groupedUnderThreadId, ThreadId.make("target"));
    const renamed = yield* sink.commitCommand(regroupCommand({ ...stale, title: "Renamed" }, now));
    assert.isTrue(renamed.committed);
    const after = yield* projections.getThread(a.id);
    assert.equal(after.title, "Renamed");
    assert.isNull(after.groupedUnderThreadId ?? null);
  }).pipe(Effect.provide(layer)),
);

it.effect("releases the threads grouped under a thread when it is deleted", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const later = DateTime.add(now, { minutes: 5 });
    const group = makeThread("group", "project-a", now);
    yield* sink.write({
      events: [
        threadEvent("thread.created", group, now),
        threadEvent("thread.created", makeThread("first", "project-a", now, "group"), now),
        threadEvent("thread.created", makeThread("second", "project-a", now, "first"), now),
      ],
    });

    const deleted = yield* sink.write({
      events: [
        {
          id: EventId.make("group-deleted"),
          type: "thread.deleted",
          threadId: group.id,
          occurredAt: later,
          payload: { ...group, deletedAt: later, updatedAt: later },
        },
      ],
    });
    assert.deepEqual(
      deleted.map((stored) => stored.event.threadId),
      [ThreadId.make("group"), ThreadId.make("first")],
    );
    const first = yield* projections.getThread(ThreadId.make("first"));
    assert.isNull(first.groupedUnderThreadId ?? null);
    assert.isTrue(DateTime.Equivalence(first.updatedAt, now));
    // A chain below the released thread stays as it was.
    assert.equal(
      (yield* projections.getThread(ThreadId.make("second"))).groupedUnderThreadId,
      ThreadId.make("first"),
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("writes a thread ungrouped when its group is missing or deleted", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const gone = makeThread("gone", "project-a", now);
    yield* sink.write({
      events: [
        threadEvent("thread.created", gone, now),
        {
          id: EventId.make("gone-deleted"),
          type: "thread.deleted",
          threadId: gone.id,
          occurredAt: now,
          payload: { ...gone, deletedAt: now },
        },
      ],
    });
    yield* sink.write({
      events: [
        threadEvent("thread.created", makeThread("under-gone", "project-a", now, "gone"), now),
        threadEvent("thread.created", makeThread("orphan", "project-a", now, "never-existed"), now),
        threadEvent("thread.created", makeThread("itself", "project-a", now, "itself"), now),
      ],
    });
    for (const id of ["under-gone", "orphan", "itself"]) {
      assert.isNull((yield* projections.getThread(ThreadId.make(id))).groupedUnderThreadId ?? null);
    }

    const refused = yield* sink.commitCommand(
      regroupCommand(makeThread("orphan", "project-a", now, "gone"), now, { requested: true }),
    );
    assert.equal(refused.receipt.status, "rejected");
    assert.equal(
      refused.receipt.error,
      "Thread gone does not exist, so nothing can group under it.",
    );
  }).pipe(Effect.provide(layer)),
);
