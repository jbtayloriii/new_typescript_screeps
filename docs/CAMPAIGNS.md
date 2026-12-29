# Campaigns — design sketch

Status: steps 1–7 of "Suggested order" built (2026-12-09 to 2026-12-11): campaigns can be
planned, checked against intel with a dry-run timeline, shown and deployed, spawning from
several bases and ahead of the nodes that need them, with all six step kinds (`scout`, `group`,
`attack`, `dismantle`, `starve`, `wait`), and `cmd.attack` is now an assault campaign. Step 8's
first part (2026-12-25): ordered bodies with TOUGH sized to the working parts, and the
fighting tactics (health with losses, pullback, retreating for a stranded member, re-engaging
only with life left). Its other parts (reinforcements, the energy gate, boosts) come as
they're needed. The rest is design. A rethink of attacks: [ATTACKS.md](ATTACKS.md) Phase 1
(intel) is built and stays; its phases 2–5 become pieces of campaigns (see "How ATTACKS.md fits").

## Goals

- **Plan an attack as a state machine** of steps (scout → group → attack by default).
  Each step ends with an outcome (success, failed, safe mode, ...) that leads to the next step.
  Other steps can be added: dismantle, starve the towers, wait, and so on.
- **Give it a goal**: "destroy this room's spawns and towers", "destroy every owned structure".
  The campaign is done when the goal is met, not when the room looks empty.
- **Check it before it starts.** A campaign is a draft until `check` passes: the plan makes sense,
  and intel says it can work. Only then can it be started.
- **Deploy it again.** A deployment that doesn't meet the goal sends the campaign back to `ready`,
  to be started again when you choose. It doesn't repeat on its own.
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
| **Unit** | A named group of creeps with a make-up, e.g. `main: 3 dismantlers, 1 melee, 1 healer`. Spawned by the first node that uses it, and kept for later nodes. |
| **Node** | One state of the plan: a step kind (scout, group, attack, dismantle, starve, wait) run by some of the units. It spawns any of its units that don't exist yet. It ends with an **outcome**. |
| **Outcome** | How a node ended: `success`, `failed`, `timeout`, `safeMode`, or one of its kind's own (`stalled`). Each outcome is an edge to the next node. |
| **Plan** | The nodes and their edges: a state machine. A **template** (`assault`, `siege`, `drain`) gives a default plan to start from. |
| **Deployment** | One run of the plan, from `start` until the goal is met or the plan ends back at `ready`. |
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

## Campaign lifecycle

```
         check ok          start
  draft ──────────► ready ───────► active ──goal met──► done
    ▲                 │  ▲           │
    └──── any edit ───┘  └───────────┘
                         plan reaches `ready`, or cmd.campaign.abort

  cmd.campaign.cancel: any state → cancelled
```

- **draft**: being edited. `check` turns it `ready` if it passes.
- **ready**: checked and can be deployed. Any edit sends it back to `draft`.
- **active**: a deployment is running.
- **done**: the goal was met. **cancelled**: given up from the console.

**Back to ready.** When a deployment ends without meeting the goal (a node's outcome leads to
`ready`, or `abort`):
- the plan, units, target record and meeting point are kept;
- the deployment is added to the campaign's **history**: start and end ticks, the path through the
  nodes with each outcome, creeps lost, energy spent, objectives destroyed, the breach progress.
  `show` and `check` print the last one, to help decide what to change;
- surviving creeps go back to the lead base and wait. If the campaign is started again while
  they still have `MIN_REUSE_TTL` ticks to live (say 600), they count towards its units, so
  less has to be spawned. Otherwise they're recycled.

**Deploying again** is `cmd.campaign.start(id)` again. It runs `check` first, since intel and the
bases may have changed. The plan doesn't decide whether to scout again; the `scout` node does:
- with a fresh target record (seen within ATTACK_INTEL_MAX_AGE), it ends `success` at once and
  sends no scout;
- otherwise it scouts as usual.

`check` says which it will be (`intel 300 ticks old: scout skipped` or
`intel 4,000 ticks old: will scout again`).

## The plan: a state machine

A plan is a graph of **nodes**. A deployment begins at the `start` node. Each node runs a step
kind with some units until it ends with an **outcome**. Each outcome is an edge to the node to
run next, or to a special target. One node runs at a time (plus the waiting caused by
`safeMode`, below); spawning overlaps the nodes before the one that needs it (see "Spawning").

```ts
interface CampaignPlan {
    readonly start: string;
    readonly nodes: readonly PlanNode[];
}

interface PlanNode {
    readonly id: string;                   // 'scout', 'drain', ...
    readonly kind: StepKind;               // 'scout' | 'group' | 'attack' | 'dismantle' | 'starve' | 'wait'
    readonly units: readonly string[];
    readonly params?: StepParams;          // per kind: see "Steps"
    readonly timeout?: number;             // ticks; then the outcome is 'timeout'
    /** Outcome → the next node. Outcomes not listed use the defaults below. */
    readonly next?: { readonly [outcome: string]: Target };
}

/** A node id, or: `ready` (end the deployment) or `resume` (back to the interrupted node). */
type Target = string | 'ready' | 'resume';
```

