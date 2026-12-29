import { PowerBankIntel } from "intel/types";
import { Pos, RoomSnapshot } from "snapshot/types";
import { TerrainView } from "snapshot/world";
import { powerIn } from "snapshot/queries";
import { BodyPattern } from "tasks/types";
import { roomCoords, roomNameAt } from "utils/room_names";

/**
 * Planning a power bank harvest (design in docs/POWER.md): where the squad stands, how long it
 * takes, and whether the bank is worth it. Pure.
 */

function parts(a: BodyPartConstant, countA: number, b: BodyPartConstant, countB: number): BodyPattern {
    return { base: [...Array<BodyPartConstant>(countA).fill(a), ...Array<BodyPartConstant>(countB).fill(b)], pattern: [], maxRepeats: 0 };
}
/** MOVE in front: damage takes parts from the front, so the bank's hits back never cost it ATTACK parts. */
export const POWER_ATTACKER_BODY = parts(MOVE, 20, ATTACK, 20);
/** Heals exactly what the bank does back to the attacker. */
export const POWER_HEALER_BODY = parts(MOVE, 25, HEAL, 25);
export const POWER_HAULER_BODY = parts(CARRY, 25, MOVE, 25);

/** Energy capacity a base needs for the squad (the healer is its most expensive creep). */
export const HARVEST_MIN_CAPACITY = 7500;
export const PAIR_ENERGY = 10100;
export const HAULER_ENERGY = 2500;
export const PAIR_DAMAGE = 20 * ATTACK_POWER;
export const HAULER_CAPACITY = 25 * CARRY_CAPACITY;
export const MAX_PAIRS = 3;
export const MAX_POWER_HAULERS = 8;
/** Ticks to spawn a healer (50 parts), then its attacker (40 parts), one after the other. */
export const PAIR_SPAWN_TICKS = 90 * CREEP_SPAWN_TIME;
/** Rough ticks between two pairs: the room has to refill its extensions for each. */
export const PAIR_INTERVAL = 400;

/** Banks with less power cost too much energy per power. */
export const MIN_BANK_POWER = 1500;
/** A harvest has to be expected to finish this long before the bank disappears. */
export const HARVEST_MARGIN = 300;
/** Stored energy a harvest needs: as much as processing (see `PROCESS_POWER_START`). */
export const HARVEST_MIN_STORAGE = 100000;
/** With this much power still to process, more is no use yet. */
export const MAX_POWER_STOCK = 10000;
/** Fighters seen in the bank's room this recently hold a harvest back. */
export const HARVEST_THREAT_TICKS = 300;

/** The tile a creep arrives at after leaving a room by `exit`: just across the border. */
export function acrossExit(exit: Pos): Pos {
    const room = roomCoords(exit.roomName)!;
    const dx = exit.x === 0 ? -1 : exit.x === 49 ? 1 : 0;
    const dy = dx !== 0 ? 0 : exit.y === 0 ? -1 : 1;
    return { x: dx !== 0 ? 49 - exit.x : exit.x, y: dy !== 0 ? 49 - exit.y : exit.y, roomName: roomNameAt(room.x + dx, room.y + dy) };
}

/** The exits to follow home after going out by `exits`. */
export function exitsHome(exits: readonly Pos[]): Pos[] {
    return [...exits].reverse().map(acrossExit);
}

const SIZE = 50;
const SWAMP_TICKS = 5;

/** Ticks to walk from `start` to every tile that can be reached inside the room, by `y * 50 + x`. */
export function walkTicks(start: { x: number, y: number }, terrain: TerrainView, blocked: { x: number, y: number }): Map<number, number> {
    const ticks = new Map<number, number>();
    // Tiles by the tick they're reached at. A step takes 1 or 5 ticks, so this visits them in order.
    const reachedAt: { x: number, y: number }[][] = [[start]];
    for (let t = 0; t < reachedAt.length; t++) {
        for (const { x, y } of reachedAt[t] ?? []) {
            if (ticks.has(y * SIZE + x)) {
                continue;
            }
            ticks.set(y * SIZE + x, t);
            for (let ny = Math.max(1, y - 1); ny <= Math.min(SIZE - 2, y + 1); ny++) {
                for (let nx = Math.max(1, x - 1); nx <= Math.min(SIZE - 2, x + 1); nx++) {
                    if (ticks.has(ny * SIZE + nx) || terrain.isWall(nx, ny) || (nx === blocked.x && ny === blocked.y)) {
                        continue;
                    }
                    (reachedAt[t + (terrain.isSwamp(nx, ny) ? SWAMP_TICKS : 1)] ??= []).push({ x: nx, y: ny });
                }
            }
        }
    }
    return ticks;
}

