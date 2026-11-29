// Hauling in a room: idle ticks per hauler (empty vs. loaded), container withdrawals by task,
// dropped energy lost to decay, and container/dropped energy every 500 ticks.
import { myUserId } from './lib/screeps-api.js';
import { energy, historyArgs, range, replay, task } from './lib/history.js';

const { dir, from, to } = historyArgs('history-haulers.js');
const ME = await myUserId();

let n = 0, decay = 0;
const decayAt = {};
const haulers = {};
const withdrawals = {};
const samples = [];

for (const { tick: t, state, changes, prev } of replay(dir, { from, to })) {
  n++;
  const objs = Object.values(state);
  const ourCreeps = Object.entries(state).filter(([, o]) => o.type === 'creep' && o.user === ME);

  // Dropped energy loses ceil(amount / 1000) per tick.
  for (const o of objs) {
    if (o.type !== 'energy') continue;
    const lost = Math.ceil((o.energy ?? o.amount ?? 0) / 1000);
    decay += lost;
    decayAt[`${o.x},${o.y}`] = (decayAt[`${o.x},${o.y}`] || 0) + lost;
  }

  // Container energy that went down, credited to our adjacent creeps that gained energy.
  for (const { before, after } of changes) {
    if (!before || !after || after.type !== 'container' || energy(before) <= energy(after)) continue;
    for (const [cid, c] of ourCreeps) {
      const was = prev(cid);
      if (!was || energy(c) <= energy(was) || range(c, after) > 1) continue;
      const k = `${after.x},${after.y} <- ${task(c.name)}`;
      withdrawals[k] = (withdrawals[k] || 0) + energy(c) - energy(was);
    }
  }

  for (const [id, o] of ourCreeps) {
    const was = prev(id);
    if (!o.name.includes('_haul_') || o.spawning || !was) continue;
    const s = (haulers[o.name] ??= { ticks: 0, idleEmpty: 0, idleFull: 0, carry: o.body.filter(p => p.type === 'carry').length });
    s.ticks++;
    const still = was.x === o.x && was.y === o.y && energy(was) === energy(o);
    if (still && energy(o) === 0) s.idleEmpty++;
    if (still && energy(o) > 0) s.idleFull++;
  }

  if (t % 500 === 0) {
    const containers = objs.filter(o => o.type === 'container').map(o => `${o.x},${o.y}:${energy(o)}`);
    const drops = objs.filter(o => o.type === 'energy' && (o.energy ?? 0) > 200).map(o => `drop${o.x},${o.y}:${o.energy}`);
    samples.push(`${t} ${containers.join(' ')} ${drops.join(' ')}`);
  }
}

const big = Object.entries(decayAt).filter(([, v]) => v / n > 0.05).map(([k, v]) => `${k}:${(v / n).toFixed(2)}`);
console.log(`dropped energy decayed: ${(decay / n).toFixed(2)}/tick`, big.join(' '));
for (const [k, s] of Object.entries(haulers)) {
  console.log(`hauler ${k} carry=${s.carry} alive=${s.ticks} idle-empty=${s.idleEmpty} idle-loaded=${s.idleFull}`);
}
console.log('container withdrawals (per tick):');
for (const [k, v] of Object.entries(withdrawals).sort()) console.log(`  ${k}: ${(v / n).toFixed(2)}`);
console.log('\ncontainers and drops over 200, every 500 ticks:');
console.log(samples.join('\n'));
