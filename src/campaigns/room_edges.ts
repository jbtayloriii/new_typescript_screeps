import { TerrainView } from "snapshot/world";
import { roomCoords } from "utils/room_names";
import { RoomSide } from "./types";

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