/**
 * Where each attacker and healer pair stands: the attacker next to the bank, its healer next to it.
 * Healers stay off the tiles next to the bank where they can, to leave them for attackers. Only
 * tiles that can be reached from `entry` (where the path comes into the room) count, and nobody may
 * stand in the only way to someone else's tile: the healer usually arrives before its attacker.
 */
export function harvestStations(bank: { x: number, y: number }, entry: Pos, terrain: TerrainView): HarvestStation[] {
    const ticks = walkTicks(entry, terrain, bank);
    const reachable = (x: number, y: number) => x >= 1 && y >= 1 && x <= SIZE - 2 && y <= SIZE - 2 && ticks.has(y * SIZE + x);
    const around = (c: { x: number, y: number }) => [-1, 0, 1].flatMap(dy => [-1, 0, 1].map(dx => ({ x: c.x + dx, y: c.y + dy })))
        .filter(t => (t.x !== c.x || t.y !== c.y) && reachable(t.x, t.y))
        .sort((a, b) => ticks.get(a.y * SIZE + a.x)! - ticks.get(b.y * SIZE + b.x)!);
    const nextToBank = (t: { x: number, y: number }) => Math.max(Math.abs(t.x - bank.x), Math.abs(t.y - bank.y)) === 1;

    const used = new Set<string>();
    const free = (t: { x: number, y: number }) => !used.has(`${t.x}_${t.y}`);
    const stations: HarvestStation[] = [];
    /** Whether every tile can still be walked to while all the others are taken. */
    const allGetThere = (tiles: { x: number, y: number }[]) => {
        const taken = (x: number, y: number) => tiles.some(t => t.x === x && t.y === y);
        const open = walkTicks(entry, { isWall: (x, y) => terrain.isWall(x, y) || taken(x, y), isSwamp: (x, y) => terrain.isSwamp(x, y) }, bank);
        return tiles.every(t => around(t).some(n => open.has(n.y * SIZE + n.x)));
    };
    for (const attacker of around(bank)) {
        if (stations.length >= MAX_PAIRS || !free(attacker)) {
            continue;
        }
        const options = around(attacker).filter(free);
        const standing = stations.flatMap(s => [s.attacker, s.healer]);
        const healer = [...options.filter(t => !nextToBank(t)), ...options.filter(nextToBank)]
            .find(t => allGetThere([...standing, attacker, t]));
        if (healer) {
            [attacker, healer].forEach(t => used.add(`${t.x}_${t.y}`));
            stations.push({ attacker, healer, ticks: ticks.get(healer.y * SIZE + healer.x)! });
        }
    }
    return stations;
}

/**
 * Roughly how long until the bank breaks, from the first spawn. Pairs start PAIR_INTERVAL apart, at
 * most one per station at a time, and each works from its arrival until it dies.
 */
export function estimateBreakTicks(hits: number, travel: number, stations: number): number {
    const worksFor = CREEP_LIFE_TIME - travel - PAIR_SPAWN_TICKS / 2;
    if (worksFor <= 0 || stations <= 0) {
        return Infinity;
    }
    const arrivals: number[] = [];
    const damageBy = (tick: number) => arrivals.reduce((sum, a) => sum + PAIR_DAMAGE * Math.max(0, Math.min(worksFor, tick - a)), 0);
    for (let tick = 0; ; tick += 10) {
        const k = arrivals.length;
        const next = Math.max(PAIR_SPAWN_TICKS + travel + k * PAIR_INTERVAL, k >= stations ? arrivals[k - stations] + worksFor : 0);
        if (tick >= next) {
            arrivals.push(next);
        }
        if (damageBy(tick) >= hits) {
            return tick;
        }
    }
}

export function haulersFor(power: number): number {
    return Math.min(MAX_POWER_HAULERS, Math.ceil(power / HAULER_CAPACITY));
}

