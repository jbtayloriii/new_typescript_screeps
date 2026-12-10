# Campaigns — design sketch

Status: sketch, not started. A rethink of attacks: [ATTACKS.md](ATTACKS.md) Phase 1 (intel) is
built and stays; its phases 2–5 become pieces of campaigns (see "How ATTACKS.md fits").

## Goals

- **Plan an attack as a chain of steps** (scout → spawn → group → attack by default), with other
  steps added in: dismantle, starve the towers, wait, and so on.
- **Give it a goal**: "destroy this room's spawns and towers", "destroy every owned structure".
  The campaign is done when the goal is met, not when the room looks empty.
- **Check it before it starts.** A campaign is a draft until `check` passes: the plan makes sense,
  and intel says it can work. Only then can it be started.
- **Spawn from several bases** to form units faster, timed so creeps from near and far bases
  reach the meeting point together.
- **Make it all from the console.** No flags.
- **Show it**: a campaign panel in a room of your choice, and markers in every room the campaign
  knows about (walls to break, the meeting point, objectives where they were last seen).
- Keep the decisions pure and tested, like the rest of the code.

## Concepts

| Term | What it is |
| --- | --- |
| **Campaign** | One goal against one target room. Saved in `Memory.campaigns`, with short ids (`c1`). |
| **Lead base** | The base that runs the campaign: its task controls every campaign creep. The closest suitable base to the meeting point, unless given. |
| **Helper bases** | Other bases that spawn creeps for the campaign's units, to form them faster. They hand each creep over to the lead base. |
| **Goal** | What has to be destroyed. It becomes a list of **objectives** once the room is scouted. |
| **Objective** | One structure the goal needs gone: id, type, last known position and hits, the rampart on it, when it was last seen. |
| **Unit** | A named group of creeps with a make-up, e.g. `main: 3 dismantlers, 1 melee, 1 healer`. Units outlive steps: a unit spawned in one step fights in later ones. |
| **Step** | One stage of the plan, run by some of the units: scout, spawn, group, attack, dismantle, starve... Each ends with an **outcome**. |
| **Plan** | The steps and their order. A **template** (`assault`, `siege`, `drain`) gives a default plan to start from. |
| **Breach** | The walls and ramparts to break, in order, to reach the objectives. Found by scouting. |
| **Meeting point** | Where units gather before entering the target room: a tile in a safe room next to it. |

## Goals and objectives

```ts
type CampaignGoal =
    | { kind: 'spawnsTowers' }                        // spawns and towers
    | { kind: 'allOwned', ramparts?: boolean }        // every owned structure (ramparts only if asked)
    | { kind: 'structures', types: StructureConstant[] };
```

- While the room is visible, the campaign refreshes its objectives from the room: new ones are
  added (they built another spawn), destroyed ones are marked (the room is visible and the
  object is gone).
- **Done** when every objective is destroyed, checked with vision.
- Later goals: `downgrade` (attack the controller until it's unclaimed), `hold` (keep the room
  clear for N ticks).

The general intel ([intel/types.ts](../src/intel/types.ts)) stays small: counts and
`DefenseIntel`. A campaign keeps its own detailed record of its target (objectives, barriers,
towers), because only it needs ids and positions.

## The plan: steps as a graph

A plan is a list of steps. Each step names the steps it comes `after`. By default that's the step
before it, so a plain list runs in order. Steps whose units don't overlap can run at the same
time. That is what lets the healers drain towers while the main unit is still spawning.

```ts
interface CampaignStep {
    readonly id: string;                  // 's1', or a name: 'drain'
    readonly kind: StepKind;              // 'scout' | 'spawn' | 'group' | 'attack' | 'dismantle' | 'starve' | 'wait'
    readonly units: readonly string[];
    readonly after?: readonly string[];   // default: the previous step
    readonly params?: StepParams;         // per kind: see below
    readonly timeout?: number;            // ticks; then the outcome is 'timeout'
    /** Where to go on an outcome other than 'done'. Default: 'abort' the campaign. */
    readonly on?: { readonly [outcome: string]: string | 'skip' | 'abort' };
}
```

