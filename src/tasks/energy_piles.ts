import { getRange } from "snapshot/queries";
import { Pos, RoomSnapshot, StructureSnapshot } from "snapshot/types";

/**
 * Energy lying around a room that creeps can collect: dropped energy, tombstones, ruins and
 * containers, grouped by tile. Pure functions of a room snapshot, shared by the haulers and by
 * intel (which records how much loot a room holds).
 */

/** Ignore dropped piles smaller than this, so creeps don't make trips for scraps. */
export const MIN_PICKUP = 50;

/** A container within this range of the controller is the upgraders' container. */
export const CONTROLLER_CONTAINER_RANGE = 3;

/** True for the container upgraders draw from (near the controller). */
export function isControllerContainer(structure: StructureSnapshot, room: RoomSnapshot): boolean {
    return structure.structureType === STRUCTURE_CONTAINER
        && room.controller !== null
        && getRange(structure.pos, room.controller.pos) <= CONTROLLER_CONTAINER_RANGE;
}

/** One entity holding energy on a tile. */
export interface PilePart {
    readonly id: Id<Resource> | Id<Tombstone> | Id<Ruin> | Id<StructureContainer>;
    readonly kind: 'drop' | 'tombstone' | 'ruin' | 'container';
    readonly amount: number;
}

/**
 * Everything a hauler can collect from on one tile: dropped energy, a tombstone, a ruin and a
 * container. A full container under a miner overflows onto its tile, and a creep that dies there
 * leaves its tombstone on it too, so they're one pile: haulers are shared out by the tile's
 * total, and take from the drop first (it decays every tick), then the tombstone and the ruin
 * (they expire), then the container (it keeps).
 */
export interface EnergyPile {
    /** What haulers remember: the longest-lived part (container, ruin, tombstone, then drop), so it outlasts the others. */
    readonly id: string;
    readonly pos: Pos;
    readonly amount: number;
    /** In the order to take from them. */
    readonly parts: readonly PilePart[];
}

const TAKE_ORDER: readonly PilePart['kind'][] = ['drop', 'tombstone', 'ruin', 'container'];

export interface FindPilesOptions {
    /**
     * Include the container next to the controller. Off for a base's own haulers, who fill it
     * for the upgraders; on when looting, where it's just more energy.
     */
    readonly includeControllerContainer?: boolean;
}

/**
 * Groups the room's collectable energy by tile, keeping tiles with at least MIN_PICKUP in all.
 * Under another player's rampart, only dropped energy counts: the game refuses withdrawing from
 * anything there (`ERR_NOT_OWNER`), though picking up is allowed.
 */
export function findPiles(room: RoomSnapshot, opts: FindPilesOptions = {}): EnergyPile[] {
    const key = (pos: Pos) => `${pos.x},${pos.y}`;
    const guarded = new Set(room.structures
        .filter(s => s.structureType === STRUCTURE_RAMPART && s.owner === 'other')
        .map(s => key(s.pos)));
    const byTile = new Map<string, { pos: Pos, parts: PilePart[] }>();
    const add = (pos: Pos, part: PilePart) => {
        if (part.amount <= 0 || (part.kind !== 'drop' && guarded.has(key(pos)))) {
            return;
        }
        const tile = byTile.get(key(pos)) ?? { pos, parts: [] };
        tile.parts.push(part);
        byTile.set(key(pos), tile);
    };
    for (const d of room.droppedResources.filter(d => d.resourceType === RESOURCE_ENERGY)) {
        add(d.pos, { id: d.id, kind: 'drop', amount: d.amount });
    }
    for (const t of room.tombstones) {
        add(t.pos, { id: t.id, kind: 'tombstone', amount: t.energy });
    }
    for (const r of room.ruins) {
        add(r.pos, { id: r.id, kind: 'ruin', amount: r.energy });
    }
    const containers = room.structures.filter(s => s.structureType === STRUCTURE_CONTAINER
        && (opts.includeControllerContainer || !isControllerContainer(s, room)));
    for (const s of containers) {
        add(s.pos, { id: s.id as Id<StructureContainer>, kind: 'container', amount: s.store?.energy ?? 0 });
    }

    const piles: EnergyPile[] = [];
    for (const { pos, parts } of byTile.values()) {
        const amount = parts.reduce((sum, p) => sum + p.amount, 0);
        if (amount < MIN_PICKUP) {
            continue;
        }
        const ordered = [...parts].sort((a, b) => TAKE_ORDER.indexOf(a.kind) - TAKE_ORDER.indexOf(b.kind));
        piles.push({ id: ordered[ordered.length - 1].id, pos, amount, parts: ordered });
    }
    return piles;
}

/** All the energy a looter could take from the room (see `findPiles`). */
export function lootableEnergy(room: RoomSnapshot): number {
    return findPiles(room, { includeControllerContainer: true }).reduce((sum, p) => sum + p.amount, 0);
}
