import { IntelMap } from "intel/types";
import { getRange } from "snapshot/queries";
import { MyCreepSnapshot, Pos, RoomSnapshot } from "snapshot/types";
import { WorldSnapshot } from "snapshot/world";
import { basePlanCoordToBuildingObj } from "utils/string_utils";
import { canProcessPower } from "./process_power_task";
import { needsHauling } from "./mine_task";
import { Directive, isMilitary } from "directives/types";
import { MineTaskMemory, TaskMemory, TaskSpec } from "./types";
import { Campaign } from "campaigns/types";

export interface PlanTasksInput {
    readonly world: WorldSnapshot;
    readonly home: RoomSnapshot;
    readonly baseMemory: Readonly<BaseMemory>;
    /** The base's current tasks (finished ones already removed). */
    readonly tasks: readonly TaskMemory[];
    readonly creepsByTask: ReadonlyMap<string, readonly MyCreepSnapshot[]>;
    readonly intel: IntelMap;
    /** Active directives assigned to this base. */
    readonly directives: readonly Directive[];
    /** Active campaigns this base leads or spawns for. */
    readonly campaigns?: readonly Campaign[];
}

export interface TaskChanges {
    readonly remove: readonly string[];
    readonly create: readonly TaskSpec[];
}

/** The base layout's planned container next to a source (where its miner should stand). */
export function findContainerTile(baseLayout: BaseMemory['baseLayout'], source: Pos): { x: number, y: number } | undefined {
    for (const coords of Object.values(baseLayout)) {
        for (const coordString of coords) {
            const { coord, structure } = basePlanCoordToBuildingObj(coordString);
            if (structure === STRUCTURE_CONTAINER && getRange({ ...coord, roomName: source.roomName }, source) === 1) {
                return coord;
            }
        }
    }
    return undefined;
}

/**
 * Decides which tasks the base should add or drop:
 * - A mine task per source (it adapts from harvesters to a static miner by itself).
 * - A haul task once any source needs hauling: it has a container, or a miner works it (kept
 *   afterwards, so existing haulers keep working).
 * - A fill task while the base has a storage (it ends itself if the storage is lost).
 * - A power processing task from RCL 8 with a power spawn and a storage (it ends itself without them).
 * - Upgrade while the controller is mine; build while there are sites; repair always.
 * - A routine scout from RCL 2.
 * - One task per active directive assigned to the base; tasks whose directive ended are dropped.
 * - One campaign task per active campaign the base leads, or spawns creeps for as a helper (they
 *   end themselves; see `campaignTask`).
 *   (Choosing remote rooms is now the empire planner's job: see `directives/planning.ts`.)
 */
export function planTasks(input: PlanTasksInput): TaskChanges {
    const { home, tasks } = input;
    const remove: string[] = [];
    const create: TaskSpec[] = [];
    const has = (type: TaskMemory['type']) => tasks.some(t => t.type === type);

    for (const source of home.sources) {
        if (!tasks.some(t => t.type === 'mine' && t.sourceId === source.id)) {
            create.push({ type: 'mine', sourceId: source.id, containerTile: findContainerTile(input.baseMemory.baseLayout, source.pos) });
        }
    }
    const mines = tasks.filter((t): t is MineTaskMemory => t.type === 'mine');
    if (!has('haul') && mines.some(t => needsHauling(t, home))) {
        create.push({ type: 'haul' });
    }
    if (!has('fill') && home.structures.some(s => s.structureType === STRUCTURE_STORAGE && s.owner === 'me')) {
        create.push({ type: 'fill' });
    }
    if (!has('processPower') && canProcessPower(home)) {
        create.push({ type: 'processPower' });
    }
    if (home.controller?.my && !has('upgrade')) {
        create.push({ type: 'upgrade' });
    }
    if (home.constructionSites.length > 0 && !has('build')) {
        create.push({ type: 'build' });
    }
    if (!has('repair')) {
        create.push({ type: 'repair' });
    }
    if ((home.controller?.level ?? 0) >= 2 && !tasks.some(t => t.type === 'scout' && !t.targetRoom)) {
        create.push({ type: 'scout' });
    }

    const activeIds = new Set(input.directives.map(d => d.id));
    for (const task of tasks) {
        const directiveId = 'directiveId' in task ? task.directiveId : undefined;
        const directiveDriven = task.type === 'remoteMine' || task.type === 'claim' || task.type === 'loot' || task.type === 'squad'
            || task.type === 'highwayScout' || task.type === 'powerHarvest'
            || (task.type === 'scout' && task.targetRoom);
        if (directiveDriven && (!directiveId || !activeIds.has(directiveId))) {
            remove.push(task.name);
        }
    }
    for (const d of input.directives) {
        if (!tasks.some(t => 'directiveId' in t && t.directiveId === d.id)) {
            create.push(isMilitary(d.type)
                ? { type: 'squad', mission: d.type, targetRoom: d.targetRoom, directiveId: d.id }
                : { type: d.type, targetRoom: d.targetRoom, directiveId: d.id });
        }
    }
    for (const c of input.campaigns ?? []) {
        if (!tasks.some(t => t.type === 'campaign' && t.campaignId === c.id)) {
            create.push(c.leadBase === home.name ? { type: 'campaign', campaignId: c.id } : { type: 'campaign', campaignId: c.id, helper: true });
        }
    }
    return { remove, create };
}
