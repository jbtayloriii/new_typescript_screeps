import { IntelMap, RoomIntel } from "intel/types";
import { TerrainView, WorldSnapshot } from "snapshot/world";
import { exitTiles, sideToward, tileFromSide } from "./room_edges";
import { Approach, MeetingPoint, RoomSide } from "./types";

/** How far in from the exit toward the target the meeting point is, ideally. */
export const MEETING_DEPTH = 5;
/** A room where hostile fighters were seen more recently than this isn't safe to meet in. */
export const MEETING_HOSTILE_MEMORY = 500;
/** The approach is planned again this often, since intel along the route changes. */
export const APPROACH_REPLAN_INTERVAL = 1500;

/** A room fit to gather in: not another player's, no keepers, no armed towers, no recent fighters. */
export function isSafeToMeet(intel: RoomIntel | undefined, myUsername: string | undefined, tick: number): boolean {
    if (!intel) {
        return true;
    }
    const owner = intel.controller?.owner;
    if (owner !== undefined && owner !== myUsername) {
        return false;
    }
    return intel.keeperLairs === 0
        && (intel.hostileTowers ?? 0) === 0
        && (intel.hostilesLastSeen === undefined || tick - intel.hostilesLastSeen >= MEETING_HOSTILE_MEMORY);
}

/**
 * The route from the lead base to the target, avoiding other players' rooms, and the meeting
 * point on it: in the last safe room before the target, a roomy tile about MEETING_DEPTH in
 * from the exit to the next room. Uses terrain only, so it needs no vision. With no route, the
 * route is empty (and it's tried again after APPROACH_REPLAN_INTERVAL).
 */
export function planApproach(world: WorldSnapshot, intel: IntelMap, from: RoomName, target: RoomName): Approach {
    const theirs = (room: RoomName) => {
        const owner = intel[room]?.controller?.owner;
        return room !== target && owner !== undefined && owner !== world.myUsername;
    };
    const route = from === target ? [] : world.findRoute(from, target, theirs);
    if (!route || route.length === 0) {
        return { plannedAt: world.tick, from, route: [] };
    }
    const rooms = [from, ...route];
    const entrance = sideToward(target, rooms[rooms.length - 2]);
    let meeting: MeetingPoint | undefined;
    for (let i = rooms.length - 2; i >= 0 && !meeting; i--) {
        const room = rooms[i];
        // The lead base itself is always a fallback.
        if (i > 0 && !isSafeToMeet(intel[room], world.myUsername, world.tick)) {
            continue;
        }
        const side = sideToward(room, rooms[i + 1]);
        const tile = side ? meetingTile(world.getTerrain(room), side) : undefined;
        if (tile) {
            meeting = { roomName: room, ...tile };
        }
    }
    return {
        plannedAt: world.tick,
        from,
        route,
        ...(entrance ? { entrance } : {}),
        ...(meeting ? { meeting } : {}),
    };
}

/**
 * A tile to gather on, near the exit on `side`: walkable, with the most open tiles within
 * range 2 (room for the squad), about MEETING_DEPTH in, near the middle of the widest exit.
 */
export function meetingTile(terrain: TerrainView, side: RoomSide): { x: number; y: number } | undefined {
    const exits = exitTiles(terrain, side).map(t => along(side, t.x, t.y));
    if (exits.length === 0) {
        return undefined;
    }
    const middle = widestRunMiddle(exits);
    let best: { x: number; y: number } | undefined;
    let bestScore = -Infinity;
    for (let depth = 3; depth <= 8; depth++) {
        for (let a = 2; a <= 47; a++) {
            const { x, y } = tileFromSide(side, depth, a);
            if (terrain.isWall(x, y)) {
                continue;
            }
            const score = openAround(terrain, x, y) - 2 * Math.abs(depth - MEETING_DEPTH) - 0.2 * Math.abs(a - middle);
            if (score > bestScore) {
                bestScore = score;
                best = { x, y };
            }
        }
    }
    return best;
}

/** The middle of the longest run of consecutive positions (sorted ascending). */
function widestRunMiddle(positions: readonly number[]): number {
    let bestStart = positions[0];
    let bestEnd = positions[0];
    let start = positions[0];
    for (let i = 1; i <= positions.length; i++) {
        if (i === positions.length || positions[i] !== positions[i - 1] + 1) {
            const end = positions[i - 1];
            if (end - start > bestEnd - bestStart) {
                bestStart = start;
                bestEnd = end;
            }
            start = positions[i];
        }
    }
    return (bestStart + bestEnd) / 2;
}

function along(side: RoomSide, x: number, y: number): number {
    return side === 'top' || side === 'bottom' ? x : y;
}

/** Walkable tiles within range 2 (including this one), inside the room. */
function openAround(terrain: TerrainView, x: number, y: number): number {
    let open = 0;
    for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx >= 1 && ny >= 1 && nx <= 48 && ny <= 48 && !terrain.isWall(nx, ny)) {
                open++;
            }
        }
    }
    return open;
}
