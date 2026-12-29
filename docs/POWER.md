# Power harvesting — design

Status: steps 1–5 (resources in snapshots and new intents, processing, highway scouting, harvesting,
automatic harvests) are done, and RCL 8 bases build the power spawn and observer.

## Goals

- Find power banks in the highway rooms near an RCL 8 base, break the ones worth it, and bring the
  power home.
- Process the power to raise the Global Power Level (GPL). That's the prerequisite for power
  creeps, which come later in their own design.
- Never let power starve the base: harvesting and processing both use only spare energy.
- Avoid other players. No fighting over banks yet.

**Highway rooms** are the rooms between sectors, where the W/E or N/S number in the room's name is
a multiple of 10 (W10S14, W13S10). They have no controller, and power banks only appear there.
Check the numbers in the name, not `roomCoords`: it maps W10 to x = -11.

## Numbers

| | |
| --- | --- |
| Power bank | 2,000,000 hits, 5,000 ticks until it disappears |
| Power in a bank | 500–5,000, and 30% of banks get 5,000 more. About 4,250 on average |
| Hit back | the attacker takes 50% of the melee damage it does |
| When it breaks | a ruin holds the power for 10 ticks, then it drops on the ground and decays by 1/1,000 a tick |
| Power spawn | RCL 8, 100,000 energy to build. Holds 100 power and 5,000 energy |
| Processing | 1 power and 50 energy a tick |
| Observer | RCL 8, 8,000 energy to build. Vision of one room a tick, within 10 rooms |

**Processing is the bottleneck.** Harvesting an average bank costs about 10 energy per power, and
processing it costs 50: about 212,000 energy for the bank. Two home sources give 20 energy a tick
and full-speed processing uses 50, so one bank at a time is plenty.

## What exists today

- The layout plans the power spawn (core ring, or the spawn stamp if a nuker is already in the
  ring) and the observer (spawn stamp).
- RCL 8 bases build both (they're off `NOT_YET_BUILT` in
  [base/construction.ts](../src/base/construction.ts)).
- Snapshots carry `resources` (anything besides energy) on structures, creeps, ruins and
  tombstones, and `powerBank` (`power`, `ticksToDecay`) on banks.
- `processPower` and `observeRoom` intents. `withdraw`, `transfer` and `pickup` already take any
  resource.

## Directives

| Directive | Lifetime | Created automatically when |
| --- | --- | --- |
| `highwayScout` | ongoing, one per base | the base is RCL 8 with a power spawn or an observer |
| `powerHarvest` | one per bank | an RCL 8 base with a power spawn knows a bank that passes the checks below |

A `powerHarvest` starts only when all of these hold (`assessHarvest` in
[highways/harvest.ts](../src/highways/harvest.ts)). `cmd.powerHarvest(room, { check: true })` shows
the plan and every failed check without starting. `{ force: true }` starts anyway, except when it's
impossible: no known bank or path, too little time even without a margin, nowhere to stand, or a
base that can't spawn the healer (7,500 energy).

- The bank has at least 1,500 power. Smaller ones cost too much energy per power.
- There's time to spawn, travel and break it before it disappears, with a margin.
- The bank is undamaged, and no hostile fighters were seen in its room recently.
- Storage is above the processing threshold and the base isn't under attack.
- Under 10,000 unprocessed power is in stock.
- The base isn't already harvesting a bank.

Automatic harvests ([directives/power_harvest_selection.ts](../src/directives/power_harvest_selection.ts))
also need the bank to have been seen in the last 200 ticks and the base's `highwayScout` directive to
be active. The planner looks every 10 ticks and picks the bank with the most power for the energy its
squad costs, then the closest. Two bases never take the same bank.

Cancelling a `powerHarvest` rules out that bank, not the room: directives need the bank's id, since
a new bank can appear in the same room later. Cancelling a `highwayScout` turns power off for the
base, until the cancelled directive is deleted after 50,000 ticks.

## Highway scouting

Built: [highways/highways.ts](../src/highways/highways.ts) (pure), `surveyHighways` in
[base/survey.ts](../src/base/survey.ts) and
[tasks/highway_scout_task.ts](../src/tasks/highway_scout_task.ts). `cmd.highways()` lists the rooms
in reach and their banks. `cmd.highwayScout(base)` starts it by hand at any RCL.

### Finding banks

- The **observer** looks at the reachable highway room unseen for longest, one a tick, each at most
  every 100 ticks. Vision arrives the next tick, and the usual intel recording picks it up.
- Until the observer is built, a `[MOVE]` scout walks the same rooms, each at most every
  1,000 ticks.
- `RoomIntel.powerBanks`: id, position, power, hits, the tick it disappears and the open tiles next
  to it. Recorded for any visible room, so any passing creep reports banks. Without vision, a bank
  counts as gone after its last tick.

### Paths to the highway

- One PathFinder search (one a tick) from the base to each highway room within 7 exits, avoiding rooms owned by other
  players and source keeper rooms. Terrain needs no vision, so this works before scouting.
- Saved in `BaseMemory`: for each highway room, its length in ticks and the **exit tile of each
  room** on the way. Every 1,500 ticks, rooms without a path and paths through a room that's now
  owned are searched again.
