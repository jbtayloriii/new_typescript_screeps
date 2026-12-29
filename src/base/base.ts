import { coordinateToCoordString } from "utils/string_utils";
import { LAYOUT_VERSION } from "pathfinding/base_layout_utils";
import { executeIntents } from "intents/execute_intents";
import { summarizeFailures } from "intents/failures";
import { MyCreepSnapshot } from "snapshot/types";
import { WorldSnapshot } from "snapshot/world";
import { TaskStore } from "tasks/task_store";
import { decideBaseIntents, reconcileTasks } from "./base_tick";
import { RemoteToSurvey, surveyBase, surveyHighways } from "./survey";
import { activePanels } from "visuals/settings";
import { buildPanels } from "visuals/panels";
import { layoutHud } from "visuals/layout";
import { renderCommands } from "visuals/render";
import { campaignPanelsIn } from "campaigns/panel";
import { CampaignStore } from "campaigns/store";
import { builtStructureKeys, planLayoutForRoom, replanIfOutdated } from "./layout";
import { layoutOverlay } from "visuals/layout_overlay";
import { isPanel } from "visuals/types";

/**
 * A single owned room.
 *
 * Base instances live across ticks (in the global Headquarters), but game objects and Memory
 * references do not: both are recreated every tick. So a Base only stores its room name and
 * reads everything else fresh each tick. All decisions are made by the pure functions in
 * `base_tick.ts`; this class only applies their results.
 */
export class Base {
  private readonly roomName: RoomName;

  private constructor(roomName: RoomName) {
    this.roomName = roomName;
  }

  public static createBaseFromInitialSpawn(initialSpawn: StructureSpawn) {
    const roomName = initialSpawn.room.name;
    console.log(`Creating base at room ${roomName} on tick ${Game.time}`);

    if (!(roomName in Memory.bases_v3)) {
      const plan = planLayoutForRoom(initialSpawn.room, { x: initialSpawn.pos.x, y: initialSpawn.pos.y });
      Memory.bases_v3[roomName] = {
        currentControllerLevelPlan: 0,
        lastBaseLayoutPlanTick: 0,
        initialSpawn: coordinateToCoordString(initialSpawn.pos),
        baseLayout: plan.layout,
        layoutVersion: LAYOUT_VERSION,
        layoutWarnings: plan.warnings,
        controllerContainer: plan.controllerContainer,
        upgradeSpots: plan.upgradeSpots,
        operatorTile: plan.operatorTile,
      };
    }

    return new Base(roomName);
  }

  /** This base's remote rooms with known sources, for `surveyBase`. */
  private remotesToSurvey(): RemoteToSurvey[] {
    return (Memory.tasks[this.roomName] ?? []).flatMap(t =>
      t.type === 'remoteMine' && Memory.intel[t.targetRoom]
        ? [{ targetRoom: t.targetRoom, sources: Memory.intel[t.targetRoom].sources }]
        : []);
  }

  public getRoomName(): RoomName {
    return this.roomName;
  }

  /** Runs this base for one tick. `creeps` are the creeps owned by this base. */
  public tick(world: WorldSnapshot, creeps: readonly MyCreepSnapshot[]): void {
    const home = world.getRoom(this.roomName);
    const baseMemory = Memory.bases_v3[this.roomName];
    const room = Game.rooms[this.roomName];
    if (!home || !baseMemory || !room) {
      return;
    }
    replanIfOutdated(room, baseMemory, world.tick, Game.cpu.bucket);
    surveyBase(room, baseMemory, this.remotesToSurvey());
    surveyHighways(this.roomName, baseMemory, world, Memory.intel,
      Object.values(Memory.directives).some(d => d.type === 'highwayScout' && d.status === 'active' && d.baseRoomName === this.roomName));

    const shared = { world, home, baseMemory, creeps, intel: Memory.intel, directives: Memory.directives, campaigns: Memory.campaigns };

    // Remove finished tasks and create missing ones before deciding anything else.
    const store = new TaskStore(Memory);
    const changes = reconcileTasks({ ...shared, tasks: store.getTasks(this.roomName) });
    changes.remove.forEach(name => store.removeTask(this.roomName, name));
    changes.create.forEach(spec => store.createTask(this.roomName, spec));

    const visuals = activePanels(Memory, this.roomName, world.tick);
    const panels = visuals?.filter(isPanel) ?? [];
    const plan = decideBaseIntents({ ...shared, tasks: store.getTasks(this.roomName) }, { report: panels.length > 0 });
    Object.assign(baseMemory, plan.baseMemoryUpdate);

    const failures = summarizeFailures(executeIntents(plan.intents));
    if (failures) {
      console.log(`[${this.roomName}] intent failures: ${failures}`);
    }

    if (visuals?.includes('layout')) {
      const overlay = layoutOverlay(baseMemory.baseLayout, builtStructureKeys(room), baseMemory.layoutWarnings, baseMemory.upgradeSpots);
      renderCommands(overlay, new RoomVisual(this.roomName));
    }
    // Campaign panels (cmd.campaign.visuals) stack under the base's own panels.
    const campaignPanels = campaignPanelsIn(new CampaignStore(Memory).all(), this.roomName, world.tick, world.myCreeps);
    if ((panels.length > 0 && plan.report) || campaignPanels.length > 0) {
      const hud = panels.length > 0 && plan.report ? buildPanels(plan.report, panels, { used: Game.cpu.getUsed(), bucket: Game.cpu.bucket }) : [];
      renderCommands(layoutHud([...hud, ...campaignPanels]), new RoomVisual(this.roomName));
    }
  }

}
