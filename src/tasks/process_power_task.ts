import { Intent } from "intents/types";
import { getMyStructures, getRange } from "snapshot/queries";
import { MyCreepSnapshot, Pos, RoomSnapshot, StructureSnapshot } from "snapshot/types";
import { myStorage } from "./fill_task";
import { BodyPattern, ProcessPowerTaskMemory, TaskContext, TaskDefinition } from "./types";

/** Loading starts once storage has this much energy... */
export const PROCESS_POWER_START = 100000;
/** ...and stops below this. The gap keeps it from switching on and off. */
export const PROCESS_POWER_STOP = 60000;

/** Stands on one tile between the storage and the power spawn, so it only needs to get there, empty. */
export const OPERATOR_BODY: BodyPattern = { base: [...Array<BodyPartConstant>(16).fill(CARRY), MOVE], pattern: [], maxRepeats: 0 };

/** Below the base's own economy, just above remote mining. */
export const OPERATOR_PRIORITY = 42;

/** Power is topped up below this. Processing uses 1 a tick, so there's plenty of time. */
const REFILL_POWER_BELOW = POWER_SPAWN_POWER_CAPACITY / 2;
/** An operator this close to dying takes nothing more, so nothing is lost with it. */
const LAST_LOAD_TTL = 50;

/** The operator's `memory.state`: whether loading is on (see `PROCESS_POWER_START`). */
export const enum OperatorState {
    LOADING = 1,
    PAUSED = 2,
}

/** The base's power spawn, if it can be used (it needs RCL 8). */
export function workingPowerSpawn(home: RoomSnapshot): StructureSnapshot | undefined {
    return (home.controller?.level ?? 0) >= 8 ? getMyStructures(home, STRUCTURE_POWER_SPAWN)[0] : undefined;
}

export function powerIn(holder: { readonly resources?: StructureSnapshot['resources'] } | undefined): number {
    return holder?.resources?.[RESOURCE_POWER] ?? 0;
}

/**
 * The layout's operator tile (`BaseMemory.operatorTile`), if it touches both the storage and the
 * power spawn as built. Without one, no operator is
 * spawned.
 */
export function operatorTile(ctx: TaskContext, storage: StructureSnapshot, powerSpawn: StructureSnapshot): Pos | undefined {
    const planned = ctx.baseMemory.operatorTile;
    const tile = planned ? { x: planned.x, y: planned.y, roomName: ctx.home.name } : undefined;
    return tile && getRange(tile, storage.pos) === 1 && getRange(tile, powerSpawn.pos) === 1 ? tile : undefined;
}

/** Whether to load the power spawn: on from PROCESS_POWER_START stored energy, off below PROCESS_POWER_STOP. */
export function isLoading(state: number | undefined, storedEnergy: number): boolean {
    return storedEnergy >= (state === OperatorState.PAUSED ? PROCESS_POWER_START : PROCESS_POWER_STOP);
}

/**
 * Turns the base's power into Global Power Level, using only spare energy (see docs/POWER.md).
 * - The power spawn processes whenever it holds 1 power and 50 energy, with or without a creep.
 * - One operator carries both to it from storage, while there's power in storage and enough energy
 *   (see `isLoading`). What the power spawn holds when loading stops is still used up.
 */
export const processPowerTask: TaskDefinition<ProcessPowerTaskMemory> = {
    getSpawnRequests(task, ctx) {
        const storage = myStorage(ctx.home);
        const powerSpawn = workingPowerSpawn(ctx.home);
        if (!storage || !powerSpawn || ctx.creeps.length > 0 || powerIn(storage) === 0 || (storage.store?.energy ?? 0) < PROCESS_POWER_START) {
            return [];
        }
        if (!operatorTile(ctx, storage, powerSpawn)) {
            return [];
        }
        return [{ taskName: task.name, priority: OPERATOR_PRIORITY, body: OPERATOR_BODY }];
    },

    decide(task, ctx) {
        const storage = myStorage(ctx.home);
        const powerSpawn = workingPowerSpawn(ctx.home);
        if (!storage || !powerSpawn) {
            return [];
        }
        const intents: Intent[] = [];
        if (powerIn(powerSpawn) >= 1 && (powerSpawn.store?.energy ?? 0) >= POWER_SPAWN_ENERGY_RATIO) {
            intents.push({ kind: 'processPower', powerSpawnId: powerSpawn.id as Id<StructurePowerSpawn> });
        }
        const creeps = ctx.creeps.filter(c => !c.spawning);
        const tile = operatorTile(ctx, storage, powerSpawn);
        if (!tile) {
            return intents;
        }
        for (const creep of creeps) {
            intents.push(...decideOperator(creep, storage, powerSpawn, tile));
        }
        return intents;
    },

    isDone(task, ctx) {
        return !canProcessPower(ctx.home);
    },
};

