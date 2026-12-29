import { highwaysToCheck, nextExit } from "highways/highways";
import { Intent } from "intents/types";
import { getMyStructures } from "snapshot/queries";
import { RoomSnapshot, StructureSnapshot } from "snapshot/types";
import { roomLinearDistance } from "utils/room_names";
import { ROOM_CENTER_RANGE } from "./remote_mine_task";
import { SCOUT_BODY, SCOUT_PRIORITY } from "./scout_task";
import { HighwayScoutTaskMemory, TaskContext, TaskDefinition } from "./types";

/** The observer looks at a highway room again after this long. A power bank lasts 5,000 ticks. */
export const OBSERVE_INTERVAL = 100;
/** A scout creep can only be in one room at a time, so it goes back less often. */
export const HIGHWAY_SCOUT_INTERVAL = 1000;

/** The base's observer, if it can be used (it needs RCL 8). */
export function workingObserver(home: RoomSnapshot): StructureSnapshot | undefined {
    return (home.controller?.level ?? 0) >= 8 ? getMyStructures(home, STRUCTURE_OBSERVER)[0] : undefined;
}

/**
 * Keeps an eye on the highway rooms the base can reach (`BaseMemory.highways`), to find power
 * banks. It only gets vision: `Headquarters` records the intel, banks included, of any room it can see.
 * - With an observer: looks at the room unseen for longest, one a tick, while any is due.
 * - Without one: a [MOVE] scout walks round them, closest first, by the saved paths.
 */
export const highwayScoutTask: TaskDefinition<HighwayScoutTaskMemory> = {
    getSpawnRequests(task, ctx) {
        if (workingObserver(ctx.home) || ctx.creeps.length > 0 || due(ctx, HIGHWAY_SCOUT_INTERVAL).length === 0) {
            return [];
        }
        return [{ taskName: task.name, priority: SCOUT_PRIORITY, body: SCOUT_BODY }];
    },

    decide(task, ctx) {
        const intents: Intent[] = [];
        const observer = workingObserver(ctx.home);
        const [look] = observer ? due(ctx, OBSERVE_INTERVAL) : [];
        if (observer && look) {
            intents.push({ kind: 'observeRoom', observerId: observer.id as Id<StructureObserver>, roomName: look });
        }

        const toVisit = due(ctx, HIGHWAY_SCOUT_INTERVAL);
        for (const creep of ctx.creeps) {
            if (creep.spawning) {
                continue;
            }
            // Keep heading for the current room until it's been seen (then it's no longer due).
            const current = creep.memory.targetRoom;
            const next = current && toVisit.includes(current) ? current
                : [...toVisit].sort((a, b) => roomLinearDistance(creep.pos.roomName, a) - roomLinearDistance(creep.pos.roomName, b))[0];
            // Nothing due: wait where it is, but off the exit tiles, which would move it back and forth.
            const room = next ?? creep.pos.roomName;
            const exit = nextExit(creep.pos, room, ctx.baseMemory.highways?.paths[room]?.exits ?? []);
            intents.push(exit
                ? { kind: 'move', creepName: creep.name, target: exit, range: 0 }
                : { kind: 'move', creepName: creep.name, target: { x: 25, y: 25, roomName: room }, range: ROOM_CENTER_RANGE });
            if (next !== current) {
                intents.push({ kind: 'setCreepMemory', creepName: creep.name, patch: { targetRoom: next } });
            }
        }
        return intents;
    },

    isDone(task, ctx) {
        return ctx.directives[task.directiveId]?.status !== 'active';
    },
};

function due(ctx: TaskContext, maxAge: number): RoomName[] {
    return highwaysToCheck(ctx.baseMemory.highways, ctx.intel, ctx.world.tick, maxAge);
}
