# Labs, minerals and boosts — design

Status: design, not started. Builds on the lab stamp, extractor and terminal positions that the
layout already plans ([BASE_LAYOUT.md](BASE_LAYOUT.md)). All three are in `NOT_YET_BUILT` today.

## Goals

- Mine each base's mineral, and turn minerals into compounds in labs.
- Use compounds to **boost** creeps where it matters most: defense first, then economy.
- Decide what to make from **targets** (compound, amount, priority) that rules keep up to date
  from game state. Manual targets from the console use the same path and win over automatic ones.
- Keep the decision logic pure and tested, like the rest of the code: snapshot → plan → intents.
- Don't spend minerals, energy, CPU or creeps on labs when nothing needs what they make.

## What labs can do

### Structures and numbers

| | |
| --- | --- |
| Labs per RCL | 3 at RCL 6, 6 at RCL 7, 10 at RCL 8 |
| Lab store | 3,000 of **one** mineral or compound at a time, plus 2,000 energy |
| Extractor | RCL 6. 1 mineral per `WORK` part per harvest, then a 5-tick cooldown on the extractor |
| Mineral | one per room, one of `H O U L K Z X`. 15k / 35k / 70k / 100k by density, then regenerates for 50,000 ticks once it's empty |
| Terminal | RCL 6, 300k store. `send` to any room, with an energy cost that grows with distance; market orders |

Averaged over a regeneration cycle, one room gives about **0.3–1.3 minerals per tick**. Minerals
are scarce, and a base only ever mines one type, so what we make has to be chosen with care.

### Reactions

`outputLab.runReaction(inputA, inputB)`: both inputs within range 2 of the output. Each run
uses 5 of each reagent and makes 5 of the product, then the output lab cools down for
`REACTION_TIME[product]` ticks. Reactions cost no energy. Our lab stamp has 2 inputs and 8
outputs, so up to 8 runs at once of one reaction.

```
Base:      H  O  U  L  K  Z  X
           O + H = OH            Z + K = ZK      U + L = UL      ZK + UL = G (ghodium)
Tier 1:    U/L/K/Z/G + H or O    e.g. G + H = GH, L + O = LO
Tier 2:    tier 1 + OH           e.g. GH + OH = GH2O
Tier 3:    tier 2 + X            e.g. GH2O + X = XGH2O
```

Every reaction is 1:1:1, so one unit of a tier 3 boost is about 6–8 base minerals: `XGH2O` is
Z, K, U, L (for G), H twice, O and X. Reaction times rise with the tier: about 5–20 ticks for
tier 1, 5–40 for tier 2 and 60–160 for tier 3 (`REACTION_TIME`). With 8 output labs, a tier 1
reaction makes about 4/tick and `XGH2O` (80 ticks) 0.5/tick.

`lab.reverseReaction(labA, labB)` splits a compound back into its two reagents. It's useful for
emptying stock we no longer want.

### Boosts

`lab.boostCreep(creep)`: the creep stands next to the lab. Each body part of the matching type
uses **30 of the compound and 20 energy**, and stays boosted for the creep's life.
`lab.unboostCreep(creep)` takes the boosts off and drops half the compound, then the lab cools
down for a while.

| Part | Action | Tier 1 / 2 / 3 | Effect (T1 / T2 / T3) |
| --- | --- | --- | --- |
| `WORK` | upgrade | GH / GH2O / XGH2O | ×1.5 / ×1.8 / ×2 |
| `WORK` | build, repair | LH / LH2O / XLH2O | ×1.5 / ×1.8 / ×2 |
| `WORK` | harvest | UO / UHO2 / XUHO2 | ×3 / ×5 / ×7 |
| `WORK` | dismantle | ZH / ZH2O / XZH2O | ×2 / ×3 / ×4 |
| `CARRY` | capacity | KH / KH2O / XKH2O | ×2 / ×3 / ×4 |
| `MOVE` | fatigue removed | ZO / ZHO2 / XZHO2 | ×2 / ×3 / ×4 |
| `ATTACK` | attack | UH / UH2O / XUH2O | ×2 / ×3 / ×4 |
| `RANGED_ATTACK` | ranged | KO / KHO2 / XKHO2 | ×2 / ×3 / ×4 |
| `HEAL` | heal | LO / LHO2 / XLHO2 | ×2 / ×3 / ×4 |
| `TOUGH` | damage taken | GO / GHO2 / XGHO2 | ×0.7 / ×0.5 / ×0.3 |