/** True for a base that runs this task: a usable power spawn and a storage. */
export function canProcessPower(home: RoomSnapshot): boolean {
    return workingPowerSpawn(home) !== undefined && myStorage(home) !== undefined;
}

function decideOperator(creep: MyCreepSnapshot, storage: StructureSnapshot, powerSpawn: StructureSnapshot, tile: Pos): Intent[] {
    const intents: Intent[] = [];
    const loading = isLoading(creep.memory.state, storage.store?.energy ?? 0);
    const state = loading ? OperatorState.LOADING : OperatorState.PAUSED;
    if (creep.memory.state !== state) {
        intents.push({ kind: 'setCreepMemory', creepName: creep.name, patch: { state } });
    }

    const chore = nextChore(creep, storage, powerSpawn, loading);
    if (chore && getRange(creep.pos, chore.at) <= 1) {
        intents.push(chore.action);
    }
    if (getRange(creep.pos, tile) > 0) {
        intents.push({ kind: 'move', creepName: creep.name, target: tile, range: 0 });
    }
    return intents;
}

type Chore = { readonly at: Pos; readonly action: Extract<Intent, { kind: 'transfer' | 'withdraw' }> };

/** What the operator carries next: first what it holds, then power, then the energy that power needs. */
function nextChore(creep: MyCreepSnapshot, storage: StructureSnapshot, powerSpawn: StructureSnapshot, loading: boolean): Chore | null {
    const power = powerIn(powerSpawn);
    const energy = powerSpawn.store?.energy ?? 0;
    const energyRoom = powerSpawn.store?.freeCapacity ?? 0;
    const give = (resource: ResourceConstant): Chore => ({
        at: powerSpawn.pos,
        action: { kind: 'transfer', creepName: creep.name, targetId: powerSpawn.id as Id<StructurePowerSpawn>, resource },
    });
    const take = (resource: ResourceConstant, amount: number): Chore => ({
        at: storage.pos,
        action: { kind: 'withdraw', creepName: creep.name, targetId: storage.id as Id<StructureStorage>, resource, amount },
    });

    if (powerIn(creep) > 0) {
        return power < POWER_SPAWN_POWER_CAPACITY ? give(RESOURCE_POWER) : null;
    }
    if (creep.store.energy > 0) {
        return energyRoom > 0 ? give(RESOURCE_ENERGY) : null;
    }
    const stock = powerIn(storage);
    const space = creep.store.freeCapacity;
    if (!loading || space === 0 || (creep.ticksToLive ?? CREEP_LIFE_TIME) < LAST_LOAD_TTL) {
        return null;
    }
    if (stock > 0 && power < REFILL_POWER_BELOW) {
        return take(RESOURCE_POWER, Math.min(stock, POWER_SPAWN_POWER_CAPACITY - power, space));
    }
    // Only energy there's power for, so none is left sitting in the power spawn.
    const wanted = Math.min((power + stock) * POWER_SPAWN_ENERGY_RATIO - energy, space);
    return wanted > 0 && energyRoom >= space ? take(RESOURCE_ENERGY, wanted) : null;
}

/** One line for the tasks panel: the power in stock, and what processing is waiting for. */
export function processPowerStatus(ctx: TaskContext): string {
    const storage = myStorage(ctx.home);
    const powerSpawn = workingPowerSpawn(ctx.home);
    const stock = powerIn(storage) + powerIn(powerSpawn);
    if (stock === 0) {
        return 'no power';
    }
    if (!storage || !powerSpawn || !operatorTile(ctx, storage, powerSpawn)) {
        return `${stock} power, no operator tile`;
    }
    const energy = storage.store?.energy ?? 0;
    const loading = ctx.creeps.length > 0 ? isLoading(ctx.creeps[0].memory.state, energy) : energy >= PROCESS_POWER_START;
    return `${stock} power${loading ? '' : `, waiting for ${PROCESS_POWER_START / 1000}k energy`}`;
}
