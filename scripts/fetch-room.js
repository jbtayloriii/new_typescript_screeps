// Live look at one room: controller, sources, mineral, objects by owner and room status.
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { ROOM_NAME, exitWithUsage, get, myUserId, roomCoords, roomName } from './lib/screeps-api.js';
import { energy, range } from './lib/history.js';

const USAGE = `node scripts/fetch-room.js <room> [--shard shard0] [options]
  --energy      containers, storage and dropped energy near sources, plus our creeps
  --walls       where the constructed walls are, by room edge
  --neighbors   status (normal/novice/respawn/closed) of the four adjacent rooms
  --save <file> also save the raw room-objects response
  --file <file> read a saved room-objects response instead of fetching`;

const { values: opts, positionals: [room] } = parseArgs({
  allowPositionals: true,
  options: {
    shard: { type: 'string', default: 'shard0' },
    energy: { type: 'boolean' },
    walls: { type: 'boolean' },
    neighbors: { type: 'boolean' },
    save: { type: 'string' },
    file: { type: 'string' },
  },
});
if (!room || !ROOM_NAME.test(room)) exitWithUsage(USAGE, room && `${room} is not a room name`);

const res = opts.file
  ? JSON.parse(fs.readFileSync(opts.file, 'utf8'))
  : await get('game/room-objects', { room, shard: opts.shard });
if (opts.save) fs.writeFileSync(opts.save, JSON.stringify(res));

const objects = res.objects ?? [];
const users = res.users ?? {};
const username = id => users[id]?.username ?? id;
const ofType = t => objects.filter(o => o.type === t);
console.log(`== ${room} (${opts.shard})${objects.length ? '' : ': no objects (no vision or empty)'}`);

const ctrl = ofType('controller')[0];
if (ctrl) {
  const parts = [`controller ${ctrl.x},${ctrl.y}`];
  if (ctrl.user) parts.push(`RCL ${ctrl.level} owned by ${username(ctrl.user)}`);
  if (ctrl.reservation) parts.push(`reserved by ${username(ctrl.reservation.user)} until ${ctrl.reservation.endTime}`);
  if (ctrl.safeMode) parts.push(`safe mode until ${ctrl.safeMode}`);
  console.log(parts.join(', '));
} else {
  console.log('no controller');
}
console.log('sources', ofType('source').map(o => `${o.x},${o.y}`).join(' ') || '-',
  '| mineral', ofType('mineral').map(o => `${o.mineralType}@${o.x},${o.y}`).join(' ') || '-');

const counts = {};
for (const o of objects) {
  const k = o.user ? `${o.type} (${username(o.user)})` : o.type;
  counts[k] = (counts[k] || 0) + 1;
}
console.log('objects', Object.entries(counts).sort().map(([k, v]) => `${v} ${k}`).join(', '));

/** e.g. "normal, respawn area until 2027-01-01 (active)". */
async function roomStatus(name) {
  const st = (await get('game/room-status', { room: name, shard: opts.shard })).room;
  if (!st) return 'unknown';
  const parts = [st.status];
  for (const k of ['novice', 'respawnArea', 'openTime']) {
    if (!st[k]) continue;
    const label = { novice: 'novice area', respawnArea: 'respawn area', openTime: 'opens' }[k];
    parts.push(`${label} until ${new Date(st[k]).toISOString().slice(0, 10)}${st[k] > Date.now() ? ' (active)' : ''}`);
  }
  return parts.join(', ');
}

if (!opts.file) console.log('status', await roomStatus(room));

if (opts.energy) {
  const me = await myUserId();
  const sources = ofType('source');
  for (const s of sources) console.log(`source ${s.x},${s.y} energy ${s.energy}/${s.energyCapacity}`);
  for (const o of objects.filter(o => o.type === 'container' || o.type === 'storage')) {
    const near = [
      ...sources.filter(s => range(o, s) <= 1).map(s => `next to source ${s.x},${s.y}`),
      ...(ctrl && range(o, ctrl) <= 3 ? [`controller range ${range(o, ctrl)}`] : []),
    ];
    console.log(`${o.type} ${o.x},${o.y} energy ${energy(o)}${near.length ? ` (${near.join(', ')})` : ''}`);
  }
  for (const o of ofType('energy')) console.log(`dropped ${o.x},${o.y} ${o.energy ?? o.amount}`);
  for (const o of ofType('creep').filter(o => o.user === me)) console.log(`our creep ${o.name} ${o.x},${o.y} energy ${energy(o)}`);
}

if (opts.walls) {
  const walls = ofType('constructedWall');
  if (!walls.length) {
    console.log('no constructed walls');
  } else {
    // Walls blocking an exit sit 2-3 tiles in from the edge.
    const edge = w => {
      const [name, dist] = [['west', w.x], ['east', 49 - w.x], ['north', w.y], ['south', 49 - w.y]]
        .sort((a, b) => a[1] - b[1])[0];
      return dist <= 3 ? name : 'inner';
    };
    const byEdge = {};
    for (const w of [...walls].sort((a, b) => a.y - b.y || a.x - b.x)) (byEdge[edge(w)] ??= []).push(`${w.x},${w.y}`);
    const hits = walls.map(w => w.hits);
    console.log(`${walls.length} constructed walls, hits ${Math.min(...hits)}-${Math.max(...hits)}`);
    for (const [e, list] of Object.entries(byEdge)) console.log(`  ${e} (${list.length}): ${list.join(' ')}`);
  }
}

if (opts.neighbors) {
  const { x, y } = roomCoords(room);
  for (const [dir, dx, dy] of [['north', 0, -1], ['east', 1, 0], ['south', 0, 1], ['west', -1, 0]]) {
    const n = roomName({ x: x + dx, y: y + dy });
    console.log(`${dir} ${n}: ${await roomStatus(n)}`);
  }
}
