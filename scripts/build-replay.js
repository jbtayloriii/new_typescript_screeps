// Builds a self-contained replay page (replay.html) for a captured event folder (see
// capture-event.js). Room history is cleaned up by lib/history.js's replay() first, then stored as
// a full state every 100 ticks plus per-tick changes, so the page can seek quickly.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { get, myUserId, REPO_ROOT, exitWithUsage, roomCoords } from './lib/screeps-api.js';
import { bodyStr, replay } from './lib/history.js';

const USAGE = `node scripts/build-replay.js <event folder> [--from <tick>] [--to <tick>] [--out <file>]
  Reads manifest.json, history/<room>/, terrain/<room>.json and events.json from the folder and
  writes <folder>/replay.html. Open it in a browser; it needs no server.`;

const { values: opts, positionals: [dirArg] } = parseArgs({
  allowPositionals: true,
  options: { from: { type: 'string' }, to: { type: 'string' }, out: { type: 'string' } },
});
if (!dirArg || !fs.existsSync(path.join(dirArg, 'manifest.json'))) exitWithUsage(USAGE, dirArg && `No manifest.json in ${dirArg}`);
const dir = path.resolve(dirArg);
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
const from = opts.from ? Number(opts.from) : manifest.fromTick;
const to = opts.to ? Number(opts.to) : manifest.toTick;
const KEYFRAME = 100;

const ME = await myUserId();
const users = [ME];
const userIndex = id => {
  let i = users.indexOf(id);
  if (i < 0) i = users.push(id) - 1;
  return i;
};

const STORE_TYPES = new Set(['spawn', 'extension', 'tower', 'storage', 'container', 'link', 'terminal', 'lab']);
const STRUCTURES = new Set(['spawn', 'extension', 'tower', 'storage', 'container', 'link', 'terminal', 'lab', 'rampart',
  'constructedWall', 'road', 'extractor', 'observer', 'powerSpawn', 'nuker', 'factory', 'invaderCore']);
const total = store => Object.values(store || {}).reduce((s, v) => s + (typeof v === 'number' ? v : 0), 0);

/** The fields the page draws, compactly. */
function compact(o) {
  const c = { t: o.type, x: o.x, y: o.y };
  if (o.user) c.u = userIndex(o.user);
  if (o.hitsMax) { c.h = o.hits; c.hm = o.hitsMax; }
  switch (o.type) {
    case 'creep': {
      c.n = o.name;
      c.b = bodyStr(o.body);
      if (o.ageTime) c.age = o.ageTime;
      if (o.spawning) c.sp = 1;
      const e = total(o.store);
      if (e) c.e = e;
      if (o.storeCapacity) c.ec = o.storeCapacity;
      const acts = {};
      for (const [k, v] of Object.entries(o.actionLog || {})) {
        if (!v) continue;
        if (k === 'say') c.say = v.message;
        else acts[k] = v.x !== undefined ? [v.x, v.y] : 1;
      }
      if (Object.keys(acts).length) c.a = acts;
      break;
    }
    case 'tower': {
      const acts = {};
      for (const [k, v] of Object.entries(o.actionLog || {})) if (v && v.x !== undefined) acts[k] = [v.x, v.y];
      if (Object.keys(acts).length) c.a = acts;
      c.e = total(o.store);
      break;
    }
    case 'controller':
      c.l = o.level;
      if (o.safeMode) c.sm = o.safeMode;
      if (o.reservation) c.r = userIndex(o.reservation.user);
      break;
    case 'constructionSite':
      c.st = o.structureType;
      c.p = Math.round(100 * (o.progress || 0) / (o.progressTotal || 1));
      break;
    case 'source':
      c.e = o.energy;
      break;
    case 'energy':
      c.e = o.energy ?? o[o.resourceType] ?? 0;
      break;
    case 'tombstone':
      c.n = o.creepName;
      break;
    case 'ruin':
      c.st = o.structure?.type;
      break;
    case 'spawn':
      c.n = o.name;
      if (o.spawning) c.sp = o.spawning.name ?? 1;
      c.e = total(o.store);
      break;
    default:
      if (STORE_TYPES.has(o.type)) c.e = total(o.store);
  }
  return c;
}

/** Fields of `b` that differ from `a`; removed fields come back as null. */
function fieldDiff(a, b) {
  const d = {};
  for (const k of Object.keys(b)) if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) d[k] = b[k];
  for (const k of Object.keys(a)) if (!(k in b)) d[k] = null;
  return d;
}

const onEdge = o => o.x === 0 || o.x === 49 || o.y === 0 || o.y === 49;
// History first shows a creep that came from another room one step in from the edge.
const nearEdge = o => o.x <= 1 || o.x >= 48 || o.y <= 1 || o.y >= 48;
/** Creep entries already marked: `${room}|${name}` -> tick, so bouncing on an exit tile makes one marker. */
const lastEntered = new Map();
const BOUNCE_TICKS = 50;
/** "entered" markers are only for the event's own creeps (its tasks), when the capture knows them. */
const followed = manifest.tasks?.length ? name => manifest.tasks.some(t => name.startsWith(`${t}_`)) : () => true;
const short = name => name.replace(/^[WE]\d+[NS]\d+_/, '');

