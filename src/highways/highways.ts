import { IntelMap, PowerBankIntel } from "intel/types";
import { Pos } from "snapshot/types";
import { WorldSnapshot } from "snapshot/world";
import { isHighwayRoom, isKeeperRoom } from "utils/room_names";

/**
 * Highway rooms near a base: which ones it can reach, the way there, and the power banks in them
 * (design in docs/POWER.md). Pure; `base/survey.ts` runs the path searches.
 */

/** Highway rooms are looked for up to this many exits from the base... */
export const HIGHWAY_MAX_ROOMS = 7;
/** ...and kept if the walk there takes at most this many ticks: longer uses up too much of a creep's life. */
export const HIGHWAY_MAX_TICKS = 350;
/** How often the reachable rooms are worked out again, e.g. after a player claimed one on the way. */
export const HIGHWAY_REPLAN_INTERVAL = 1500;

/** Rooms creeps shouldn't walk through: other players', source keepers', and ones behind a zone's walls. */
export function isBlockedRoom(room: RoomName, base: RoomName, world: WorldSnapshot, intel: IntelMap): boolean {
    if (room === base) {
        return false;
    }
    const known = intel[room];
    const owner = known?.controller?.owner;
    return isKeeperRoom(room)
        || (known?.keeperLairs ?? 0) > 0
        || (owner !== undefined && owner !== world.myUsername)
        || world.getRoomStatus(room) !== world.getRoomStatus(base);
}

/** Highway rooms within HIGHWAY_MAX_ROOMS exits of the base without crossing a blocked room, closest first. */
export function highwayRoomsNear(base: RoomName, world: WorldSnapshot, intel: IntelMap): RoomName[] {
    const seen = new Set<RoomName>([base]);
    const found: RoomName[] = [];
    let frontier: RoomName[] = [base];
    for (let distance = 1; distance <= HIGHWAY_MAX_ROOMS; distance++) {
        const next: RoomName[] = [];
        for (const room of frontier) {
            for (const exit of world.getExits(room)) {
                if (seen.has(exit)) {
                    continue;
                }
                seen.add(exit);
                if (!isBlockedRoom(exit, base, world, intel)) {
                    next.push(exit);
                }
            }
        }
        found.push(...next.filter(isHighwayRoom));
        frontier = next;
    }
    return found;
}

/**
 * The base's highway survey after this tick's bookkeeping: started if missing, and every
 * HIGHWAY_REPLAN_INTERVAL ticks, paths through rooms that are now blocked are dropped, and rooms
 * without a path are queued to be searched. Returns `saved` itself when nothing is due.
 */
export function planHighwaySurvey(saved: HighwaySurvey | undefined, base: RoomName, world: WorldSnapshot, intel: IntelMap): HighwaySurvey {
    if (saved && world.tick - saved.plannedAt < HIGHWAY_REPLAN_INTERVAL) {
        return saved;
    }
    const paths: HighwaySurvey['paths'] = {};
    const queue: RoomName[] = [];
    for (const room of highwayRoomsNear(base, world, intel)) {
        const path = saved?.paths[room];
        if (path && !path.exits.some(e => isBlockedRoom(e.roomName, base, world, intel))) {
            paths[room] = path;
        } else {
            queue.push(room);
        }
    }
    return { plannedAt: world.tick, queue, paths };
}

/** The tile a path leaves each room by, in order. */
export function pathExits(path: readonly Pos[]): Pos[] {
    return path
        .filter((p, i) => i + 1 < path.length && path[i + 1].roomName !== p.roomName)
        .map(({ x, y, roomName }) => ({ x, y, roomName }));
}

/**
 * Where a creep following `exits` should walk now: the exit tile of the room it's in, or null when
 * it isn't in one of the path's rooms (it's there, or off the path) and should head straight for its
 * target. A path can leave a room twice; its last exit is used, so a creep never goes in circles.
 */
export function nextExit(from: Pos, target: RoomName, exits: readonly Pos[]): Pos | null {
    if (from.roomName === target) {
        return null;
    }
    return [...exits].reverse().find(e => e.roomName === from.roomName) ?? null;
}

/** Highway rooms not seen for `maxAge` ticks (or ever), the longest unseen first. */
export function highwaysToCheck(survey: HighwaySurvey | undefined, intel: IntelMap, tick: number, maxAge: number): RoomName[] {
    const age = (room: RoomName) => intel[room] ? tick - intel[room].lastSeen : Infinity;
    return Object.keys(survey?.paths ?? {})
        .filter(room => age(room) >= maxAge)
        .sort((a, b) => (age(a) === age(b) ? 0 : age(b) - age(a))
            || survey!.paths[a].ticks - survey!.paths[b].ticks || a.localeCompare(b));
}

/** The power banks last seen in a room, without those that must have disappeared since. */
export function knownPowerBanks(intel: IntelMap, room: RoomName, tick: number): readonly PowerBankIntel[] {
    return (intel[room]?.powerBanks ?? []).filter(b => b.decaysAt > tick);
}
