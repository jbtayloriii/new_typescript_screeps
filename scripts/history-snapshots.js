// Prints the room's state every N ticks: towers, spawns, storage, extensions, controller and
// safe mode, our creeps by task and the number of hostile creeps.
import { myUserId } from './lib/screeps-api.js';
import { energy, historyArgs, replay, task } from './lib/history.js';

const { dir, from, to, opts } = historyArgs('history-snapshots.js',
  { step: { type: 'string', default: '100' } }, ' [--step 100]');
const step = Number(opts.step);
const ME = await myUserId();

let start = null;
for (const { tick: t, state } of replay(dir, { from, to })) {
  start ??= Number.isFinite(from) ? from : t;
  if ((t - start) % step) continue;
  const objs = Object.values(state);
  const towers = objs.filter(o => o.type === 'tower').map(o => `tower(${o.x},${o.y}) e=${energy(o)} hp=${o.hits}`);
  const spawns = objs.filter(o => o.type === 'spawn').map(o => `spawn hp=${o.hits} e=${energy(o)} spawning=${o.spawning ? o.spawning.name : '-'}`);
  const storage = objs.filter(o => o.type === 'storage').map(o => `storage e=${energy(o)} hp=${o.hits}`);
  const ext = objs.filter(o => o.type === 'extension');
  const ctrl = objs.find(o => o.type === 'controller');
  const mine = {};
  for (const o of objs) if (o.type === 'creep' && o.user === ME) mine[task(o.name)] = (mine[task(o.name)] || 0) + 1;
  const hostiles = objs.filter(o => o.type === 'creep' && o.user && o.user !== ME).length;
  console.log(t, towers.join(' '), '|', spawns.join(' '), '|', storage.join(' '),
    `| ext ${ext.length} e=${ext.reduce((s, o) => s + energy(o), 0)}`,
    `| ctrl lvl=${ctrl?.level} safeAvail=${ctrl?.safeModeAvailable} safeMode=${ctrl?.safeMode} cd=${ctrl?.safeModeCooldown}`,
    '| mine', JSON.stringify(mine), '| hostiles', hostiles);
}
