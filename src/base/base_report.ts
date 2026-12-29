import { knownPowerBanks } from "highways/highways";
import { harvestStatus } from "tasks/power_harvest_task";
import { processPowerStatus } from "tasks/process_power_task";
import { MyCreepSnapshot, RoomSnapshot } from "snapshot/types";
import { SpawnPlan, SpawnQueueStatus } from "spawning/plan_spawns";
import { upgradeWorkBudget } from "tasks/economy";
import { isMiner } from "tasks/mine_task";
import { isRemoteThreatened } from "tasks/remote_mine_task";
import { lootDanger, lootLeft } from "tasks/loot_task";
import { staleNeighbors } from "tasks/scout_task";
import { currentSquadState } from "military/squad_task";
import { EconomySummary, PowerHarvestTaskMemory, SpawnRequest, TaskContext, TaskMemory, TaskType } from "tasks/types";

/**
 * A plain-data summary of one base's tick, for the HUD (see `visuals/`). Built from what the base
 * tick already computed, and only when visuals are on for the room.
 */
export interface BaseReport {
    readonly roomName: RoomName;
    readonly tick: number;
    readonly rcl: number;
    /** Progress to the next RCL, 0–1, or null at RCL 8 / without a controller. */
    readonly rclProgress: number | null;
    readonly energyAvailable: number;
    readonly energyCapacity: number;
    readonly economy: EconomySummary;
    readonly upgradeBudget: number;
    readonly tasks: readonly TaskReport[];
    readonly spawnQueue: readonly SpawnQueueReport[];
    /** Creeps the spawns are spawning now, most nearly done first. */
    readonly spawning: readonly SpawningReport[];
    readonly spawns: { readonly total: number; readonly busy: number };
    readonly power: PowerReport;
}

export interface PowerReport {
    /** The power in stock and what processing is waiting for, if the base has a task for it. */
    readonly processing?: string;
    readonly harvest?: { readonly room: RoomName; readonly directiveId: string; readonly status: string };
    /** Highway rooms in reach, if the base scouts them. */
    readonly highwayRooms?: number;
    /** Power banks known in them, closest first. */
    readonly banks: readonly { readonly room: RoomName; readonly power: number; readonly hits: number; readonly travel: number; readonly ticksLeft: number }[];
}

export interface CreepReport {
    readonly name: string;
    readonly role?: CreepMemory['role'];
    /** The creep's gather/work state, if its task uses one. */
    readonly state?: number;
    readonly ticksToLive?: number;
    readonly spawning: boolean;
    /** True for creeps without CARRY (miners). */
    readonly miner: boolean;
}

export interface TaskReport {
    readonly name: string;
    readonly type: TaskType;
    /** For directive tasks: the target room and directive id, e.g. "W1N2 (d3)". */
    readonly label?: string;
    readonly creeps: readonly CreepReport[];
    /** Creeps it has plus creeps it's asking for. */
    readonly wanted: number;
    /** A short type-specific note, e.g. "4 sites" or "WORK 3/6". */
    readonly detail?: string;
}

export interface SpawnQueueReport {
    readonly taskName: string;
    readonly taskType?: TaskType;
    readonly priority: number;
    readonly body: readonly BodyPartConstant[];
    readonly cost: number;
    readonly status: SpawnQueueStatus;
    readonly urgent: boolean;
    /** For 'waiting': the energy it had to work with. */
    readonly energyLeft?: number;
}

export interface SpawningReport {
    readonly creepName: string;
    readonly taskType?: TaskType;
    readonly body: readonly BodyPartConstant[];
    readonly needTime: number;
    readonly remainingTime: number;
}

export interface BaseReportInput {
    readonly home: RoomSnapshot;
    readonly tasks: readonly TaskMemory[];
    readonly byTask: ReadonlyMap<string, readonly MyCreepSnapshot[]>;
    readonly economy: EconomySummary;
    readonly requests: readonly SpawnRequest[];
    readonly spawnPlan: SpawnPlan;
    readonly contextFor: (task: TaskMemory) => TaskContext;
}

export function buildBaseReport(input: BaseReportInput): BaseReport {
    const { home } = input;
    const controller = home.controller;
    const upgradeBudget = upgradeWorkBudget(input.economy, home);
    const spawns = home.structures.filter(s => s.structureType === STRUCTURE_SPAWN && s.owner === 'me');
    const taskTypes = new Map(input.tasks.map(t => [t.name, t.type]));

    return {
        roomName: home.name,
        tick: home.tick,
        rcl: controller?.level ?? 0,
        rclProgress: controller && controller.level < 8 && controller.progressTotal > 0
            ? controller.progress / controller.progressTotal
            : null,
        energyAvailable: home.energyAvailable,
        energyCapacity: home.energyCapacityAvailable,
        economy: input.economy,
        upgradeBudget,
        tasks: input.tasks.map(task => {
            const creeps = input.byTask.get(task.name) ?? [];
            return {
                name: task.name,
                type: task.type,
                label: 'directiveId' in task && task.directiveId && 'targetRoom' in task
                    ? `${task.targetRoom} (${task.directiveId})`
                    : undefined,
                creeps: creeps.map(c => ({
                    name: c.name,
                    role: c.memory.role,
                    state: c.memory.state,
                    ticksToLive: c.ticksToLive,
                    spawning: c.spawning,
                    miner: isMiner(c),
                })),
                wanted: creeps.length + input.requests.filter(r => r.taskName === task.name).length,
                detail: taskDetail(task, creeps, input, upgradeBudget),
            };
        }),
        spawnQueue: input.spawnPlan.queue.map(entry => ({
            taskName: entry.request.taskName,
            taskType: taskTypes.get(entry.request.taskName),
            priority: entry.request.priority,
            body: entry.body,
            cost: entry.cost,
            status: entry.status,
            urgent: entry.request.urgent ?? false,
            energyLeft: entry.energyLeft,
        })),
        spawning: spawns
            .flatMap(s => s.spawningCreep ? [s.spawningCreep] : [])
            .sort((a, b) => a.remainingTime - b.remainingTime)
            .map(s => {
                const creep = home.creepsPresent.find(c => c.name === s.name);
                return {
                    creepName: s.name,
                    taskType: creep && taskTypes.get(creep.memory.taskName),
                    body: creep ? bodyOf(creep) : [],
                    needTime: s.needTime,
                    remainingTime: s.remainingTime,
                };
            }),
        spawns: { total: spawns.length, busy: spawns.filter(s => s.spawning).length },
        power: powerReport(input),
    };
}

