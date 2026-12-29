const ROOM_NAME = /^([WE])(\d+)([NS])(\d+)$/;

export function isValidRoomName(name: string): boolean {
    return ROOM_NAME.test(name);
}

/** World coordinates of a room: E0 → x 0, W0 → x -1; S0 → y 0, N0 → y -1. */
export function roomCoords(name: RoomName): { x: number, y: number } | null {
    const match = ROOM_NAME.exec(name);
    if (!match) {
        return null;
    }
    const [, we, x, ns, y] = match;
    return {
        x: we === 'E' ? Number(x) : -Number(x) - 1,
        y: ns === 'S' ? Number(y) : -Number(y) - 1,
    };
}

/** The numbers in a room's name: W10S14 → [10, 14]. Unlike `roomCoords`, not shifted for W and N. */
function nameNumbers(name: RoomName): [number, number] | null {
    const match = ROOM_NAME.exec(name);
    return match ? [Number(match[2]), Number(match[4])] : null;
}

/**
 * True for highway rooms: the ones between sectors, with a multiple of 10 in their name. They have
 * no controller, and power banks only appear in them.
 */
export function isHighwayRoom(name: RoomName): boolean {
    return nameNumbers(name)?.some(n => n % 10 === 0) ?? false;
}

/** True for the 8 source keeper rooms around each sector's center (the center itself has no keepers). */
export function isKeeperRoom(name: RoomName): boolean {
    const numbers = nameNumbers(name)?.map(n => n % 10);
    return numbers !== undefined && numbers.every(n => n >= 4 && n <= 6) && !numbers.every(n => n === 5);
}

/**
 * Rooms between two rooms in a straight line (like `Game.map.getRoomLinearDistance`, without
 * world wrap-around). Infinity for invalid names.
 */
export function roomLinearDistance(a: RoomName, b: RoomName): number {
    const ca = roomCoords(a);
    const cb = roomCoords(b);
    if (!ca || !cb) {
        return Infinity;
    }
    return Math.max(Math.abs(ca.x - cb.x), Math.abs(ca.y - cb.y));
}

/** The room name at world coordinates (the inverse of `roomCoords`). */
export function roomNameAt(x: number, y: number): RoomName {
    const we = x >= 0 ? `E${x}` : `W${-x - 1}`;
    const ns = y >= 0 ? `S${y}` : `N${-y - 1}`;
    return `${we}${ns}`;
}
