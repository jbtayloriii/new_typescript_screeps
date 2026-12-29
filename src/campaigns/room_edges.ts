import { Pos } from "snapshot/types";
import { TerrainView } from "snapshot/world";
import { roomCoords, roomNameAt } from "utils/room_names";
import { RoomSide } from "./types";

/** Tiles across a room. */
const ROOM_SIZE = 50;

export const ROOM_SIDES: readonly RoomSide[] = ['top', 'right', 'bottom', 'left'];

/** The side of `room` that faces `toward` (a neighbouring room), or undefined if they don't touch. */
export function sideToward(room: RoomName, toward: RoomName): RoomSide | undefined {
    const a = roomCoords(room);
    const b = roomCoords(toward);
    if (!a || !b) {
        return undefined;
    }
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    if (Math.abs(dx) + Math.abs(dy) !== 1) {
        return undefined;
    }
    return dx === 1 ? 'right' : dx === -1 ? 'left' : dy === 1 ? 'bottom' : 'top';
}

/**
 * The tile `depth` tiles in from `side`, `along` tiles along it (x for top and bottom, y for left
 * and right). Depth 0 is the edge itself.
 */
export function tileFromSide(side: RoomSide, depth: number, along: number): { x: number; y: number } {
    switch (side) {
        case 'top': return { x: along, y: depth };
        case 'bottom': return { x: along, y: 49 - depth };
        case 'left': return { x: depth, y: along };
        case 'right': return { x: 49 - depth, y: along };
    }
}

/** How far a tile is from `side` (0 on the edge). */
export function depthFromSide(side: RoomSide, x: number, y: number): number {
    switch (side) {
        case 'top': return y;
        case 'bottom': return 49 - y;
        case 'left': return x;
        case 'right': return 49 - x;
    }
}

/** The exit tiles on a side: the edge tiles that aren't walls (corners never are exits). */
export function exitTiles(terrain: TerrainView, side: RoomSide): { x: number; y: number }[] {
    const tiles: { x: number; y: number }[] = [];
    for (let along = 1; along <= 48; along++) {
        const tile = tileFromSide(side, 0, along);
        if (!terrain.isWall(tile.x, tile.y)) {
            tiles.push(tile);
        }
    }
    return tiles;
}

export function isEdgeTile(x: number, y: number): boolean {
    return x === 0 || y === 0 || x === 49 || y === 49;
}

const OPPOSITE: { readonly [S in RoomSide]: RoomSide } = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' };

/** The neighbouring room on `side` of `room`. */
export function roomOnSide(room: RoomName, side: RoomSide): RoomName | undefined {
    const c = roomCoords(room);
    if (!c) {
        return undefined;
    }
    const dx = side === 'right' ? 1 : side === 'left' ? -1 : 0;
    const dy = side === 'bottom' ? 1 : side === 'top' ? -1 : 0;
    return roomNameAt(c.x + dx, c.y + dy);
}

/**
 * The tile just across the border from a tile one in from `side`: in the neighbouring room,
 * `depth` in from the facing side (one by default: two moves apart, through the exit tiles), and
 * out of the room's towers' reach.
 */
export function acrossBorder(room: RoomName, side: RoomSide, tile: { x: number; y: number }, depth = 1): { x: number; y: number; roomName: RoomName } | undefined {
    const neighbour = roomOnSide(room, side);
    if (!neighbour) {
        return undefined;
    }
    const along = side === 'top' || side === 'bottom' ? tile.x : tile.y;
    return { ...tileFromSide(OPPOSITE[side], depth, along), roomName: neighbour };
}

/** The side a tile is one in from (the first, for corners), if any. */
export function sideOfTile(x: number, y: number): RoomSide | undefined {
    return ROOM_SIDES.find(side => depthFromSide(side, x, y) === 1);
}

/**
 * Range between two positions that may be in different rooms, counting tiles across the borders
 * (the exit tiles on either side of a border are 1 apart). Infinity for invalid room names.
 */
export function worldRange(a: Pos, b: Pos): number {
    const ra = roomCoords(a.roomName);
    const rb = roomCoords(b.roomName);
    if (!ra || !rb) {
        return Infinity;
    }
    return Math.max(Math.abs(ra.x * ROOM_SIZE + a.x - rb.x * ROOM_SIZE - b.x), Math.abs(ra.y * ROOM_SIZE + a.y - rb.y * ROOM_SIZE - b.y));
}
