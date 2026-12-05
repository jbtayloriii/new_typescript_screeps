import { findLinks } from "base/links";
import { Intent } from "intents/types";
import { getRange } from "snapshot/queries";
import { MyCreepSnapshot, Pos, RoomSnapshot, SourceSnapshot, StructureSnapshot } from "snapshot/types";
import { bodyCost, buildBody, spawnTicks, ticksPerTile } from "spawning/body";
import { deliverEnergy, gatherEnergy, runWorker } from "./behaviors";
import { BodyPattern, MineTaskMemory, SpawnRequest, TaskContext, TaskDefinition, TaskMemory } from "./types";

/** 5 WORK parts harvest 10 energy/tick, all a source regenerates. Extra MOVE parts when affordable. */
export const MINER_BODY: BodyPattern = { base: [WORK, WORK, WORK, WORK, WORK, MOVE], pattern: [MOVE], maxRepeats: 2 };
export const MINER_COST = bodyCost(MINER_BODY.base!);
/**
 * A miner for a source with a link: a CARRY part so it can transfer what it harvests into the
 * link instead of dropping it for haulers (see `base/links.ts`).
 */
export const LINK_MINER_BODY: BodyPattern = { base: [WORK, WORK, WORK, WORK, WORK, CARRY, MOVE], pattern: [MOVE], maxRepeats: 2 };
export const LINK_MINER_COST = bodyCost(LINK_MINER_BODY.base!);
/** WORK parts that harvest everything a source regenerates. */
export const MINER_WORK_PER_SOURCE = MINER_BODY.base!.filter(p => p === WORK).length;
/** Before the full miner is affordable: 2 to 5 WORK (2 at 300 energy capacity), one MOVE. */
export const SMALL_MINER_BODY: BodyPattern = { base: [WORK, MOVE], pattern: [WORK], maxRepeats: MINER_WORK_PER_SOURCE - 1 };
/** Small miners share a source (one per open tile) until their WORK adds up to a full miner's. */
export const MAX_MINERS_PER_SOURCE = 3;
/**
 * Miners take over from harvesters at this RCL, sized to the base's energy capacity. From here
 * only miners harvest the base's sources; other creeps take the energy they drop (see
 * `gatherEnergy`'s `harvest` option), so nobody else needs the source's tiles.
 */
export const MINER_RCL = 2;

/** Before a miner is affordable: harvesters that walk their energy back (or park on a container). */
export const HARVESTER_BODY: BodyPattern = { pattern: [WORK, CARRY, MOVE], maxRepeats: 3 };
export const MAX_HARVESTERS_PER_SOURCE = 2;

/** With nobody at a source the base's income stops, so the first creep there outranks everything else. */
export const FIRST_MINER_PRIORITY = 105;
export const REPLACEMENT_MINER_PRIORITY = 98;
export const HARVESTER_PRIORITY = 100;

/** Source containers are placed from this RCL, like the base layout's (they cost 5000 energy). */
export const SOURCE_CONTAINER_RCL = 2;

/** Path length used when the base hasn't measured the real one yet. */
export const DEFAULT_SOURCE_DISTANCE = 25;

/**
 * Miners are spawned with `role: 'miner'`. Most have no CARRY: they only harvest, and their
 * energy drops into the container (or onto the ground). A link miner's CARRY only fills the
 * source link. Miners spawned before the role have no CARRY, so that counts too.
 */
export function isMiner(creep: MyCreepSnapshot): boolean {
    return creep.memory.role === 'miner' || (creep.activeParts[CARRY] ?? 0) === 0;
}

/** The source link this mine's miner fills: next to its container tile (or within 2 of the source without one). */
export function mineLink(task: MineTaskMemory, home: RoomSnapshot): StructureSnapshot | undefined {
    const source = home.sources.find(s => s.id === task.sourceId);
    if (!source) {
        return undefined;
    }
    const tile = tileOf(task, source);
    return findLinks(home).sources.find(l => tile ? getRange(l.pos, tile) <= 1 : getRange(l.pos, source.pos) <= 2);
}