- A step **starts** when every step in its `after` is finished: done, or skipped by an `on` rule.
- A step **ends** with an outcome. `done` moves on. Others (`failed`, `timeout`, `stalled`, ...)
  follow `on`: go to another step, skip ahead, or abort.
- The **campaign is done** when its goal is met, whatever step it's in. It **fails** when its
  steps run out without meeting the goal.

**Strategy and tactics are separate.** The plan is strategy: what to do in which order. Moment to
moment fighting stays inside a step: targeting, pulling back hurt creeps, retreating to the
meeting point to heal and going back in. ATTACKS.md Phase 4 covers those. A step can report an
outcome when its tactics give up, e.g. `attack` ends `failed` after 3 retreats with no progress.

**Guards** apply to every step:
- Target in safe mode: every step holds, and units go back to the meeting point, as squads do
  today. Steps continue once it ends.
- Goal met: done.
- Every unit dead and no step left that spawns them: failed.
- A time limit for the whole campaign (`maxTicks`, default about 2 creep lives).

### Templates

```
assault   scout → spawn(main) → group(main) → attack(main)
siege     scout → spawn(main) → group(main) → dismantle(main)
drain     scout ─┬→ spawn(bait) → starve(bait) ─┬→ group(main, bait) → attack(main+bait)
                 └→ spawn(main) ────────────────┘
```

The template also picks unit make-ups from the scouting profile (`attackProfile`, ATTACKS.md
Phase 1): `undefended` → mostly dismantlers and a melee guard; `static` → dismantlers plus
healers sized to the towers; `defended` → fighters sized to the threat. Each can be overridden
from the console.

## Steps

Each step kind is one file with the same shape, so adding a kind means adding a file:

```ts
interface StepDefinition<P, S> {
    /** Problems with the step itself (missing params, units that can't do the job). */
    verify(step, campaign, ctx): CheckResult;
    /** Rough duration and risk for the dry run. */
    estimate(step, campaign, ctx): { ticks: number; notes: string[] };
    /** Called each tick while running: the new step state, and an outcome once it ends. */
    advance(state: S, step, campaign, ctx): { state: S; outcome?: string };
    /** What each unit's creeps do this tick (intents), given the step state. */
    decide(unit, creeps, state: S, step, campaign, ctx): Intent[];
}
```

