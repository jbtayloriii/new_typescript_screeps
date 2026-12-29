# Typescript Screeps code

For planned work, see [docs/ROADMAP.md](../docs/ROADMAP.md).

## Overview

The empire is split into these pieces:

- **Headquarters** ([headquarters.ts](headquarters.ts)): A global singleton that creates a `Base`
  for each owned room with a spawn. Each tick it groups all creeps by `memory.baseRoomName`
  (wherever they are) and runs each base with its creeps. Creeps whose base is unknown are
  moved to the base in their current room, or else the first base.

- **Base** ([base/](base/)): A single owned room. A `Base` object lives across ticks but stores
  only its room name, and reads everything else fresh each tick (game objects and `Memory`
  references go stale between ticks). All of its decisions are pure functions in
  [base/base_tick.ts](base/base_tick.ts); `Base` only applies their results to Memory and the
  game.

- **Tasks** ([tasks/](tasks/)): A task is a single goal, such as harvesting a source, that owns
  some creeps and decides what they do. A task has two parts:
  - **Saved state**: a `TaskMemory` entry in `Memory.tasks[baseRoomName]` with a unique name
    (from `Memory.nextTaskId`), its type, and any type-specific fields like `sourceId`.
    [tasks/task_store.ts](tasks/task_store.ts) reads and writes these.
  - **Behavior**: a stateless `TaskDefinition` for its type, looked up in
    [tasks/registry.ts](tasks/registry.ts). All three functions are pure:
    - `getSpawnRequests(task, ctx)`: one request (priority and body pattern) per creep the task
      still needs.
    - `decide(task, ctx)`: intents for the task's creeps this tick, including `setCreepMemory`
      for state changes.
    - `isDone(task, ctx)`: whether the task is finished and should be removed.

  Since tasks are plain memory plus stateless definitions, nothing needs rebuilding after a
  global reset.

  **Creeps and tasks are linked one way**: `creep.memory.taskName` is the only saved link, and
  tasks never store their creeps. Each tick, [tasks/creep_assignment.ts](tasks/creep_assignment.ts)
  groups the base's creeps by `taskName` and gives each task its list, including creeps still
  spawning. Dead creeps simply drop out. **Orphans** (a `taskName` that matches no task, e.g.
  after a task finishes) fill the highest-priority open spawn request whose *minimal* body they
  have (so a 1-`WORK` harvester can become a hauler, but not a miner), taking that request's
  initial memory. Otherwise creeps with `WORK` and `CARRY` join the upgrade task, and the rest
  are recycled at a spawn.

  Every task gets a `TaskContext`: the world and home room snapshots, its creeps, the base's
  memory and other tasks, an economy summary ([tasks/economy.ts](tasks/economy.ts)) and room
  intel.

  Current task types:

  | Task | Creeps | What they do |
  |---|---|---|
  | `mine` (one per source) | harvesters (at most 2, never more than the source's open tiles), then 1 miner (`5×WORK + MOVE`) once affordable, replaced early | see "Mining" below |
  | `haul` (once a source has a container or a miner) | CARRY sized to those sources × path distance, plus a hauler while a mine has 1500+ energy waiting; retiring haulers replaced early | collect from source containers and dropped energy; deliver |
  | `upgrade` | WORK parts sized to spare income (only part of it while storage is below 20k; + storage bonus above), at least 1. Static upgraders, one per upgrade spot; when the spots can't hold the budget, overflow upgraders, one per overflow spot | gather energy (controller container before storage), upgrade the controller. Overflow upgraders walk between storage and their spot near the controller |
  | `build` (while there are sites) | 1–3, by remaining work | gather energy, build the most important site (build priority order), closest among equals; done when none are left |
  | `repair` | 1 | repair critical structures, then damaged ones, then the weakest wall/rampart below its RCL target (only walls in the base layout); else upgrade |
  | `scout` (routine, from RCL 2) | one `[MOVE]`, only while a nearby room's intel is stale | visit rooms within 2 exits whose intel is missing or old, closest first |
  | `processPower` (RCL 8 with a power spawn and a storage) | one operator (16 `CARRY`, 1 `MOVE`), only with power in storage and 100k energy | carry power and energy from storage to the power spawn, standing between them; stop below 60k energy. The power spawn processes whatever it holds |
  | `highwayScout` (per highwayScout directive) | one `[MOVE]` scout, only without an observer | see the highway rooms in reach regularly, to find power banks; see "Highway scouting" below |
  | `powerHarvest` (per powerHarvest directive) | up to three pairs of an attacker and a healer, replaced only while the bank needs it, then a hauler per 1,250 power | break the power bank and bring its power to storage; see "Power harvesting" below |
  | `scout` (per scout directive) | one `[MOVE]` | go to the directive's room until it's been seen |
  | `remoteMine` (one per remote mine directive) | a miner per source, haulers, and (from 1300 capacity) a reserver | mine the remote room's sources and haul the energy home; see "Remote mining" below |
  | `claim` (one per claim directive) | a claimer, then 2 pioneers | claim the controller (clearing someone else's reservation first), then build the first spawn |
  | `squad` (one per attack, defend or escort directive) | melee, ranged and healers by mission and size | rally, move out together, fight; see "Military" below |

  "Gather energy" means: ruins, then storage, then the controller container, then other
  containers, then harvesting the source with the most free tiles. A source's tiles are taken by
  creeps next to it or heading to it; if every source is full, the creep waits rather than
  crowding in. A creep already next to a source always harvests it. A worker spending its energy
  while standing next to a source steps to a free tile that keeps its target in range, so it
  doesn't block the harvest tile. "Deliver" means: spawns and extensions,
  then towers, then the controller container, then storage.

  **Mining** ([tasks/mine_task.ts](tasks/mine_task.ts)): each source has one `mine` task for its
  whole life, which adapts as the base grows:
  - At RCL 1: harvesters that harvest and walk the energy back. Once the source's container
    exists and the base has a hauler, one harvester parks on the container and keeps harvesting:
    when it's full, the extra drops into the container under it.
  - From RCL 2: miners sized to the energy capacity. The full miner (5 `WORK`, from 550 capacity)
    works a source alone. Before that, smaller miners (2 `WORK` at 300) share it, one per open
    tile and at most 3, until they add up to 5 `WORK`. The first parks on the container tile (drop
    mining without one). When a miner is working, the task releases its harvesters, which are
    adopted as haulers.
  - Once miners work the base's sources, builders, repairers and upgraders stop harvesting and take
    the miners' energy from containers and the ground, so the source's tiles stay free for miners.
  - On collapse (nobody at the source and not enough energy for the miner it would spawn): one
    urgent harvester to recover with. Without miners at work, other creeps harvest again.

  **Remote mining** ([tasks/remote_mine_task.ts](tasks/remote_mine_task.ts)):
  - Unreserved: 3-`WORK` miners drop mine (sources give 5 energy/tick); haulers are sized from
    the measured path length to each source.
  - Reserved (a `[CLAIM, MOVE]×2` reserver from 1300 capacity, sent whenever the reservation is
    below 3000 ticks): sources give 10/tick, miners are `5W 1C 3M`, and each source gets a
    container that its miner builds and repairs.
  - Roads ([tasks/remote_roads.ts](tasks/remote_roads.ts)): none while the remote is new; swamp
    tiles once it has held for 3000 ticks with spare income; all tiles once it's also reserved.
    The route is planned once by the base survey. Haulers then carry a `WORK` part and build or
    repair road tiles as they walk.
  - Hostiles, or an Invader core in the room, pause the remote: no spawning, and creeps go home
    until it has been clear for a while. NPC invaders and cores also trigger an automatic
    `defend` directive (see "Military" below). A leftover reservation by someone else is cleared
    by the reserver with `attackController`.

  **Remote rooms** ([tasks/remote_selection.ts](tasks/remote_selection.ts)): once a miner works one of the base's sources, with
  ≥ 800 energy capacity (2 rooms from 1300), the empire planner picks adjacent rooms from intel
  that are unowned, not reserved by others, without source keepers and without recent hostiles,
  and creates automatic remote-mining directives for them. Manual remote directives count
  against the same limit.

- **Spawning** ([spawning/](spawning/)): `planSpawns` gives idle spawns the highest-priority
  requests from all tasks. A body is a fixed `base` (e.g. a miner's 5 `WORK` + `MOVE`) plus a
  repeated pattern, sized to the room's full energy capacity, or to the energy available now for
  urgent requests. If the top request isn't affordable yet, spawning waits rather than spending
  energy on lower-priority requests. Requests the room can never afford are skipped.

- **Room intel** ([intel/](intel/)): `Headquarters` records every visible room into
  `Memory.intel` at most every 25 ticks (sources, controller owner/reservation, keeper lairs,
  hostiles and when they were last seen), so decisions can use rooms without vision. Combat
  hostiles (`isCombatHostile`) are fighters, plus dismantlers (WORK without CARRY) outside their
  owner's rooms. Rooms another player owns also get `defense`: towers and their energy, spawns,
  ramparts (and the weakest one over a spawn or tower), the creeps' combat parts, and stored
  energy.

- **Defense** ([defense/](defense/)): towers attack healers first, then attackers; heal my damaged
  creeps; and, keeping 500 energy in reserve, repair damaged structures and then the weakest
  wall/rampart below its RCL target (only walls in the base layout, not ones a previous owner
  left), but first any rampart about to decay away. Safe mode
  ([defense/safe_mode.ts](defense/safe_mode.ts)) is kept for when the base is about to fall:
  hostiles within 3 of a spawn or tower can destroy it (and the rampart over it) within 50 ticks
  and the towers can't kill them first, or a claimer reaches the controller (which would block
  safe mode) while hostiles that can damage structures are in the room. Activations are logged
  to `Memory.log` with the reason.

- **Highway scouting** ([highways/highways.ts](highways/highways.ts), design in
  [docs/POWER.md](../docs/POWER.md)): an RCL 8 base with a power spawn or an observer watches the
  highway rooms (the ones between sectors) it can walk to within 350 ticks. The base survey searches
  one path a tick, avoiding other players' and source keeper rooms, and saves its length and the
  exit tile of each room in `BaseMemory.highways`. The task points the observer at the room unseen
  for longest (each at most every 100 ticks), or sends a scout along the paths until there is one.
  Power banks seen in any room are kept in its intel. `cmd.highways()` shows the rooms and banks.

- **Power harvesting** ([highways/harvest.ts](highways/harvest.ts),
  [directives/power_harvest_phases.ts](directives/power_harvest_phases.ts), design in
  [docs/POWER.md](../docs/POWER.md)): an RCL 8 base with a power spawn and highway scouting on
  starts on a good bank by itself, one at a time
  ([directives/power_harvest_selection.ts](directives/power_harvest_selection.ts)).
  `cmd.powerHarvest(room)` does it by hand. Both first check the bank's power and time left and the base's energy; `{ check: true }` only shows the plan,
  `{ force: true }` skips the checks that aren't about whether it's possible. Pairs work at fixed
  stations around the bank, everyone follows the highway path saved on the directive, and the
  directive goes from breaking to hauling to done. Fighters near the bank cancel it. Cancelling a harvest rules out
  its bank; cancelling the base's highwayScout directive stops automatic harvests.

- **Event journal** ([journal/](journal/)): major events (attack, defend, escort, claim and
  power harvest directives starting and ending, claim phases, power banks breaking, squads moving out, retreating and arriving,
  safe modes, structures lost while defending a base) are kept in memory segment 90, so scripts
  can find and save the room history for them. Pure code records them with `recordEvent` intents.
  `cmd.journal(count, room)` shows them. See [docs/EVENT_JOURNAL.md](../docs/EVENT_JOURNAL.md).

- **Base survey** ([base/survey.ts](base/survey.ts)): measures things that need game APIs once and
  saves them in `BaseMemory`: path lengths from the spawn to each source and each remote source
  (for hauler counts and miner replacement timing), the controller container's tile, and a road
  route to each remote room.

- **Directives** ([directives/](directives/)): empire-level goals, such as "remote mine W1N2",
  "scout W5N5", "claim W2N3" or "attack W3N3", saved in `Memory.directives` under short ids (`d3`). They come
  from three places and all take the same path, directive → a task in the assigned base → intents:
  - **Automatic**: each statically mining base gets remote-mining directives for good adjacent
    rooms (see "Remote rooms" above), and a `defend` directive when NPC invaders show up in one.
  - **Console**: `cmd.remoteMine(room)`, `cmd.scout(room)`, `cmd.claim(room, { x, y, force })`,
    `cmd.evaluate(room, { x, y })` (a claim dry run),
    `cmd.attack(room, { size })`, `cmd.defend(room, { size })`, `cmd.escort(id, { size })`,
    `cmd.highwayScout(base)`, `cmd.highways()`, `cmd.powerHarvest(room, { check, force })`, `cmd.list()`, `cmd.cancel(id)` and `cmd.help()` ([directives/commands.ts](directives/commands.ts)).
    Each room command takes an optional `{ base }`; otherwise the closest suitable base takes it.
  - **Flags**: yellow = remote mine, white = scout, purple = claim (the first spawn goes on the
    flag). Removing the flag cancels the directive, and the flag is removed when it's done.

  Each tick, `planDirectives` ([directives/planning.ts](directives/planning.ts)) turns flags into
  directives, finishes directives whose goal is met or impossible, assigns pending ones to the
  closest base within 10 rooms (claims also need spare GCL, military directives 550 energy
  capacity), moves claims through their phases, and creates the automatic
  remote-mining and defend directives. A directive you cancel isn't recreated automatically.
  Bases run one task per active directive assigned to them (`remoteMine`, a `scout` with a
  target room, `claim`, or a `squad`) and drop the task when the directive ends. Routine base work (mining, hauling, upgrading, building, repairing and the
  adjacent-room scout) stays automatic per base, without directives.

  **Claiming** (design in [docs/EXPANSION.md](../docs/EXPANSION.md)): a claim goes through phases
  ([directives/claim_phases.ts](directives/claim_phases.ts)), shown in `cmd.list`:
  - **scouting**: a `[MOVE]` scout goes to the room, unless its intel is newer than the claim.
    The scout then stays there for vision.
  - **evaluating**: room checks ([directives/claim_evaluation.ts](directives/claim_evaluation.ts)):
    no controller, owned by another player, a different room status, no route avoiding other
    players' rooms, or no spawn tile cancel; player hostiles hold. Then the spawn position
    ([directives/spawn_position.ts](directives/spawn_position.ts)): walking distance to sources
    and controller plus an exit penalty, with the best candidates checked to fit the whole
    layout. The route and evaluation are saved on the directive. Last, base readiness (RCL 4,
    1,300 capacity, 10k storage, not under attack, one claim at a time, route under 500 ticks)
    holds the claim with a reason, unless `force`.
  - **claiming**: a claimer (`[CLAIM, MOVE×5]` at full size) follows the planned route room by
    room and claims the controller (clearing a reservation first). After 3 claimers die, the
    claim is cancelled.
  - **building**: pioneers (one per open tile at each source, at most 2 per source) place and
    build the first spawn, upgrading first if the controller is close to downgrading.
    Replacements spawn early enough to arrive as the old ones die. A watchdog alerts once (in
    `Memory.log`) if the spawn site stops progressing for 1,500 ticks or isn't built 6,000 ticks
    after the claim; it never unclaims. When the spawn exists, `Headquarters` creates the new
    base and the claim's creeps in that room are handed over to it.
  - **incubating**: the parent keeps 2 helper pioneers working in the new base (counted by
    `helperFor`, which survives the handover), each handed over as it arrives. Done once the new
    base has RCL 3 and a tower.
  - While the claim room has hostile combat creeps (or an Invader core), nothing new is
    spawned for it and its creeps wait in the home room.

- **Campaigns** ([campaigns/](campaigns/), design in [docs/CAMPAIGNS.md](../docs/CAMPAIGNS.md)):
  planned attacks with a goal (spawns and towers, all owned structures, or chosen types), made
  from the console (`cmd.campaign.help()`). A plan is a state machine of nodes (scout, group,
  attack, dismantle, starve, wait); each outcome is an edge to the next node, with defaults
  (`success` → the next node in the list, anything else → `ready`, `safeMode` → wait then
  resume). Templates `assault`, `siege` and `drain` size their units from the target's
  `attackProfile`. `check` verifies the plan and makes a draft `ready`; any edit makes it a
  draft again. `start` deploys it; `cmd.attack(room, { size? })` is an assault campaign checked
  and started in one go.
  - **Running** ([campaigns/run.ts](campaigns/run.ts), pure, in Headquarters after intel): per
    active campaign, the goal (a visible target with no objectives: `done`, and a loot directive
    if there's energy left), the 3000-tick deployment limit, the target's safe mode (interrupts
    `attack`: a built-in wait, then the node resumes with its state), node timeouts, and the
    running step's `advance`. A `scout` node's success runs the forecast's intel checks again
    with the fresh target record, and fails it if they find a problem. Its outcome's edge starts the next node or ends the deployment
    (back to `ready`, recorded in the history: path, creeps spawned/lost/left, objectives
    destroyed; the last 5 kept). Journaled as `campaignStart/Node/Done/Ready/Cancelled`.
    Spawning ahead: once the nodes before the next one with new units are expected to end within
    the time those units take to spawn (at most 500 ticks), their slots are planned
    (`Deployment.ahead`) and become that node's when it starts.
  - **Forecast** ([campaigns/forecast.ts](campaigns/forecast.ts), pure): each kind's rough
    estimate (scout: the trip; group: 25 once all are there; attack/dismantle: a room's walk plus
    hits left at the units' power; starve: the fullest tower's shots × 1.5; wait: its
    conditions), and what `check` adds with the world and bases: survivors, the target's safe
    mode (on, or charges ready), a target never seen, tower damage where units fight against
    their healing (towers focus one creep: a problem if one dies within 5 ticks, or all before
    they break what's there), a long breach, a starve their storage may stall, and the dry
    run along the success path (units spawning ahead of the node that needs them, their oldest
    creep's life left at each node) as a `timeline:` line.
  - **Steps** ([campaigns/kinds/](campaigns/kinds/)): `scout` ends at once with a target seen in
    the last 1500 ticks, else a scout goes; `group` gathers the units at the meeting point (all,
    or half once one has waited 500 ticks); `attack` moves out together, fights creeps within 3 tiles
    first (ones further off may be behind the walls), then the breach in order, then the objectives (dismantlers only structures).
    With a healer alive, a member in the target room below 50% hits pulls back across the border
    from the entrance (out of the towers' reach) until 90%, with a medic healer if none of the
    pulled back can heal; the whole unit retreats to the meeting point below 40% of the hits it
    went in with (lost members count as 0) or when a member below 30% has no healer within 3, and
    goes back at 90% if its oldest creep can still walk in and fight 300 ticks. It fails when its
    units are gone, after 3 retreats without progress, or when they're too old to go back in;
    `dismantle` moves out, pulls back and retreats the same way,
    its dismantlers all on one structure: the breach, then objectives by tier and fewest effective
    hits (a rampart on one goes first), its guard taking creeps within 5 of them and otherwise
    hitting the same structure, its healers next to the lead dismantler; it also fails once its
    dismantlers are gone; `starve` stands its healthy creeps on the drain tiles to take the
    towers' shots, steps one out across the border below 50% hits until 90% (healers heal in
    place), and ends `success` once every tower is under `emptyBelow` (100), `stalled` with no new
    low in tower energy for `window` (300) ticks, `ignored` after 50 ticks in the room unshot;
    `wait` holds at the meeting point.
  - **Spawning** ([campaigns/spawning.ts](campaigns/spawning.ts), pure): until the running node
    is formed, its missing creeps get spawn slots: which base spawns each, and from when. Bodies
    are fixed at the lead base's energy capacity when the deployment starts, ordered TOUGH,
    working parts, MOVE, HEAL (damage takes parts from the front); `tough` units get one TOUGH per
    3 working parts (melee, dismantlers) or per 4 (ranged, healers), each with a MOVE. Helpers (`bases:
    'auto'`): bases within 300 ticks of the meeting point (50 a room, avoiding other players'
    rooms), not under attack, with 20k+ in storage and the capacity for a body; a hand-set list
    skips the distance and storage rules. `allocateSpawns` puts each creep, longest first, where
    it would arrive first (spawn free, energy refilled, 3 ticks a part, travel; a helper's spawn
    is booked twice as long, so it gives at most half its time), then moves starts later so all
    arrive together. Slots are planned again when the missing creeps change, one is 100 ticks
    late, or its base stopped qualifying. `check` shows the bodies, each base's share, the ready
    time and why bases were left out, and fails if the lead can't build a body.
  - **Campaign task** ([campaigns/campaign_task.ts](campaigns/campaign_task.ts)), one per active
    campaign in its lead base, and a spawn-only helper task in each base with slots: requests the
    base's slots once due (memory `campaign`, `unit`, `slot`) at priority 88, below the economy's
    first creeps and home defense; runs the step's `decide`; other creeps wait at the meeting
    point. Spawned helper creeps are handed to the lead base and join its task. Between
    deployments, creeps wait at home (they count if it's started again) or are recycled under 600
    ticks to live.
  - **Target record** ([campaigns/target.ts](campaigns/target.ts)): while the target is visible
    (at most every 25 ticks), each campaign records its objectives (new ones added, missing ones
    marked destroyed), towers, the breach and the drain tiles (just inside the entrance, farthest
    from the towers). Older than 1500 ticks, the scout step will scout again;
    `cmd.campaign.scout(id)` sends a scout now.
  - **Breach** ([campaigns/breach.ts](campaigns/breach.ts), pure): Dijkstra from the entrance
    to a tile next to each objective, where a wall, their rampart or other structure in the way
    costs 10 plus the ticks to break it at 1,250 hits a tick (25 WORK). Objectives reachable
    for free are taken first; then the cheapest breach, and everything it opens is free for the
    next search. An objective's own rampart is in the breach. Planned again only when the
    obstacles or objectives change (hits compared in ~19% steps).
  - **Approach** ([campaigns/meeting.ts](campaigns/meeting.ts)): the route from the lead base
    avoiding other players' rooms (replanned every 1500 ticks), the target side it enters by,
    and the meeting point: in the last room before the target that isn't theirs, keepers', tower
    covered or recently visited by fighters, a roomy tile 5 in from the exit. `meet` overrides it.
  - **Visuals**: `cmd.campaign.visuals` shows a panel (the target summary and the plan) and
    markers ([campaigns/markers.ts](campaigns/markers.ts)): in the target room the objectives,
    the breach numbered with hits and its paths, tower ranges 5 and 20, and the drain tiles; in
    the meeting room the meeting point.

- **Military** ([military/](military/)): attack, defend and escort directives each run a `squad`
  task ([military/squad_task.ts](military/squad_task.ts)).
  - **Composition** (`squadComposition`): attack squads are one healer per 3 members, the rest
    alternating melee and ranged (default size 4). Defend and escort squads are ranged plus a
    healer (default size 2; automatic defense sizes to the threat, 2–4).
  - **Spawning**: members spawn at the mission's priority (attack 20, escort 45, defend 70) until
    the first one exists; the rest of a forming squad then spawns at 88, above builders,
    repairers, upgraders and remotes but below miners and haulers. Bodies are ordered working
    parts, then MOVE, then HEAL (`MILITARY_PART_ORDER`), so damage takes the working parts first
    and a creep can still walk out.
  - **Scouting** ([military/attack_profile.ts](military/attack_profile.ts)): while an attack
    target's intel is missing or over 1500 ticks old, the directive is `scouting`: the squad
    sends a `[MOVE]` scout (which stays in the room) and spawns no members until the intel is
    fresh. `cmd.list` shows each attack's target profile (`undefended`, `static`, `defended`,
    `unknown`) and its defense intel under it.
  - **Movement**: members gather at the rally point next to the home spawn until the squad is
    complete, then move out together. If it's still incomplete 500 ticks after a member spawned,
    it moves out with what it has (at least half the squad) and the rest follow. The leader (fighters before healers) heads for the
    target; followers stay next to it; the leader waits for members more than 3 tiles behind,
    except on room-edge tiles. Below 40% total health the squad retreats to the rally point and
    re-engages at 90%. Replacements for lost members go straight to the squad.
  - **Engagement** ([military/combat.ts](military/combat.ts), pure): targets are healers first,
    then ranged, melee and other creeps (never Source Keepers), then structures (Invader cores
    and towers, spawns, extensions, the rest). Attack squads may hit any hostile structure,
    defend squads only Invader cores, escorts none. Melee closes in; ranged keeps range 3 and
    mass attacks when crowded; healers heal the most damaged member. Escorts engage hostiles
    within 6 tiles of the creeps they guard. Everyone fights back against hostiles within 3.
  - **Done**: attack once the room is seen with no hostile structures or combat creeps; defend
    once it has been clear for 100 ticks; escort when the escorted directive ends. Leftover squad
    creeps are recycled.
  - Automatic defense of remotes is only against NPCs (`Invader`); player hostiles in remotes
    need a manual `cmd.defend`, so the base doesn't start fights it can't win.
  - **Home defense** ([military/home_defense.ts](military/home_defense.ts)): when other
    players' creeps that can attack, dismantle or claim are in a base's own room and its
    towers can't kill them within 50 ticks, the empire planner creates a `defend` directive for
    the base room, sized to the attackers (2–6). Its squad spawns at priority 95, ahead of
    upgraders, builders, repairers, remotes and extra haulers (only the first miner, harvesters
    and the first hauler come first), with the first defender sized to the energy available
    now. Its make-up counters the attackers, from the most of each combat part seen during the
    defense: all melee against dismantlers and claimers (they can't hit back), ranged plus a
    healer per 3 against melee, melee plus a healer per 3 against ranged, and melee and ranged
    alternating otherwise. It skips the rally: each defender fights as soon as it spawns. It ends 100 ticks after the last attacker leaves, and
    each one is logged to `Memory.log`. Cancelling it from the console holds off a new one for
    1,500 ticks.

- **Visuals / HUD** ([visuals/](visuals/), design in [docs/VISUALS.md](../docs/VISUALS.md)):
  `cmd.visuals('W1N1')` draws panels in the room's top-left corner for 200 ticks: header (RCL,
  mining mode, energy, CPU), tasks (each task's creeps out of wanted, their states and lowest
  TTL), spawn queue (priority order, with what's spawning and what it's waiting for) and economy
  (estimates for now). `power` (processing, the harvest, banks in reach) only shows when asked for.
  `cmd.visuals(room, 'off' | 'all' | [panels])` changes it; `cmd.visuals()`
  lists rooms with it on. The base tick builds a plain `BaseReport`
  ([base/base_report.ts](base/base_report.ts)) only when visuals are on; pure functions turn it
  into panels and draw commands, and `visuals/render.ts` is the only code calling `RoomVisual`.

- **Base layout planning** ([pathfinding/](pathfinding/), design in
  [docs/BASE_LAYOUT.md](../docs/BASE_LAYOUT.md)): when a base is created, it plans every
  structure each RCL allows from the initial spawn, terrain, sources, controller and mineral: a
  3x3 core, a grid of 14 stamps (12 extension stamps, a tower stamp and a spawn stamp), a 10-lab
  stamp, roads and containers to the sources, controller and mineral, and links. The pure steps
  are `planLayoutFromTerrain` and the stamps in `pathfinding/stamps.ts`; `planBaseLayout` adds the
  PathFinder steps and runs the checks in `pathfinding/layout_checks.ts`. The layout is stored in
  `Memory.bases_v3[room].baseLayout` as `{ [level]: "x_y_structure"[] }`, with `layoutVersion`
  and `layoutWarnings`. A base with an older `layoutVersion` replans on its next tick
  ([base/layout.ts](base/layout.ts), one base per tick), keeping everything built.
  `cmd.layout(room)` prints the plan and shows it in the room.

## Snapshots and intents

Decision logic is kept separate from the game API so it can be unit tested with plain data:

```
Room ──► buildRoomSnapshot ──► RoomSnapshot ──► decide (pure) ──► Intent[] ──► executeIntents ──► Game API
```

- **Snapshots** ([snapshot/](snapshot/)): `buildRoomSnapshot(room)` copies a room's state for this
  tick (controller, sources, structures, construction sites, ruins, creeps present, hostile
  creeps) into plain, read-only objects. A `WorldSnapshot` ([snapshot/world.ts](snapshot/world.ts))
  gives access to every visible room (built on first request and cached for the tick) and lists
  all my creeps, in every room. [snapshot/queries.ts](snapshot/queries.ts) has helpers like
  `getRange` and `findClosestByRange`. Add fields to the snapshot as decision logic needs them.
- **Intents** ([intents/](intents/)): plain descriptions of actions (`harvest`, `move`, `spawn`,
  `recycle`, `towerAttack`, `createConstructionSite`, `setCreepMemory`, `recordEvent`, ...) that reference
  objects by ID or creep name. `executeIntents` is the only code that calls the game's action
  APIs or writes creep memory. `actOrApproach` returns the action if the creep is in range, and
  otherwise a move toward the target. Failed intents are logged as one summary line per base per
  tick (routine `ERR_TIRED`/`ERR_BUSY` are skipped).
- **Decisions** are pure functions from snapshots to intents: task definitions, `planSpawns`,
  `planConstruction` ([base/construction.ts](base/construction.ts)), `decideTowerIntents`
  ([defense/tower_logic.ts](defense/tower_logic.ts)) and `decideLinkIntents`
  ([base/links.ts](base/links.ts)).

## Tick flow ([main.ts](main.ts))

On global reset (code upload or server restart):
- Memory is migrated or initialized (`MemoryUtil`). On a fresh respawn (one spawn, no creeps),
  memory is wiped first.
- The `Headquarters` singleton is created.

Each tick:
1. Re-initialize memory if the version changed. If the CPU bucket is full, generate a pixel.
2. Delete memory of dead creeps.
3. `setUpBases`: create a `Base` for any newly owned room with a spawn.
4. Build the `WorldSnapshot` and record intel for visible rooms that need it.
5. Plan directives (`planDirectives`), save the changes, remove finished flags and hand finished
   claims' creeps to their new base.
6. Group creeps by base and run each base's tick (after surveying anything missing from its
   memory):
   1. **Reconcile tasks** (`reconcileTasks`): remove finished or unknown tasks, then create the
      ones the base needs but doesn't have, switching mining modes and adding remote rooms (see
      `planTasks`).
   2. **Decide** (`decideBaseIntents`), collecting intents from each step:
      1. Assign orphaned creeps to tasks, or recycle them.
      2. Spawn creeps for the highest-priority open requests.
      3. Each task directs its creeps.
      4. Safe mode if a spawn or tower is about to fall; towers attack, heal and repair; links
         send energy: source links (filled by their miners) to the controller link when it's
         low, else to the core link by storage, which the filler empties into storage or, when
         no source link can, fills from storage to feed the controller link. Static upgraders
         next to the controller link draw from it before the controller container.
      5. Every 25 ticks, and right after a controller level-up, place construction sites for
         unbuilt structures from every unlocked layout level (except `NOT_YET_BUILT` types:
         labs, terminal and others nothing uses yet; links go controller, core, then sources,
         up to the RCL's allowance), in build priority order (spawn →
         extensions → towers → containers → storage → ramparts → … → roads → walls), with
         roads only from RCL 3. At most 5 sites at a time for each structure type and
         everything more important than it, so less important sites never block more important
         ones.
   3. **Execute** all intents with a single `executeIntents` call, and save the base's memory
      changes.
7. Write queued journal events to memory segment 90 (`flushJournal`).

## Memory

Top-level `Memory` fields are typed in [global_types.d.ts](global_types.d.ts). Everything stored
in Memory must survive `JSON.stringify` (no `Map`, `Set` or class instances).

- `memoryVersion`: the last migration applied. To change the schema, append a migration with the
  next version number to `MIGRATIONS` in [memory/migrations.ts](memory/migrations.ts). Migrations
  run once each, in order, on global reset. Never edit one that has been deployed.
- `bases_v3[roomName]`: base layout (`baseLayout`, `layoutVersion`, `layoutWarnings`,
  `controllerContainer`, `upgradeSpots`, `operatorTile`) and construction planning state, plus survey results
  (`sourceDistances`, `remoteDistances`, `remoteRoutes`, `highways`).
- `tasks[baseRoomName]`: the saved state of each of the base's tasks.
- `nextTaskId`: counter for unique task names.
- `creeps[name]`: `taskName` (its task), `baseRoomName` (its base), and task state: `state`
  (gathering/working), `targetId` (what it's currently working on), `role` (miner/hauler, for
  remote mining; attacker/healer/hauler, for power), `pair` (which power harvest pair it's in), `targetRoom` (for scouts) and `arrived` (squad members that reached the target room).
- `intel[roomName]`: what we know about rooms we've seen (see [intel/types.ts](intel/types.ts)),
  including Invader cores, hostile structures, power banks and who owns the hostile creeps.
- `visuals[roomName]`: rooms with the HUD on: `{ panels, until }`.
- `directives[id]`, `nextDirectiveId`: empire-level goals (see [directives/types.ts](directives/types.ts)).
  Done directives are deleted after 5000 ticks, cancelled ones after 50000.
- `journal`: `pending` journal events not yet written to memory segment 90 (see below).
- `log`: buffered log lines for `Logger`.

## Testing

Tests use Jest with `screeps-jest`, which provides Screeps globals and constants.
[testing/pathfinding/](testing/pathfinding/) contains a TypeScript port of the native Screeps
PathFinder, so pathfinding-dependent code (like base layout planning) can be tested against real
room terrain from [pathfinding/testdata/](pathfinding/testdata/).

Test helpers:
- `aRoom()` ([testing/builders/room_snapshot_builder.ts](testing/builders/room_snapshot_builder.ts)):
  builds a `RoomSnapshot` with defaults, so a test only sets what it cares about, e.g.
  `aRoom().withRcl(3).withTower(25, 25).withHostile(30, 30).build()`. Use it to test decisions.
  `energy(amount, capacity)` builds stores, and `worldOf(rooms, { exits })`
  ([testing/builders/world.ts](testing/builders/world.ts)) wraps rooms in a `WorldSnapshot`.
  `aTaskContext(home, ...)` and `aBaseMemory(...)` ([testing/builders/context.ts](testing/builders/context.ts))
  build task contexts with defaults.
- `createTestMemory()` / `installTestMemory()` ([testing/memory.ts](testing/memory.ts)): a fresh,
  migrated `Memory` object.
- `screeps-jest` mocks (`mockInstanceOf`, `mockGlobal`, `mockStructure`) for testing adapters
  that touch game objects, like `buildRoomSnapshot` and `executeIntents`. Mocks throw on unmocked
  property access by default.

Prefer testing decisions against snapshots. Only adapters should need game object mocks.

- `npm test`: run tests
- `npm run check`: typecheck and test
- `npm run dryrun`: build `dist/main.js` without uploading
