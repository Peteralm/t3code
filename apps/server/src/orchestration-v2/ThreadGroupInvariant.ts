import type {
  EventId,
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import type { IdAllocatorV2Error } from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";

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

/** Why a thread cannot sit under the thread it names as its group. */
export type ThreadGroupProblem = "itself" | "missing" | "another-project" | "loop";

/** The reason a refused group change gives its caller. */
export const threadGroupProblemMessage = (
  problem: ThreadGroupProblem,
  threadId: ThreadId,
  groupedUnderThreadId: ThreadId,
): string => {
  switch (problem) {
    case "itself":
      return `Thread ${threadId} cannot be grouped under itself.`;
    case "missing":
      return `Thread ${groupedUnderThreadId} does not exist, so nothing can group under it.`;
    case "another-project":
      return `Thread ${groupedUnderThreadId} belongs to another project, so thread ${threadId} cannot be grouped under it.`;
    case "loop":
      return `Thread ${groupedUnderThreadId} already sits under thread ${threadId}, so grouping them would make a loop.`;
  }
};

/** A group that a user asked for by name; the write refuses the command instead of dropping it. */
export interface RequestedThreadGroup {
  readonly threadId: ThreadId;
  readonly groupedUnderThreadId: ThreadId;
}

export interface ThreadGroupWrite {
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  /** Why the requested group cannot be kept. When set, nothing of the write may be stored. */
  readonly refusal: string | null;
}

/**
 * Keeps groups well formed for every write, inside the one-at-a-time write transaction: a live
 * thread sits only under a live thread of its own project, and never in a loop (chains are fine).
 * An offending row is written ungrouped, and a thread that is deleted or changes project releases
 * the threads grouped under it.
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
  const write = Effect.fnUntraced(function* (
    events: ReadonlyArray<OrchestrationV2DomainEvent>,
    requested?: RequestedThreadGroup,
  ) {
    const rowEvents = events.filter(isThreadRowEvent);
    if (rowEvents.length === 0) return { events, refusal: null } satisfies ThreadGroupWrite;

    // The project of each live thread once the events so far are applied; a missing entry is a
    // thread that does not exist or is deleted.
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

    const problemOf = Effect.fnUntraced(function* (
      threadId: ThreadId,
      projectId: ProjectId,
      groupId: ThreadId,
    ) {
      if (groupId === threadId) return "itself" as const;
      const groupProjectId = projectOf.get(groupId);
      if (groupProjectId === undefined) return "missing" as const;
      if (groupProjectId !== projectId) return "another-project" as const;
      return (yield* chainReaches(groupId, threadId)) ? ("loop" as const) : null;
    });

    for (const event of events) {
      if (!isThreadRowEvent(event)) {
        written.push(event);
        continue;
      }
      const { id: threadId, groupedUnderThreadId: groupId, projectId } = event.payload;
      const live = event.payload.deletedAt === null;
      const problem = groupId == null ? null : yield* problemOf(threadId, projectId, groupId);
      if (
        problem !== null &&
        groupId != null &&
        requested?.threadId === threadId &&
        requested.groupedUnderThreadId === groupId
      ) {
        return {
          events: [],
          refusal: threadGroupProblemMessage(problem, threadId, groupId),
        } satisfies ThreadGroupWrite;
      }
      const row = problem === null ? event : ungrouped(event);
      written.push(row);
      writtenIndex.set(threadId, written.length - 1);
      groupOf.set(threadId, live ? (row.payload.groupedUnderThreadId ?? null) : null);

      const previousProjectId = projectOf.get(threadId);
      if (live) projectOf.set(threadId, projectId);
      else projectOf.delete(threadId);
      // Only a thread that was live before and is now deleted or elsewhere releases its children.
      if (previousProjectId === undefined || (live && previousProjectId === projectId)) continue;
      const childStays = (childProjectId: ProjectId) => live && childProjectId === projectId;

      for (const [childId, index] of writtenIndex) {
        const child = written[index] as ThreadRowEvent;
        if (
          childId !== threadId &&
          child.payload.groupedUnderThreadId === threadId &&
          !childStays(child.payload.projectId)
        ) {
          written[index] = ungrouped(child);
          groupOf.set(childId, null);
        }
      }
      for (const childId of yield* projectionStore.findThreadIdsGroupedUnder(threadId)) {
        if (rewrittenInBatch.has(childId) || releasedIds.has(childId)) continue;
        const child = yield* projectionStore.findThread(childId);
        if (child === null || child.groupedUnderThreadId !== threadId) continue;
        if (childStays(child.projectId)) continue;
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
    return {
      events: released.length === 0 ? written : [...written, ...released],
      refusal: null,
    } satisfies ThreadGroupWrite;
  });

  return { write };
};