**Rules:**
- When a node ends, the edge for its outcome fires and the next node starts.
- **`ready`** ends the deployment. The campaign goes back to `ready`.
- **`resume`** goes back to the node that was interrupted (see `safeMode` below) and restarts it
  with its saved state.
- **Goal met**, at any point: the campaign is `done`, whatever is running.

**Outcomes every node can have**, and where they go by default:

| Outcome | When | Default edge |
| --- | --- | --- |
| `success` | The step did its job (its own rule, below) | The next node in the list; `ready` if it's the last |
| `failed` | The step can't do its job: its units are gone, or its tactics gave up (e.g. 3 retreats with no progress) | `ready` |
| `timeout` | It ran longer than its `timeout`, including time spent spawning its units | `ready` |
| `safeMode` | The target's safe mode came on, while the node sends units into the target | A built-in `wait` until safe mode ends (units at the meeting point), then `resume` |

Kind-specific outcomes (`stalled`, `ignored`, ...) default to `ready` too. Anything can be
overridden with `next`. For example, a `starve` that stalls can go on to the attack anyway:
`next: { stalled: 'group' }`.

A **time limit** applies to each deployment (`maxTicks`, default about 2 creep lives). Past it,
the running node ends `timeout`.

**Strategy and tactics are separate.** The state machine is strategy: what to do, and what to do
when it goes wrong. Moment-to-moment fighting stays inside a node: targeting, pulling back hurt
creeps, retreating to the meeting point to heal and going back in (ATTACKS.md Phase 4). A node
only reports an outcome when its tactics give up.

### Templates

```
assault   scout ─success→ group(main) ─success→ attack(main)

siege     scout ─success→ group(main) ─success→ dismantle(main)

drain     scout ─success→ starve(bait) ─(any)→ group(main+bait) ─success→ attack(main+bait)
```

All three use the default edges otherwise: `failed` and `timeout` go to `ready`, `safeMode` waits
and resumes. In `drain`, every outcome of `starve` goes to `group`: a stalled, ignored or failed
drain still leaves the attack to do. The main unit spawns while the bait drains the towers (see
"Spawning").

The template also picks unit make-ups from the scouting profile (`attackProfile`, ATTACKS.md
Phase 1): `undefended` → mostly dismantlers and a melee guard; `static` → dismantlers plus
healers sized to the towers; `defended` → fighters sized to the threat. Each can be overridden
from the console.

## Steps

Each step kind is one file with the same shape, so adding a kind means adding a file. Spawning
isn't a step: every node spawns its missing units the same way (next section), and its step only
starts once they exist. `group` is where units usually come from.

```ts
interface StepDefinition<P, S> {
    /** Its own outcomes besides success, failed, timeout and safeMode. */
    readonly outcomes: readonly string[];
    /** Problems with the node itself (missing params, units that can't do the job). */
    verify(node, campaign, ctx): CheckResult;
    /** Rough duration and risk for the dry run. */
    estimate(node, campaign, ctx): { ticks: number; notes: string[] };
    /** Called each tick while running: the new state, and an outcome once it ends. */
    advance(state: S, node, campaign, ctx): { state: S; outcome?: string };
    /** What each unit's creeps do this tick (intents), given the state. */
    decide(unit, creeps, state: S, node, campaign, ctx): Intent[];
}
```

