import { crc32 } from "zlib";

// Envelope for every event on the backbone (documented in ARCHITECTURE.md).
export interface EventEnvelope<P = Record<string, unknown>> {
  event_id: string;
  type: string;
  version: number; // schema version of this event type
  occurred_at: string; // ISO time the producing transaction wrote it
  correlation_id: string;
  key: string; // ordering key, e.g. "store_id:product_id"
  payload: P;
}

export const PARTITIONS = 4;

// Same key -> same partition -> same stream, so one key's events stay in order.
export function partitionOf(key: string, partitions = PARTITIONS): number {
  return crc32(key) % partitions;
}

export function streamName(producer: string, partition: number): string {
  return `${producer}.events.${partition}`;
}
