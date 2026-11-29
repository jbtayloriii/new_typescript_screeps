// Timeline of one room's history: hostiles entering and what they hit, deaths, lost structures,
// controller changes, tower actions and gaps in the data. Repeated lines are collapsed.
import { myUserId } from './lib/screeps-api.js';
import { countParts, historyArgs, replay } from './lib/history.js';

const { dir, from, to } = historyArgs('history-timeline.js');
const ME = await myUserId();

const label = o => o.name || `${o.type}@${o.x},${o.y}`;
const NOT_INTERESTING_WHEN_GONE = new Set(['creep', 'constructionSite', 'energy', 'tombstone', 'ruin']);
const events = [];
const seenHostile = new Set();

for (const { tick: t, state, changes, fresh, gapFrom } of replay(dir, { from, to })) {
  if (gapFrom !== null) events.push([t, 'GAP', `from ${gapFrom}`]);
  for (const { id, before, after, diff } of changes) {
    if (!after) {
      if (!NOT_INTERESTING_WHEN_GONE.has(before.type)) {
        const owner = before.user === ME ? 'OUR' : before.user ? `HOSTILE(${before.user.slice(0, 6)})` : 'neutral';
        events.push([t, 'GONE', `${owner} ${label(before)} hits=${before.hits}/${before.hitsMax}`]);
      }
      continue;
    }
    if (!before) {
      if (after.type === 'creep' && after.user !== ME && !seenHostile.has(id)) {
        seenHostile.add(id);
        events.push([t, 'HOSTILE_ENTER', `${after.user} ${after.name} at ${after.x},${after.y} body=${JSON.stringify(countParts(after.body))}`]);
      }
      if (!fresh && after.type === 'tombstone') events.push([t, 'DEATH', `${after.creepName} @${after.x},${after.y} ttlLeft=${after.creepTicksToLive}`]);
      if (!fresh && after.type === 'ruin') events.push([t, 'RUIN', `${after.structure?.type || after.structureType} @${after.x},${after.y}`]);
      continue;
    }
    if (after.type === 'controller') {
      if (before.level !== after.level) events.push([t, 'CTRL_LEVEL', `${before.level} -> ${after.level} user=${after.user}`]);
      if (before.safeMode !== after.safeMode && after.safeMode) events.push([t, 'SAFE_MODE', `until ${after.safeMode}`]);
      if (before.user !== after.user) events.push([t, 'CTRL_OWNER', `${before.user} -> ${after.user}`]);
      if (diff.upgradeBlocked) events.push([t, 'CTRL_UPGRADE_BLOCKED', `${after.upgradeBlocked}`]);
      if (diff.downgradeTime && before.downgradeTime && diff.downgradeTime < before.downgradeTime - 50) {
        events.push([t, 'CTRL_DOWNGRADE_HIT', `downgrade ${before.downgradeTime}->${diff.downgradeTime}`]);
      }
    }
    if (!diff.actionLog) continue;
    const actions = Object.entries(diff.actionLog).filter(([, target]) => target);
    if (after.type === 'creep' && after.user !== ME) {
      for (const [act, tgt] of actions) {
        const victim = Object.values(state).find(o => o.x === tgt.x && o.y === tgt.y && o.user === ME);
        events.push([t, 'HOSTILE_ACT', `${after.name} ${act} -> ${tgt.x},${tgt.y} ${victim ? label(victim) : ''}`]);
      }
    } else if (after.type === 'creep') {
      for (const [act, tgt] of actions) {
        if (['attack', 'rangedAttack', 'heal', 'rangedMassAttack'].includes(act)) events.push([t, 'OUR_ACT', `${after.name} ${act} -> ${tgt.x},${tgt.y}`]);
      }
    } else if (after.type === 'tower') {
      for (const [act, tgt] of actions) events.push([t, 'TOWER', `${act} -> ${tgt.x},${tgt.y}`]);
    }
  }
}

// Collapse runs of the same event into "firstTick-lastTick (xN)".
const lines = [];
let run = null;
for (const [t, kind, text] of events) {
  if (run && run.kind === kind && run.text === text) {
    run.last = t;
    run.count++;
    continue;
  }
  if (run) lines.push(run);
  run = { first: t, last: t, count: 1, kind, text };
}
if (run) lines.push(run);
console.log(lines.map(r => `${r.first}${r.count > 1 ? `-${r.last} (x${r.count})` : ''} ${r.kind} ${r.text}`).join('\n'));
