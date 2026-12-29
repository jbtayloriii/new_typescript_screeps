import { Base } from "base/base";
import { Logger } from "logging/logger";
import { executeIntents } from "intents/execute_intents";
import { MyCreepSnapshot } from "snapshot/types";
import { WorldSnapshot } from "snapshot/world";
import { recordIntel, roomsNeedingIntel } from "intel/record_intel";
import { DirectiveStore } from "directives/store";
import { AUTO_LOOT_MIN_ENERGY, BaseSummary, DirectivePlanInput, planDirectives } from "directives/planning";
import { getMyStructures } from "snapshot/queries";
import { homeThreats } from "military/home_defense";
import { Intent } from "intents/types";
import { pruneVisuals } from "visuals/settings";
import { CampaignStore } from "campaigns/store";
import { campaignPanelsIn, roomsWithCampaignPanels } from "campaigns/panel";
import { campaignMarkers, isDisplayed } from "campaigns/markers";
import { refreshCampaignTargets } from "campaigns/target";
import { planCampaigns } from "campaigns/run";
import { CampaignBase } from "campaigns/spawning";
import { layoutHud } from "visuals/layout";
import { renderCommands } from "visuals/render";
import { DestroyedEvent, hostileSafeModeEvents, recordEvent, structuresLostEvents } from "journal/journal";
import { isEnded } from "directives/types";

/** Top-level singleton: creates a Base for each owned room and runs each base every tick. */
export class Headquarters {
  private bases: Map<RoomName, Base> = new Map();

  private constructor() { }

  public setUpBases(): void {
    const owned = Object.values(Game.rooms).filter(r => r.controller?.my).map(r => r.name);
    for (const roomName of lostBases([...this.bases.keys(), ...Object.keys(Memory.bases_v3)], owned)) {
      this.removeBase(roomName);
    }

    const owningRooms = Object.entries(Game.rooms).filter(
      ([roomName, room]) => room.controller && room.controller.my
    );
    for (let [roomName, room] of owningRooms) {
      if (!this.bases.has(roomName)) {
        const spawns = room.find(FIND_MY_SPAWNS);
        if (spawns.length == 0) {
          console.log(`Unable to create base in ${roomName}, no initial spawns.`);
          continue;
        }
        try {
          this.bases.set(roomName, Base.createBaseFromInitialSpawn(spawns[0]));
        } catch (e) {
          // E.g. the layout planner can't fit the base core next to a hand-placed spawn. Don't let
          // one room break every tick; it's retried each tick in case the spawn changes.
          console.log(`Unable to create base in ${roomName}: ${e}`);
        }
      }
    }
  }

  /**
   * Forgets a base whose controller is no longer ours. Its creeps join another base (see
   * `groupCreepsByBase`), and a claim still incubating it ends ("new base lost"), so the parent
   * stops sending helpers. W11S12 downgraded and stayed a base for 40,000 ticks while its parent
   * kept sending pioneers (2026-12-04).
   */
  private removeBase(roomName: RoomName): void {
    this.bases.delete(roomName);
    delete Memory.bases_v3[roomName];
    delete Memory.tasks[roomName];
    Logger.warning(`[${roomName}] base lost: the controller is no longer ours`);
    recordEvent(Memory, { tick: Game.time, kind: 'baseLost', room: roomName });
  }