/**
 * True when this mine's energy goes through its source link rather than haulers: the link is
 * built and a miner with a CARRY part works the source. Haulers aren't sized for it (see
 * `haulCarryNeeded`); whatever overflows into the container is still collected.
 */
export function linkMining(task: MineTaskMemory, home: RoomSnapshot): boolean {
    return mineLink(task, home) !== undefined && home.creepsPresent.some(c =>
        c.memory.taskName === task.name && isMiner(c) && !c.spawning && (c.activeParts[CARRY] ?? 0) > 0);
}

/**
 * True when a miner should be replaced now: its remaining life is less than the time to spawn a
 * replacement plus the replacement's walk to the source.
 */
export function isRetiring(creep: MyCreepSnapshot, distance: number): boolean {
    if (creep.ticksToLive === undefined) {
        return false;
    }
    const parts = Object.values(creep.activeParts).reduce((sum, n) => sum + (n ?? 0), 0);
    return creep.ticksToLive < spawnTicks(parts) + distance * ticksPerTile(creep.activeParts);
}

/** The container tile as a position in the source's room, if the task has one. */
function tileOf(task: MineTaskMemory, source: SourceSnapshot): Pos | null {
    return task.containerTile ? { x: task.containerTile.x, y: task.containerTile.y, roomName: source.pos.roomName } : null;
}

function samePos(a: Pos, b: Pos): boolean {
    return a.x === b.x && a.y === b.y && a.roomName === b.roomName;
}

function hasContainerAt(room: RoomSnapshot, tile: Pos): boolean {
    return room.structures.some(s => s.structureType === STRUCTURE_CONTAINER && samePos(s.pos, tile));
}

/**
 * True when this source's energy has to be carried away by haulers: a container exists at its
 * tile (harvesters may park on it), or a miner works it.
 */
export function needsHauling(task: MineTaskMemory, home: RoomSnapshot): boolean {
    const source = home.sources.find(s => s.id === task.sourceId);
    const tile = source && tileOf(task, source);
    return (tile !== null && tile !== undefined && hasContainerAt(home, tile))
        || home.creepsPresent.some(c => c.memory.taskName === task.name && isMiner(c));
}

/**
 * True once a miner (not spawning) works one of the base's sources. From then on, other creeps
 * stop harvesting (`gatherEnergy`'s `harvest: false`) and take the energy the miners drop. If the
 * miners die without a replacement, this turns false and they harvest again.
 */
export function minersAtWork(baseTasks: readonly TaskMemory[], home: RoomSnapshot): boolean {
    const mineTasks = new Set(baseTasks.filter(t => t.type === 'mine').map(t => t.name));
    return home.creepsPresent.some(c => mineTasks.has(c.memory.taskName) && isMiner(c) && !c.spawning);
}

/** True if any of the base's haul task creeps is in the room and not spawning. */
function hasHauler(baseTasks: readonly TaskMemory[], home: RoomSnapshot): boolean {
    const haulTasks = new Set(baseTasks.filter(t => t.type === 'haul').map(t => t.name));
    return home.creepsPresent.some(c => haulTasks.has(c.memory.taskName) && !c.spawning);
}

/** Moves a parked creep to its tile (or beside the source if the tile is taken), then harvests. */
function parkAndHarvest(creep: MyCreepSnapshot, source: SourceSnapshot, tile: Pos | null, ctx: TaskContext): Intent[] {
    // A retiring creep may still hold the tile; its replacement mines from beside it.
    const tileTaken = tile !== null && ctx.home.creepsPresent.some(o => o.name !== creep.name && samePos(o.pos, tile));
    const standAt = tile && !tileTaken ? tile : null;
    if (standAt && !samePos(creep.pos, standAt)) {
        return [{ kind: 'move', creepName: creep.name, target: standAt, range: 0 }];
    }
    if (!standAt && getRange(creep.pos, source.pos) > 1) {
        return [{ kind: 'move', creepName: creep.name, target: source.pos, range: 1 }];
    }
    return source.energy > 0 ? [{ kind: 'harvest', creepName: creep.name, targetId: source.id }] : [];
}