| Step | Units | Does | Outcomes |
| --- | --- | --- | --- |
| `scout` | a scout (automatic) | Goes to the target, records objectives, barriers and towers, plans the breach and the meeting point. Optionally stays for vision. With a fresh target record, ends at once without a scout. | `success` once all of that is fresh; `failed` if the room can't be reached |
| `group` | the units named | Waits for its units to spawn and gathers them at the meeting point. Units listed together merge from here on (`main+bait`). | `success` when all are there; with `quorum`, enough of them after a wait |
| `attack` | fighters, healers | Today's squad fighting, aimed at the objectives: creeps first, then the breach, then objectives. | `success` (its objectives destroyed), `failed` |
| `dismantle` | mostly dismantlers, a guard | Dismantlers work through the breach, then the objectives by effective hits (ATTACKS.md Phase 3). The guard stays by them and kills creeps as they spawn. Healers if towers can fire. | `success`, `failed` |
| `starve` | a few healers | Draws tower shots from the edge of the room until the towers run dry (below). Its healers usually spawn for it. | `success` (drained), `stalled` (they refill as fast as we drain), `ignored` (towers don't fire), `failed` |
| `wait` | the units named, or none | Waits at the meeting point for N ticks, until a tick, or until the target's safe mode ends. | `success` |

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
  - `success` once every tower is under `params.emptyBelow` (say 100) and their storage can't
    refill them quickly (`DefenseIntel.storedEnergy`);
  - `stalled` if total tower energy hasn't dropped over `params.window` ticks: they refill from
    storage as fast as we drain;
  - `ignored` if the towers don't fire at the bait at all. That's still worth knowing (see the
    targeting TODO in [TODO.md](TODO.md)).
- **Afterwards** the healers join the main unit at `group`, so they aren't wasted.
- **Check**: tower damage at the drain tile against the bait's healing and hits. If one healer
  can't survive a step in, `check` says so.

## Spawning

**Every node spawns its missing units.** When a node starts, any of its units without enough
creeps get spawned (surviving creeps from earlier nodes, or the last deployment, count). The
node's step waits until they exist; for `group`, waiting for them *is* the step.

**Spawning ahead.** Waiting until the node starts to begin spawning would waste the time of the
nodes before it. So the planner starts spawning a unit early enough to be ready when the node
that first needs it is expected to start, from the earlier nodes' `estimate`s. In `drain`, the
main unit spawns during the drain:

```
plan:      scout ──► starve(bait) ─────────────► group(main+bait) ──► attack
spawning:       bait ███
                main            ████████████████   (ready when starve is expected to end)
```

Estimates are rough, `starve`'s especially (how fast do they refill?):
- an earlier node ends **early**: `group` waits for the creeps still spawning;
- it runs **late**: creeps already spawned wait at the meeting point, using up their lives. Spawning
  ahead is capped at `MAX_SPAWN_AHEAD` ticks (say 500) before the estimated start, and once a
  unit has started spawning, the estimate is refreshed each tick, so creeps not yet started are
  held back.

`check` and the panel show each unit's spawning: which node it's for, when it starts, and when it
should be ready.

**Bodies and priority** follow ATTACKS.md Phase 2: energy gate, forming priority, TOUGH. Creeps go
straight from their spawn to the meeting point.

### From several bases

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
- **barriers**: the walls, ramparts and other structures the breach goes through, with position
  and hits (only those: every wall in the room would be too much for Memory);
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
ramparts during the attack. "Changed" means a structure in the way appeared or went, an objective
did, the entrance moved, or hits changed by more than a step of about 19% (compared by a hash, so
decay and small repairs don't replan it; the barriers' hits are still updated).

**The approach and the meeting point** (from terrain and intel, no vision needed): the route from
the lead base avoiding other players' rooms (`Game.map.findRoute`), planned again every 1500
ticks or when the lead base changes. The target is entered from the side facing the room before
it on the route; that's the breach's entrance. The meeting point is in the last room on the
route that's safe (not another player's, no keepers, no armed towers, no fighters seen for 500
ticks), stepping back towards the lead base if needed: the walkable tile with the most open
tiles around it, about 5 in from the exit to the next room and near the middle of the widest
exit. A meeting point set with `meet` overrides it (and if its room touches the target, sets the
entrance).

**Drain tiles**, for `starve`: walkable tiles one in from the entrance, next to an exit to step
out by, sorted by their range to the nearest armed tower, farthest first (top 3).

## Checking a campaign

`check` runs two kinds of checks and saves the result with a hash of the plan. Any edit sends the
campaign back to `draft`. `start` refuses a campaign whose check isn't current and passing,
unless `{ force: true }`.

**The state machine:**
- node ids are unique; `start` and every edge target exist (or are `ready` / `resume`);
- every node is reachable from `start`, and every path ends at `ready` or a node that can meet
  the goal;
- every outcome a node's kind can produce has an edge, explicit or default (`show` prints the
  defaults filled in), and `next` names no outcome the kind doesn't have (catches typos);
- an `attack` or `dismantle` node whose `success` goes on to another node only because that node
  is next in the list gets a warning: appending a node after the last one does that silently;
- every unit a node uses is defined, and can be spawned by the bases;
- at least one node can meet the goal (`attack` or `dismantle`, with units that can hit
  structures).

**Against intel and the bases** (warnings unless clearly impossible):
- intel age: whether the `scout` node will scout again or end at once;
- the helper bases, and what each will spawn (`allocateSpawns`), with why any base was left out;
- each unit's bodies, their cost, and when the unit will be ready at the meeting point;
- survivors of the last deployment that would count towards the units;
- route length and travel time from each base; a safe meeting room on the route;
- the target's safe mode: on now, or charges available (they can turn it on when we arrive);
- tower damage where each node's units will stand, against their healing (ATTACKS.md Phase 3's
  "can we win?");
- breach cost: total hits against the dismantlers' power and lifetime;
- the dry run: follow the `success` edges from `start` with each node's `estimate`, place each
  unit's spawning ahead of its first node, and print a timeline. Flag nodes whose units would be
  too old by the time they start.