| Step | Units | Does | Outcomes |
| --- | --- | --- | --- |
| `scout` | a scout (automatic) | Goes to the target, records objectives, barriers and towers, plans the breach and the meeting point. Optionally stays for vision. | `done` once all of that is fresh; `failed` if the room can't be reached |
| `spawn` | the units named | Spawns their creeps across the lead and helper bases, timed to arrive together (see "Spawning from several bases"), at campaign priority (ATTACKS.md Phase 2: energy gate, forming priority, TOUGH). Creeps go straight from their spawn to the meeting point. | `done` when all have spawned; `timeout` |
| `group` | the units named | Meets at the meeting point. Units listed together merge from here on (`main+bait`). | `done` when all are there; with `quorum`, enough of them after a wait |
| `attack` | fighters, healers | Today's squad fighting, aimed at the objectives: creeps first, then the breach, then objectives. | `done` (goal met), `failed` (unit lost, or no progress) |
| `dismantle` | mostly dismantlers, a guard | Dismantlers work through the breach, then the objectives by effective hits (ATTACKS.md Phase 3). The guard stays by them and kills creeps as they spawn. Healers if towers can fire. | `done`, `failed` |
| `starve` | a few healers | Draws tower shots from the edge of the room until the towers run dry (below). | `done` (drained), `stalled` (they refill as fast as we drain), `ignored` (towers don't fire), `failed` |
| `wait` | none | Waits N ticks, or until a tick (e.g. the end of their safe mode cooldown). | `done` |

### Starve

Towers fire anywhere in their room, at 600 damage up to range 5, down to 150 from range 20. Each
shot costs the tower 10 energy, so 1,000 energy is 100 shots.

- **Drain tiles**: tiles just inside the target room on the side facing the meeting point, as far
  from the towers as possible (range 20+ where the room allows). Picked when scouting and shown
  in the visuals.
- **The dance**: a healer steps onto a drain tile and takes the shots. When it's below a
  threshold, it steps back out of the room, heals, and another steps in. With 2 or more, the
  others heal it from range while it stands in the room.
- **Progress** comes from vision (the bait is in the room): the towers' total energy each tick.
  - `done` once every tower is under `params.emptyBelow` (say 100) and their storage can't refill
    them quickly (`DefenseIntel.storedEnergy`);
  - `stalled` if total tower energy hasn't dropped over `params.window` ticks: they refill from
    storage as fast as we drain;
  - `ignored` if the towers don't fire at the bait at all. That's still worth knowing (see the
    targeting TODO in [TODO.md](TODO.md)).
- **Afterwards** the healers join the main unit at `group`, so they aren't wasted.
- **Check**: tower damage at the drain tile against the bait's healing and hits. If one healer
  can't survive a step in, `check` says so.

## Spawning from several bases

One base with one spawn takes 150 ticks per 50-part creep, plus the time to refill its
extensions each time. A 5-creep unit can take 700+ ticks, so the first creep has used half its
life before the last one spawns. Spreading the creeps over several bases' spawns is the biggest
saving there is.

**Which bases help.** By default (`bases: 'auto'`), every base that:
- can reach the meeting point in under `MAX_HELPER_TRAVEL` ticks (say 300), by a route that
  avoids other players' rooms (as claims choose theirs);
- can afford at least one of the units' bodies at full size;
- isn't under attack, and has storage above `HELPER_STORAGE_RESERVE` (say 20k).

`cmd.campaign.bases(id, ['W1N1', 'W2N3'])` sets them by hand. `check` lists what each base will
spawn, and why a base was left out.

**Fixed bodies.** A unit's bodies are fixed when the campaign is checked: by default the size the
lead base can build, or set by hand. A base only spawns creeps whose full body it can afford. So
every creep of a role is the same, wherever it came from, and the checks don't depend on which
base spawned what.

**Assigning creeps to bases** (pure, tested): `allocateSpawns(needs, bases, tick)`. For each creep
the units still need, longest spawn time first, pick the base where it would **reach the meeting
point earliest**:

```
arrival = when one of the base's spawns is free and its energy is ready
        + spawn ticks (3 × parts)
        + travel ticks from that base to the meeting point
```

Each base's spawns and energy are modeled roughly: its spawns' current queues, its campaign
creeps already assigned, and its refill rate. The first estimates come from its energy capacity
and filler count; measured numbers replace them once stats exist (VISUALS.md, "Stats").

**Arriving together.** The unit is ready at `T`, the latest arrival in the assignment. Each creep
then **starts spawning at `T − travel − spawn ticks`**, not as soon as it can. Creeps from nearby
bases spawn later, so nobody waits at the meeting point using up its life. Until its start time,
a creep's request isn't queued, so the base's economy keeps its spawns.

**Keeping it on track.** Assignments are recomputed when the plan changes:
- a creep's spawn starts late: its base was busy, or a home defense took its spawns. It moves
  to another base if one would get it there sooner;
- a helper base comes under attack or drops below its storage reserve: it stops helping, and its
  unspawned creeps move elsewhere;
- replacements for lost creeps are assigned the same way.

**Protecting helpers.** A helper gives at most `HELPER_SPAWN_SHARE` of its spawn time (say half)
to the campaign, and campaign requests never outrank its first miner, harvesters, fillers, first
hauler or home defense. The lead base has no share limit, only the same priority rules.

**Boosts** (ATTACKS.md Phase 5): a boosted role is only assigned to bases with the compounds in
stock and labs to apply them.

**Ownership.** Each creep spawned by a helper is handed over to the lead base, the way finished
claims hand their creeps to the new base (`handoffs` in
[directives/planning.ts](../src/directives/planning.ts)). The lead base's campaign task picks it
up by `memory.campaign` and `memory.unit`. Helpers run a spawn-only campaign task.

## Scouting and the breach

The `scout` step records, while it can see the room:
- objectives (from the goal), with their hits and the rampart on each;
- towers with positions and energy, spawns;
- **barriers**: every wall and rampart, with position and hits (only in the campaign record);
- the terrain, which never changes (from `Game.map.getRoomTerrain`; no vision needed).

**Breach planning** (pure, tested): a shortest path on the 50×50 grid from the entrance (the exit
tiles facing the meeting point) to a tile next to each objective, where
- plain tiles cost 1 and swamps 5, natural walls can't be crossed;
- a wall or rampart costs the ticks to break it: `hits / (dismantle power of the unit)`, plus a
  constant so free tiles are preferred;
- (later) tiles in heavy tower fire cost more.

The barriers on the paths are the breach list, in the order they're met. An objective under a
rampart includes that rampart. Paths to several objectives share their breach: plan to the
first, then from there to the next, closest first.

This is a custom Dijkstra over 2,500 tiles, not `PathFinder`: barrier costs don't fit in a
0–255 cost matrix, and a pure version is easy to test. It only runs when the barriers change (a
breach is broken, they repair or build), so it's cheap.

The breach is planned again whenever the room is visible and the barriers changed: they repair
ramparts during the attack.

## Checking a campaign

`check` runs two kinds of checks and saves the result with a hash of the plan. Any edit sends the
campaign back to `draft`. `start` refuses a campaign whose check isn't current and passing,
unless `{ force: true }`.

**The plan itself:**
- step ids are unique, `after` and `on` point at existing steps, there are no cycles;
- every unit a step uses is defined, and spawned by an earlier `spawn` step;
- no unit is in two steps that can run at the same time (except `group` merging them);
- at least one step can meet the goal (`attack` or `dismantle`, with units that can hit
  structures);
- the steps after a `starve` can still run if it ends `stalled` or `ignored` (an `on` rule, or
  `skip`).

**Against intel and the bases** (warnings unless clearly impossible):
- intel age: older than ATTACK_INTEL_MAX_AGE means the `scout` step must come first;
- the helper bases, and what each will spawn (`allocateSpawns`), with why any base was left out;
- each unit's bodies, their cost, and when the unit will be ready at the meeting point;
- route length and travel time from each base; a safe meeting room on the route;
- the target's safe mode: on now, or charges available (they can turn it on when we arrive);
- tower damage where each step's units will stand, against their healing (ATTACKS.md Phase 3's
  "can we win?");
