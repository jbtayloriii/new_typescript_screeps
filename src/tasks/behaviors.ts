import { ACTION_RANGE, actOrApproach } from "intents/helpers";
import { CreepIntent, Intent, MoveIntent } from "intents/types";
import { findClosestByRange, getRange } from "snapshot/queries";
import { MyCreepSnapshot, Pos, RoomSnapshot, SourceSnapshot, StructureSnapshot } from "snapshot/types";
import { needsRepair } from "defense/repair_targets";
import { priorityOf } from "base/construction";
import { isControllerContainer, MIN_PICKUP } from "./energy_piles";

export { CONTROLLER_CONTAINER_RANGE, isControllerContainer, MIN_PICKUP } from "./energy_piles";

/**
 * Shared creep behaviors for tasks. Each behavior is a pure function of a creep and the room it
 * works in, returning at most one action plus any memory changes.
 */

export const enum WorkerState {
    GATHERING = 0,
    WORKING = 1,
}

/** One creep's decision for this tick. */
export interface CreepStep {
    readonly action?: CreepIntent;
    readonly memory?: Partial<CreepMemory>;
}

export type Behavior = (creep: MyCreepSnapshot, room: RoomSnapshot) => CreepStep;

/** Stores must hold at least this much energy before creeps withdraw from them. */
export const MIN_STORE_WITHDRAW_ENERGY = 100;

/** Structures at or below this many hits are repaired first. */
export const CRITICAL_REPAIR_HITS = 100;

/** Where delivered energy goes, highest priority tier first. */
const DELIVERY_TIERS: readonly ((s: StructureSnapshot, room: RoomSnapshot) => boolean)[] = [
    s => s.owner === 'me' && (s.structureType === STRUCTURE_SPAWN || s.structureType === STRUCTURE_EXTENSION),
    s => s.owner === 'me' && s.structureType === STRUCTURE_TOWER,
    (s, room) => isControllerContainer(s, room),
    s => s.owner === 'me' && s.structureType === STRUCTURE_STORAGE,
];

/**
 * Runs the gather → work state machine shared by all current tasks: gather energy until full,
 * then work until empty. State changes clear the creep's remembered target.
 */
export function runWorker(creep: MyCreepSnapshot, room: RoomSnapshot, gather: Behavior, work: Behavior): Intent[] {
    if (creep.spawning) {
        return [];
    }

    const current = creep.memory.state ?? WorkerState.GATHERING;
    let next = current;
    if (current === WorkerState.GATHERING && creep.store.freeCapacity === 0) {
        next = WorkerState.WORKING;
    } else if (current === WorkerState.WORKING && creep.store.energy === 0) {
        next = WorkerState.GATHERING;
    }

    let stateChange: Partial<CreepMemory> = {};
    let view = creep;
    if (next !== current || creep.memory.state === undefined) {
        stateChange = { state: next, targetId: undefined };
        view = { ...creep, memory: { ...creep.memory, ...stateChange } };
    }

    const step = next === WorkerState.GATHERING ? gather(view, room) : work(view, room);
    const intents = stepToIntents(creep.name, step, stateChange);
    if (next === WorkerState.WORKING) {
        const off = stepOffHarvestTile(creep, room, step.action);
        if (off) {
            intents.push(off);
        }
    }
    return intents;
}

/** Structures creeps can stand on (ramparts only if they're mine). */
const WALKABLE_STRUCTURES: ReadonlySet<StructureConstant> = new Set([STRUCTURE_ROAD, STRUCTURE_CONTAINER, STRUCTURE_RAMPART]);

/** True if the tile is next to a source: a tile creeps harvest from. */
export function isHarvestTile(pos: Pos, room: RoomSnapshot): boolean {
    return room.sources.some(s => getRange(pos, s.pos) <= 1);
}

/** Where an action's target is, and how close the creep must stay to it. */
function actionTarget(action: CreepIntent, room: RoomSnapshot): { pos: Pos, range: number } | null {
    if (!('targetId' in action)) {
        return null;
    }
    const id: string = action.targetId;
    const target = room.constructionSites.find(s => s.id === id)
        ?? room.structures.find(s => s.id === id)
        ?? (room.controller?.id === id ? room.controller : undefined)
        ?? room.creepsPresent.find(c => c.id === id);
    return target ? { pos: target.pos, range: ACTION_RANGE[action.kind] } : null;
}

/**
 * A move off a source's harvest tile for a creep spending its energy there, to a free tile next
 * to it that keeps the action's target in range. Work at range 3 is often done from where the
 * creep last harvested, and while it stands there no one else can harvest: at a source with one
 * open tile, that stops the base's income. Null if the creep isn't on a harvest tile, is already
 * moving or harvesting, or no tile fits.
 */