```
> cmd.campaign.check('c1')
c1 drain W3N3 led by W1N1: destroy spawns and towers (2 spawns, 3 towers)
  last deployment: 2 · ended ready at t80100 (attack failed: 3 retreats) · 4 creeps lost · 1 of 5 destroyed
  plan ok
  intel 300 ticks old: scout skipped
  bases: W1N1 (lead, 2 spawns, 150 ticks away) · W2N3 (2 spawns, 220 ticks away)
         W1N4 left out: 2,300 capacity can't build the dismantler (3,750)
  ! towers: 2,400 energy, storage 180k: starve may stall (stalled → group)
  ✓ bait: 2 × healer (12 HEAL) from W1N1, survives the drain tile at 3 × 150 damage
  ✓ main: 3 dismantler, 1 melee, 1 healer, 7,350 energy, 690 spawn ticks (1 healer left from last time)
          W1N1: dismantler, melee · W2N3: 2 × dismantler · ready at the meeting point ~420
  ✓ breach: 2 ramparts (310k hits), ~250 ticks with 3 × 25 WORK
  timeline: starve 0–680 (bait spawns 0–110) · group 680–730 (main spawns 260–680)
            attack 730– (main oldest TTL ~1,200 at start)
  → ready: cmd.campaign.start('c1')
```

## Console

```
cmd.campaign.new(room, { goal?, template?, base? })   draft from a template (default assault, spawnsTowers); base = lead base
cmd.campaign.show(id)                                  goal, objectives, units, the state machine (defaults filled in), last deployment
cmd.campaign.list(includeEnded?)
cmd.campaign.unit(id, name, { melee?, ranged?, healer?, dismantler?, tough? })   add or change a unit
cmd.campaign.node(id, nodeId, kind, { units, params?, next?, timeout?, after? })  add a node, or replace one with that id;
                                                       after: put it after that node in the list
cmd.campaign.edge(id, nodeId, outcome, target)                           set one edge
cmd.campaign.removeNode(id, nodeId) / removeUnit(id, name)
cmd.campaign.startAt(id, nodeId)                       which node a deployment starts at
cmd.campaign.bases(id, bases | 'auto')                 helper bases (default 'auto')
cmd.campaign.meet(id, room, x, y)                      override the meeting point
cmd.campaign.check(id)                                 verify, estimate, timeline; ready if it passes
cmd.campaign.scout(id, { force? })                     scout the target now (built; the scout step will do this itself)
cmd.campaign.start(id, { force? })                     deploy (again)
cmd.campaign.pause(id) / resume(id)
cmd.campaign.abort(id)                                 end this deployment: back to ready
cmd.campaign.cancel(id)                                give up on the campaign
cmd.campaign.visuals(id, room?)                        panel in `room` (default: the lead base) + markers
```

Example: drain the towers before a siege.

```
cmd.campaign.new('W3N3', { template: 'siege' })     // c1: scout → group → dismantle
cmd.campaign.unit('c1', 'bait', { healer: 2 })
cmd.campaign.node('c1', 'drain', 'starve', { units: ['bait'], after: 'scout',  // scout's success now goes to drain,
    next: { stalled: 'group', ignored: 'group', failed: 'group' } })            // and drain's to group, by list order
cmd.campaign.node('c1', 'group', 'group', { units: ['main', 'bait'] })   // replaces the template's group
cmd.campaign.show('c1')
cmd.campaign.check('c1')
cmd.campaign.start('c1')
```

`show` prints the machine with the defaults filled in:

```
c1 W3N3 [ready] siege, led by W1N1, helpers auto · goal: spawns + towers
  start: scout
  scout       scout                   success → drain
  drain       starve bait             success, stalled, ignored, failed → group     spawns bait
  group       group main+bait         success → dismantle                           spawns main (ahead, during drain)
  dismantle   dismantle main+bait     success → ready
  every node: failed, timeout → ready · safeMode → wait, then resume
```

`cmd.attack(room, { size })` stays as a shortcut: a new `assault` campaign, checked and started
in one go.

## Visuals

`cmd.campaign.visuals(id, room?)` turns on two things for 200 ticks, like `cmd.visuals`. The
campaign builds plain `DrawCommand`s (pure, tested), and the existing renderer
([visuals/render.ts](../src/visuals/render.ts)) draws them. Room visuals can be drawn in rooms
without vision, so markers show from the last known positions.

**Campaign panel**, in the chosen room's HUD stack:

```
┌ c1 drain → W3N3 · active (deployment 3) · tick 81234 ┐
│ goal: spawns + towers   3 of 5 left                  │
├ Plan ────────────────────────────────────────────────┤
│ ✓ scout        success                               │
│ ▶ drain        towers 2,400 → 900 (‑1.2/t)           │
│ ○ group        main spawning ahead 3/5               │
│ ○ attack                                             │
├ Units ───────────────────────────────────────────────┤
│ bait  healer 2/2  92%  ttl 1100                      │
│ main  dism 2/3 melee 1/1 healer 0/1  ttl 1380        │
├ Spawning (main ready ~t81650) ───────────────────────┤
│ W1N1  ▶ healer 20/36    next —                       │
│ W2N3  ▶ dism 102/150    next —   on time             │
├ Alerts ──────────────────────────────────────────────┤
│ ! rampart 21,14 repaired +40k since scouting         │
└──────────────────────────────────────────────────────┘
```