- breach cost: total hits against the dismantlers' power and lifetime;
- the dry run: walk the graph with each step's `estimate`, and print a timeline. Flag steps whose
  units would be too old by the time they start.

```
> cmd.campaign.check('c1')
c1 drain W3N3 led by W1N1: destroy spawns and towers (2 spawns, 3 towers)
  plan ok
  bases: W1N1 (lead, 2 spawns, 150 ticks away) · W2N3 (2 spawns, 220 ticks away)
         W1N4 left out: 2,300 capacity can't build the dismantler (3,750)
  ! towers: 2,400 energy, storage 180k: starve may stall (on stalled: skip)
  ✓ bait: 2 × healer (12 HEAL) from W1N1, survives the drain tile at 3 × 150 damage
  ✓ main: 3 dismantler, 1 melee, 1 healer, 7,350 energy, 690 spawn ticks
          W1N1: dismantler, melee, healer · W2N3: 2 × dismantler · ready at the meeting point ~420
  ✓ breach: 2 ramparts (310k hits), ~250 ticks with 3 × 25 WORK
  timeline: scout 0–220 · spawn bait 220–330 · starve 330–900 · spawn main 480–900
            group 900–950 · attack 950– (main oldest TTL ~1,200 at start)
  → ready to start: cmd.campaign.start('c1')
```

