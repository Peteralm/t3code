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
 * Keeps "a thread is never grouped under a thread of another project" true for every write.
 * It runs inside the write transaction, which commits one at a time, so it reads the rows it is
 * about to change. A row that names a group in another project is written ungrouped, and a row
 * that moves a thread to another project releases the threads grouped under it.
 */
export const makeThreadGroupInvariant = (
  projectionStore: Pick<
    ProjectionStoreV2Shape,
    "findThread" | "findThreadIdsGroupedUnder" | "getThreadLinkMetadata"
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

    for (const event of events) {
      if (!isThreadRowEvent(event)) {
        written.push(event);
        continue;
      }
      const { id: threadId, groupedUnderThreadId: groupId, projectId } = event.payload;
      const groupProjectId = groupId == null ? undefined : projectOf.get(groupId);
      written.push(
        groupProjectId !== undefined && groupProjectId !== projectId ? ungrouped(event) : event,
      );
      writtenIndex.set(threadId, written.length - 1);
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
        }
      }
      for (const childId of yield* projectionStore.findThreadIdsGroupedUnder(threadId)) {
        if (rewrittenInBatch.has(childId) || releasedIds.has(childId)) continue;
        const child = yield* projectionStore.findThread(childId);
        if (child === null || child.groupedUnderThreadId !== threadId) continue;
        if (child.projectId === projectId) continue;
        releasedIds.add(childId);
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
