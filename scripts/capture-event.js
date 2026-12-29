// Saves one major event (an attack, defense or claim) as a self-contained folder: room history for
// the target room and every room the creeps passed through, terrain, the directive, its journal
// events and text reports. See docs/EVENT_JOURNAL.md.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { get, getMemory, getTime, myUserId, REPO_ROOT, ROOM_NAME, exitWithUsage, roomCoords, roomName } from './lib/screeps-api.js';
import { chunkFiles, historyDir, replay } from './lib/history.js';
import { CHUNK, chunkTicks, downloadChunks } from './lib/download.js';
import { getJournal } from './lib/journal.js';

const USAGE = `node scripts/capture-event.js <directiveId> [--shard shard0]
       node scripts/capture-event.js --room <room> --from <tick> --to <tick> [--base <room>]
           [--kind attack] [--task <taskName>[,<taskName>]] [--id <label>] [--shard shard0]
  Options: --margin 200 (ticks before the start and after the end), --max-rooms 8,
           --no-trace (only the target and base rooms), --no-reports, --no-replay, --concurrency 2,
           --out <dir>
  A directive is looked up in Memory, else in the journal (finished directives are deleted from
  Memory after 5000 ticks). Saves to data/recordings/events/<shard>/<date>_<room>_<kind>[_<id>]/.`;

const { values: opts, positionals: [directiveId] } = parseArgs({
  allowPositionals: true,
  options: {
    shard: { type: 'string', default: 'shard0' },
    room: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    base: { type: 'string' },
    kind: { type: 'string' },
    task: { type: 'string' },
    margin: { type: 'string', default: '200' },
    'max-rooms': { type: 'string', default: '8' },
    'no-trace': { type: 'boolean', default: false },
    'no-reports': { type: 'boolean', default: false },
    'no-replay': { type: 'boolean', default: false },
    id: { type: 'string' },
    concurrency: { type: 'string', default: '2' },
    out: { type: 'string' },
  },
});
const shard = opts.shard;
const margin = Number(opts.margin);
const now = await getTime(shard);

// 1. What, where and when.
let target, base, kind, from, to, directive = null, events = [], tasks = [];
if (directiveId) {
  const [directives, journal] = await Promise.all([
    getMemory('directives', shard),
    getJournal(shard).catch(e => (console.error(`Couldn't read the journal: ${e.message}`), [])),
  ]);
  directive = directives?.[directiveId] ?? null;
  events = journal.filter(e => e.directive === directiveId);
  const created = events.find(e => e.kind === 'directiveCreated');
  const ended = events.findLast(e => e.kind === 'directiveEnded');
  if (!directive && !created) exitWithUsage(USAGE, `No directive ${directiveId} in Memory or the journal on ${shard}.`);
  target = directive?.targetRoom ?? created.room;
  base = directive?.baseRoomName ?? events.find(e => e.base)?.base;
  kind = directive?.type ?? created.note.split(' ')[0];
  from = (directive?.createdAt ?? created.tick) - margin;
  to = (directive?.endedAt ?? ended?.tick ?? now) + margin;
  tasks = [...new Set(events.map(e => e.task).filter(Boolean))];
  if (base) {
    const baseTasks = await getMemory(`tasks.${base}`, shard).catch(() => []);
    for (const t of baseTasks ?? []) if (t.directiveId === directiveId && !tasks.includes(t.name)) tasks.push(t.name);
  }
} else if (opts.room && opts.from && opts.to) {
  if (!ROOM_NAME.test(opts.room)) exitWithUsage(USAGE, `${opts.room} is not a room name`);
  target = opts.room;
  base = opts.base;
  kind = opts.kind ?? 'event';
  from = Number(opts.from) - margin;
  to = Number(opts.to) + margin;
  tasks = opts.task ? opts.task.split(',') : [];
} else {
  exitWithUsage(USAGE);
}
to = Math.min(to, now);

// The creeps to follow: the directive's tasks, else the base's squad or claim creeps.
const taskType = { attack: 'squad', defend: 'squad', escort: 'squad', claim: 'claim', powerHarvest: 'powerHarvest' }[kind];
const follows = tasks.length ? name => tasks.some(t => name.startsWith(`${t}_`))
  : base && taskType ? name => name.startsWith(`${base}_${taskType}_`)
    : taskType ? name => name.split('_')[1] === taskType
      : () => true;
console.log(`${kind} on ${target} (${shard})${base ? ` from ${base}` : ''}: ticks ${from}-${to}, now ${now}`);
if (!opts['no-trace']) console.log(`following ${tasks.length ? `tasks ${tasks.join(', ')}` : taskType ? `${base ?? 'any'} ${taskType} creeps` : 'all our creeps'}`);