Upgrade, build and repair boosts add progress **without spending more energy**. That makes them
an energy saving on walls, and a way past the 15 energy/tick upgrade limit at RCL 8.

### Other uses of minerals

- **Ghodium (G)**: a creep carrying 1,000 G can add a safe mode charge to a controller
  (`generateSafeMode`). The nuker needs 5,000 G.
- **Market**: sell what we have too much of, buy the base minerals our rooms don't have.
- The factory and power creeps use them too. Both are out of scope here.

### What's worth doing

A boost is only worth its minerals where one part does the work of several, or where it saves
something we can't get any other way:

1. **Defense**. A boosted defender (`XGHO2` tough, `XLHO2` heal, `XKHO2`/`XUH2O` damage) is
   worth several unboosted ones, and it's the only way to beat boosted attackers. We lost
   W23S31 in about 30 ticks; spawning more creeps doesn't help on that timescale.
2. **Safe mode charges** from G. A spare charge is the last line of defense.
3. **Attacks** we start on purpose, with boosts reserved before the squad spawns.
4. **Walls**: `LH`-line repairers get more hits per energy, our largest energy sink at RCL 7–8.
5. **Upgrading**: `GH`-line upgraders at RCL 8 (GCL growth), or to rush a new base.
6. Harvest and carry boosts rarely pay at our scale. Sources cap at 10 energy/tick, so more
   `WORK` parts do the same job without spending minerals.

## What exists today

- The layout plans a 10-lab stamp (two input labs `LAB_INPUTS`, built first at RCL 6), the
  extractor, a mineral container and road, and the terminal in the core ring
  ([pathfinding/stamps.ts](../src/pathfinding/stamps.ts)).
- `NOT_YET_BUILT` ([base/construction.ts](../src/base/construction.ts)) keeps labs, extractor
  and terminal from being built.
- `StructureSnapshot.store` is an `EnergyStore`: energy only, like creeps' stores. Anything else they
  hold is in `resources` (added for [POWER.md](POWER.md)).
- `TransferIntent`/`WithdrawIntent` already take any `ResourceConstant`, and `HarvestIntent`
  takes a `Mineral` id.
- Nothing mines minerals, runs reactions or boosts. Damage estimates assume unboosted hostiles
  (TODO.md, "Boosted attackers").
- Labs and the terminal aren't in `PROTECTED_STRUCTURES` (TODO.md).

## Prerequisites

Labs need minerals in and compounds out, so three things come first.

### 1. Resources in snapshots

- Done: `resources?: Partial<Record<ResourceConstant, number>>` on structures, creeps, ruins and
  tombstones that hold more than energy. It leaves energy out.
- Labs also get `mineralType` and `cooldown`.
- `RoomSnapshot.mineral`: `{ id, pos, mineralType, mineralAmount, density, ticksToRegeneration }`,
  plus the extractor's `cooldown`.
- A pure `inventory(room)` in a new `labs/inventory.ts`: totals per resource across storage,
  terminal, labs and carrying creeps, minus amounts reserved for boosts.

### 2. Mineral mining (`mineral` task, one per base from RCL 6)

- Remove `STRUCTURE_EXTRACTOR` from `NOT_YET_BUILT`. The container and road are already planned.
- One miner (`WORK×N, MOVE`) parks on the container, like source miners, and harvests whenever
  the extractor is off cooldown. One small hauler carries minerals from the container to the
  terminal (storage before the terminal exists).
- Runs only while the mineral has some left, storage has more than 50k energy, and we hold less
  than a cap of that mineral (100k to start). Otherwise it spawns nothing. Low spawn priority,
  below upgraders.
- The haul task and "gather energy" ignore the mineral container. They already only take
  energy, but this needs a test.

### 3. Terminal and moving minerals between bases

- Remove `STRUCTURE_TERMINAL` from `NOT_YET_BUILT`. Keep about 20k energy in it for sends; the
  filler tops it up.
- An empire-level **balancer** (pure, every 50 ticks): each base states what it needs (reagents
  for its current reaction, compounds reserved for boosts) and what it has spare. It pairs needs
  with the largest surplus and returns `terminalSend` intents. Terminals cool down 10 ticks
  after a send.
