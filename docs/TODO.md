# TODO

Known gaps and follow-ups that aren't on the [roadmap](ROADMAP.md) yet. Most came out of losing
W23S31 (shard0) on Nov 23 2026: Cyborger's dismantlers killed its only tower, then the spawn,
two days after the base had spent its safe mode on three harassers.

## Defense

- [ ] **Alert when the base is about to fall and safe mode isn't available.** `assessBaseThreat`
      ([defense/safe_mode.ts](../src/defense/safe_mode.ts)) already finds the reason, but
      `decideSafeMode` drops it when safe mode is on cooldown, used up or blocked. That was
      W23S31's situation. Log it (rate-limited, e.g. once per attack) with `Logger.warning` so it
      shows up in the daily email, and maybe `Game.notify` it straight away.
- [ ] **Boosted attackers.** Damage estimates assume unboosted parts, so safe mode fires late
      against boosted creeps. Needs body boosts in `HostileCreepSnapshot`.
- [ ] **Tower kill time is rough.** It assumes every hostile attacks the same structure, and that
      all hostile healing (wherever the healers are) goes to the attackers. A tick-by-tick
      estimate (towers focus one creep at a time; creeps die and stop doing damage) would be
      closer.
- [ ] **Respond to repeated player attacks.** W23S31 had 5 waves in 12 hours, each bigger than the
      last. The previous one left the tower at 500 / 3000, and nothing changed. Track attacks per
      room in intel, and respond: defenders, higher rampart targets, an alert.
- [x] **Defend bases against players automatically**, with defenders spawning ahead of most of
      the economy ([military/home_defense.ts](../src/military/home_defense.ts)).
- [ ] **Defend remotes against players.** Remote auto defense is still NPC-only
      ([directives/planning.ts](../src/directives/planning.ts)); players there need `cmd.defend`.
- [ ] **NPC invaders in a base with no tower.** Home defense ignores invaders (towers handle
      them), so an RCL 1–2 base has nothing against them. This includes a newly claimed base
      while it incubates: the parent could send a defend squad, but `defend` directives for a
      base room use home-defense rules (players only), so that needs its own handling.
- [ ] **Defenders don't use ramparts.** They chase attackers in the open. Standing on ramparts
      near the attackers (once there's a perimeter) would keep them alive much longer.
- [ ] **Higher hit targets for protective ramparts.** They use the shared wall table: 100k at
      RCL 4 and 300k at RCL 5. W23S31's final wave did about 225k damage before one tower could
      have killed it all, so an RCL 4 base wouldn't hold. Consider a separate, higher table for
      ramparts over spawns, towers and storage.
- [ ] **Protect more structures.** Add the terminal, factory, labs, etc. to `PROTECTED_STRUCTURES`
      ([pathfinding/base_layout_utils.ts](../src/pathfinding/base_layout_utils.ts)) once they
      start being built, and plan a rampart perimeter (min-cut).

## Military

- [ ] **Learn each enemy's targeting order**, and rotate our creeps to counter it: a tank in front
      if they shoot the nearest creep, healers kept back if they focus one role. Read who shot
      whom from `Room.getEventLog()`, and keep the result per owner. Design in
      [ATTACKS.md](ATTACKS.md) (separate TODO section). Comes after its Phase 4 (staging and
      pullback).

## Bugs

- [ ] **Intel doesn't count dismantlers as combat creeps.** `recordIntel` only counts ATTACK and
      RANGED_ATTACK creeps, so WORK-only dismantlers (what took W23S31) don't set
      `hostilesLastSeen` or block a room as a remote, and a remote `defend` can end while they're
      still there. Home defense reads the live room instead, so it isn't affected.
- [x] **`myUsername` is lost with the spawn.** It now comes from an owned controller first
      ([snapshot/world.ts](../src/snapshot/world.ts)), then a spawn.
- [ ] **A source can be walled in by stamps.** In E22S15, with the spawn at 30,30, the planner
      reports "no road to the source": the stamps fill every tile around it. The slot search
      could skip slots touching a source's open tiles. That would change the slots of existing
      bases, though, so it needs a layout version bump.

## Economy

- [ ] **Size static upgraders' CARRY to their WORK.** `STATIC_UPGRADER_BODY`
      ([tasks/upgrade_task.ts](../src/tasks/upgrade_task.ts)) always has 2 CARRY, enough for up to
      50 WORK (capacity must be at least 2 × WORK to upgrade at full rate every tick). Small
      upgraders only need 1, so most carry 50 energy of CARRY they don't use. Choosing
      `ceil(2 × WORK / 50)` CARRY needs a body builder that scales CARRY with WORK, which
      `BodyPattern` can't express today.

## Performance

- [ ] **Cache the layout overlay** with `RoomVisual.export()`/`import()` if it's left on a lot.
      It's about 230 draw calls a tick (0.16 ms to build) while on, and switches off after
      200 ticks.

## Tooling

- [x] **Room history downloads can drop chunks silently.** The old download script only counted
      404s as missing, so chunks that kept failing for other reasons vanished: the W23S31
      recording has 169 of 187 chunks. `scripts/fetch-history.js` now retries, and lists
      missing (404) and failed chunks separately; re-running it fetches only what's missing.