function powerReport({ home, tasks, contextFor }: BaseReportInput): PowerReport {
    const processing = tasks.find(t => t.type === 'processPower');
    const harvest = tasks.find((t): t is PowerHarvestTaskMemory => t.type === 'powerHarvest');
    const scouting = tasks.find(t => t.type === 'highwayScout');
    const ctx = scouting && contextFor(scouting);
    const paths = Object.entries(ctx?.baseMemory.highways?.paths ?? {}).sort(([, a], [, b]) => a.ticks - b.ticks);
    return {
        processing: processing && processPowerStatus(contextFor(processing)),
        harvest: harvest && { room: harvest.targetRoom, directiveId: harvest.directiveId, status: harvestStatus(harvest, contextFor(harvest)) ?? 'starting' },
        highwayRooms: ctx && paths.length,
        banks: ctx ? paths.flatMap(([room, path]) => knownPowerBanks(ctx.intel, room, home.tick)
            .map(b => ({ room, power: b.power, hits: b.hits, travel: path.ticks, ticksLeft: b.decaysAt - home.tick }))) : [],
    };
}

/** A creep's body from its part counts, which keep the order parts first appear in. */
function bodyOf(creep: MyCreepSnapshot): BodyPartConstant[] {
    return Object.entries(creep.activeParts).flatMap(([part, n]) => Array<BodyPartConstant>(n ?? 0).fill(part as BodyPartConstant));
}

function taskDetail(
    task: TaskMemory,
    creeps: readonly MyCreepSnapshot[],
    input: BaseReportInput,
    upgradeBudget: number): string | undefined {
    const home = input.home;
    switch (task.type) {
        case 'mine': {
            const source = home.sources.find(s => s.id === task.sourceId);
            const tile = task.containerTile;
            const container = tile && home.structures.some(s =>
                s.structureType === STRUCTURE_CONTAINER && s.pos.x === tile.x && s.pos.y === tile.y);
            const tiles = source ? `${source.openSpots} tile${source.openSpots === 1 ? '' : 's'}` : 'no source';
            return `${tiles}, ${container ? 'container' : 'no container'}`;
        }
        case 'upgrade': {
            const work = creeps.reduce((sum, c) => sum + (c.activeParts[WORK] ?? 0), 0);
            return `WORK ${work}/${upgradeBudget}`;
        }
        case 'fill': {
            const stored = home.structures.find(s => s.structureType === STRUCTURE_STORAGE && s.owner === 'me')?.store?.energy ?? 0;
            return `storage ${stored >= 1000 ? `${(stored / 1000).toFixed(1)}k` : stored}`;
        }
        case 'build':
            return `${home.constructionSites.length} site${home.constructionSites.length === 1 ? '' : 's'}`;
        case 'scout': {
            if (task.targetRoom) {
                return undefined;
            }
            const stale = staleNeighbors(input.contextFor(task)).length;
            return stale === 0 ? 'neighbors fresh' : `${stale} to scout`;
        }
        case 'powerHarvest':
            return harvestStatus(task, input.contextFor(task));
        case 'processPower':
            return processPowerStatus(input.contextFor(task));
        case 'highwayScout': {
            const { baseMemory, intel, world } = input.contextFor(task);
            const rooms = Object.keys(baseMemory.highways?.paths ?? {});
            const banks = rooms.reduce((sum, room) => sum + knownPowerBanks(intel, room, world.tick).length, 0);
            return `${rooms.length} rooms, ${banks} bank${banks === 1 ? '' : 's'}`;
        }
        case 'remoteMine':
            return isRemoteThreatened(task, input.contextFor(task)) ? 'paused: hostiles' : undefined;
        case 'loot': {
            const ctx = input.contextFor(task);
            const danger = lootDanger(task, ctx);
            const left = lootLeft(task, ctx);
            return danger ? `waiting: ${danger}` : left === 'unknown' ? 'looking' : `${left} left`;
        }
        case 'squad': {
            const states = ['rallying', 'engaged', 'retreating'];
            const state = creeps.length > 0 ? states[currentSquadState(creeps)] : 'spawning';
            return `${task.mission}, ${state}`;
        }
        case 'campaign': {
            const c = input.contextFor(task).campaigns[task.campaignId];
            return !c ? undefined : c.deployment ? `${c.id} ${c.deployment.running.id}` : `${c.id} ${c.status}`;
        }
        default:
            return undefined;
    }
}
