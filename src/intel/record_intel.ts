import { HostileCreepSnapshot, RoomSnapshot, StructureSnapshot } from "snapshot/types";
import { WorldSnapshot } from "snapshot/world";
import { DefenseIntel, IntelMap, RoomIntel } from "./types";
import { lootableEnergy } from "tasks/energy_piles";

/**
 * Hostile structures an attack has to destroy: owned by someone else, not counting walls,
 * ramparts, keeper lairs and power banks (which can't be "cleared"), or the controller (which
 * can't be attacked, and is in the room's structures because it has an owner).
 */
export function isAttackableHostileStructure(s: StructureSnapshot): boolean {
    return s.owner === 'other'
        && s.structureType !== STRUCTURE_CONTROLLER
        && s.structureType !== STRUCTURE_RAMPART
        && s.structureType !== STRUCTURE_KEEPER_LAIR
        && s.structureType !== STRUCTURE_POWER_BANK;
}

/** Visible rooms' intel is refreshed at most this often, to keep CPU down. */
export const INTEL_UPDATE_INTERVAL = 25;

/** Visible rooms whose intel is missing or older than the update interval. */
export function roomsNeedingIntel(world: WorldSnapshot, intel: IntelMap): RoomName[] {
    return world.visibleRooms.filter(room => !intel[room] || world.tick - intel[room].lastSeen >= INTEL_UPDATE_INTERVAL);
}

/** A hostile room's threat is remembered for this long after hostiles were last seen there. */
export const DEFENSE_THREAT_MEMORY = 1500;

function parts(h: HostileCreepSnapshot, part: BodyPartConstant): number {
    return h.activeParts[part] ?? 0;
}

/**
 * True for hostile creeps that can fight: anything with attack or ranged attack parts, and
 * dismantlers (WORK without CARRY) outside rooms their owner owns or reserves. In those rooms,
 * WORK without CARRY is the owner's own miner.
 */
export function isCombatHostile(h: HostileCreepSnapshot, room: RoomSnapshot): boolean {
    if (parts(h, ATTACK) + parts(h, RANGED_ATTACK) > 0) {
        return true;
    }
    const home = room.controller?.owner === h.owner || room.controller?.reservation?.username === h.owner;
    return !home && parts(h, WORK) > 0 && parts(h, CARRY) === 0;
}

/**
 * Another player's room defenses (see `DefenseIntel`), or undefined if no other player owns the
 * room. `combat` is the room's combat hostiles (`isCombatHostile`).
 */
export function recordDefense(room: RoomSnapshot, combat: readonly HostileCreepSnapshot[], previous: RoomIntel | undefined): DefenseIntel | undefined {
    if (!room.controller?.owner || room.controller.my) {
        return undefined;
    }
    const theirs = room.structures.filter(s => s.owner === 'other');
    const rampartHits = new Map(theirs.filter(s => s.structureType === STRUCTURE_RAMPART).map(r => [`${r.pos.x},${r.pos.y}`, r.hits]));
    const towers = theirs.filter(s => s.structureType === STRUCTURE_TOWER);
    const key = theirs.filter(s => s.structureType === STRUCTURE_SPAWN || s.structureType === STRUCTURE_TOWER);

    const armed = room.hostileCreeps.filter(h => combat.includes(h) || parts(h, HEAL) > 0);
    const sum = (part: BodyPartConstant) => armed.reduce((total, h) => total + parts(h, part), 0);
    const seen = { attack: sum(ATTACK), ranged: sum(RANGED_ATTACK), work: sum(WORK), heal: sum(HEAL) };
    const remembered = previous?.defense && previous.hostilesLastSeen !== undefined
        && room.tick - previous.hostilesLastSeen < DEFENSE_THREAT_MEMORY ? previous.defense.threat : undefined;
    const threat = remembered ? {
        attack: Math.max(seen.attack, remembered.attack), ranged: Math.max(seen.ranged, remembered.ranged),
        work: Math.max(seen.work, remembered.work), heal: Math.max(seen.heal, remembered.heal),
    } : seen;

    return {
        towers: towers.map(t => ({ x: t.pos.x, y: t.pos.y, energy: t.store?.energy ?? 0 })),
        spawns: theirs.filter(s => s.structureType === STRUCTURE_SPAWN).length,
        ramparts: {
            count: rampartHits.size,
            minKeyHits: key.length > 0 ? Math.min(...key.map(s => rampartHits.get(`${s.pos.x},${s.pos.y}`) ?? 0)) : undefined,
        },
        threat,
        storedEnergy: theirs.filter(s => s.structureType === STRUCTURE_STORAGE || s.structureType === STRUCTURE_TERMINAL)
            .reduce((total, s) => total + (s.store?.energy ?? 0), 0),
    };
}

/** Builds a room's intel entry from what's visible now, keeping when hostiles were last seen. */
export function recordIntel(room: RoomSnapshot, previous: RoomIntel | undefined): RoomIntel {
    const combat = room.hostileCreeps.filter(h => isCombatHostile(h, room));
    const controller = room.controller;
    const defense = recordDefense(room, combat, previous);
    const powerBanks = room.structures.flatMap(s => s.powerBank ? [{
        id: s.id, x: s.pos.x, y: s.pos.y, hits: s.hits,
        power: s.powerBank.power, decaysAt: room.tick + s.powerBank.ticksToDecay, openSpots: s.powerBank.openSpots,
    }] : []);
    return {
        lastSeen: room.tick,
        sources: room.sources.map(s => ({ id: s.id, x: s.pos.x, y: s.pos.y })),
        controller: controller ? {
            x: controller.pos.x,
            y: controller.pos.y,
            level: controller.level,
            owner: controller.owner,
            reservedBy: controller.reservation?.username,
            reservationEnd: controller.reservation ? room.tick + controller.reservation.ticksToEnd : undefined,
            safeModeEnd: controller.safeMode ? room.tick + controller.safeMode : undefined,
            ...(controller.owner && !controller.my ? {
                safeModeAvailable: controller.safeModeAvailable,
                safeModeCooldownEnd: controller.safeModeCooldown ? room.tick + controller.safeModeCooldown : undefined,
            } : {}),
        } : undefined,
        keeperLairs: room.structures.filter(s => s.structureType === STRUCTURE_KEEPER_LAIR).length,
        invaderCores: room.structures.filter(s => s.structureType === STRUCTURE_INVADER_CORE).length,
        hostileStructures: room.structures.filter(isAttackableHostileStructure).length,
        hostileTowers: room.structures.filter(s => s.structureType === STRUCTURE_TOWER && s.owner === 'other'
            && (s.store?.energy ?? 0) >= TOWER_ENERGY_COST).length,
        loot: lootableEnergy(room),
        hostileOwners: [...new Set(combat.map(h => h.owner))],
        hostileCombatCreeps: combat.length,
        hostilesLastSeen: combat.length > 0 ? room.tick : previous?.hostilesLastSeen,
        ...(defense ? { defense } : {}),
        ...(powerBanks.length > 0 ? { powerBanks } : {}),
    };
}
