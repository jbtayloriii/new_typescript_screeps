import { actOrApproach } from "intents/helpers";
import { Intent } from "intents/types";
import { getRange } from "snapshot/queries";
import { MyCreepSnapshot, Pos, StructureSnapshot } from "snapshot/types";
import { buildBody } from "spawning/body";
import { gatherEnergy, runWorker, upgradeController } from "./behaviors";
import { upgradeWorkBudget } from "./economy";
import { isRetiring, minersAtWork } from "./mine_task";
import { BodyPattern, SpawnRequest, TaskContext, TaskDefinition, UpgradeTaskMemory } from "./types";

export const MAX_UPGRADERS = 6;
/** Upgraders that walk between storage and the controller (before the controller container). */
export const UPGRADER_BODY: BodyPattern = { pattern: [WORK, CARRY, MOVE], maxRepeats: 10 };
/**
 * Upgraders that stand at a spot for life: they walk there once, so 1 MOVE per 2 WORK (full speed
 * on roads). 1 + 2 × repeats WORK, up to 31. After a withdrawal a creep holds its capacity minus
 * one tick's upgrade, which must still cover the next tick: capacity ≥ 2 × WORK. 2 CARRY (100)
 * cover up to 50 WORK; 1 would cover only 25.
 */
export const STATIC_UPGRADER_BODY: BodyPattern = { base: [WORK, CARRY, CARRY, MOVE], pattern: [WORK, WORK, MOVE], maxRepeats: 15 };

/** The first upgrader keeps the controller from downgrading, so it comes right after the economy. */
export const FIRST_UPGRADER_PRIORITY = 85;
export const EXTRA_UPGRADER_PRIORITY = 50;

/** Extra tiles added to the straight-line range from the spawn, for replacing static upgraders on time. */
const WALK_MARGIN = 5;

/** The controller container, if it's built: static upgraders need it. */
function controllerContainer(ctx: TaskContext): StructureSnapshot | undefined {
    const tile = ctx.baseMemory.controllerContainer;
    return tile && ctx.home.structures.find(s =>
        s.structureType === STRUCTURE_CONTAINER && s.pos.x === tile.x && s.pos.y === tile.y);
}

/** The upgrade spots in use: only once the container they're planned around exists. */
function upgradeSpots(ctx: TaskContext): Pos[] {
    if (!controllerContainer(ctx)) {
        return [];
    }
    return (ctx.baseMemory.upgradeSpots ?? []).map(s => ({ x: s.x, y: s.y, roomName: ctx.home.name }));
}

const sameTile = (a: { x: number, y: number }, b: { x: number, y: number }) => a.x === b.x && a.y === b.y;

/**
 * Gives each upgrader a spot: the one it remembers, unless another upgrader took it first (in
 * name order), else the first free one. Upgraders left over (a replacement arriving before the
 * creep it replaces dies, or adopted extras) get none.
 */
export function assignSpots(creeps: readonly MyCreepSnapshot[], spots: readonly Pos[]): Map<string, Pos> {
    const assigned = new Map<string, Pos>();
    const free = [...spots];
    const take = (creep: MyCreepSnapshot, spot: Pos) => {
        assigned.set(creep.name, spot);
        free.splice(free.indexOf(spot), 1);
    };
    const sorted = [...creeps].sort((a, b) => a.name.localeCompare(b.name));
    const waiting: MyCreepSnapshot[] = [];
    for (const creep of sorted) {
        const remembered = creep.memory.spot && free.find(s => sameTile(s, creep.memory.spot!));
        if (remembered) {
            take(creep, remembered);
        } else {
            waiting.push(creep);
        }
    }
    for (const creep of waiting) {
        if (free.length > 0) {
            take(creep, free[0]);
        }
    }
    return assigned;
}

/**
 * A static upgrader: walks to its spot (upgrading on the way once in range), then upgrades every
 * tick, withdrawing from the controller container in the same tick when it's running low. It never leaves: when the
 * container is empty it waits for the filler or haulers to top it up.
 */