- No market at first. A single base mines only one mineral type and can react nothing on its
  own, so what we can make depends on which minerals our bases have. The planner reports
  targets it can't make, with the missing base mineral (see "Console"). The market is a
  later step that fills those gaps.

## The plan: targets → jobs → chores

```
rules + manual ──► targets ──► planLabJob (per base) ──► job ──► labChores ──► lab tender intents
(every 100 ticks)  (Memory)     (when labs are idle)              (each tick)   + runReaction intents
```

### Targets

A target says "keep this much of a compound in stock, and how much it matters":

```ts
interface LabTarget {
    readonly resource: ResourceConstant;     // a compound, or a base mineral / G for safe modes
    readonly amount: number;                 // stock to keep, empire-wide (or per base, see below)
    readonly priority: number;               // 0–100, higher first
    readonly source: 'auto' | 'manual';
    readonly reason: string;                 // "defense reserve W1N1", "cmd.labTarget"
    readonly base?: RoomName;                // stock needed in this base (boost reserves)
    readonly until?: number;                 // manual targets can expire
}
```

Saved as `Memory.labs.targets`. Stock is counted empire-wide unless the target names a base, and
the balancer moves stock to where it's needed.

### Rules: keeping targets up to date

Priorities aren't set by hand and then left. They come from **rules**: pure functions of the
empire's state that return the targets they want right now:

```ts
type LabRule = (state: LabRuleState) => LabTarget[];   // all with source: 'auto'
```

`LabRuleState` holds the bases (RCL, labs, storage energy, wall progress, safe modes
available), active directives, recent threats from the journal, empire inventory, and recent
boost use.

Every 100 ticks (and straight away when a home defense or attack directive starts or ends, or
when a base reaches RCL 6), `planLabTargets` runs every rule. It replaces all `auto` targets
with the result and keeps `manual` ones. Rules decide when a target exists and how much it
matters, so priorities shift on their own as the game changes. A target no rule returns any
more is dropped. The stock already made is kept.

Starting rules. The amounts are guesses to tune:

| Rule | Wants | Amount | Priority | When |
| --- | --- | --- | --- | --- |
| `activeDefense` | the best tier we can make of tough, heal, ranged, attack, move | enough for the defend squad | **100** | a home `defend` directive is active, or a player attacked a base in the last 5,000 ticks |
| `militaryDirective` | the compounds the directive asks for | its parts × 30 | **90** | an attack directive with `boosts` (only from the console) |
| `defenseReserve` | the same set as `activeDefense` | 3,000 each, per base | **80** | RCL 7+ bases |
| `safeModeGhodium` | G | 1,000 per base | **70** | a base with fewer than 2 safe modes available |
| `wallRepair` | best LH tier | 1,500 | **40** | walls below their RCL target and storage above 150k |
| `upgradeBoost` | best GH tier | 3,000 | **30** | RCL 8 with storage above 300k, or a base rushing RCL with a surplus |
| `surplus` | none, but marks stock above 2× every target for `reverseReaction` or sale | | **0** | always |

"Best tier we can make" means the highest tier whose base minerals the empire has (tier 3 needs
X), so tiers rise without anyone changing a target when a base with X comes online.

**Sized from use, not just fixed numbers.** Each `boostCreep` is counted per compound (in
`Memory.labs.used`, a rolling 10,000-tick window). Rules that keep a reserve use
`max(the base amount, 1.5 × use in the window)`. When boosts get used a lot, the reserve grows;
when they stop being used, it shrinks back.

**Scoring when stock runs short.** Targets are worked in order of
`priority + 20 × shortfall / amount`. A target at 0 stock goes ahead of a slightly higher
priority that's almost full, and equal priorities take turns.

### Jobs: what each base's labs run

A job is one reaction until a batch is made:

```ts
interface LabJob {
    readonly product: MineralCompoundConstant;
    readonly reagents: readonly [ResourceConstant, ResourceConstant];
    readonly amount: number;       // multiple of 5, at most 3,000 (an input lab's capacity)
    produced: number;
    readonly targetReason: string; // which target it's for, for cmd.labs and visuals
}
```

