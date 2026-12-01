import { Intent } from "intents/types";
import { hostileSafeModeEnd } from "military/safe_mode";
import { isInRange } from "snapshot/queries";
import { HostileCreepSnapshot, StructureSnapshot } from "snapshot/types";
import { buildBody } from "spawning/body";
import { Behavior, runWorker, stepToIntents, WorkerState } from "./behaviors";
import { lootableEnergy } from "./energy_piles";
import { collectEnergy } from "./haul_task";
import { deliverHome, moveToRoom, ROOM_CENTER_RANGE } from "./remote_mine_task";
import { BodyPattern, LootTaskMemory, SpawnRequest, TaskContext, TaskDefinition } from "./types";

export const LOOT_HAULER_BODY: BodyPattern = { pattern: [CARRY, MOVE], maxRepeats: 16 };
/** Haulers make repeat trips, so a big pile gets a few haulers, not one per load. */
export const MAX_LOOTERS = 3;
/** Below the economy and remote mining: looting is a bonus. */
export const LOOTER_PRIORITY = 25;
/**
 * Without vision, hostiles seen this recently keep haulers away. Shorter than the remote mines'
 * cooldown: ruins only last 500 ticks, and what's left after an attack is usually undefended.
 */
export const LOOT_THREAT_COOLDOWN = 100;

function isCombat(h: HostileCreepSnapshot): boolean {
    return (h.activeParts[ATTACK] ?? 0) + (h.activeParts[RANGED_ATTACK] ?? 0) > 0;
}

function isArmedTower(s: StructureSnapshot): boolean {
    return s.structureType === STRUCTURE_TOWER && s.owner === 'other' && (s.store?.energy ?? 0) >= TOWER_ENERGY_COST;
}

/**
 * Why haulers should stay out of the target room, or null if it's safe. Haulers can't fight, so
 * any combat creep, any tower with energy, or the owner's safe mode keeps them out. Uses the room
 * itself when visible, else intel.
 */
export function lootDanger(task: LootTaskMemory, ctx: TaskContext): string | null {
    if (hostileSafeModeEnd(task.targetRoom, ctx.world, ctx.intel) !== undefined) {
        return 'safe mode';
    }
    const live = ctx.world.getRoom(task.targetRoom);
    if (live) {
        if (live.hostileCreeps.some(isCombat)) return 'hostiles';
        if (live.structures.some(isArmedTower)) return 'towers';
        return null;
    }
    const intel = ctx.intel[task.targetRoom];
    if (!intel) return 'no intel';
    if ((intel.hostileTowers ?? 0) > 0) return 'towers';
    const seen = intel.hostilesLastSeen;
    if (intel.hostileCombatCreeps > 0 || (seen !== undefined && ctx.world.tick - seen < LOOT_THREAT_COOLDOWN)) return 'hostiles';
    return null;
}

/**
 * Energy left to take: counted live when visible, else from intel. A room not seen since the
 * directive began (e.g. old intel) counts as unknown.
 */
export function lootLeft(task: LootTaskMemory, ctx: TaskContext): number | 'unknown' {
    const live = ctx.world.getRoom(task.targetRoom);
    if (live) {
        return lootableEnergy(live);
    }
    const intel = ctx.intel[task.targetRoom];
    const since = ctx.directives[task.directiveId]?.createdAt ?? 0;
    return intel && intel.lastSeen >= since ? intel.loot ?? 0 : 'unknown';
}

/** Walks to the target room, then collects there (sharing piles with the other looters). */
function gatherLoot(task: LootTaskMemory, ctx: TaskContext): Behavior {
    const collect = collectEnergy(ctx.creeps, { includeControllerContainer: true });
    return (creep) => {
        const live = ctx.world.getRoom(task.targetRoom);
        if (creep.pos.roomName !== task.targetRoom || !live) {
            return { action: { kind: 'move', creepName: creep.name, target: { x: 25, y: 25, roomName: task.targetRoom }, range: ROOM_CENTER_RANGE } };
        }
        const step = collect(creep, live);
        if (!step.action && creep.store.energy > 0) {
            // Nothing left that fits: bring home what it has rather than waiting to fill up.
            return { memory: { state: WorkerState.WORKING, targetId: undefined } };
        }
        return step;
    };
}

/**
 * Carries another room's loose energy home: containers (including the controller's), ruins,
 * tombstones and drops, but not what's under the owner's ramparts. Runs a loot directive, which
 * comes from `cmd.loot`, an orange flag, or an attack that left energy behind.
 *
 * - Haulers (CARRY/MOVE) are sized to the loot left, up to MAX_LOOTERS, making repeat trips.
 * - Nothing spawns while the room is dangerous (see `lootDanger`); haulers already out retreat,
 *   delivering what they carry. Pair with `cmd.attack` to clear defenses, or `cmd.escort` to
 *   guard the haulers.
 * - The directive ends once the room is seen nearly empty (see `planDirectives`).
 */
export const lootTask: TaskDefinition<LootTaskMemory> = {
    getSpawnRequests(task, ctx) {
        if (lootDanger(task, ctx)) {
            return [];
        }
        const left = lootLeft(task, ctx);
        const capacity = CARRY_CAPACITY * (buildBody(LOOT_HAULER_BODY, ctx.home.energyCapacityAvailable) ?? [CARRY])
            .filter(p => p === CARRY).length;
        // Unknown: send one to look.
        const wanted = left === 'unknown' ? 1 : Math.min(MAX_LOOTERS, Math.ceil(left / capacity));
        const requests: SpawnRequest[] = [];
        for (let i = ctx.creeps.length; i < wanted; i++) {
            requests.push({ taskName: task.name, priority: LOOTER_PRIORITY - i, body: LOOT_HAULER_BODY });
        }
        return requests;
    },

    decide(task, ctx) {
        const danger = lootDanger(task, ctx);
        const gather = gatherLoot(task, ctx);
        const deliver = deliverHome(ctx.home);
        const intents: Intent[] = [];
        for (const creep of ctx.creeps) {
            if (creep.spawning) {
                continue;
            }
            if (!danger) {
                intents.push(...runWorker(creep, ctx.home, gather, deliver));
            } else if (creep.store.energy > 0) {
                intents.push(...stepToIntents(creep.name, deliver(creep, ctx.home)));
            } else if (!isInRange(creep.pos, { x: 25, y: 25, roomName: ctx.home.name }, ROOM_CENTER_RANGE)) {
                intents.push(moveToRoom(creep, ctx.home.name));
            }
        }
        return intents;
    },

    isDone(task, ctx) {
        return ctx.directives[task.directiveId]?.status !== 'active';
    },
};