// 2. History: the target and base rooms, the planned route, then every room our creeps left to.
const ME = await myUserId();
const onEdge = o => o.x === 0 || o.x === 49 || o.y === 0 || o.y === 49;
// History first shows a creep that came from another room one step in from the edge.
const nearEdge = o => o.x <= 1 || o.x >= 48 || o.y <= 1 || o.y >= 48;
function neighbour(room, o) {
  const c = roomCoords(room);
  if (o.x <= 1) c.x--; else if (o.x >= 48) c.x++;
  else if (o.y <= 1) c.y--; else if (o.y >= 48) c.y++;
  return roomName(c);
}
/** Rooms our followed creeps went to (left by an edge) or came from (appeared next to one). */
function linkedRooms(room, dir) {
  const linked = new Set();
  for (const { tick, changes, fresh } of replay(dir, { from, to })) {
    for (const { before, after } of changes) {
      if (!after && before?.type === 'creep' && before.user === ME && follows(before.name) && onEdge(before)
        && !(before.ageTime !== undefined && before.ageTime - tick <= 1)) {
        linked.add(neighbour(room, before));
      } else if (!before && !fresh && after?.type === 'creep' && after.user === ME && follows(after.name) && !after.spawning && nearEdge(after)) {
        linked.add(neighbour(room, after));
      }
    }
  }
  return linked;
}

const maxRooms = Number(opts['max-rooms']);
const queue = [...new Set([target, base, ...(directive?.route ?? [])].filter(Boolean))];
const rooms = {};
while (queue.length && Object.keys(rooms).length < maxRooms) {
  const room = queue.shift();
  if (rooms[room]) continue;
  const cache = historyDir(shard, room);
  const r = await downloadChunks({ shard, room, from, to, out: cache, concurrency: opts.concurrency });
  rooms[room] = { chunks: r.total - r.missing.length - r.failed.length, missing: r.missing, failed: r.failed };
  console.log(`  ${room}: ${rooms[room].chunks} chunks (${r.saved} new), ${r.missing.length} missing, ${r.failed.length} failed`);
  if (!opts['no-trace'] && rooms[room].chunks > 0) {
    for (const next of linkedRooms(room, cache)) if (!rooms[next] && !queue.includes(next)) queue.push(next);
  }
}
if (queue.length) console.log(`  not followed (--max-rooms ${maxRooms}): ${queue.join(', ')}`);

// 3. The event folder.
const firstChunk = chunkFiles(historyDir(shard, target)).find(c => c.tick >= Math.floor(from / CHUNK) * CHUNK);
let date = new Date().toISOString().slice(0, 10);
if (firstChunk) {
  try {
    date = new Date(JSON.parse(fs.readFileSync(firstChunk.file, 'utf8')).timestamp).toISOString().slice(0, 10);
  } catch {}
}
// Folder name suffix: the directive, or --id for captures by room (e.g. record-history.js's t<tick>).
const label = directiveId ?? opts.id;
const out = opts.out ?? path.join(REPO_ROOT, 'data/recordings/events', shard, `${date}_${target}_${kind}${label ? `_${label}` : ''}`);
fs.mkdirSync(out, { recursive: true });

const wanted = new Set(chunkTicks(from, to));
for (const room of Object.keys(rooms)) {
  const dest = path.join(out, 'history', room);
  fs.mkdirSync(dest, { recursive: true });
  for (const { file, tick } of chunkFiles(historyDir(shard, room))) {
    if (!wanted.has(tick)) continue;
    const link = path.join(dest, path.basename(file));
    if (fs.existsSync(link)) continue;
    try {
      fs.linkSync(file, link);
    } catch {
      fs.copyFileSync(file, link);
    }
  }
  const terrainFile = path.join(out, 'terrain', `${room}.json`);
  if (!fs.existsSync(terrainFile)) {
    try {
      const terrain = await get('game/room-terrain', { room, shard, encoded: 1 });
      fs.mkdirSync(path.dirname(terrainFile), { recursive: true });
      fs.writeFileSync(terrainFile, JSON.stringify(terrain.terrain?.[0] ?? terrain));
    } catch (e) {
      console.error(`  terrain for ${room}: ${e.message}`);
    }
  }
}
if (directive) fs.writeFileSync(path.join(out, 'directive.json'), JSON.stringify(directive, null, 1));
fs.writeFileSync(path.join(out, 'events.json'), JSON.stringify(events, null, 1));

// 4. Reports on the target room.
const reports = [];
const targetHistory = path.join(out, 'history', target);
if (!opts['no-reports'] && rooms[target]?.chunks > 0) {
  fs.mkdirSync(path.join(out, 'reports'), { recursive: true });
  const scripts = ['history-timeline.js', ...(['attack', 'defend', 'escort'].includes(kind) ? ['history-attack.js'] : [])];
  for (const script of scripts) {
    const name = script.replace(/^history-|\.js$/g, '') + '.txt';
    try {
      const text = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', script), targetHistory, '--from', String(from), '--to', String(to)],
        { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
      fs.writeFileSync(path.join(out, 'reports', name), text);
      reports.push(name);
    } catch (e) {
      console.error(`  ${script} failed: ${e.message.split('\n')[0]}`);
    }
  }
}

const manifest = {
  kind, target, base: base ?? null, shard, directive: directiveId ?? null, tasks,
  fromTick: from, toTick: to, capturedAt: new Date().toISOString(), capturedAtTick: now,
  rooms, journalEvents: events.length, reports,
};
fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 1));

// 5. The replay page (see build-replay.js).
if (!opts['no-replay'] && Object.values(rooms).some(r => r.chunks > 0)) {
  try {
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-replay.js'), out], { stdio: ['ignore', 'ignore', 'inherit'] });
    console.log(`replay: ${path.join(out, 'replay.html')}`);
  } catch (e) {
    console.error(`  build-replay.js failed: ${e.message.split('\n')[0]}`);
  }
}
console.log(`saved ${out}`);