  public run(world: WorldSnapshot): void {
    // Record intel first, so this tick's decisions (e.g. a scout picking its next room) see it.
    const intelBefore = { ...Memory.intel };
    for (const roomName of roomsNeedingIntel(world, Memory.intel)) {
      Memory.intel[roomName] = recordIntel(world.getRoom(roomName)!, Memory.intel[roomName]);
    }
    // Campaigns keep their own record of their targets: objectives, the breach, the way in.
    const campaigns = new CampaignStore(Memory);
    refreshCampaignTargets(campaigns, world, Memory.intel);
    const campaignHandoffs = this.runCampaigns(world, campaigns);

    // Empire-level goals: flags, finishing, base assignment and automatic remote mining.
    const store = new DirectiveStore(Memory);
    this.journalWorldEvents(world, store, intelBefore);
    const changes = planDirectives(this.planInput(world));
    store.apply(changes, world.tick);
    for (const alert of changes.alerts ?? []) {
      Logger.warning(alert);
    }
    for (const spec of changes.create) {
      if (spec.type === 'defend' && spec.targetRoom === spec.baseRoomName) {
        // Saved in Memory.log (and the daily email), so attacks leave a record.
        Logger.warning(`[${spec.targetRoom}] home defense with ${spec.size} defenders: ${spec.reason ?? 'under attack'}`);
      }
    }
    store.prune(world.tick);
    for (const roomName of pruneVisuals(Memory, world.tick)) {
      console.log(`Visuals off in ${roomName} (expired).`);
    }
    new CampaignStore(Memory).prune(world.tick);
    const allHandoffs = [...changes.handoffs, ...campaignHandoffs];
    const handoffs = new Map(allHandoffs.map(h => [h.creepName, h.baseRoomName]));
    executeIntents([
      ...changes.intents,
      ...allHandoffs.map((h): Intent =>
        ({ kind: 'setCreepMemory', creepName: h.creepName, patch: { baseRoomName: h.baseRoomName, taskName: '' } })),
    ]);
    // Apply handoffs to this tick's creep list too, so the old base doesn't treat them as orphans.
    const creeps = world.myCreeps.map(c => handoffs.has(c.name)
      ? { ...c, memory: { ...c.memory, baseRoomName: handoffs.get(c.name)!, taskName: '' } }
      : c);

    const { byBase, rehomed } = groupCreepsByBase(creeps, [...this.bases.keys()]);
    executeIntents(rehomed.map(({ creep, baseRoomName }) =>
      ({ kind: 'setCreepMemory', creepName: creep.name, patch: { baseRoomName } })));
    tickEachBase(this.bases, (base, roomName) => base.tick(world, byBase.get(roomName) ?? []));
    this.drawCampaignPanels(world);
  }

  /**
   * Advances the campaigns' deployments (see `planCampaigns`); a campaign that met its goal leaves
   * its target to loot. Returns the helper bases' creeps to hand to lead bases.
   */
  private runCampaigns(world: WorldSnapshot, campaigns: CampaignStore): readonly { creepName: string; baseRoomName: RoomName }[] {
    if (!campaigns.all().some(c => c.status === 'active')) {
      return [];
    }
    const changes = planCampaigns({ world, intel: Memory.intel, campaigns: campaigns.all(), bases: this.campaignBases(world) });
    for (const { id, patch } of changes.updates) {
      campaigns.update(id, patch);
    }
    for (const event of changes.events) {
      recordEvent(Memory, event);
      if (event.kind !== 'campaignNode') {
        Logger.warning(`[${event.room}] campaign ${event.campaign}: ${event.note}`);
      }
    }
    const directives = new DirectiveStore(Memory);
    for (const c of changes.done) {
      const loot = Memory.intel[c.targetRoom]?.loot ?? 0;
      const looting = directives.all().some(d => d.type === 'loot' && d.targetRoom === c.targetRoom && !isEnded(d));
      if (loot >= AUTO_LOOT_MIN_ENERGY && !looting) {
        directives.add({ type: 'loot', targetRoom: c.targetRoom, source: 'auto', baseRoomName: c.leadBase,
          reason: `${loot} energy left after campaign ${c.id}` }, world.tick);
      }
    }
    return changes.handoffs;
  }

  /** The bases as campaigns see them: what they can spawn, and how busy their spawns are. */
  public campaignBases(world: WorldSnapshot): CampaignBase[] {
    return this.summarizeBases(world).map(b => {
      const room = world.getRoom(b.roomName);
      const spawns = room ? getMyStructures(room, STRUCTURE_SPAWN) : [];
      return {
        roomName: b.roomName,
        energyCapacity: b.energyCapacity,
        storageEnergy: b.storageEnergy,
        underAttack: b.underAttack,
        spawnBusy: spawns.map(s => s.spawningCreep?.remainingTime ?? 0),
      };
    });
  }

  /**
   * Campaign panels shown in rooms that aren't bases (bases draw theirs in their HUD), and the
   * markers of campaigns whose visuals are on (drawn without vision too, from what they last saw).
   */
  private drawCampaignPanels(world: WorldSnapshot): void {
    const tick = world.tick;
    const campaigns = new CampaignStore(Memory).all();
    for (const roomName of roomsWithCampaignPanels(campaigns, tick)) {
      if (!this.bases.has(roomName)) {
        renderCommands(layoutHud(campaignPanelsIn(campaigns, roomName, tick, world.myCreeps)), new RoomVisual(roomName));
      }
    }
    for (const c of campaigns.filter(c => isDisplayed(c, tick))) {
      for (const [roomName, commands] of campaignMarkers(c, tick)) {
        renderCommands(commands, new RoomVisual(roomName));
      }
    }
  }