- Creeps `moveTo` the next exit tile, which caches the path. `MoveIntent.route` instead looks for
  an exit every tick, which costs too much CPU for a squad and can pick an exit that's walled off.
- Rooms further than 350 ticks are left out: creeps would spend too much of their life walking.

## The squad

Bodies and counts are in [highways/harvest.ts](../src/highways/harvest.ts).

A creep can't melee and heal in the same tick, so the unit is a pair:

| Creep | Body | Energy | Per tick |
| --- | --- | --- | --- |
| Attacker | 20 `MOVE`, 20 `ATTACK` | 2,600 | does 600 damage, takes 300 |
| Healer | 25 `MOVE`, 25 `HEAL` | 7,500 | heals 300 |
| Hauler | 25 `CARRY`, 25 `MOVE` | 2,500 | carries 1,250 |

- **How many pairs.** One pair needs 3,334 ticks, more than twice a creep's life. Three need 1,112.
  Use up to three, limited by the open tiles next to the bank.
- **Stations.** Each pair works at a station: a tile next to the bank for the attacker and one next
  to it for the healer, off the bank's own neighbours where possible. Nobody stands in the only way
  to someone else's tile, so a bank at the end of a one-tile corridor can't be harvested. Worked out
  once, on the directive's first tick.
- **Replacements.** Ask for another pair only while the living pairs' remaining damage (their life
  left after the walk) won't break the bank, and a station will be free when it arrives. The same
  rules cover a bank with one open tile.
- **Part order.** `MOVE` in front on the attacker. `MILITARY_PART_ORDER` puts `ATTACK` before
  `MOVE`, so each hit taken would lower its damage.
- **Haulers.** One per 1,250 power.
- **Spawning.** Three pairs cost 30,300 energy, and an RCL 8 room holds 12,900. The filler
  carries 500 a trip, so it likely needs a bigger body at RCL 8. First of a pair: below builders,
  above remotes. The healer comes first. Its attacker, and haulers: high, so
  nobody's life is wasted waiting.

## Running the harvest

Built: [tasks/power_harvest_task.ts](../src/tasks/power_harvest_task.ts) runs the creeps, and
[directives/power_harvest_phases.ts](../src/directives/power_harvest_phases.ts) moves the directive from
`breaking` to `hauling` to done. It's its own task rather than another `squad` mission: the squad's
states (rally, engage, retreat) are built for fighting.

1. **Travel.** Each creep leaves as soon as it has spawned, along the saved path. Pairs don't travel
   together: nothing is fought on the way, and the healer is just ahead of its attacker. A
   replacement waits nearby while the old pair is still at its station.
2. **Break.** The attacker hits only with both at their station, and stops below half its hits.
   The healer heals every tick.
3. **Haul.** Haulers spawn so they arrive just before the bank breaks, and wait out of the pairs'
   way, 5 tiles off. Being a little late costs little. The pairs go home to be recycled.
4. **Return.** Power goes to storage. The directive ends only once no creep carries power and none
   is left on the ground (under 100), or 3,000 ticks after the break. If its base drops the task
   anyway (`cmd.cancel`), creeps carrying power bring it to storage before they're given other work
   or recycled.

**Other players.** If hostile fighters come within 10 tiles of the bank, the directive is cancelled
and the squad goes home. Haulers that already carry power go home with what they have, and the
directive waits for them. `cmd.escort(id)` should work for a guard, since it finds creeps
by directive.

## Watching it

- An alert when a harvest starts, its bank breaks and it ends, with the power brought home.
- The [event journal](EVENT_JOURNAL.md) keeps the same three: `cmd.journal()`.
- `cmd.visuals(base, ['power'])`: processing, the harvest under way and the banks in reach.

## Processing

Built: [tasks/process_power_task.ts](../src/tasks/process_power_task.ts), one task per RCL 8 base with
a power spawn and a storage. The tasks panel shows the power in stock and what it's waiting for.

- `processPower` runs whenever the power spawn holds 1 power and 50 energy.
- One **operator** loads it: 16 `CARRY`, 1 `MOVE`, on the core's center tile, next to both storage
  and the power spawn. The layout planner saves the tile as `BaseMemory.operatorTile`. It brings only
  as much energy as the power in stock needs.
- A base without that tile (a nuker or power spawn placed by hand) gets no operator, and the tasks
  panel says "no operator tile".
- It loads only while storage is above 100,000 energy, and stops below 60,000. The gap keeps it from
  switching on and off. The power spawn uses up what it holds after loading stops.
- No operator is spawned while there's no power in storage, or before storage reaches 100,000 energy.
- This is a first piece of the hub manager in [BASE_LAYOUT.md](BASE_LAYOUT.md). Give it only the
  power chore for now.

## Suggested order

1. **Resources in snapshots and new intents.** No behavior change. ✅
2. **Processing**: the operator and the throttle. ✅
3. **Highway scouting**: paths, bank intel, the observer. Watch real banks before spending on them. ✅
4. **Harvesting** from the console: `cmd.powerHarvest(room)`. ✅
5. **Automation**: automatic `powerHarvest` directives, journal events, a `power` HUD panel. ✅
6. Later: power creeps, boosts, fighting for contested banks.

The thresholds are starting points, to adjust once we've watched a few banks.