function decideStatic(creep: MyCreepSnapshot, spot: Pos, container: StructureSnapshot, ctx: TaskContext): Intent[] {
    const intents: Intent[] = [];
    if (creep.memory.spot === undefined || !sameTile(creep.memory.spot, spot)) {
        intents.push({ kind: 'setCreepMemory', creepName: creep.name, patch: { spot: { x: spot.x, y: spot.y }, targetId: undefined } });
    }
    const controller = ctx.home.controller;
    if (!sameTile(creep.pos, spot)) {
        intents.push({ kind: 'move', creepName: creep.name, target: spot, range: 0 });
    }
    if (controller && creep.store.energy > 0 && getRange(creep.pos, controller.pos) <= 3) {
        intents.push({ kind: 'upgrade', creepName: creep.name, targetId: controller.id });
    }
    // Each WORK part spends 1 energy per tick. Withdraw once what's left after this tick's upgrade
    // wouldn't cover the next one, so the upgrade never runs short.
    const work = creep.activeParts[WORK] ?? 0;
    if (creep.store.energy < 2 * work && creep.store.freeCapacity > 0 && (container.store?.energy ?? 0) > 0
        && getRange(creep.pos, container.pos) <= 1) {
        intents.push({ kind: 'withdraw', creepName: creep.name, targetId: container.id as Id<StructureContainer>, resource: RESOURCE_ENERGY });
    }
    return intents;
}

/**
 * Gets energy and upgrades the base's controller. Requests upgraders until their WORK parts
 * reach the base's upgrade budget (see `upgradeWorkBudget`), with each body capped to the WORK
 * still missing so a small budget doesn't get one oversized upgrader.
 *
 * Once the controller container is built and the base has upgrade spots (see
 * `chooseUpgradeSpots`), upgraders are static: one per spot, mostly WORK, each walking to its
 * spot once and staying there off the roads, and replaced before they die. Before that (or for
 * upgraders without a spot), they walk between their energy and the controller.
 */
export const upgradeTask: TaskDefinition<UpgradeTaskMemory> = {
    getSpawnRequests(task, ctx) {
        const budget = upgradeWorkBudget(ctx.economy, ctx.home);
        const spots = upgradeSpots(ctx);
        const staticMode = spots.length > 0;
        const spawn = ctx.home.structures.find(s => s.structureType === STRUCTURE_SPAWN && s.owner === 'me');
        const container = controllerContainer(ctx);
        const distance = spawn && container ? getRange(spawn.pos, container.pos) + WALK_MARGIN : 0;
        const working = staticMode ? ctx.creeps.filter(c => !isRetiring(c, distance)) : ctx.creeps;
        let work = working.reduce((sum, c) => sum + (c.activeParts[WORK] ?? 0), 0);
        const maxCreeps = staticMode ? spots.length : MAX_UPGRADERS;
        const requests: SpawnRequest[] = [];
        for (let i = working.length; i < maxCreeps && work < budget; i++) {
            const body: BodyPattern = staticMode
                ? { ...STATIC_UPGRADER_BODY, maxRepeats: Math.min(STATIC_UPGRADER_BODY.maxRepeats, Math.max(0, Math.ceil((budget - work - 1) / 2))) }
                : { ...UPGRADER_BODY, maxRepeats: Math.min(UPGRADER_BODY.maxRepeats, budget - work) };
            const planned = buildBody(body, ctx.home.energyCapacityAvailable);
            work += planned ? planned.filter(p => p === WORK).length : 1;
            requests.push({
                taskName: task.name,
                priority: i === 0 ? FIRST_UPGRADER_PRIORITY : EXTRA_UPGRADER_PRIORITY - 5 * (i - 1),
                body,
            });
        }
        return requests;
    },

    decide(task, ctx) {
        const gather = gatherEnergy({
            fromStores: true, controllerContainerFirst: true, fromDrops: true, harvest: !minersAtWork(ctx.baseTasks, ctx.home),
        });
        const container = controllerContainer(ctx);
        const spots = upgradeSpots(ctx);
        const active = ctx.creeps.filter(c => !c.spawning);
        const assigned = container ? assignSpots(active, spots) : new Map<string, Pos>();
        return active.flatMap(creep => {
            const spot = assigned.get(creep.name);
            return spot && container
                ? decideStatic(creep, spot, container, ctx)
                : runWorker(creep, ctx.home, gather, upgradeController);
        });
    },

    isDone(task, ctx) {
        return !ctx.home.controller?.my;
    },
};
