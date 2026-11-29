// Where a room's energy went: what was really harvested and upgraded, then estimated spending
// per tick on spawning (by task), building, repair (by structure), upgrading, towers and what
// remote miners brought in.
import { myUserId } from './lib/screeps-api.js';
import { BODYPART_COST, activeParts, energy, historyArgs, replay, task } from './lib/history.js';

const { dir, from, to } = historyArgs('history-energy.js');
const ME = await myUserId();

const spend = {};
const add = (k, v) => (spend[k] = (spend[k] || 0) + v);
const spawned = new Set();
const storageTrace = [];
let first = null, last = null, harvested = 0, ctrlStart = null, ctrlEnd = null;

/** What a repair or tower targeted: prefer walls/ramparts on a tile, since roads sit under them. */
function structureAt(state, x, y) {
  const here = Object.values(state).filter(o => o.x === x && o.y === y && o.hitsMax && o.type !== 'creep');
  return (here.find(o => o.type === 'rampart' || o.type === 'constructedWall') || here[0] || {}).type || '?';
}

for (const { tick: t, state, changes, prev, fresh } of replay(dir, { from, to })) {
  first ??= t;
  last = t;
  for (const { before, after, diff } of changes) {
    const o = after ?? before;
    if (!after) {
      if (o.type === 'creep' && o.user === ME && task(o.name) === 'remoteMine') add('remote haul delivered (net)', -energy(o));
      continue;
    }
    if (!before && o.type === 'creep' && o.user === ME) {
      if (o.spawning && !spawned.has(o.name)) {
        spawned.add(o.name);
        add(`spawn:${task(o.name)}`, o.body.reduce((s, p) => s + BODYPART_COST[p.type], 0));
      } else if (!o.spawning && task(o.name) === 'remoteMine' && !fresh) {
        add('remote haul delivered (net)', energy(o));
      }
    }
    if (before && o.type === 'source' && diff.energy !== undefined && diff.energy < before.energy) {
      harvested += before.energy - diff.energy;
    }
  }

  for (const [id, o] of Object.entries(state)) {
    if (!o.actionLog || o.user !== ME) continue;
    const a = o.actionLog;
    if (o.type === 'tower') {
      for (const k of ['attack', 'heal', 'repair']) {
        if (a[k]) add(`tower ${k}${k === 'repair' ? ` ${structureAt(state, a[k].x, a[k].y)}` : ''}`, 10);
      }
      continue;
    }
    if (o.type !== 'creep') continue;
    const work = activeParts(o, 'work');
    const spent = Math.max(0, energy(prev(id)) - energy(o));
    if (a.upgradeController) add(`creep upgrade [${task(o.name)}]`, Math.min(spent || work, work));
    else if (a.build) add(`creep build [${task(o.name)}]`, Math.min(spent || 5 * work, 5 * work));
    else if (a.repair) add(`creep repair ${structureAt(state, a.repair.x, a.repair.y)} [${task(o.name)}]`, Math.min(spent || work, work));
    if (a.harvest && task(o.name) === 'mine') add('INCOME home harvest (estimate)', 2 * work);
  }

  const ctrl = Object.values(state).find(o => o.type === 'controller');
  if (ctrl) {
    ctrlStart ??= { level: ctrl.level, progress: ctrl.progress };
    ctrlEnd = { level: ctrl.level, progress: ctrl.progress };
  }
  if (t % 500 === 0) storageTrace.push(`${t}:${energy(Object.values(state).find(o => o.type === 'storage'))}`);
}

const n = last - first + 1;
console.log(`ticks ${first}-${last} (${n})`);
console.log(`source energy harvested: ${(harvested / n).toFixed(2)}/tick`);
if (ctrlStart) {
  const upgraded = ctrlStart.level === ctrlEnd.level ? `${((ctrlEnd.progress - ctrlStart.progress) / n).toFixed(2)}/tick` : '(level changed)';
  console.log(`controller L${ctrlStart.level} ${ctrlStart.progress} -> L${ctrlEnd.level} ${ctrlEnd.progress} = ${upgraded} upgraded`);
}
console.log('\nper tick    total  where');
for (const [k, v] of Object.entries(spend).sort((a, b) => b[1] - a[1])) {
  console.log(`${(v / n).toFixed(2).padStart(7)} ${String(Math.round(v)).padStart(8)}  ${k}`);
}
console.log('\nstorage energy:', storageTrace.join(' '));
