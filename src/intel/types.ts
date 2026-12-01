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
    /** Hostile creeps with attack or ranged attack parts seen at `lastSeen`. */
    readonly hostileCombatCreeps: number;
    /** Last tick hostile combat creeps were seen here (kept across updates without hostiles). */
    readonly hostilesLastSeen?: number;
}

export type IntelMap = { readonly [roomName: string]: RoomIntel };
