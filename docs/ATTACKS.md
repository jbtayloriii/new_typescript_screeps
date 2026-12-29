# Attack squads v2 — design

Status: Phase 1 (intel) done on 2026-12-05; phases 2–5 are design, not started. Attacks are now
campaigns ([CAMPAIGNS.md](CAMPAIGNS.md)): `cmd.attack` starts an assault campaign (2026-12-10),
and phases 2–5 become parts of steps and units. Built in campaigns so far: dismantlers and
breaching (Phase 3), the meeting point as staging and retreating there (Phase 4), and from
CAMPAIGNS.md step 8 (2026-12-25) body order and TOUGH (Phase 2), squad health with losses,
pullback, the stranded-member retreat and re-engaging only with life left (Phase 4). Builds on the phase 5 squads ([ROADMAP.md](ROADMAP.md), `military/`)
and, for boosts, on [LABS.md](LABS.md).

## Goals

- Form a squad fast once it starts, so members don't spend their lives at the rally point, and
  keep it supplied while it fights.
- Build each squad for what the scouts saw: dismantlers against static defense, fighters against
  defenders, enough healing for the towers.
- Make creeps last longer: TOUGH parts, then boosts.
- Retreat a short way, heal, and go back in. Give up on an attack that isn't working, rather than
  feeding it creeps forever.
- Keep the decisions pure and tested, like the rest of the code: snapshot + intel → plan → intents.

## Gaps today

What the code does now, and where it falls short. File references are to `src/`.

### Spawning

- **Priority by state** ([military/squad_task.ts](../src/military/squad_task.ts)
  `getSpawnRequests`): the first member spawns at `MISSION_PRIORITY.attack` (20, below looters
  and remotes). Once it exists, the rest spawn at `FORMING_SQUAD_PRIORITY` (88). That is below
  extra haulers (90), replacement miners (98) and fillers (101), so a busy base still makes the
  squad wait.
- **Reinforcements drop back to 20.** `forming` is only true while the squad is in `RALLY`. Once
  it engages, a replacement for a dead member spawns after the whole economy, usually after the
  fight is over.
- **Lone reinforcements.** A replacement "joins the squad wherever it is": it walks to the target
  room alone and meets the defenders on its own.
- **Fixed rally timeout.** `RALLY_TIMEOUT` (500) doesn't depend on how long the squad takes to
  spawn. Bigger bodies (TOUGH, boosts) take longer, and the timeout will cut them off.
- **No energy check before starting.** The first member spawns whenever it's at the top of the
  queue, even if the base can't afford the rest soon. `planSpawnQueue` sizes every body to full
  capacity and waits for the energy, so the remaining members come out one refill at a time.

### Composition

- `squadComposition('attack', size)` depends only on size: a healer per 3, the rest alternating
  melee and ranged. It never reads intel.
- **No dismantlers.** Structures are hit by ATTACK (30 hits per part) and RANGED_ATTACK (10). WORK
  dismantles 50 per part and costs 100 energy, so per energy it's the best way to take
  structures down:

  | Part | Hits/tick on structures | Energy per hit/tick |
  | --- | --- | --- |
  | `WORK` (dismantle) | 50 | 2.0 |
  | `ATTACK` | 30 | 2.7 |
  | `RANGED_ATTACK` | 10 | 15.0 |

- **Intel is thin.** `RoomIntel` has counts: `hostileStructures`, `hostileTowers` (with energy),
  `hostileCombatCreeps`, `hostileOwners`. It has no tower positions, spawns, ramparts or walls,
  enemy body parts, or stored energy. And `hostileCombatCreeps` misses WORK-only dismantlers
  (already in [TODO.md](TODO.md), Bugs).
- **Stale intel.** The attack goes on whatever intel there is, however old.

### Combat

- **Ramparts.** Damage to a creep or structure on a rampart lands on the rampart.
  `chooseTarget` ([military/combat.ts](../src/military/combat.ts)) still picks the closest
  defender or the highest tier structure, wherever it stands. So the squad can spend the whole
  fight on one rampart while thinking it's attacking a spawn. `isAttackableHostileStructure`
  ignores ramparts, and walls aren't owned, so neither is ever chosen on purpose. A walled base
  can't be entered at all.
- **Towers.** Nothing knows about tower range. One tower does 600 damage a tick at range 5 or
  less, and 150 at range 20 or more (`towerDamageAt` in
  [defense/safe_mode.ts](../src/defense/safe_mode.ts)). An unboosted HEAL part heals 12, so
  tanking a single tower up close takes 50 HEAL parts; our healer body has at most 6. Today's
  squads only beat towers that are out of energy.

### Retreat and re-engage

- **One rule for the whole squad.** Retreat below 40% of the squad's total hits, re-engage at 90%
  (`nextSquadState`). One member can die while the squad is at 70%.
