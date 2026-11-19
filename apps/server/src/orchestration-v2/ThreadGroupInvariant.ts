import {
  EventId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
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
) => {
  const enforce = Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2DomainEvent>) {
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
      const otherProject = groupProjectId !== undefined && groupProjectId !== projectId;
      const row =
        otherProject || (groupId != null && (yield* chainReaches(groupId, threadId)))
          ? ungrouped(event)
          : event;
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
        const uuid = yield* randomUuidV4;
        released.push({
          id: EventId.make(`event:thread:${encodeURIComponent(childId)}:${uuid}`),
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