/**
 * Transfers a link miner's energy into the source link next to it once the next harvest wouldn't
 * fit, in the same tick as it harvests, so nothing drops. With the link full, it keeps harvesting
 * and the extra drops into the container as before.
 */
function fillLink(creep: MyCreepSnapshot, link: StructureSnapshot | undefined): Intent[] {
    const harvestPerTick = (creep.activeParts[WORK] ?? 0) * HARVEST_POWER;
    if (!link || (creep.activeParts[CARRY] ?? 0) === 0 || creep.store.energy === 0
        || creep.store.freeCapacity > harvestPerTick || (link.store?.freeCapacity ?? 0) === 0
        || getRange(creep.pos, link.pos) > 1) {
        return [];
    }
    return [{ kind: 'transfer', creepName: creep.name, targetId: link.id as Id<StructureLink>, resource: RESOURCE_ENERGY }];
}

/** The miner body to request, given the WORK the source still lacks and whether it has a link to fill. */
export function minerBody(energyCapacity: number, workMissing: number, hasLink = false): BodyPattern {
    if (hasLink && energyCapacity >= LINK_MINER_COST && workMissing >= MINER_WORK_PER_SOURCE) {
        return LINK_MINER_BODY;
    }
    if (energyCapacity >= MINER_COST && workMissing >= MINER_WORK_PER_SOURCE) {
        return MINER_BODY;
    }
    return { ...SMALL_MINER_BODY, maxRepeats: Math.max(0, Math.min(SMALL_MINER_BODY.maxRepeats, workMissing - 1)) };
}

/**
 * Everything to do with one of the base's own sources, adapting as the base grows:
 *
 * - **At RCL 1** (unless the full miner is already affordable): up to 2 harvesters, never more
 *   than the source has open tiles. They harvest and walk the energy back. Once the source's
 *   container exists and the base has a hauler, one harvester parks on the container and keeps
 *   harvesting: a full creep drops the extra into the container under it, for haulers to take.
 * - **From RCL 2**: miners, sized to the energy capacity. The full miner (`5×WORK + MOVE`, from
 *   550) works the source alone; before that, smaller miners (2 WORK at 300) share it, one per
 *   open tile and at most MAX_MINERS_PER_SOURCE, until their WORK adds up to 5. The first parks on
 *   the container tile, the others beside the source. Miners are replaced early before they die.
 *   When a miner is working, the task releases its harvesters (they become orphans and are
 *   adopted, e.g. as haulers).
 * - **Once the source's link is built** (RCL 6+, see `base/links.ts`): new miners get a CARRY
 *   part and transfer into the link as they harvest. Haulers are no longer sized for the source
 *   (`linkMining`); they only collect what overflows into the container when the link is full.
 * - **On collapse** (no creeps here and not enough energy for the miner it would spawn): one
 *   urgent harvester to recover with.
 *
 * The container is an optimization, not a requirement: without it the miner drop mines. If it's
 * missing (from RCL 2), the task places its construction site right away.
 */