- **Deaths raise the health figure.** `squadHealth` only counts living members, so when a damaged
  member dies the squad's health goes up.
- **Retreat goes all the way home** to the rally point next to the home spawn. That can be several
  rooms and hundreds of ticks of life.
- **Re-engage ignores time left.** A squad with 100 ticks to live walks back in.
- **No giving up.** An attack ends only when the target is cleared (`directiveDone` in
  [directives/planning.ts](../src/directives/planning.ts)) or cancelled. Each wiped squad is
  replaced at priority 20, forever.

### Bodies

- No TOUGH, no boosts.
- Patterns interleave parts (`[ATTACK, MOVE]` × n). Damage destroys body parts in order, so the
  creep loses attack and move at the same rate. Healers lose HEAL from the first hit.

## Plan

Five phases, in order. Learning the enemy's targeting is separate (see the last section).

### Phase 1: Intel ✅

Everything after this reads it: the energy gate and formation estimate size the squad from it,
the composition and win estimate come from it, and staging picks a room by it.

Done on 2026-12-05:

- [x] **Re-scout before forming** (`attackPhasePatch` in
      [directives/planning.ts](../src/directives/planning.ts)). An active attack gets
      `attackPhase: 'scouting'` while the target's intel is missing or older than
      `ATTACK_INTEL_MAX_AGE` (1,500 ticks), and `'ready'` once it's fresh. While scouting, the
      squad task sends a `[MOVE]` scout at the attack's priority, which stays in the room so its
      vision keeps the intel fresh, and spawns no members. A squad that has already started
      forming carries on rather than leave its members waiting.
- [x] **Defense intel** (`RoomIntel.defense`, `recordDefense` in
      [intel/record_intel.ts](../src/intel/record_intel.ts)), only in rooms another player owns:

      ```ts
      interface DefenseIntel {
          readonly towers: readonly { readonly x: number; readonly y: number; readonly energy: number }[];
          readonly spawns: number;
          /** minKeyHits: the weakest rampart over a spawn or tower, 0 if one has none, missing if there are none. */
          readonly ramparts: { readonly count: number; readonly minKeyHits?: number };
          /** Fighters', dismantlers' and healers' parts: the most seen at once. */
          readonly threat: ThreatParts;
          /** Energy in their storage and terminal. */
          readonly storedEnergy: number;
      }
      ```

      The threat is remembered for `DEFENSE_THREAT_MEMORY` (1,500) ticks after hostiles were
      last seen, so a scout that arrives between their waves doesn't report the room as empty.
- [x] **Dismantlers count as combat creeps** (`isCombatHostile`): WORK without CARRY, outside
      rooms their owner owns or reserves (where they're its miners). This fixes the TODO.md bug.
      It affects everything that reads `hostileCombatCreeps` or `hostilesLastSeen`: remotes pause,
      loot waits, and a remote `defend` doesn't end while a dismantler is there.
- [x] **Enemy profile** (`attackProfile` in
      [military/attack_profile.ts](../src/military/attack_profile.ts)):

      | Profile | What the scouts saw |
      | --- | --- |
      | `undefended` | No towers with energy, no fighters |
      | `static` | Towers with energy, no fighters |
      | `defended` | Fighters (attack or ranged attack parts), seen or remembered in the threat |
      | `unknown` | Intel too old or missing |

      Healers and dismantlers alone don't make a room `defended`: they can't hurt a squad.
- [x] **`cmd.list`** shows each attack's phase, and a line under it with the profile, the
      intel's age and the defenses (`formatAttackIntel` in
      [directives/commands.ts](../src/directives/commands.ts)), e.g.
      `target: static, intel 100 ticks old · towers 1/2 armed (800 energy) · spawns 1 · ramparts
      12, weakest over a spawn/tower 300k · creep parts 0 attack, 0 ranged, 0 work, 0 heal ·
      stored 125k`.
- [x] Tests for all of the above.

**Simpler than planned:** the phases are `scouting` and `ready`, not `scouting` → `forming` →
`engaging`. The planner can't see the squad's state, and nothing reads the difference yet.
Phase 2 splits `ready` when its lifecycle needs it. `failed` comes with Phase 4.

### Phase 2: Squad lifecycle, spawn priority and TOUGH

These go together: TOUGH makes bodies bigger, which makes them slower to spawn, so the squad has
to spawn at a higher priority to form in time.

**Lifecycle.** Spawn priority by the squad's state instead of by "has a member":

| State | Priority | Rule |
| --- | --- | --- |
| Waiting (no members) | `MISSION_PRIORITY` (attack 20) | Also gated: with storage, wait until it holds the squad's full cost plus a reserve. Without storage, as today. |
| Forming (rally, ≥1 member) | **92** (was 88) | Above extra haulers (90) and the first upgrader (85). Below replacement miners (98), harvesters, fillers, the first hauler (100+) and home defense (95). |
| Engaged, replacing a member | **86** (new `REINFORCE_PRIORITY`) | Only if the squad's remaining life covers the replacement's spawn and travel time plus `MIN_FIGHT_TICKS` (say 300). Otherwise no replacement; the next wave covers it. |
| Next wave | 92 once started | See waves below. |

