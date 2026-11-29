// Downloads room-history chunks into a folder, skipping ones already there.
import fs from 'node:fs';
import path from 'node:path';
import { historyUrl } from './screeps-api.js';

/** Ticks per history chunk on the official server. */
export const CHUNK = 100;

/** The chunk ticks covering [from, to]. */
export function chunkTicks(from, to) {
  const ticks = [];
  for (let t = Math.floor(from / CHUNK) * CHUNK; t <= to; t += CHUNK) ticks.push(t);
  return ticks;
}

/**
 * Downloads the chunks covering [from, to] for one room into `out` as <room>_<tick>.json.
 * A 404 is a chunk the server doesn't have (aged out, or nothing happened in the room): it's
 * listed in `missing`, not `failed`. Returns { total, saved, skipped, missing, failed }.
 */
export async function downloadChunks({ shard, room, from, to, out, concurrency = 2 }) {
  fs.mkdirSync(out, { recursive: true });
  const queue = chunkTicks(from, to);
  const total = queue.length;
  const missing = [], failed = [];
  let saved = 0, skipped = 0;

  async function fetchChunk(tick) {
    const file = path.join(out, `${room}_${tick}.json`);
    if (fs.existsSync(file)) return skipped++;
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        const res = await fetch(historyUrl(shard, room, tick));
        if (res.status === 404) return missing.push(tick);
        if (res.ok) {
          fs.writeFileSync(file, await res.text());
          return saved++;
        }
      } catch {
        // Network error: retry like a failed response.
      }
      await new Promise(r => setTimeout(r, 3000));
    }
    failed.push(tick);
  }

  await Promise.all(Array.from({ length: Number(concurrency) }, async () => {
    while (queue.length) await fetchChunk(queue.shift());
  }));
  const byTick = (a, b) => a - b;
  return { total, saved, skipped, missing: missing.sort(byTick), failed: failed.sort(byTick) };
}