export interface HarvestInput {
    readonly tick: number;
    /** The bank as last seen, if any is known in the room. */
    readonly bank?: PowerBankIntel;
    /** The base's path to the bank's room, if it has one. */
    readonly path?: HighwayPath;
    /** Terrain of the bank's room. */
    readonly terrain: TerrainView;
    readonly energyCapacity: number;
    readonly storageEnergy: number;
    /** Power the base hasn't processed yet. */
    readonly powerStock: number;
    readonly underAttack: boolean;
    /** The base has another harvest running. */
    readonly harvesting: boolean;
    /** Last tick fighters were seen in the bank's room. */
    readonly hostilesLastSeen?: number;
}

export interface HarvestAssessment {
    /** Why it can't be done at all. */
    readonly blocker?: string;
    /** Why it shouldn't be done now (`force` skips these). */
    readonly holds: readonly string[];
    readonly stations: readonly HarvestStation[];
    /** Ticks from the base to the bank. */
    readonly travel: number;
    readonly breakTicks: number;
    readonly pairs: number;
    readonly haulers: number;
    readonly energy: number;
}

/** Whether a base should harvest a bank, and what that takes. */
export function assessHarvest(input: HarvestInput): HarvestAssessment {
    const { bank, path, tick } = input;
    const nothing = { holds: [], stations: [], travel: 0, breakTicks: Infinity, pairs: 0, haulers: 0, energy: 0 };
    if (!bank) return { ...nothing, blocker: 'no power bank known there' };
    if (!path || path.exits.length === 0) return { ...nothing, blocker: 'no path from the base (see cmd.highways())' };
    if (input.energyCapacity < HARVEST_MIN_CAPACITY) {
        return { ...nothing, blocker: `needs ${HARVEST_MIN_CAPACITY} energy capacity, has ${input.energyCapacity}` };
    }
    const stations = harvestStations(bank, acrossExit(path.exits[path.exits.length - 1]), input.terrain);
    if (stations.length === 0) return { ...nothing, blocker: 'no way to stand next to the bank from where the path comes in' };

    const travel = path.ticks + Math.max(...stations.map(s => s.ticks));
    const breakTicks = estimateBreakTicks(bank.hits, travel, stations.length);
    const pairs = Math.ceil(bank.hits / (PAIR_DAMAGE * Math.max(1, CREEP_LIFE_TIME - travel - PAIR_SPAWN_TICKS / 2)));
    const haulers = haulersFor(bank.power);
    const plan = { stations, travel, breakTicks, pairs, haulers, energy: pairs * PAIR_ENERGY + haulers * HAULER_ENERGY };
    const left = bank.decaysAt - tick;
    if (breakTicks > left) {
        return { ...plan, holds: [], blocker: `takes ~${breakTicks} ticks, and the bank disappears in ${left}` };
    }

    const holds: string[] = [];
    if (breakTicks + HARVEST_MARGIN > left) holds.push(`tight: takes ~${breakTicks} ticks of the ${left} left`);
    if (bank.power < MIN_BANK_POWER) holds.push(`only ${bank.power} power (${MIN_BANK_POWER} makes it worth the energy)`);
    if (bank.hits < POWER_BANK_HITS) holds.push('already damaged: someone else may be on it');
    if (input.hostilesLastSeen !== undefined && tick - input.hostilesLastSeen < HARVEST_THREAT_TICKS) {
        holds.push(`fighters seen there ${tick - input.hostilesLastSeen} ticks ago`);
    }
    if (input.underAttack) holds.push('the base is under attack');
    if (input.storageEnergy < HARVEST_MIN_STORAGE) holds.push(`storage has ${input.storageEnergy} energy of ${HARVEST_MIN_STORAGE}`);
    if (input.powerStock >= MAX_POWER_STOCK) holds.push(`${input.powerStock} power still to process`);
    if (input.harvesting) holds.push('the base is already harvesting a bank');
    return { ...plan, holds };
}

/** Power lying around in a room: in ruins and tombstones, and on the ground. */
export function loosePower(room: RoomSnapshot): number {
    return [...room.ruins, ...room.tombstones].reduce((sum, r) => sum + powerIn(r), 0)
        + room.droppedResources.filter(r => r.resourceType === RESOURCE_POWER).reduce((sum, r) => sum + r.amount, 0);
}