export function stepOffHarvestTile(creep: MyCreepSnapshot, room: RoomSnapshot, action: CreepIntent | undefined): MoveIntent | null {
    if (creep.pos.roomName !== room.name || !isHarvestTile(creep.pos, room)) {
        return null;
    }
    if (action && (action.kind === 'move' || action.kind === 'harvest')) {
        return null;
    }
    const target = action ? actionTarget(action, room) : null;
    if (action && !target) {
        return null;
    }
    // Every tile next to a harvest tile is within range 2 of its source, so the sources' open
    // tiles say which of them aren't walls.
    const open = new Set(room.sources.flatMap(s => s.openTiles.map(t => `${t.x},${t.y}`)));
    const occupied = new Set([...room.creepsPresent, ...room.hostileCreeps].map(c => `${c.pos.x},${c.pos.y}`));
    const blocked = new Set([
        ...room.structures
            .filter(s => !WALKABLE_STRUCTURES.has(s.structureType) || (s.structureType === STRUCTURE_RAMPART && s.owner !== 'me'))
            .map(s => s.pos),
        ...room.constructionSites.filter(s => !WALKABLE_STRUCTURES.has(s.structureType)).map(s => s.pos),
        ...(room.controller ? [room.controller.pos] : []),
    ].map(p => `${p.x},${p.y}`));

    let best: Pos | null = null;
    let bestRange = Infinity;
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            const pos = { x: creep.pos.x + dx, y: creep.pos.y + dy, roomName: room.name };
            const key = `${pos.x},${pos.y}`;
            // Not on the room's edge, where a creep would leave the room.
            if ((dx === 0 && dy === 0) || pos.x < 1 || pos.y < 1 || pos.x > 48 || pos.y > 48
                || !open.has(key) || occupied.has(key) || blocked.has(key) || isHarvestTile(pos, room)) {
                continue;
            }
            const range = target ? getRange(pos, target.pos) : 0;
            if (target && range > target.range) {
                continue;
            }
            if (range < bestRange) {
                best = pos;
                bestRange = range;
            }
        }
    }
    return best && { kind: 'move', creepName: creep.name, target: best, range: 0 };
}

/** Converts a step into intents, merging any extra memory changes into a single patch. */
export function stepToIntents(creepName: string, step: CreepStep, extraMemory: Partial<CreepMemory> = {}): Intent[] {
    const intents: Intent[] = [];
    if (step.action) {
        intents.push(step.action);
    }
    const patch = { ...extraMemory, ...step.memory };
    if (Object.keys(patch).length > 0) {
        intents.push({ kind: 'setCreepMemory', creepName, patch });
    }
    return intents;
}

/** Remembers `targetId` only if it changed. */
function rememberTarget(creep: MyCreepSnapshot, targetId: Id<_HasId>): Partial<CreepMemory> | undefined {
    return creep.memory.targetId === targetId ? undefined : { targetId };
}

/**
 * Gets energy.
 * - With `fromStores`, first withdraws from ruins, then storage, then the controller container,
 *   then other containers. With `controllerContainerFirst` too (upgraders), the controller
 *   container comes before storage, since haulers fill it first and storage is the base's reserve.
 *   With `fromDrops` too (builders, repairers, upgraders, pioneers), the closest dropped energy (at least MIN_PICKUP)
 *   comes right after storage, ahead of any container: it decays, and before a source's container
 *   is built, a miner's energy only ever lands on the ground.
 * - Otherwise harvests: from `sourceId` if given, else the remembered source, else the source
 *   with the most free tiles (ties broken by range). Sources whose tiles are all taken are
 *   skipped, so creeps wait instead of crowding a source (see `freeSpots`).
 * - With `harvest: false` (once the base's miners work its sources, see `minersAtWork`), never
 *   harvests: the creep waits for energy in stores or on the ground, and the source's tiles stay
 *   free for the miners.
 */
export function gatherEnergy(opts: {
    fromStores: boolean,
    controllerContainerFirst?: boolean,
    fromDrops?: boolean,
    sourceId?: Id<Source>,
    harvest?: boolean,
}): Behavior {
    return (creep, room) => {
        if (opts.fromStores) {
            const take = takeFromStores(creep, room, opts.controllerContainerFirst ?? false, opts.fromDrops ?? false);
            if (take) {
                return take;
            }
        }
        if (opts.harvest === false) {
            return {};
        }

        const source = chooseSource(creep, room, opts.sourceId);
        if (!source) {
            return {};
        }
        const memory = rememberTarget(creep, source.id);
        if (source.energy === 0) {
            // Wait next to an empty source rather than repeatedly failing to harvest.
            return getRange(creep.pos, source.pos) <= 1
                ? { memory }
                : { action: { kind: 'move', creepName: creep.name, target: source.pos, range: 1 }, memory };
        }
        return {
            action: actOrApproach(creep.pos, source.pos, { kind: 'harvest', creepName: creep.name, targetId: source.id }),
            memory,
        };
    };
}

