import { actOrApproach } from "intents/helpers";
import { coreLinkHasSurplus, coreLinkWantsEnergy, findLinks } from "base/links";
import { Intent } from "intents/types";
import { getMyStructures, getRange } from "snapshot/queries";
import { RoomSnapshot, StructureSnapshot } from "snapshot/types";
import { Behavior, deliverEnergy, deliverToStorage, fillTarget, stepToIntents, transferTo } from "./behaviors";
import { isRetiring } from "./mine_task";
import { BodyPattern, FillTaskMemory, SpawnRequest, TaskContext, TaskDefinition } from "./types";

/** Short trips inside the base, so a medium body: 500 energy carried. */
export const FILLER_BODY: BodyPattern = { pattern: [CARRY, MOVE], maxRepeats: 10 };

/** Just above the first hauler: with storage stocked, a filler refills the spawn faster. */
export const FILLER_PRIORITY = 101;

/** The filler is replaced this many tiles' walk before it dies (it spawns next to storage). */
const FILLER_REPLACE_DISTANCE = 10;

export function myStorage(room: RoomSnapshot): StructureSnapshot | undefined {
    return getMyStructures(room, STRUCTURE_STORAGE)[0];
}

/** True while one of the base's fill task creeps is in the base and spawned. */
export function fillerWorking(ctx: TaskContext): boolean {
    const fillTasks = new Set(ctx.baseTasks.filter(t => t.type === 'fill').map(t => t.name));
    return ctx.home.creepsPresent.some(c => fillTasks.has(c.memory.taskName) && !c.spawning);
}

/**
 * How haulers (home, remote and loot) deliver: only to storage while a filler works the base,
 * so they don't crowd the spawn, extensions and controller container. Without one, they fill
 * everything themselves (`deliverEnergy`), so the base never stalls waiting on a filler.
 */
export function haulerDelivery(ctx: TaskContext): Behavior {
    return myStorage(ctx.home) && fillerWorking(ctx) ? deliverToStorage : deliverEnergy;
}

/**
 * Once the base has a storage: one filler takes energy from storage to the spawns and
 * extensions, then towers, then the controller container, then the core link when the
 * controller link needs it (see `base/links.ts`). Otherwise it empties the core link (where the
 * source links send) into storage. Haulers then only carry energy into
 * storage (see `haulerDelivery`), so each trip is predictable and the base's busy tiles see one
 * creep instead of every hauler.
 *
 * It delivers whenever it carries energy and something has room, and otherwise tops up from
 * storage, so it's usually full and ready when extensions empty. Ends if the storage is lost;
 * its creep is then adopted (e.g. as a hauler).
 */
export const fillTask: TaskDefinition<FillTaskMemory> = {
    getSpawnRequests(task, ctx) {
        if (!myStorage(ctx.home)) {
            return [];
        }
        if (ctx.creeps.some(c => !isRetiring(c, FILLER_REPLACE_DISTANCE))) {
            return [];
        }
        const request: SpawnRequest = {
            taskName: task.name,
            priority: FILLER_PRIORITY,
            body: FILLER_BODY,
            // Nobody may be refilling the spawn, so take what's affordable now.
            urgent: ctx.creeps.length === 0,
        };
        return [request];
    },

    decide(task, ctx) {
        const storage = myStorage(ctx.home);
        const links = findLinks(ctx.home);
        const drainCore = coreLinkHasSurplus(links) && (storage?.store?.freeCapacity ?? 0) > 0;
        const intents: Intent[] = [];
        for (const creep of ctx.creeps) {
            if (creep.spawning || !storage) {
                continue;
            }
            const target = fillTarget(creep, ctx.home) ?? (coreLinkWantsEnergy(links) ? links.core! : null);
            if (target && creep.store.energy > 0) {
                intents.push(...stepToIntents(creep.name, transferTo(creep, target)));
            } else if (drainCore) {
                // Empty the core link: take what it holds, and put it in storage once full.
                intents.push(creep.store.freeCapacity > 0
                    ? actOrApproach(creep.pos, links.core!.pos, {
                        kind: 'withdraw', creepName: creep.name, targetId: links.core!.id as Id<StructureLink>, resource: RESOURCE_ENERGY,
                    })
                    : actOrApproach(creep.pos, storage.pos, {
                        kind: 'transfer', creepName: creep.name, targetId: storage.id as Id<StructureStorage>, resource: RESOURCE_ENERGY,
                    }));
            } else if (creep.store.freeCapacity > 0 && (storage.store?.energy ?? 0) > 0) {
                intents.push(actOrApproach(creep.pos, storage.pos, {
                    kind: 'withdraw', creepName: creep.name, targetId: storage.id as Id<StructureStorage>, resource: RESOURCE_ENERGY,
                }));
            } else if (getRange(creep.pos, storage.pos) > 2) {
                // Nothing to do: wait by storage
                intents.push({ kind: 'move', creepName: creep.name, target: storage.pos, range: 2 });
            }
        }
        return intents;
    },

    isDone(task, ctx) {
        return !myStorage(ctx.home);
    },
};
