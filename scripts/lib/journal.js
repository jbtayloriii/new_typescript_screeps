// Reads the bot's event journal (see src/journal/ and docs/EVENT_JOURNAL.md): memory segment
// JOURNAL_SEGMENT, plus events still queued in Memory.journal.pending.
import zlib from 'node:zlib';
import { get, getMemory } from './screeps-api.js';

/** Must match JOURNAL_SEGMENT in src/journal/journal.ts. */
export const JOURNAL_SEGMENT = 90;

function decode(data) {
  if (typeof data !== 'string' || !data) return null;
  if (data.startsWith('gz:')) return zlib.gunzipSync(Buffer.from(data.slice(3), 'base64')).toString();
  return data;
}

/** All journal events for a shard, oldest first. */
export async function getJournal(shard) {
  const [segment, pending] = await Promise.all([
    get('user/memory-segment', { segment: JOURNAL_SEGMENT, shard }),
    getMemory('journal.pending', shard).catch(() => []),
  ]);
  let events = [];
  const text = decode(segment.data);
  if (text) {
    try {
      events = JSON.parse(text).events ?? [];
    } catch {
      console.error(`Journal segment ${JOURNAL_SEGMENT} on ${shard} isn't valid JSON; ignoring it.`);
    }
  }
  return [...events, ...(Array.isArray(pending) ? pending : [])].sort((a, b) => a.tick - b.tick);
}

/** One line per event. */
export function formatEvent(e, now) {
  const ago = now !== undefined ? ` (${now - e.tick} ago)` : '';
  const parts = [`${e.tick}${ago}`, e.kind.padEnd(17), e.room.padEnd(7)];
  if (e.directive) parts.push(e.directive);
  if (e.base) parts.push(`from ${e.base}`);
  if (e.task) parts.push(`task ${e.task}`);
  if (e.note) parts.push(`- ${e.note}`);
  return parts.join(' ');
}