## Console

```
cmd.campaign.new(room, { goal?, template?, base? })   draft from a template (default assault, spawnsTowers); base = lead base
cmd.campaign.bases(id, bases | 'auto')                 helper bases (default 'auto')
cmd.campaign.show(id)                                  goal, objectives, units, plan, last check
cmd.campaign.list(includeEnded?)
cmd.campaign.unit(id, name, { melee?, ranged?, healer?, dismantler?, tough? })   add or change a unit
cmd.campaign.step(id, kind, { units, after?, params?, on?, timeout?, id? })       add a step
cmd.campaign.removeStep(id, stepId) / removeUnit(id, name)
cmd.campaign.meet(id, room, x, y)                      override the meeting point
cmd.campaign.check(id)                                 verify, estimate, timeline
cmd.campaign.start(id, { force? })
cmd.campaign.pause(id) / resume(id) / abort(id)
cmd.campaign.visuals(id, room?)                        panel in `room` (default: the lead base) + markers
```

Example: drain the towers before a siege.

```
cmd.campaign.new('W3N3', { template: 'siege' })                        // c1: scout, spawn, group, dismantle
cmd.campaign.unit('c1', 'bait', { healer: 2 })
cmd.campaign.step('c1', 'spawn',  { id: 'spawnBait', units: ['bait'], after: ['scout'] })
cmd.campaign.step('c1', 'starve', { id: 'drain', units: ['bait'], after: ['spawnBait'], on: { stalled: 'skip', ignored: 'skip' } })
cmd.campaign.step('c1', 'group',  { id: 'group', units: ['main', 'bait'], after: ['spawn', 'drain'] })   // replaces the template's group
cmd.campaign.check('c1')
cmd.campaign.start('c1')
```

Adding a step with an existing id replaces it, so a template's steps can be changed in place.
`cmd.attack(room, { size })` stays as a shortcut: a new `assault` campaign, checked and started
in one go.

## Visuals

`cmd.campaign.visuals(id, room?)` turns on two things for 200 ticks, like `cmd.visuals`. The
campaign builds plain `DrawCommand`s (pure, tested), and the existing renderer
([visuals/render.ts](../src/visuals/render.ts)) draws them. Room visuals can be drawn in rooms
without vision, so markers show from the last known positions.

**Campaign panel**, in the chosen room's HUD stack:

```
┌ c1 drain → W3N3 · active · tick 81234 ───────┐
│ goal: spawns + towers   3 of 5 left          │
├ Plan ────────────────────────────────────────┤
│ ✓ scout                                      │
│ ✓ spawn bait          ▶ spawn main  3/5      │
│ ▶ starve bait  towers 2,400 → 900 (‑1.2/t)   │
│ ○ group main+bait                            │
│ ○ attack                                     │
├ Units ───────────────────────────────────────┤
│ bait  healer 2/2  92%  ttl 1100              │
│ main  dism 2/3 melee 1/1 healer 0/1  ttl 1380│
├ Spawning (main ready ~t81650) ───────────────┤
│ W1N1  ▶ healer 20/36    next —               │
│ W2N3  ▶ dism 102/150    next —   ‑ on time   │
├ Alerts ──────────────────────────────────────┤
│ ! rampart 21,14 repaired +40k since scouting │
└──────────────────────────────────────────────┘
```

