import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ReaderRun } from "./herdr.ts";

export const STATE_ENTRY = "pi-taskwatch.state";
export const NUDGE_ENTRY = "pi-taskwatch.continue";
export const PEER_WAKE = "pi-taskwatch.peer-settled";

export type PeerWait = { anchor: string; todos: number[]; readers: ReaderRun[] };
export type Watch = { mode: "off" | "done" } |
  { mode: "watching" | "paused" | "interrupted"; after: string | null; wait?: PeerWait };

export function restore(entries: readonly SessionEntry[], sessionId: string): Watch {
  // User controls belong to the exact session, not a rewindable conversation branch.
  for (const entry of entries.toReversed()) {
    if (entry.type !== "custom" || entry.customType !== STATE_ENTRY) continue;
    const record = entry.data as { sessionId: string; version?: number; watch: Watch } | undefined;
    if (record?.sessionId === sessionId) return record.version === 2 ? record.watch : { mode: "off" };
  }
  return { mode: "off" };
}

export function readerAlreadyReported(branch: readonly SessionEntry[], sessionId: string, reader: ReaderRun): boolean {
  return branch.some(entry => {
    if (entry.type !== "custom_message" || entry.customType !== PEER_WAKE) return false;
    const notice = entry.details as { sessionId: string; changes: ReaderRun[] } | undefined;
    return notice?.sessionId === sessionId && notice.changes.some(change => change.paneId === reader.paneId &&
      change.session === reader.session && change.workingSeq === reader.workingSeq);
  });
}