**Markers**, in each room the campaign knows:
- **Target room**: objectives at their last known positions, with type, hits and age (faded once
  older than a scout's visit, crossed out once destroyed); the breach list, numbered in order with
  hits left; the planned paths; tower range rings (5 and 20); the drain tiles.
- **Meeting room**: the meeting point, and which units are there.
- **Helper bases**: a line in their own HUD, if it's on: what they're spawning for the campaign
  and when the next one starts.
- **Creeps**: unit name and role above each campaign creep (`main·D`, `bait·H`).
- **World map** (`Game.map.visual`): each base → meeting room → target, colored by the running
  node, with the creeps on their way.

## How it runs

Like directives: an empire-level planner, then tasks in the bases.

```
console ──► Memory.campaigns ──► planCampaigns (pure, empire) ──► orders per unit ──► campaign task (lead base) ──► intents
                                   ├ advance the running node, fire its edge    └───► spawn-only task (helpers) ──► spawn requests
                                   ├ refresh objectives and the breach when the target is visible
                                   ├ allocateSpawns: each needed creep → a base and a start tick
                                   └ hand helpers' new creeps to the lead base
```

- **`planCampaigns`** runs after intel, before the bases. For each active campaign it checks the
  goal, raises `safeMode` and `timeout` on the running node, calls its `advance`, and fires the
  edge when it ends: starting the next node or ending the deployment. It also decides which units
  spawn now (the running node's missing units, and units spawning ahead for later nodes). Outcomes are saved in the deployment's history and journaled (`campaignNode`,
  `campaignDone`, `campaignReady`).
- **Saved state**: the running node with its step state and start tick, and the interrupted node
  a `resume` will go back to.
- **The lead base** runs one `campaign` task per campaign it leads. It turns its share of the
  spawn needs into spawn requests, and calls each running node's `decide` for every campaign
  creep, wherever it spawned.
- **Helper bases** run a spawn-only `campaign` task: spawn requests for the creeps assigned to
  them, once each one's start tick comes.
- **Creeps** carry `memory.campaign` and `memory.unit`. So the planner can see which units exist
  and what state they're in. Directives can't today (ATTACKS.md Phase 1, "Simpler than planned").
- **Memory**: campaigns are small, except the barrier list and the history. Barriers are kept to
  those near the breach paths and objectives (say within 5 tiles), not every wall in the room;
  the history keeps the last 5 deployments.

## How ATTACKS.md fits

| ATTACKS.md | In campaigns |
| --- | --- |
| Phase 1: intel, profile, scouting ✅ | Used by `scout`, templates and `check`. The `attackPhase` scouting is replaced by the `scout` node, which skips itself with fresh intel. |
| Phase 2: spawn priority, waves, TOUGH | Spawning in nodes, spawning ahead, and unit bodies. Waves become deploying again from `ready`, with survivors counted. |
| Phase 3: composition, dismantlers | Unit make-ups from templates; the dismantler role; the `dismantle` step. |
| Phase 4: staging, retreat, giving up | The meeting point and `group`; retreat and pullback as tactics inside nodes; giving up as `failed` outcomes and the deployment time limit. |
| Phase 5: boosts | A unit option (`boosts: true`), checked by `check` against the labs' stock. |
| Targeting-order TODO | Fed by `starve` (`ignored`, who they shoot) and by fights; used by tactics. |

`defend` and `escort` directives keep using the squad task. They don't need plans.

## Suggested order

1. ✅ **Model and console, no execution** (2026-12-09, [campaigns/](../src/campaigns/)):
   `Memory.campaigns`, the lifecycle up to `ready`, goals, units, nodes and edges, templates
   (units sized from `attackProfile`), `new / show / list / unit / removeUnit / node / removeNode
   / edge / startAt / bases / meet / check (state machine checks only) / cancel / visuals`, and
   the campaign panel showing the plan (in the chosen room's HUD stack, or alone in a room that
   isn't a base). Not yet: `start`, `pause`, `resume`, `abort` (step 3).
   **Simpler than planned:** the step kinds' metadata (outcomes, units, parameters) lives in one
   file, [campaigns/steps.ts](../src/campaigns/steps.ts); each kind gets its own file once it has
   `advance` and `decide`. **Added:** `node(..., { after })`, since the list order decides default
   `success` edges, and the fall-through warning above.
2. ✅ **Scout and breach** (2026-12-09): the campaign's target record
   ([campaigns/target.ts](../src/campaigns/target.ts)), objectives, breach planning
   ([campaigns/breach.ts](../src/campaigns/breach.ts)), the approach and meeting point
   ([campaigns/meeting.ts](../src/campaigns/meeting.ts)), `cmd.campaign.scout`, the target summary
   in `show`, `check` and the panel, and the markers in the target and meeting rooms
   ([campaigns/markers.ts](../src/campaigns/markers.ts)).
   **Different from planned:** the record refreshes whenever the target is visible, whatever
   made it visible, so the `scout` step's own runtime (send a scout unless the record is fresh,
   then end) comes with the state machine in step 3; until then `cmd.campaign.scout(id)` sends
   one. Only the breach's barriers are stored, not every wall. Free paths are taken before any
   breach, so several objectives behind one rampart share it; only paths that break something
   are kept for the markers. **Fixed on the way:** an enemy controller counted as an attackable
   hostile structure in intel, so attack directives on owned rooms never finished.
3. ✅ **`group`, `attack`, `wait`** (2026-12-10): the state machine running
   ([campaigns/run.ts](../src/campaigns/run.ts): edges, `safeMode` and `resume`, timeouts, the
   goal, back to `ready` with history and survivors), the step kinds
   ([campaigns/kinds/](../src/campaigns/kinds/)), the lead base's `campaign` task
   ([campaigns/campaign_task.ts](../src/campaigns/campaign_task.ts)), `start`, `pause`, `resume`,
   `abort`, and `cmd.attack` as the shortcut (size given: the squad's make-up; else from intel).
   One base. A node spawns its units' missing creeps when it starts, until all exist once (it
   doesn't replace creeps lost later), at the attack priority, then the forming priority once
   one exists.
   **Different from planned:**
   - The dismantler role came early (WORK/MOVE bodies, a `dismantle` intent): `assault` already
     gives undefended targets dismantlers, so `attack` uses them on the breach and objectives.
     The `dismantle` and `starve` steps are `check` problems until steps 5 and 6.
   - Past the deployment time limit (2 creep lives) the deployment ends straight away, rather
     than the running node ending `timeout`: an edge can't keep it going.
   - `group` defaults to a quorum of half after RALLY_TIMEOUT, as squads do; `quorum: 1` waits
     for everyone.
   - `attack` only retreats with a healer alive (there's nothing to heal it otherwise), and gives
     up (`failed`) after 3 retreats in a row that didn't break 5% of what's left.
   - The history records creeps spawned, lost and left, not energy spent.
   - Added `pause` and `resume`; the pause doesn't count towards time limits.
   - Attack directives keep running if any were made before; `defend` and `escort` still use the
     squad task. Removing the attack mission from the squad task is cleanup for later.
4. ✅ **Several bases** (2026-12-11, [campaigns/spawning.ts](../src/campaigns/spawning.ts)):
   `allocateSpawns`, arriving together, helper tasks and handoff, `bases` and the checks for them.
   **Different from planned:**
   - The plan is stored as **spawn slots** on the running node (`NodeRun.spawns`: unit, role,
     base, start tick); each creep carries its slot in `memory.slot`, so a slot is done once its
     creep exists. Slots are planned again only when the missing creeps change (one died while
     forming), a slot is 100 ticks past its start (`LATE_GRACE`), or its base stopped qualifying;
     not whenever another base would now be a little sooner.
   - Bodies are fixed at the lead base's energy capacity **when the deployment starts**
     (`bodyEnergy`), not at `check`, and can't be set by hand yet. `check` shows them, and a
     role the lead base can't build is a problem.
   - The models are rough: travel is 50 ticks a room on the route (25 inside the meeting room),
     and a base refills its whole capacity in 100 ticks; no filler counts or stats yet.
   - The helper share is kept by booking a helper's spawn for twice the spawn time in the
     allocation, not by measuring what it actually gave.
   - A hand-set `bases` list skips the distance and storage rules; under attack, no route, no
     spawns or too little capacity still leave a base out.
   - Every campaign request is at the forming priority (88, falling by one per slot), replacing
     step 3's attack priority until one creep exists. That keeps them below first miner,
     harvesters, fillers, first hauler, home defense and extra haulers in every base.
   - During a safe mode wait, the interrupted node's slots are planned in the last 300 ticks
     (`SAFE_MODE_SPAWN_LEAD`), so its units are ready when it resumes.
   - Handed-over creeps join the lead's campaign task in the base tick, before orphans are
     assigned, keeping their memory.
   - Still only the running node spawns: spawning ahead for later nodes needs the estimates
     (step 7). No boosts.
5. ✅ **`dismantle`** and the dismantler role (2026-12-11,
   [campaigns/kinds/dismantle.ts](../src/campaigns/kinds/dismantle.ts)). The role came in step 3,
   so this is the step: dismantlers break the breach in order, then the objectives by tier
   (towers, spawns, extensions, the rest) and within a tier by **effective hits** (hits plus their
   rampart's), a covered objective's rampart first. All dismantlers work the structure picked from
   the lead dismantler's position. The guard (melee, ranged) takes hostile creeps within 5 of a
   dismantler and otherwise hits the same structure; healers stay within 2 of the lead
   dismantler. Moving out together and retreating to heal are shared with `attack`. The `siege`
   template now passes `check`.
   **Different from planned:**
   - `failed` also when its dismantlers are all gone (and its units had any), not only when every
     creep is: a guard alone can't take a base apart.
   - "Healers if towers can fire" is a `check` warning: a `dismantle` node without healers while
     the target record last saw towers with energy. The intel checks proper are step 7.
   - `attack`'s dismantlers still use the old target order (closest in tier); only `dismantle`
     sorts by effective hits.
6. ✅ **`starve`** (2026-12-11, [campaigns/kinds/starve.ts](../src/campaigns/kinds/starve.ts)).
   The dance: every creep that's healthy stands on a drain tile (spread over the record's drain
   tiles); one in the room below 50% of its hits steps across the border to the tile one in from
   the neighbouring room's edge, and goes back at 90%. Healers heal in place, themselves first,
   then the most hurt within 3, and never walk into the room to do it. Progress comes from the
   towers' energy while the room is visible: `success` once every tower is under `emptyBelow`
   (default 100) or there are no towers; `stalled` once it hasn't reached a new low for `window`
   ticks (default 300) after a shot was seen; `ignored` after 50 ticks in the room without one
   (tower energy falling, or a creep in the room hurt); `failed` once its creeps are gone. `show`
   and the panel show the towers' energy (first seen → now, lowest) and who's healing outside.
   `check` (with bases) shows the armed towers' damage at the best drain tile against one
   healer's healing and hits, and it's a problem if the healer would die within 3 ticks. The
   `drain` template now passes `check`, and since every kind runs, the "can't run yet" problem
   (`notYet`) is gone.
   **Different from planned:**
   - `success` doesn't wait for their storage to be low: towers all under `emptyBelow` is
     success, and the note says how much they have stored. If they refill as fast as we drain,
     the towers never get that low, and that's `stalled`.
   - The survival check counts one healer's own healing only: not the others healing it, TOUGH
     or boosts. It uses the target record's tower energy, so it's only as fresh as the scouting.
7. ✅ **Checks against intel, and the dry-run timeline** (2026-12-11,
   [campaigns/forecast.ts](../src/campaigns/forecast.ts)). Each kind has an estimate (ticks
   from now, or left for a running node, capped by its timeout). With the world and the bases,
   `check` adds to the spawning preview:
   - survivors that count towards the units;
   - the target's safe mode: on now, or charges ready (intel now records another player's safe
     mode charges and cooldown);
   - tower damage where `attack` and `dismantle` units fight against their healing. Towers focus
     one creep, and all the healing goes to it: fine if they outheal it; a warning if creeps die
     while they break what's there (or only after); a problem if a creep dies within 5 ticks, or
     they'd all die before breaking it;
   - a target never seen: a warning that its defenses aren't checked yet;
   - a breach that takes half a creep's life or more, and a `starve` whose towers their storage
     (10k+) may keep full, naming where `stalled` goes;
   - the dry run: the `success` path with each node's estimate, each unit spawning ahead of the
     node that first needs it (at most 500 ticks ahead), nodes waiting for late units, the oldest
     creep's life left at each node (flagged under 300), a node that can't end by itself, and a
     run past the deployment limit. Printed as one `timeline:` line.

   **Spawning ahead** runs too: once the running node and any between it and the next node with
   new units are expected to end within the time those units take to spawn and reach the meeting
   point (capped at 500 ticks), their slots are planned (`Deployment.ahead`) and spawned after
   the running node's own; they become that node's slots when it starts. `show` and the panel
   list them. **Fixed on the way:** a scout node has no units, so it's `formed` from its first
   tick, and the campaign task skipped every request for formed nodes, the scout's included: the
   scout never spawned (since step 3).
   **Different from planned:**
   - The estimates live in one file, not in each step kind's, and are rough: `scout` is the
     straight-line rooms × 50; `group` 25 ticks once everyone's there; `attack` and `dismantle` a
     room's walk plus what's left to break at the units' power (no fighting, no retreats);
     `starve` the fullest tower's shots × 1.5 for the dance.
   - The dry run plans each unit's spawning on its own from now, so units sharing spawns come
     out a little early.
   - Spawning ahead looks one node ahead and plans once; if the running node runs long, creeps
     already spawned wait at the meeting point (the estimate isn't refreshed to hold back the
     rest). It's dropped if the next node with new units changes.
   - The output is shorter than the sketch above: the breach is already in the target summary,
     so it's only repeated as a warning when it's long.

   **Fixed after the first live test** (2026-12-13, W12S12: 2 towers, 4 creeps lost in 32 ticks
   at the edge, no damage done):
   - Fighters in the target room fought any hostile creep before the breach, workers behind the
     walls included; with no path to them inside the room, the pathfinder took them back out
     through the next room, over and over. Now only creeps within 3 tiles (as for fighting back
     on the way), then the breach and the objectives.
   - The leader waited outside for "stragglers" that were already fighting in the target room:
     range across rooms was Infinity. Range now counts across borders, and members in the target
     room are ahead, not stragglers.
   - `check` had run before anyone had seen the room, so nothing was checked against the towers.
     A `scout` node's success now runs the intel checks again, and a problem fails it (`ruled out
     after scouting: …`, back to `ready` by default) before the units go in.
   - The tower check summed the units' hits (a slow wear: a warning); towers focus one creep, and
     W12S12 killed one every ~6 ticks. It's per creep now (see above).
8. ATTACKS.md phases 2, 4 and 5 as they're needed. **Built** (2026-12-25), after the W12S12
   test (2 towers killed a creep every ~6 ticks):
   - **Body order** (`MILITARY_PART_ORDER`, an `order` on `BodyPattern`): TOUGH, the working parts
     (WORK, ATTACK, RANGED_ATTACK), MOVE, then HEAL. Damage takes parts from the front, so a
     creep loses TOUGH first and MOVE last, and healers heal until they're nearly dead. Squads
     and home defense use it too (`SQUAD_BODIES`).
   - **TOUGH sized to the body** (`unitParts` in [campaigns/units.ts](../src/campaigns/units.ts)):
     a `tough` unit's creeps get one TOUGH per 3 working parts (melee, dismantlers) or per 4
     (ranged, healers), rounded up, and a MOVE for every other part, as many working parts as
     the energy, the role's usual cap and 50 parts allow. It was a fixed 3 TOUGH + 3 MOVE in front
     of the pattern.
   - **Health with losses** (`attack` and `dismantle`, `advanceAssault`): the members' max hits
     when they go in are saved (`strength`), and health while engaged is measured against them,
     so a member that dies counts as 0 instead of raising the average. Recorded again each time
     they go back in.
   - **Pullback** (`nextPulled`, `pullback`): with a healer alive, a member in the target room
     below 50% (`PULLBACK_BELOW`) pulls back to `pullbackPost`, across the border from the
     entrance's best drain tile and two tiles in (out of the towers' reach, off the exit tiles),
     until 90%. If none of the pulled back members can heal, a medic (the first healer by name)
     goes with them. Healers there heal themselves first, then the most hurt in reach; the
     healers still fighting heal pulled back members in the room as they leave (the most hurt
     first, as always). The leader and the stragglers check count only the members still
     fighting.
   - **Stranded members** (`stranded`): the whole unit also retreats when a member in the target
     room below 30% (`CRITICAL_BELOW`) isn't a healer and no healer is within 3. `show` and the
     panel say why it retreated (`formatAssault`).
   - **Re-engaging with life left** (`tooOld`): while retreating, if the oldest member can't walk
     from the meeting point to the focus (`walkInTicks`: tiles, at full speed) and fight
     `MIN_FIGHT_TICKS` (300), the node ends `failed` ("too old to go back in"), which goes to
     `ready` by default.

   **Different from planned:**
   - Pulled back creeps leave the room rather than stepping behind the squad inside it: towers
     reach every tile of their room, so across the border is the only cover.
   - No retreat on "damage taken more than healing for several ticks": a unit tanking towers
     loses a little every tick even when it's winning. Pullback and the stranded rule cover the
     creeps that would die first.
   - No `squadPullback` journal event yet; the running node's line in `show` lists who's pulled
     back.
   - Still to come with step 8: reinforcements for creeps lost after a node forms (a
     `REINFORCE_PRIORITY` with a life check), the energy gate before the first creep, the
     formation time in the journal, and boosts (needs labs).

## Decisions

Made on 2026-12-09:

1. **The plan is a graph**, run as a state machine: each outcome of a node is an edge to the next
   node.
2. **Helper bases are on by default** (`bases: 'auto'`).
3. **No automatic repeat.** A deployment that doesn't meet the goal sends the campaign back to
   `ready`, to be started again by hand. The `scout` node decides whether to scout again from the
   intel's age.
4. **The panel goes in a room you choose.** A panel in the target room itself is a follow-up
   (below).
5. **Spawning is part of the nodes**, not a step of its own (2026-12-09). A node spawns the units
   it's missing, and spawning ahead overlaps it with the nodes before. That keeps the templates
   straight lines: `drain` needs no parallel branches.

## Later

- **Parallel branches**: an edge starting several nodes at once, and a node waiting for several
  to end. Only for work that's really parallel: bait drawing fire on one side while dismantlers
  breach the other, or a guard holding the meeting room during the attack. `next` would take a
  list of targets, so saved plans don't need to change.
- **A panel in the target room**, since that's where you'd be watching the fight.
- **Redeploying on its own**: an option to start again from `ready` automatically, e.g. once the
  bases have the energy back, with a limit on how many times.
