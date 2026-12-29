import { ThreatParts } from "directives/types";

/**
 * Another player's room defenses, for planning attacks (see docs/ATTACKS.md, Phase 1). Only
 * recorded in rooms whose controller another player owns.
 */
export interface DefenseIntel {
    /** Their towers, with the energy each held (a tower needs TOWER_ENERGY_COST to fire). */
    readonly towers: readonly { readonly x: number; readonly y: number; readonly energy: number }[];
    readonly spawns: number;
    readonly ramparts: {
        readonly count: number;
        /**
         * The hits an attack must get through to reach the easiest spawn or tower: the weakest
         * rampart over one, or 0 if one has no rampart. Missing if there are no spawns or towers.
         */
        readonly minKeyHits?: number;
    };
    /**
     * Combat parts on the hostile creeps here (fighters, dismantlers and healers): the most seen
     * at once, remembered for DEFENSE_THREAT_MEMORY ticks after hostiles were last seen.
     */
    readonly threat: ThreatParts;
    /** Energy in their storage and terminal: whether they can keep the towers full. */
    readonly storedEnergy: number;
}

/** A power bank as last seen (see docs/POWER.md). */
export interface PowerBankIntel {
    readonly id: Id<Structure>;
    readonly x: number;
    readonly y: number;
    readonly power: number;
    readonly hits: number;
    /** Tick it disappears. */
    readonly decaysAt: number;
    /** Walkable tiles next to it: how many creeps can attack it at once. */
    readonly openSpots: number;
}

/**
 * What we know about a room, saved in `Memory.intel[roomName]` so decisions can use it without
 * vision. Kept small and JSON-safe; written by `recordIntel` whenever the room is visible.
 */
export interface RoomIntel {
    /** Tick this entry was last updated from a visible room. */
    readonly lastSeen: number;
    readonly sources: readonly { readonly id: Id<Source>; readonly x: number; readonly y: number }[];
    readonly controller?: {
        readonly x: number;
        readonly y: number;
        readonly level: number;
        readonly owner?: string;
        readonly reservedBy?: string;
        /** Tick the reservation ends. */
        readonly reservationEnd?: number;
        /** Tick the owner's safe mode ends, if it was on when last seen. */
        readonly safeModeEnd?: number;
        /** Another player's room: safe mode charges they had, and the tick its cooldown ends (if cooling down). */
        readonly safeModeAvailable?: number;
        readonly safeModeCooldownEnd?: number;
    };
    readonly keeperLairs: number;
    /** Invader cores (NPC structures that reserve rooms and spawn defenders). */
    readonly invaderCores?: number;
    /** Other players' (or NPCs') structures worth attacking: spawns, towers, extensions, ... */
    readonly hostileStructures?: number;
    /** Other players' (or NPCs') towers holding enough energy to fire. */
    readonly hostileTowers?: number;
    /** Energy a looter could take: containers, ruins, tombstones and drops not under an enemy rampart. */
    readonly loot?: number;
    /** Owners of the hostile combat creeps seen at `lastSeen` (e.g. "Invader" for NPCs). */
    readonly hostileOwners?: readonly string[];
    /** Hostile combat creeps (see `isCombatHostile`: fighters and dismantlers) seen at `lastSeen`. */
    readonly hostileCombatCreeps: number;
    /** Last tick hostile combat creeps were seen here (kept across updates without hostiles). */
    readonly hostilesLastSeen?: number;
    /** Another player's room: its defenses (see `DefenseIntel`). */
    readonly defense?: DefenseIntel;
    /** Highway rooms: the power banks there at `lastSeen`. Missing if there were none. */
    readonly powerBanks?: readonly PowerBankIntel[];
}

export type IntelMap = { readonly [roomName: string]: RoomIntel };