function takeFromStores(creep: MyCreepSnapshot, room: RoomSnapshot, controllerContainerFirst: boolean, fromDrops: boolean): CreepStep | null {
    const ruin = findClosestByRange(creep.pos, room.ruins.filter(r => r.energy > 0));
    const hasEnergy = (s: StructureSnapshot) => (s.store?.energy ?? 0) >= MIN_STORE_WITHDRAW_ENERGY;
    const storage = room.structures.find(s => s.structureType === STRUCTURE_STORAGE && s.owner === 'me' && hasEnergy(s));
    const drop = fromDrops
        ? findClosestByRange(creep.pos, room.droppedResources.filter(d => d.resourceType === RESOURCE_ENERGY && d.amount >= MIN_PICKUP))
        : null;
    const containers = room.structures.filter(s => s.structureType === STRUCTURE_CONTAINER && hasEnergy(s));
    const controllerContainer = containers.find(s => isControllerContainer(s, room));
    const container = controllerContainer ?? findClosestByRange(creep.pos, containers);

    const withdrawTarget = ruin ?? (controllerContainerFirst ? controllerContainer : undefined) ?? storage;
    if (!withdrawTarget && drop) {
        return { action: actOrApproach(creep.pos, drop.pos, { kind: 'pickup', creepName: creep.name, targetId: drop.id }) };
    }
    const target = withdrawTarget ?? container;
    if (!target) {
        return null;
    }
    return {
        action: actOrApproach(creep.pos, target.pos, {
            kind: 'withdraw',
            creepName: creep.name,
            targetId: target.id as Id<Ruin | AnyStoreStructure>,
            resource: RESOURCE_ENERGY,
        }),
    };
}

function chooseSource(creep: MyCreepSnapshot, room: RoomSnapshot, sourceId?: Id<Source>): SourceSnapshot | null {
    if (sourceId) {
        return room.sources.find(s => s.id === sourceId) ?? null;
    }

    const remembered = room.sources.find(s => s.id === creep.memory.targetId);
    if (remembered && remembered.energy > 0) {
        return remembered;
    }
    // A creep already next to a source harvests it. Counting the creeps queued for it (see
    // `freeSpots`) would leave it standing on the tile they need: W11S12's only source has one
    // open tile, and a builder that parked there idled until the room downgraded (2026-12-04).
    const adjacent = room.sources.find(s => s.energy > 0 && getRange(creep.pos, s.pos) <= 1);
    if (adjacent) {
        return adjacent;
    }

    let best: SourceSnapshot | null = null;
    let bestScore: [number, number] = [-Infinity, Infinity];
    for (const source of room.sources.filter(s => s.energy > 0)) {
        const free = freeSpots(source, room, creep.name);
        if (free <= 0) {
            continue;
        }
        const score: [number, number] = [free, getRange(creep.pos, source.pos)];
        if (score[0] > bestScore[0] || (score[0] === bestScore[0] && score[1] < bestScore[1])) {
            best = source;
            bestScore = score;
        }
    }
    return best;
}

/**
 * A source's open tiles minus the creeps (other than `exceptCreep`) using it: standing next to
 * it, or heading there (`memory.targetId`).
 */
export function freeSpots(source: SourceSnapshot, room: RoomSnapshot, exceptCreep?: string): number {
    const users = room.creepsPresent.filter(c => c.name !== exceptCreep
        && (c.memory.targetId === source.id || getRange(c.pos, source.pos) <= 1));
    return source.openSpots - users.length;
}

/** Upgrades the room's controller if it's mine. */
export const upgradeController: Behavior = (creep, room) => {
    const controller = room.controller;
    if (!controller || !controller.my) {
        return {};
    }
    return {
        action: actOrApproach(creep.pos, controller.pos, { kind: 'upgrade', creepName: creep.name, targetId: controller.id }),
    };
};

function hasRoom(structure: StructureSnapshot): boolean {
    return (structure.store?.freeCapacity ?? 0) > 0;
}

/** Where a filler delivers: every delivery tier except storage, which it fills from. */
const FILL_TIERS = DELIVERY_TIERS.slice(0, -1);

/**
 * The structure to deliver to, from the first tier with anything that has room: the remembered
 * target if it's in that tier (so creeps don't flip between equally close targets), else the
 * closest one. A remembered target in a lower tier is dropped as soon as a higher tier needs
 * energy: keeping it starved W13S14's spawn, while its filler fed the always-draining controller
 * container trip after trip (2026-11-30).
 */
