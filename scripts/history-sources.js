// For each source in a room: how much energy was left unharvested when it regenerated, and how
// many ticks it had no miner next to it.
import { myUserId } from './lib/screeps-api.js';
import { historyArgs, range, replay } from './lib/history.js';

const { dir, from, to } = historyArgs('history-sources.js');
const ME = await myUserId();

const leftAtRegen = {};
const noMinerTicks = {};
let n = 0;

for (const { state, changes } of replay(dir, { from, to })) {
  n++;
  for (const { before, after, diff } of changes) {
    if (before?.type === 'source' && after && diff.energy !== undefined && diff.energy > before.energy) {
      (leftAtRegen[`${before.x},${before.y}`] ??= []).push(before.energy);
    }
  }
  const objs = Object.values(state);
  const miners = objs.filter(o => o.type === 'creep' && o.user === ME && o.name?.includes('_mine_') && !o.spawning);
  for (const s of objs.filter(o => o.type === 'source')) {
    const k = `${s.x},${s.y}`;
    noMinerTicks[k] = (noMinerTicks[k] || 0) + (miners.some(m => range(m, s) <= 1) ? 0 : 1);
  }
}

for (const k of Object.keys(noMinerTicks)) {
  const left = leftAtRegen[k] ?? [];
  const avg = left.length ? Math.round(left.reduce((a, b) => a + b, 0) / left.length) : '-';
  console.log(`source ${k}: regens=${left.length} avg energy left unharvested at regen=${avg}; ticks with no miner adjacent=${noMinerTicks[k]}/${n}`);
}
