import {
  type EventId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import type { IdAllocatorV2Error } from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

type ThreadRowEvent = Extract<
  OrchestrationV2DomainEvent,
  { readonly payload: OrchestrationV2AppThread }
>;

// Every event whose payload is a whole thread row replaces that row when it is projected.
const isThreadRowEvent = (event: OrchestrationV2DomainEvent): event is ThreadRowEvent =>
  event.type.startsWith("thread.") &&
  typeof event.payload === "object" &&
  event.payload !== null &&
  "lineage" in event.payload;

const ungrouped = (event: ThreadRowEvent): ThreadRowEvent => ({
  ...event,
  payload: { ...event.payload, groupedUnderThreadId: null },
});

/** A command asked for a group the write could not keep. */
export class ThreadGroupRefusedError extends Schema.TaggedError<ThreadGroupRefusedError>()(
  "ThreadGroupRefusedError",
  {
    threadId: ThreadId,
    groupedUnderThreadId: ThreadId,
    reason: Schema.Literals(["another-project", "loop"]),
  },
) {
  override get message(): string {
    return this.reason === "loop"
      ? `Thread ${this.groupedUnderThreadId} already sits under thread ${this.threadId}, so grouping them would make a loop.`
      : `Thread ${this.groupedUnderThreadId} belongs to another project, so thread ${this.threadId} cannot be grouped under it.`;
  }
}

/**
 * Keeps groups well formed for every write, inside the one-at-a-time write transaction: no group
 * across projects, no loop (chains are fine). An offending row is written ungrouped, and a thread
 * that changes project releases the threads grouped under it.
 */
export const makeThreadGroupInvariant = (
  projectionStore: Pick<
    ProjectionStoreV2Shape,
    | "findGroupedUnderThreadId"
    | "findThread"
    | "findThreadIdsGroupedUnder"
    | "getThreadLinkMetadata"
  >,
  allocateEventId: (threadId: ThreadId) => Effect.Effect<EventId, IdAllocatorV2Error>,
) => {
  // `refuseGroupOf` is the thread whose group the command asked for: if that group is dropped,
  // the write fails instead, so the caller learns it. Other rows are fixed quietly.
  const enforce = Effect.fnUntraced(function* (
    events: ReadonlyArray<OrchestrationV2DomainEvent>,
    options: { readonly refuseGroupOf?: ThreadId } = {},
  ) {
    const rowEvents = events.filter(isThreadRowEvent);
    if (rowEvents.length === 0) return events;

    const projectOf = new Map<ThreadId, ProjectId>();
    const stored = yield* projectionStore.getThreadLinkMetadata([
      ...new Set(
        rowEvents.flatMap(({ payload }) =>
          payload.groupedUnderThreadId == null
            ? [payload.id]
            : [payload.id, payload.groupedUnderThreadId],
        ),
      ),
    ]);
    for (const [threadId, { projectId }] of Object.entries(stored)) {
      if (projectId !== null) projectOf.set(threadId as ThreadId, projectId);
    }

    const rewrittenInBatch = new Set(rowEvents.map(({ payload }) => payload.id));
    const written: Array<OrchestrationV2DomainEvent> = [];
    const released: Array<OrchestrationV2DomainEvent> = [];
    const releasedIds = new Set<ThreadId>();
    const writtenIndex = new Map<ThreadId, number>();
    // The group each thread has once the events so far are applied; the store knows the rest.
    const groupOf = new Map<ThreadId, ThreadId | null>();

    // Does the chain of groups above `from` pass through `wanted`?
    const chainReaches = Effect.fnUntraced(function* (from: ThreadId, wanted: ThreadId) {
      const seen = new Set<ThreadId>();
      let current: ThreadId | null = from;
      while (current !== null && !seen.has(current)) {
        if (current === wanted) return true;
        seen.add(current);
        current = groupOf.has(current)
          ? (groupOf.get(current) ?? null)
          : yield* projectionStore.findGroupedUnderThreadId(current);
      }
      return false;
    });

    for (const event of events) {
      if (!isThreadRowEvent(event)) {
        written.push(event);
        continue;
      }
      const { id: threadId, groupedUnderThreadId: groupId, projectId } = event.payload;
      const groupProjectId = groupId == null ? undefined : projectOf.get(groupId);
      const reason =
        groupId == null
          ? null
          : groupProjectId !== undefined && groupProjectId !== projectId
            ? ("another-project" as const)
            : (yield* chainReaches(groupId, threadId))
              ? ("loop" as const)
              : null;
      if (reason !== null && groupId != null && threadId === options.refuseGroupOf) {
        const previous = groupOf.has(threadId)
          ? groupOf.get(threadId)
          : yield* projectionStore.findGroupedUnderThreadId(threadId);
        if (previous !== groupId) {
          return yield* new ThreadGroupRefusedError({
            threadId,
            groupedUnderThreadId: groupId,
            reason,
          });
        }
      }
      const row = reason === null ? event : ungrouped(event);
      written.push(row);
      writtenIndex.set(threadId, written.length - 1);
      groupOf.set(threadId, row.payload.groupedUnderThreadId ?? null);
      const previousProjectId = projectOf.get(threadId);
      projectOf.set(threadId, projectId);
      if (previousProjectId === undefined || previousProjectId === projectId) continue;

      for (const [childId, index] of writtenIndex) {
        const child = written[index] as ThreadRowEvent;
        if (
          childId !== threadId &&
          child.payload.groupedUnderThreadId === threadId &&
          child.payload.projectId !== projectId
        ) {
          written[index] = ungrouped(child);
          groupOf.set(childId, null);
        }
      }
      for (const childId of yield* projectionStore.findThreadIdsGroupedUnder(threadId)) {
        if (rewrittenInBatch.has(childId) || releasedIds.has(childId)) continue;
        const child = yield* projectionStore.findThread(childId);
        if (child === null || child.groupedUnderThreadId !== threadId) continue;
        if (child.projectId === projectId) continue;
        releasedIds.add(childId);
        groupOf.set(childId, null);
        released.push({
          id: yield* allocateEventId(childId),
          type: "thread.metadata-updated",
          threadId: childId,
          providerInstanceId: child.providerInstanceId,
          occurredAt: event.occurredAt,
          payload: { ...child, groupedUnderThreadId: null },
        });
      }
    }
    return released.length === 0 ? written : [...written, ...released];
  });

  return { enforce };
};