function deliveryTarget(creep: MyCreepSnapshot, room: RoomSnapshot, tiers: typeof DELIVERY_TIERS): StructureSnapshot | null {
    for (const tier of tiers) {
        const candidates = room.structures.filter(s => tier(s, room) && hasRoom(s));
        if (candidates.length > 0) {
            return candidates.find(s => s.id === creep.memory.targetId) ?? findClosestByRange(creep.pos, candidates);
        }
    }
    return null;
}

/** The structure a filler should top up next (spawns and extensions, towers, controller container), if any. */
export function fillTarget(creep: MyCreepSnapshot, room: RoomSnapshot): StructureSnapshot | null {
    return deliveryTarget(creep, room, FILL_TIERS);
}

/** Transfers energy to `target`, walking there first, and remembers it. */
export function transferTo(creep: MyCreepSnapshot, target: StructureSnapshot): CreepStep {
    return {
        action: actOrApproach(creep.pos, target.pos, {
            kind: 'transfer',
            creepName: creep.name,
            targetId: target.id as Id<AnyStoreStructure>,
            resource: RESOURCE_ENERGY,
        }),
        memory: rememberTarget(creep, target.id),
    };
}

/**
 * Delivers energy to spawns and extensions, then towers, then the controller container, then
 * storage, keeping the remembered target while it still has room. If nothing needs energy,
 * creeps with WORK parts upgrade the controller; others wait.
 */
export const deliverEnergy: Behavior = (creep, room) => {
    const target = deliveryTarget(creep, room, DELIVERY_TIERS);
    if (!target) {
        return (creep.activeParts[WORK] ?? 0) > 0 ? upgradeController(creep, room) : {};
    }
    return transferTo(creep, target);
};

/**
 * Delivers to the room's storage only, for haulers while a filler works the base (see
 * `tasks/fill_task.ts`). Without a storage with room, delivers like `deliverEnergy`.
 */
export const deliverToStorage: Behavior = (creep, room) => {
    const storage = room.structures.find(s => s.structureType === STRUCTURE_STORAGE && s.owner === 'me' && hasRoom(s));
    return storage ? transferTo(creep, storage) : deliverEnergy(creep, room);
};

/**
 * Builds the most important construction site (by `BUILD_PRIORITY`: spawn, extensions, towers,
 * ...), the closest one among equals. Keeps its remembered site unless a more important one
 * appears. Upgrades if there are none.
 */
export const buildNearest: Behavior = (creep, room) => {
    const sites = room.constructionSites;
    const top = Math.min(...sites.map(s => priorityOf(s.structureType)));
    const mostImportant = sites.filter(s => priorityOf(s.structureType) === top);
    // Keep the remembered site unless something more important has appeared.
    const site = mostImportant.find(s => s.id === creep.memory.targetId)
        ?? findClosestByRange(creep.pos, mostImportant);
    if (!site) {
        return upgradeController(creep, room);
    }
    return {
        action: actOrApproach(creep.pos, site.pos, { kind: 'build', creepName: creep.name, targetId: site.id }),
        memory: rememberTarget(creep, site.id),
    };
};

function isWall(structure: StructureSnapshot): boolean {
    return structure.structureType === STRUCTURE_WALL || structure.structureType === STRUCTURE_RAMPART;
}

/**
 * Repairs the remembered structure while it still needs it (the memory is cleared each time the
 * creep refills, so it never sticks to one wall for long). Otherwise, in order: the closest
 * critically damaged structure, the closest damaged non-wall structure, then the weakest wall or
 * rampart below its RCL target (see `defense/repair_targets.ts`). Only walls in `plannedWalls`
 * (the base layout's) are repaired. Upgrades if nothing needs repair.
 */
export const repairNearest = (plannedWalls: ReadonlySet<string>): Behavior => (creep, room) => {
    const rcl = room.controller?.level ?? 0;
    const damaged = room.structures.filter(s => needsRepair(s, rcl, plannedWalls));
    const walls = damaged.filter(isWall);
    const weakestWall = walls.reduce<StructureSnapshot | null>((weakest, s) => !weakest || s.hits < weakest.hits ? s : weakest, null);
    const target = damaged.find(s => s.id === creep.memory.targetId)
        ?? findClosestByRange(creep.pos, damaged.filter(s => s.hits <= CRITICAL_REPAIR_HITS))
        ?? findClosestByRange(creep.pos, damaged.filter(s => !isWall(s)))
        ?? weakestWall;
    if (!target) {
        return upgradeController(creep, room);
    }
    return {
        action: actOrApproach(creep.pos, target.pos, { kind: 'repair', creepName: creep.name, targetId: target.id }),
        memory: rememberTarget(creep, target.id),
    };
};