  /** Journals hostile safe modes on our targets, and our structures lost while defending a base's own room. */
  private journalWorldEvents(world: WorldSnapshot, store: DirectiveStore, intelBefore: typeof Memory.intel): void {
    const directives = store.all();
    for (const event of hostileSafeModeEvents(intelBefore, Memory.intel, directives, world.tick, world.myUsername)) {
      recordEvent(Memory, event);
    }
    for (const d of directives) {
      if (d.type !== 'defend' || isEnded(d) || d.targetRoom !== d.baseRoomName) {
        continue;
      }
      const room = Game.rooms[d.targetRoom];
      if (room) {
        for (const event of structuresLostEvents(room.getEventLog() as DestroyedEvent[], d, world.tick)) {
          recordEvent(Memory, event);
        }
      }
    }
  }

  /** True once a miner (a mine task creep without CARRY) works one of the base's sources. */
  private hasMiner(world: WorldSnapshot, roomName: RoomName): boolean {
    const mineTasks = new Set((Memory.tasks[roomName] ?? []).filter(t => t.type === 'mine').map(t => t.name));
    return world.myCreeps.some(c => mineTasks.has(c.memory.taskName) && (c.activeParts[CARRY] ?? 0) === 0);
  }

  /** What the empire planner (and `cmd.evaluate`) needs this tick. */
  public planInput(world: WorldSnapshot): DirectivePlanInput {
    return { world, directives: new DirectiveStore(Memory).all(), bases: this.summarizeBases(world), intel: Memory.intel };
  }

  private summarizeBases(world: WorldSnapshot): BaseSummary[] {
    return [...this.bases.keys()].map(roomName => {
      const room = world.getRoom(roomName);
      return {
        roomName,
        energyCapacity: room?.energyCapacityAvailable ?? 0,
        staticMining: this.hasMiner(world, roomName),
        rcl: room?.controller?.level ?? 0,
        storageEnergy: room ? getMyStructures(room, STRUCTURE_STORAGE).reduce((sum, s) => sum + (s.store?.energy ?? 0), 0) : 0,
        underAttack: room ? homeThreats(room).length > 0 : false,
        highways: Memory.bases_v3[roomName]?.highways,
      };
    });
  }

  public static initialize(): Headquarters {
    Logger.info("Initializing hq");
    return new Headquarters();
  }
}

/**
 * Bases (deduplicated) whose room is no longer owned. Owning a controller gives vision, so a base
 * missing from `ownedRooms` is lost. If no room is owned at all, nothing is reported: that's more
 * likely a bad tick than losing everything, and forgetting every base would replan every layout.
 */
export function lostBases(baseRooms: readonly RoomName[], ownedRooms: readonly RoomName[]): RoomName[] {
  if (ownedRooms.length === 0) {
    return [];
  }
  return [...new Set(baseRooms)].filter(room => !ownedRooms.includes(room));
}

export interface CreepsByBase {
  readonly byBase: ReadonlyMap<RoomName, readonly MyCreepSnapshot[]>;
  /** Creeps whose base doesn't exist, with the base they were moved to. */
  readonly rehomed: readonly { creep: MyCreepSnapshot, baseRoomName: RoomName }[];
}

/**
 * Groups creeps by `memory.baseRoomName`. A creep whose base doesn't exist (lost, or missing
 * from old memory) joins the base in the room it's in, else the first base.
 */
export function groupCreepsByBase(creeps: readonly MyCreepSnapshot[], baseNames: readonly RoomName[]): CreepsByBase {
  const byBase = new Map<RoomName, MyCreepSnapshot[]>(baseNames.map(name => [name, []]));
  const rehomed: { creep: MyCreepSnapshot, baseRoomName: RoomName }[] = [];
  for (const creep of creeps) {
    let baseRoomName = creep.memory.baseRoomName;
    if (!byBase.has(baseRoomName)) {
      if (baseNames.length === 0) {
        continue;
      }
      baseRoomName = byBase.has(creep.pos.roomName) ? creep.pos.roomName : baseNames[0];
      rehomed.push({ creep, baseRoomName });
    }
    byBase.get(baseRoomName)!.push({ ...creep, memory: { ...creep.memory, baseRoomName } });
  }
  return { byBase, rehomed };
}

/**
 * Runs `tick` for every base, catching errors so one broken base doesn't stop the bases after
 * it (or the rest of the tick). Errors are logged with their stack. Returns the rooms that failed.
 */
export function tickEachBase<B>(
  bases: ReadonlyMap<RoomName, B>,
  tick: (base: B, roomName: RoomName) => void,
  log: (message: string) => void = console.log): RoomName[] {
  const failed: RoomName[] = [];
  bases.forEach((base, roomName) => {
    try {
      tick(base, roomName);
    } catch (e) {
      failed.push(roomName);
      log(`[${roomName}] base tick failed: ${e instanceof Error ? e.stack : String(e)}`);
    }
  });
  return failed;
}
