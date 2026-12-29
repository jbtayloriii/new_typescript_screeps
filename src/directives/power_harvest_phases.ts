import { acrossExit, harvestStations, loosePower } from "highways/harvest";
import { isCombatHostile } from "intel/record_intel";
import { getRange, powerIn } from "snapshot/queries";
import { RoomSnapshot } from "snapshot/types";
import { WorldSnapshot } from "snapshot/world";
import { Directive } from "./types";

/** Fighters this close to the bank send the squad home. Others in the room may just be passing. */
export const HARVEST_DANGER_RANGE = 10;
/** Less power than this left lying isn't worth another trip. */
export const LOOSE_POWER_MIN = 100;
/** Hauling gives up this long after the bank broke, once nobody carries power any more. */
export const HAULING_TIMEOUT = 3000;

export interface HarvestPhaseResult {
    readonly patch: Partial<Directive>;
    readonly end?: { readonly status: 'done' | 'cancelled'; readonly reason: string };
    readonly alert?: string;
}

/** True while fighters are near the bank (or where it was). */
export function harvestDanger(d: Directive, room: RoomSnapshot | undefined): boolean {
    return room !== undefined && d.bank !== undefined && room.hostileCreeps.some(h => isCombatHostile(h, room)
        && getRange(h.pos, { x: d.bank!.x, y: d.bank!.y, roomName: d.targetRoom }) <= HARVEST_DANGER_RANGE);
}

/**
 * Moves an active powerHarvest directive along, remembering on it what its task needs without vision:
 * - breaking: until the bank is seen broken with its power lying there. Fighters near it, or the
 *   bank gone without us, cancel the harvest.
 * - hauling: until no hauler carries power and hardly any is left there. While one still carries
 *   power it never ends, so the hauler keeps its job until it's home.
 */
export function planHarvestPhase(d: Directive, world: WorldSnapshot): HarvestPhaseResult {
    const cancel = (reason: string): HarvestPhaseResult => ({ patch: {}, end: { status: 'cancelled', reason } });
    if (!d.bank || !d.highway) {
        return cancel('no bank or path saved');
    }
    const room = world.getRoom(d.targetRoom);
    const patch: { -readonly [K in keyof Directive]?: Directive[K] } = {};

    if (d.harvestPhase !== 'hauling') {
        if (!d.stations) {
            const entry = acrossExit(d.highway.exits[d.highway.exits.length - 1]);
            const stations = harvestStations(d.bank, entry, world.getTerrain(d.targetRoom));
            if (stations.length === 0) {
                return cancel('no way to stand next to the bank');
            }
            patch.stations = stations;
        }
        if (harvestDanger(d, room)) {
            return cancel('fighters near the bank');
        }
        const live = room?.structures.find(s => s.id === d.bank!.id);
        if (room && !live) {
            const loose = loosePower(room);
            return loose >= LOOSE_POWER_MIN
                ? { patch: { ...patch, harvestPhase: 'hauling', brokenAt: world.tick, loosePower: loose },
                    alert: `[${d.targetRoom}] power bank broken: ${loose} power to bring home (${d.id})` }
                : cancel('the bank is gone');
        }
        if (!room && world.tick >= d.bank.decaysAt) {
            return cancel('the bank disappeared');
        }
        if (live && live.hits !== d.bank.hits) {
            patch.bank = { ...d.bank, hits: live.hits };
        }
        return { patch };
    }

    const loose = room ? loosePower(room) : d.loosePower ?? 0;
    if (loose !== d.loosePower) {
        patch.loosePower = loose;
    }
    const { loads, powerHome } = countLoads(d, world);
    if (JSON.stringify(loads) !== JSON.stringify(d.loads ?? {})) {
        patch.loads = loads;
    }
    if (powerHome !== (d.powerHome ?? 0)) {
        patch.powerHome = powerHome;
    }
    if (Object.keys(loads).length === 0) {
        const home = `${powerHome} of ${d.bank.power} power brought home`;
        if (loose < LOOSE_POWER_MIN) {
            return { patch, end: { status: 'done', reason: home } };
        }
        if (harvestDanger(d, room)) {
            return { patch, end: { status: 'cancelled', reason: `fighters near the power: ${home}` } };
        }
        if (world.tick - (d.brokenAt ?? d.createdAt) > HAULING_TIMEOUT) {
            return { patch, end: { status: 'done', reason: `gave up with ${loose} power left: ${home}` } };
        }
    }
    return { patch };
}

/**
 * What each hauler carries now, and the power brought home so far: haulers only ever unload into
 * storage, so whatever a living one no longer carries got there. A dead one's load is lost.
 */
function countLoads(d: Directive, world: WorldSnapshot): { loads: { [creepName: string]: number }, powerHome: number } {
    const loads: { [creepName: string]: number } = {};
    let powerHome = d.powerHome ?? 0;
    for (const creep of world.myCreeps) {
        if (creep.memory.role !== 'powerHauler' || creep.memory.baseRoomName !== d.baseRoomName) {
            continue;
        }
        const power = powerIn(creep);
        powerHome += Math.max(0, (d.loads?.[creep.name] ?? 0) - power);
        if (power > 0) {
            loads[creep.name] = power;
        }
    }
    return { loads, powerHome };
}
