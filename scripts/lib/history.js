// Replays downloaded room-history chunks tick by tick.
//
// Chunk format: { timestamp, room, base, ticks: { "<tick>": { "<objectId>": ... } } }.
// The first tick of a chunk has every object in full. Later ticks only hold the fields that
// changed, merged into the object; `null` means the object is gone. Objects can also vanish
// without a null: they are just missing from the next chunk's first tick.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { REPO_ROOT, ROOM_NAME, exitWithUsage } from './screeps-api.js';

export const HISTORY_ROOT = path.join(REPO_ROOT, 'data/recordings/history');

/** Ticks to look ahead for objects a chunk's first tick left out (seen re-sent at +1 and +4). */
const RESEND_LOOKAHEAD = 10;

export const BODYPART_COST = {
  move: 50, work: 100, carry: 50, attack: 80, ranged_attack: 150, heal: 250, claim: 600, tough: 10,
};

/** Default download folder for a room's history. */
export function historyDir(shard, room) {
  return path.join(HISTORY_ROOT, shard, room);
}

/** Accepts a folder of chunks, or a room name (uses the default folder for --shard). */
export function resolveHistoryDir(arg, shard = 'shard0') {
  if (fs.existsSync(arg)) return arg;
  if (ROOM_NAME.test(arg)) return historyDir(shard, arg);
  throw new Error(`${arg} is not a folder or a room name`);
}

/**
 * Shared arguments for the history-*.js scripts: <dir|room> [--shard] [--from] [--to], plus extras.
 * Returns { dir, from, to, opts }.
 */
export function historyArgs(script, extraOptions = {}, extraUsage = '') {
  const usage = `node scripts/${script} <dir|room> [--shard shard0] [--from <tick>] [--to <tick>]${extraUsage}
  <dir> is a folder of chunks; a room name means data/recordings/history/<shard>/<room>/.`;
  const { values: opts, positionals: [target] } = parseArgs({
    allowPositionals: true,
    options: {
      shard: { type: 'string', default: 'shard0' },
      from: { type: 'string' },
      to: { type: 'string' },
      ...extraOptions,
    },
  });
  if (!target) exitWithUsage(usage);
  let dir;
  try {
    dir = resolveHistoryDir(target, opts.shard);
  } catch (e) {
    exitWithUsage(usage, e.message);
  }
  if (!fs.existsSync(dir) || !chunkFiles(dir).length) exitWithUsage(usage, `No history chunks in ${dir}`);
  return {
    dir,
    from: opts.from ? Number(opts.from) : -Infinity,
    to: opts.to ? Number(opts.to) : Infinity,
    opts,
  };
}

/** Chunk files in a folder, sorted by tick: [{ file, tick }]. */
export function chunkFiles(dir) {
  return fs.readdirSync(dir)
    .map(f => ({ f, m: /_(\d+)\.json$/.exec(f) }))
    .filter(x => x.m)
    .map(x => ({ file: path.join(dir, x.f), tick: Number(x.m[1]) }))
    .sort((a, b) => a.tick - b.tick);
}

const isObj = x => x !== null && typeof x === 'object';

/** Merges a diff into a copy of `a`, so earlier copies of the object keep their old values. */
export function merge(a, diff) {
  const out = Array.isArray(a) ? [...a] : { ...a };
  for (const [k, v] of Object.entries(diff)) {
    out[k] = isObj(v) && !Array.isArray(v) && isObj(out[k]) ? merge(out[k], v) : v;
  }
  return out;
}

/** The top-level fields of `full` that differ from `before`. */
function diffFields(before, full) {
  const d = {};
  for (const [k, v] of Object.entries(full)) if (JSON.stringify(before[k]) !== JSON.stringify(v)) d[k] = v;
  return d;
}

/**
 * Yields one entry per tick in [from, to]:
 *   tick
 *   state    { id: object } after this tick (do not modify)
 *   changes  [{ id, before, after, diff }]: before is undefined for a new object, after is null
 *            for a removed one, diff holds only the changed fields (the whole object if new)
 *   prev(id) the object as it was before this tick (undefined if it is new)
 *   fresh    true on the first tick and after a gap, when "new" objects were not really new
 *   gapFrom  the last tick seen before a gap, or null
 */
export function* replay(dir, { from = -Infinity, to = Infinity } = {}) {
  const files = chunkFiles(dir).filter(c => c.tick + 100 > from && c.tick <= to);
  let state = {};
  let lastTick = null;
  for (const { file } of files) {
    const chunk = JSON.parse(fs.readFileSync(file, 'utf8'));
    const ticks = Object.keys(chunk.ticks).map(Number).sort((a, b) => a - b);
    for (const tick of ticks) {
      if (tick > to) return;
      const raw = chunk.ticks[tick] || {};
      const snapshot = tick === ticks[0];
      const next = { ...state };
      const changes = [];
      if (snapshot) {
        // Full snapshot: anything missing is gone (no null is sent for creeps that left or died
        // at a chunk boundary), anything present replaces what we had. Snapshots are sometimes
        // incomplete, with objects re-sent in full a few ticks later, so keep those.
        const resentSoon = new Set();
        for (const t of ticks.slice(1, 1 + RESEND_LOOKAHEAD)) {
          for (const [id, v] of Object.entries(chunk.ticks[t] || {})) if (v?.type) resentSoon.add(id);
        }
        for (const [id, before] of Object.entries(state)) {
          if (raw[id] === null || (!(id in raw) && !resentSoon.has(id))) {
            delete next[id];
            changes.push({ id, before, after: null, diff: null });
          }
        }
        for (const [id, full] of Object.entries(raw)) {
          if (full === null) continue;
          const before = state[id];
          next[id] = full;
          const diff = before ? diffFields(before, full) : full;
          if (!before || Object.keys(diff).length) changes.push({ id, before, after: full, diff });
        }
      } else {
        for (const [id, d] of Object.entries(raw)) {
          const before = state[id];
          if (d === null) {
            if (!before) continue;
            delete next[id];
            changes.push({ id, before, after: null, diff: null });
          } else if (before && d.type) {
            // A known object re-sent in full (diffs never include `type`).
            next[id] = d;
            const diff = diffFields(before, d);
            if (Object.keys(diff).length) changes.push({ id, before, after: d, diff });
          } else {
            next[id] = before ? merge(before, d) : d;
            changes.push({ id, before, after: next[id], diff: d });
          }
        }
      }
      const fresh = lastTick === null || tick !== lastTick + 1;
      const gapFrom = lastTick !== null && tick !== lastTick + 1 ? lastTick : null;
      const prevState = state;
      state = next;
      lastTick = tick;
      if (tick < from) continue;
      yield { tick, state, changes, prev: id => prevState[id], fresh, gapFrom };
    }
  }
}

/** Task name from one of our creep names, e.g. W23S31_haul_8_79224396_0 -> haul. */
export const task = name => (name || '').split('_')[1];

/** Body summary, e.g. "10attack 10move". */
export const bodyStr = body => Object.entries(countParts(body)).map(([k, v]) => `${v}${k}`).join(' ');

export function countParts(body) {
  const counts = {};
  for (const p of body || []) counts[p.type] = (counts[p.type] || 0) + 1;
  return counts;
}

/** Working (undamaged) parts of one type. */
export const activeParts = (o, type) => (o.body || []).filter(p => p.type === type && p.hits > 0).length;

/** Chebyshev distance between two objects. */
export const range = (a, b) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));

export const energy = o => o?.store?.energy ?? 0;