With the energy gate, forming takes about `members × max(spawn time, refill time)`, and the high
priority keeps the economy from cutting in. Replace `RALLY_TIMEOUT` with an estimate:
`formationTicks(roles, base) + slack`, where spawn time is `3 × parts` per member, divided by
spawns, and refill time comes from the base's capacity and fill rate.

**Waves.** An attack that outlasts one squad needs a second one. Give each squad a wave number
(`memory.wave`) so the task can tell them apart. Start wave N+1 when wave N's members have fewer
ticks to live than wave N+1's formation and travel time, **if wave N made progress** (see Phase 4).
Waves meet at the staging room (Phase 4), not in the target room.

**Reinforcements** go to the staging room and join the squad there, when it's back to heal. They
don't walk into the target room alone.

**TOUGH and part order.**
- Add an ordering step to `buildBody` for military bodies (an `order` field on `BodyPattern`):
  TOUGH first, then the working parts (ATTACK / RANGED_ATTACK / WORK), then MOVE, with HEAL last.
  The creep loses TOUGH before anything else, and loses MOVE last of all, so a creep that can't
  fight can still walk out. Healers keep healing until they're nearly dead.
- Unboosted TOUGH is 10 energy for 100 hits, plus the MOVE to carry it. Its main use is to absorb
  hits before the working parts go. Start at about 1 TOUGH per 3 working parts for melee and
  dismantlers, and 1 per 4 for ranged and healers. Tune it from journal data.
- Keep 1 MOVE per other part, so squads move at full speed on plains.

**Measure it.** Add the formation time (first member spawned → engage) to the `squadEngage`
journal note. That tells us whether the new priority is high enough.

**Tests.** Priority by state, the energy gate, `formationTicks`, body order.

### Phase 3: Composition and dismantlers

**Profile → composition.** A function like `homeDefenseComposition`, but for attacks:
`attackComposition(size, profile)`, using the profile from Phase 1.

| Profile | Squad of 4 / 6 |
| --- | --- |
| `undefended` | 3 dismantlers + 1 melee / 5 + 1 |
| `static` | 2 dismantlers, 1 melee, 1 healer / 3, 1, 2 (healing sized to the towers; see below) |
| `defended` | Today's mix, sized to their parts, plus 1 dismantler from size 5 |
| `unknown` | Don't form; scout first |

The melee creep in the dismantler squads is a guard. It stays next to the dismantlers and attacks
creeps as they spawn, else it helps take structures down.

**Can we win?** Before forming, estimate the tower damage where the squad must stand (next to
each tower and spawn it has to dismantle) with `towerDamageAt`, and compare it with the squad's
healing (12 per HEAL part, more with boosts). If the healing can't hold:
- add healers, up to `MAX_SQUAD_SIZE`;
- or wait for boosts (Phase 4);
- or drain the towers first (later work, below);
- or don't attack: the directive stays pending with the reason in `cmd.list`.

**Dismantler role.**
- `CombatRole` gets `'dismantler'`. Body `[WORK, MOVE]`, up to 25 repeats (with TOUGH from
  Phase 1).
- A new `dismantle` intent.
- Targets are structures only, never creeps. Same tiers as today (towers → spawns → extensions →
  the rest), but sorted by **effective hits**: the structure's hits plus any rampart on it. A
  spawn behind a 3M rampart comes after an exposed one.
- `chooseTarget` for fighters skips creeps standing on ramparts unless nothing else is in reach.

**Tests.** Profile from intel, composition per profile, the win estimate, dismantler targets with
and without ramparts.

### Phase 3: Staging, retreat and re-engage