`planLabJob(base, targets, inventory)` (pure) runs when the base's labs have no job, or the job
is done or can't continue. For each target in score order, it walks the reaction tree down to
the first step whose reagents are both in stock. To make `XGH2O` with plenty of G, H and X but
no GH, the job is `GH`. When GH is in stock, the next one is `GH2O`. A target whose tree needs
a base mineral we have none of is skipped, and the missing mineral is reported.

- **Batch size**: the shortfall, capped by the reagents we have and by 3,000.
- **Hysteresis**: a job runs to the end of its batch. Only a priority 100 target that it doesn't
  serve stops it early. The tender then empties the labs.
- **Several bases**: each base takes the best job not already running elsewhere, unless the top
  target's shortfall is larger than one batch.
- Reagents in another base are requested from the balancer. The job waits for them (with the
  reason shown) instead of picking something else.

### Lab roles

- **Inputs**: the two labs on the stamp's `LAB_INPUTS` tiles, found from the layout. They're the
  first labs built at RCL 6.
- **Outputs**: all the others, except boost labs.
- **Boost labs**: outputs set aside while a boost is pending. The tender takes the output labs
  closest to the spawn first. At RCL 6 (3 labs), a boost stops reactions until it's done.

Each base saves `labs: { job?, boostLabs: { [labId]: compound } }` in `BaseMemory`.

### Lab tender (`labs` task, per base with labs)

A `CARRY×10, MOVE×5`-ish creep, spawned only while there's a chore. Each tick a pure
`labChores(labs, job, boostLabs, storage, terminal)` returns its chores in order, and the creep
does the first one:

1. Load boost labs: the compound (30 × parts) and energy (20 × parts).
2. Empty any lab holding the wrong resource: inputs with a reagent the job doesn't use, outputs
   with a product that isn't the job's, boost labs once their boost is done.
3. Empty output labs above 2,000, so reactions don't stop when one fills.
4. Fill input labs up to the batch's needs.
5. Put the product in the terminal, or storage without one.

Reactions themselves aren't creep work. Each tick, every output lab that's off cooldown and has
room gets a `runReaction` intent while both inputs have at least 5.

Later this can merge with a **hub manager** (a stationary creep in the core moving resources
between storage, terminal, link and factory; see BASE_LAYOUT.md). Kept separate for now, because
labs sit outside the core.

## Boosting creeps

Boosts are asked for on the spawn request, so tasks don't each handle labs:

```ts
interface SpawnRequest {
    // ...
    /** Compounds to apply by body part, best first: the best one in stock is used. */
    readonly boosts?: Partial<Record<BodyPartConstant, readonly MineralBoostConstant[]>>;
    /** Wait for the boost rather than spawning unboosted. Default false. */
    readonly boostRequired?: boolean;
}
```

1. **Before spawning**, `planSpawns` checks the base's stock for each part's compounds. It
   reserves what's there in `Memory.labs.reservations[creepName]`, so inventory counts it as
   used. With nothing in stock, an optional boost is dropped and a required one waits.
2. **While it spawns** (3 ticks per part, so 75–150 ticks for big creeps), the tender loads a
   boost lab.
3. **After spawning**, the creep's memory has `boosts: { [compound]: parts }`. A shared step
   before the task's `decide` (like orphan assignment) moves it to the boost lab and returns a
   `boostCreep` lab intent. Tasks never see the boosting step.
4. If the creep isn't boosted within 100 ticks (no lab, tender dead), it goes unboosted and
   the reservation is released. This is logged.

First users, in this order:
- **Home defense** (`home_defense.ts`): defenders ask for the best tough, heal, ranged and
  attack tiers in stock, not required, because a defender that waits is worse than an
  unboosted one. This is what the `activeDefense` and `defenseReserve` rules stock for.
- **Attack squads**: `cmd.attack(room, { boosts: true })` adds the compounds to the directive,
  which creates a `militaryDirective` target. The squad's boosts are required.
- **Repairers** and **upgraders**: optional boosts, only while their rule's target is in stock
  above half its amount, so they never use up the defense reserve. Their rules have lower
  priority anyway.

Unboosting creeps about to die gets half the compound back. It's a later step, worth it only for
large military creeps.

## Console

- `cmd.labs(room?)`: each base's job and progress; targets in score order with stock, source
  and reason; targets that can't be made and what's missing; reservations.
