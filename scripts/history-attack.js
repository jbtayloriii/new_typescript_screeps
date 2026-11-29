// Summarizes an attack on a room from its history: our creeps there (body, time in room, hits,
// actions), enemy structures and their damage, tower shots, the controller and enemy combat creeps.
import { myUserId } from './lib/screeps-api.js';
import { bodyStr, historyArgs, replay } from './lib/history.js';

const { dir, from, to } = historyArgs('history-attack.js');
const ME = await myUserId();

const isCombat = body => (body || []).some(p => ['attack', 'ranged_attack', 'heal'].includes(p.type));
const events = [];
const ours = new Map();      // creep name -> stats
const structs = new Map();   // id -> { type, x, y, firstHits, lastHits, minHits, hitsMax, gone }
const enemyCombat = new Map();
const towerShots = { attack: 0, heal: 0, repair: 0 };
const towerTargets = {};
let ctrl = null, lastTick;

for (const { tick: t, state, changes, fresh } of replay(dir, { from, to })) {
  lastTick = t;
  for (const { id, before, after: o, diff } of changes) {
    if (!o) {
      if (before.type === 'creep' && before.user === ME) {
        const r = ours.get(before.name);
        if (r) Object.assign(r, { left: t, leftHits: before.hits, leftPos: `${before.x},${before.y}` });
      }
      if (structs.has(id) && !fresh) {
        const s = structs.get(id);
        s.gone = t;
        events.push([t, 'DESTROYED', `${s.type}@${s.x},${s.y}`]);
      }
      continue;
    }
    if (o.type === 'creep' && o.user === ME) {
      let r = ours.get(o.name);
      if (!r) ours.set(o.name, r = { first: t, hitsMax: o.hitsMax, body: bodyStr(o.body), minHits: o.hits, acts: {}, enters: 0 });
      if (!before) r.enters++;
      Object.assign(r, { lastHits: o.hits, minHits: Math.min(r.minHits, o.hits), pos: `${o.x},${o.y}` });
      for (const [a, v] of Object.entries(diff.actionLog || {})) if (v) r.acts[a] = (r.acts[a] || 0) + 1;
    } else if (o.type === 'creep' && isCombat(o.body)) {
      if (!enemyCombat.has(id)) {
        enemyCombat.set(id, { name: o.name, first: t, body: bodyStr(o.body) });
        events.push([t, 'ENEMY_COMBAT', `${o.name} ${bodyStr(o.body)} @${o.x},${o.y}`]);
      }
      enemyCombat.get(id).last = t;
    }
    const enemyStructure = o.user && o.user !== ME && o.hitsMax && o.type !== 'creep';
    if (enemyStructure || ['constructedWall', 'rampart'].includes(o.type)) {
      if (!structs.has(id)) structs.set(id, { type: o.type, x: o.x, y: o.y, firstHits: o.hits, hitsMax: o.hitsMax, firstT: t });
      const s = structs.get(id);
      s.lastHits = o.hits;
      s.minHits = Math.min(s.minHits ?? o.hits, o.hits);
    }
    if (o.type === 'tower') {
      for (const [a, v] of Object.entries(diff.actionLog || {})) {
        if (!v) continue;
        towerShots[a] = (towerShots[a] || 0) + 1;
        if (a === 'attack') {
          const victim = Object.values(state).find(x => x.type === 'creep' && x.x === v.x && x.y === v.y);
          towerTargets[victim?.name || '?'] = (towerTargets[victim?.name || '?'] || 0) + 1;
        }
      }
    }
    if (o.type === 'controller') {
      if (diff.safeMode) events.push([t, 'SAFE_MODE', `until ${o.safeMode} avail=${o.safeModeAvailable}`]);
      if (diff.level !== undefined && before) events.push([t, 'CTRL_LEVEL', `${o.level}`]);
      ctrl = o;
    }
  }
  // Still in the room this tick, even if nothing about the creep changed.
  for (const o of Object.values(state)) if (o.type === 'creep' && o.user === ME) ours.get(o.name).last = t;
}

console.log('last tick', lastTick);
console.log('\n== Our creeps seen in room ==');
for (const [n, r] of ours) {
  const left = r.left ? `left@${r.left} hits=${r.leftHits} pos=${r.leftPos}` : 'still here';
  console.log(n, `[${r.body}] in ${r.first}-${r.last} (${r.last - r.first}t) enters=${r.enters} hits ${r.lastHits}/${r.hitsMax} min=${r.minHits} pos=${r.pos} ${left} acts=${JSON.stringify(r.acts)}`);
}
console.log('\n== Enemy structures (hits first -> last / max) ==');
for (const s of structs.values()) {
  console.log(s.type, `${s.x},${s.y}`, `${s.firstHits} -> ${s.gone ? `DESTROYED@${s.gone}` : s.lastHits} / ${s.hitsMax}`, `min=${s.minHits}`);
}
console.log('\n== Towers ==', JSON.stringify(towerShots), 'targets', JSON.stringify(towerTargets));
const c = ctrl ?? {};
console.log('\n== Controller ==', JSON.stringify({
  level: c.level, user: c.user, safeMode: c.safeMode, safeModeAvailable: c.safeModeAvailable,
  safeModeCooldown: c.safeModeCooldown, progress: c.progress, downgradeTime: c.downgradeTime,
}));
console.log('\n== Enemy combat creeps ==');
for (const e of enemyCombat.values()) console.log(e.name, e.body, e.first, '-', e.last);
console.log('\n== Events ==');
for (const e of events) console.log(e.join(' '));