const rooms = {};
const markers = [];
for (const room of Object.keys(manifest.rooms)) {
  const historyDir = path.join(dir, 'history', room);
  if (!fs.existsSync(historyDir) || !fs.readdirSync(historyDir).length) continue;
  let terrain = null;
  try {
    terrain = JSON.parse(fs.readFileSync(path.join(dir, 'terrain', `${room}.json`), 'utf8')).terrain;
  } catch {}

  const keys = {}, frames = {}, covered = [];
  let compactState = {};
  let lastTick = null;
  for (const { tick, state, changes, fresh } of replay(historyDir, { from, to })) {
    if (lastTick === null || tick !== lastTick + 1) covered.push([tick, tick]);
    covered.at(-1)[1] = tick;
    lastTick = tick;

    if (fresh || tick % KEYFRAME === 0) {
      compactState = {};
      for (const [id, o] of Object.entries(state)) compactState[id] = compact(o);
      keys[tick] = compactState;
      compactState = { ...compactState };
    } else {
      const frame = {};
      for (const { id, after } of changes) {
        if (!after) {
          if (compactState[id]) frame[id] = null;
          delete compactState[id];
          continue;
        }
        const c = compact(after);
        const before = compactState[id];
        const d = before ? fieldDiff(before, c) : c;
        if (Object.keys(d).length) frame[id] = before ? d : c;
        compactState[id] = c;
      }
      if (Object.keys(frame).length) frames[tick] = frame;
    }

    // Key moments for the scrub bar.
    if (fresh) continue;
    for (const { before, after, diff } of changes) {
      const o = after || before;
      if (!o) continue;
      const who = o.user === ME ? 'our' : 'enemy';
      if (!after && before.type === 'creep') {
        if (onEdge(before)) continue;
        const oldAge = before.ageTime !== undefined && before.ageTime - tick <= 1;
        // History doesn't say why a creep is gone; "killed" only when it was taking damage.
        const hurt = before.hits < before.hitsMax || before.actionLog?.attacked;
        markers.push({ tick, room, kind: oldAge ? 'oldAge' : before.user === ME ? 'ourDeath' : 'enemyDeath',
          text: `${who} ${short(before.name)} ${oldAge ? 'died of old age' : hurt ? 'killed' : 'died'} at ${before.x},${before.y}` });
      } else if (!after && STRUCTURES.has(before.type) && before.type !== 'road' && before.type !== 'container') {
        markers.push({ tick, room, kind: 'destroyed', text: `${before.user ? `${who} ` : ''}${before.type} destroyed at ${before.x},${before.y}` });
      } else if (after && !before && o.type === 'creep' && o.user === ME && !o.spawning && nearEdge(o) && followed(o.name)) {
        const key = `${room}|${o.name}`, prev = lastEntered.get(key);
        lastEntered.set(key, tick);
        if (prev === undefined || tick - prev > BOUNCE_TICKS) {
          markers.push({ tick, room, kind: 'entered', text: `${short(o.name)} entered at ${o.x},${o.y}` });
        }
      } else if (after && before && o.type === 'controller' && diff) {
        if ('user' in diff) markers.push({ tick, room, kind: 'controller', text: `controller owner ${before.user ? 'lost' : 'gained'}` });
        if ('level' in diff) markers.push({ tick, room, kind: 'controller', text: `controller level ${before.level} → ${after.level}` });
        if ('safeMode' in diff && after.safeMode) markers.push({ tick, room, kind: 'safeMode', text: `safe mode until ${after.safeMode}` });
      }
    }
  }
  if (!covered.length) continue;
  rooms[room] = { coords: roomCoords(room), terrain, covered, keys, frames };
  console.log(`${room}: ${covered.map(([a, b]) => `${a}-${b}`).join(', ')}`);
}

// Journal events, if any.
try {
  for (const e of JSON.parse(fs.readFileSync(path.join(dir, 'events.json'), 'utf8'))) {
    if (e.tick >= from && e.tick <= to) markers.push({ tick: e.tick, room: e.room, kind: 'journal', text: `${e.kind}${e.note ? `: ${e.note}` : ''}` });
  }
} catch {}
markers.sort((a, b) => a.tick - b.tick);

// Owner names, best effort.
const names = [];
for (const id of users) {
  let name = id.slice(0, 6);
  if (id === '2') name = 'Invader';
  else if (id === '3') name = 'Source Keeper';
  else {
    try {
      name = (await get('user/find', { id })).user?.username ?? name;
    } catch {}
  }
  names.push(name);
}

const data = {
  title: `${manifest.kind} on ${manifest.target}`, shard: manifest.shard, target: manifest.target, base: manifest.base,
  from, to, keyframe: KEYFRAME, users: names, rooms, markers,
};
const json = JSON.stringify(data).replace(/</g, '\\u003c');
const template = fs.readFileSync(path.join(REPO_ROOT, 'scripts/replay/viewer.html'), 'utf8');
const html = template.replace('__REPLAY_DATA__', () => json);
const out = opts.out ?? path.join(dir, 'replay.html');
fs.writeFileSync(out, html);
console.log(`${markers.length} markers, ${(html.length / 1e6).toFixed(1)} MB -> ${out}`);