- `cmd.labTarget(resource, amount, { priority?, base?, ticks? })`: a manual target. `amount: 0`
  blocks the automatic target for that resource (say, to keep X for something else). Removed
  with `cmd.labTarget(resource, null)`.
- `cmd.labs(room, 'pause' | 'resume')`: stop starting new jobs in a base. The tender still
  empties labs and loads boosts.
- `cmd.attack(room, { size, boosts: true })`: boosted squad, as above.
- A `labs` HUD panel ([VISUALS.md](VISUALS.md)): job, batch progress, lab contents and the
  top three targets.

Manual and automatic targets go through the same planner, as manual and automatic directives do.

## How it fits the code

| Where | Change |
| --- | --- |
| `snapshot/types.ts`, `snapshot/build_snapshot.ts` | `resources`, lab `mineralType`/`cooldown`, `RoomSnapshot.mineral`, extractor cooldown, creep resources |
| `intents/types.ts`, `intents/execute_intents.ts` | `runReaction`, `reverseReaction`, `boostCreep`, `unboostCreep`, `terminalSend` |
| `base/construction.ts` | drop extractor, terminal, then lab from `NOT_YET_BUILT` |
| `pathfinding/base_layout_utils.ts` | add terminal and labs to `PROTECTED_STRUCTURES` (layout version bump) |
| `labs/inventory.ts` (new) | per-base and empire inventory, reservations |
| `labs/reactions.ts` (new) | the reaction tree from `REACTIONS`, best tier we can make, "first step ready" |
| `labs/rules.ts` (new) | the rules and `planLabTargets` |
| `labs/jobs.ts` (new) | `planLabJob`, lab roles, `runReaction` intents |
| `labs/chores.ts` (new) | `labChores` for the tender |
| `labs/balance.ts` (new) | terminal balancer |
| `tasks/mineral_task.ts`, `tasks/labs_task.ts` (new) | mineral miner and hauler; lab tender |
| `spawning/plan_spawns.ts`, `tasks/types.ts` | `boosts`/`boostRequired` on requests; reservations |
| `base/base_tick.ts` | the boosting step before task `decide`; lab jobs and reactions |
| `military/home_defense.ts`, `military/squads.ts` | ask for boosts |
| `directives/commands.ts` | `cmd.labs`, `cmd.labTarget`, `boosts` on `cmd.attack` |
| `global_types.d.ts`, `memory/migrations.ts` | `Memory.labs` (`targets`, `reservations`, `used`), `BaseMemory.labs` |
| `visuals/` | `labs` panel |

Everything in `labs/` is pure and tested with plain objects. Only the snapshot and executor
touch the game.

## Suggested order

1. **Resources in snapshots and inventory.** No behavior change.
2. **Mineral mining**: extractor, `mineral` task, stock cap. Minerals pile up in storage.
3. **Terminal and balancer**: build terminals and move minerals between bases. Ramparts over
   terminals.
4. **Labs and reactions** with manual targets only (`cmd.labTarget`, `cmd.labs`): lab tender,
   jobs, `runReaction`. Check it by making `OH`, then a tier 1, then a tier 3 chain.
5. **Boosting**: spawn request boosts, reservations, the boosting step. Home defense first.
6. **Rules**: the automatic targets above, usage-sized reserves, the `labs` panel.
7. Later: the market (buy missing base minerals, sell surplus), unboosting, `generateSafeMode`
   with G, reverse reactions for surplus, and boosted hostiles in damage estimates (TODO.md).

Steps 1–3 are useful alone: a terminal and a mineral stockpile let us start using the market
whenever we choose.

## Open questions

- **Which bases are RCL 6+, and which minerals do they have?** That decides what steps 4–6 can
  make without the market. If no base has X, there's no tier 3, and the "best tier" rules stop
  at tier 2.
- **Market or not?** Without it, at least four different base minerals are needed for G, and all
  seven for a full set of tier 3 boosts. Buying a few thousand of a missing mineral may be the
  cheapest way to start.
- **Empire-wide or per-base stock?** This design counts empire-wide and lets the balancer move
  it, except for per-base reserves. Simpler, but a base cut off from terminals (one under
  attack, terminal destroyed) can't get its reserve.
- **Tender body and count**: one per base is assumed. At RCL 8 with 8 outputs on tier 1 reactions,
  that's about 4/tick moved out, which one tender can keep up with.