export const mineTask: TaskDefinition<MineTaskMemory> = {
    getSpawnRequests(task, ctx) {
        const source = ctx.home.sources.find(s => s.id === task.sourceId);
        if (!source) {
            return [];
        }
        const harvester = (i: number): SpawnRequest => ({
            taskName: task.name,
            priority: HARVESTER_PRIORITY - 10 * i,
            body: HARVESTER_BODY,
            // Without anyone harvesting, the base can't refill, so spawn whatever is affordable now.
            urgent: i === 0,
        });

        const capacity = ctx.home.energyCapacityAvailable;
        if ((ctx.home.controller?.level ?? 0) >= MINER_RCL || capacity >= MINER_COST) {
            const distance = ctx.baseMemory.sourceDistances?.[task.sourceId] ?? DEFAULT_SOURCE_DISTANCE;
            const miners = ctx.creeps.filter(isMiner);
            const harvesters = ctx.creeps.filter(c => !isMiner(c));
            const working = miners.filter(c => !isRetiring(c, distance));
            let work = working.reduce((sum, c) => sum + (c.activeParts[WORK] ?? 0), 0);
            const maxMiners = Math.max(1, Math.min(MAX_MINERS_PER_SOURCE, source.openSpots));
            const nobodyWorking = miners.length === 0 && harvesters.length === 0;
            const requests: SpawnRequest[] = [];
            const hasLink = mineLink(task, ctx.home) !== undefined;
            for (let count = working.length; count < maxMiners && work < MINER_WORK_PER_SOURCE; count++) {
                const body = minerBody(capacity, MINER_WORK_PER_SOURCE - work, hasLink);
                const planned = buildBody(body, capacity);
                if (requests.length === 0 && nobodyWorking && ctx.home.energyAvailable < (planned ? bodyCost(planned) : Infinity)) {
                    return [harvester(0)];
                }
                requests.push({
                    taskName: task.name,
                    priority: requests.length === 0 && nobodyWorking ? FIRST_MINER_PRIORITY : REPLACEMENT_MINER_PRIORITY - requests.length,
                    body,
                    memory: { role: 'miner' },
                });
                work += planned ? planned.filter(p => p === WORK).length : 1;
            }
            return requests;
        }

        const requests: SpawnRequest[] = [];
        for (let i = ctx.creeps.length; i < Math.min(MAX_HARVESTERS_PER_SOURCE, source.openSpots); i++) {
            requests.push(harvester(i));
        }
        return requests;
    },

    decide(task, ctx) {
        const source = ctx.home.sources.find(s => s.id === task.sourceId);
        if (!source) {
            return [];
        }
        const tile = tileOf(task, source);
        const container = tile !== null && hasContainerAt(ctx.home, tile);
        const minerWorking = ctx.creeps.some(c => isMiner(c) && !c.spawning);
        const harvesters = ctx.creeps.filter(c => !isMiner(c) && !c.spawning);
        // The harvester that parks on the container: whoever is on the tile, else the first one.
        const parked = (tile && harvesters.find(c => samePos(c.pos, tile))) ?? harvesters[0];
        const canPark = container && hasHauler(ctx.baseTasks, ctx.home);
        const walk = gatherEnergy({ fromStores: false, sourceId: source.id });
        const link = mineLink(task, ctx.home);
        const intents: Intent[] = [];

        for (const creep of ctx.creeps) {
            if (creep.spawning) {
                continue;
            }
            if (isMiner(creep)) {
                intents.push(...parkAndHarvest(creep, source, tile, ctx), ...fillLink(creep, link));
            } else if (minerWorking) {
                intents.push({ kind: 'setCreepMemory', creepName: creep.name, patch: { taskName: '' } });
            } else if (creep === parked && canPark) {
                intents.push(...parkAndHarvest(creep, source, tile, ctx));
            } else {
                intents.push(...runWorker(creep, ctx.home, walk, deliverEnergy));
            }
        }

        if (tile && !container && (ctx.home.controller?.level ?? 0) >= SOURCE_CONTAINER_RCL) {
            const at = (s: { pos: Pos, structureType: string }) => s.structureType === STRUCTURE_CONTAINER && samePos(s.pos, tile);
            if (!ctx.home.constructionSites.some(at)) {
                intents.push({ kind: 'createConstructionSite', pos: tile, structureType: STRUCTURE_CONTAINER });
            }
        }
        return intents;
    },

    isDone(task, ctx) {
        return !ctx.home.sources.some(s => s.id === task.sourceId);
    },
};