**Staging room.** The last room on the route before the target that's safe by intel: not owned by
another player, no towers, no hostile combat creeps in the last 1,500 ticks. If that room isn't
safe, try the one before it. The squad:
1. rallies at home as today;
2. travels to the staging room and gathers there, a few tiles in from the exit to the target
   (towers can't fire across rooms);
3. engages from there.

**Retreat to the staging room**, not home. That saves hundreds of ticks of life per retreat, and
it's where reinforcements and the next wave wait.

**Per-creep pullback.** A member below 50% (or with its TOUGH gone) steps back behind the squad
and out of tower range where it can. Healers put it first. It goes back in once healed. This sits
under the squad-wide states.

**Better squad health.**
- Count members that died this engagement as 0 hits, so a death lowers health.
- Retreat also when any member is below 30% and no healer can reach it, or when damage taken has
  been more than healing for several ticks in a row (track hits lost per tick in creep memory).

**Re-engage** at 90% health **and** enough life left: the members' lowest ticks to live is more
than the walk from staging to the target plus `MIN_FIGHT_TICKS`. Otherwise the squad holds at
staging for the next wave.

**Progress and giving up.** At each engagement, record the total hits of the target's structures
and ramparts (from the room, which we can see then). Progress means that total went down between
engagements.
- After 3 retreats in a row without progress, or after 2 waves wiped out, the directive ends as
  `failed`, with the reason and a journal event (`attackFailed`).
- A manual `cmd.attack` can take `{ persist: true }` to keep going anyway.

**Journal.** New events `squadStaged`, `squadPullback` (rate-limited) and `attackFailed`, added to
[EVENT_JOURNAL.md](EVENT_JOURNAL.md).

**Tests.** Staging room choice, health with deaths, the re-engage rule, the give-up rule.

### Phase 4: Boosts

Needs labs ([LABS.md](LABS.md), roadmap phase 9). LABS.md already plans `boosts` and
`boostRequired` on `SpawnRequest`, and `cmd.attack(room, { boosts: true })`. The attack side:

| Role | Compounds (best first) |
| --- | --- |
| All | TOUGH: `XGHO2` / `GHO2` / `GO`, MOVE: `XZHO2` / `ZHO2` / `ZO` |
| melee | ATTACK: `XUH2O` / `UH2O` / `UH` |
| ranged | RANGED_ATTACK: `XKHO2` / `KHO2` / `KO` |
| healer | HEAL: `XLHO2` / `LHO2` / `LO` |
| dismantler | WORK: `XZH2O` / `ZH2O` / `ZH` |

- **Bodies change with boosts.** A T3 MOVE boost lets 1 MOVE carry 4 parts, which frees body
  slots. So the body is chosen from the compounds in stock when the request is made, and a body
  that counts on boosted MOVE needs `boostRequired` (unboosted, it would crawl).
- **What it buys.** An unboosted 25-WORK dismantler does 1,250 hits a tick. A T3 one with 40
  WORK and 10 boosted MOVE does 8,000. A T3 HEAL part heals 48, and T3 TOUGH takes 30% of the
  damage, so a few boosted healers can hold against towers that would wipe an unboosted squad.
- **The win estimate** from Phase 2 includes boosts, and picks the cheapest tier that wins.
- **Boosting adds to formation time** (moving to the lab, 3 ticks a part to spawn). It goes into
  `formationTicks`.
- **Retreat earlier** with boosted creeps: losing one costs much more than the energy. Unboosting
  before death is in LABS.md.

### Later

- **Tower drain** for `static` rooms our healing can't hold close up: step into the room at the
  edge (towers at range 20+ do 150), take shots, step out to heal, until the towers run dry.
  Needs `storedEnergy` from intel to tell whether they can refill.
- **Breaching**: a path to the targets through walls and ramparts, costed by hits, for
  dismantlers to cut.
- **Avoiding tower range** in movement (a cost matrix from intel tower positions).
- **Quads, kiting** (already on the roadmap).
- **Automatic attacks** (already on the roadmap).

## Separate TODO: learn the enemy's targeting

Not scheduled with the phases above. It's worth it once squads survive long enough to rotate.

**Observe.** `Room.getEventLog()` reports each attack with the attacker's id, the target's id and
the damage. (Check that tower shots appear there.) In the target room, each tick, record
which of our creeps each tower and hostile creep shot, and how that creep compared with the
others: nearest to the shooter, lowest hits, role, most damaged, or the same one all towers chose.

**Classify**, per owner, since a bot tends to behave the same way everywhere:
`Memory.enemyTactics[owner] = { samples, nearest, lowestHits, byRole, focusFire }`, as shares of
the samples. With enough samples, the top one becomes the owner's likely rule.

**Counter**, in the squad's movement:
- **Nearest**: a TOUGH-heavy tank leads and stays closest to the towers. When it drops below
  half, it swaps places with a fresh member (rotation).
- **One unit / focus fire**: keep the targeted role (often healers) back, out of tower range, and
  heal from range 3.
- **Lowest hits**: pull damaged creeps back earlier (raise the pullback threshold).

Tracked as its own item in [TODO.md](TODO.md) (Military). Do it after Phase 3, since the counters
build on pullback and staging.

## Decisions to make

1. **Forming priority.** 92 (above extra haulers) is the proposal. Higher, above replacement miners
   at 98, would risk the economy during long attacks.
2. **Energy gate.** Wait for storage to hold the squad's full cost before the first member? It
   delays the start, but the squad then forms back to back.
3. **Waves.** Send the next wave automatically when the current one makes progress, or only on a
   console command?
4. **Giving up.** 3 retreats without progress or 2 wiped waves, unless `persist`. Are those the
   right numbers?