**Markers**, in each room the campaign knows:
- **Target room**: objectives at their last known positions, with type, hits and age (faded once
  older than a scout's visit, crossed out once destroyed); the breach list, numbered in order with
  hits left; the planned paths; tower range rings (5 and 20); the drain tiles.
- **Meeting room**: the meeting point, and which units are there.
- **Helper bases**: a line in their own HUD, if it's on: what they're spawning for the campaign
  and when the next one starts.
- **Creeps**: unit name and role above each campaign creep (`main·D`, `bait·H`).
- **World map** (`Game.map.visual`): each base → meeting room → target, colored by the current
  step, with the creeps on their way.

## How it runs

Like directives: an empire-level planner, then tasks in the bases.

```
console ──► Memory.campaigns ──► planCampaigns (pure, empire) ──► orders per unit ──► campaign task (lead base) ──► intents
                                   ├ advance steps, apply guards               └───► spawn-only task (helpers) ──► spawn requests
                                   ├ refresh objectives and the breach when the target is visible
                                   ├ allocateSpawns: each needed creep → a base and a start tick
                                   └ hand helpers' new creeps to the lead base
```

- **`planCampaigns`** runs after intel, before the bases. It starts steps whose `after` are
  finished, calls each running step's `advance`, applies the guards, and saves the outcomes in
  the campaign's history (also journaled: `campaignStep`, `campaignDone`, `campaignFailed`).
- **The lead base** runs one `campaign` task per campaign it leads. It turns its share of the
  spawn needs into spawn requests, and calls each running step's `decide` for every campaign
  creep, wherever it spawned.
- **Helper bases** run a spawn-only `campaign` task: spawn requests for the creeps assigned to
  them, once each one's start tick comes.
- **Creeps** carry `memory.campaign` and `memory.unit`. So the planner can see which units exist
  and what state they're in. Directives can't today (ATTACKS.md Phase 1, "Simpler than planned").
- **Memory**: campaigns are small, except the barrier list. That's kept to the barriers near the
  breach paths and objectives (say within 5 tiles), not every wall in the room.

## How ATTACKS.md fits

| ATTACKS.md | In campaigns |
| --- | --- |
| Phase 1: intel, profile, scouting ✅ | Used by `scout`, templates and `check`. The `attackPhase` scouting is replaced by the `scout` step. |
| Phase 2: spawn priority, waves, TOUGH | The `spawn` step and unit bodies. Waves become "spawn again" steps, or a unit's `replace` option. |
| Phase 3: composition, dismantlers | Unit make-ups from templates; the dismantler role; the `dismantle` step. |
| Phase 4: staging, retreat, giving up | The meeting point and `group`; retreat and pullback as tactics inside steps; giving up as step outcomes and the campaign time limit. |
| Phase 5: boosts | A unit option (`boosts: true`), checked by `check` against the labs' stock. |
| Targeting-order TODO | Fed by `starve` (`ignored`, who they shoot) and by fights; used by tactics. |

`defend` and `escort` directives keep using the squad task. They don't need plans.

## Suggested order

1. **Model and console, no execution**: `Memory.campaigns`, goals, units, steps, templates,
   `new / show / list / unit / step / check (plan checks only)`, and the campaign panel showing
   the plan.
2. **Scout and breach**: the `scout` step, the campaign's target record, objectives, breach
   planning, the meeting point, and the target-room markers.
3. **`spawn`, `group`, `attack`**: the squad's behavior moved into steps, so `assault` matches
   today's `cmd.attack`. Then `cmd.attack` becomes the shortcut. One base at first.
4. **Several bases**: `allocateSpawns`, arriving together, helper tasks and handoff, `bases` and
   the checks for them.
5. **`dismantle`** and the dismantler role.
6. **`starve`**.
7. **Checks against intel, and the dry-run timeline.**
8. ATTACKS.md phases 2, 4 and 5 as they're needed.

## Open questions

1. **Graph or list?** The sketch uses a graph (`after`), so steps can run at the same time, as
   in `drain`. A plain list is simpler but can't overlap draining with spawning.
2. **Helpers by default?** The sketch makes `auto` the default, so every campaign uses every
   base nearby that can afford it. The other way round, the lead base alone unless `bases` is
   set, is gentler on the economy but slower.
3. **Repeat until done?** Should a campaign that fails a step re-run from `spawn` (a new wave) by
   default, or only with an `on` rule?
4. **Is the room panel enough?** A campaign could also have a panel in the target room itself,
   since that's where you'd be watching.
