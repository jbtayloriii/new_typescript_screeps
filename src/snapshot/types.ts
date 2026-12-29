/**
 * Plain-data views of game state for a single tick.
 *
 * Decision logic reads these instead of `Game`/`Room` objects, so it can be unit tested with
 * plain objects (see `testing/builders/room_snapshot_builder.ts`). Snapshots are built once per
 * tick by `buildRoomSnapshot` and must not be kept across ticks.
 *
 * Add fields here as decision logic needs them, rather than mirroring the whole game API.
 */

export interface Pos {
    readonly x: number;
    readonly y: number;
    readonly roomName: RoomName;
}

export interface EnergyStore {
    readonly energy: number;
    /** Total energy this object can hold. */
    readonly energyCapacity: number;
    /** Energy that can still be added. Less than `energyCapacity - energy` if other resources are stored. */
    readonly freeCapacity: number;
}

/**
 * What a store holds besides energy (e.g. power or minerals), by resource. Snapshots leave it out
 * when there's nothing but energy.
 */
export type OtherResources = Readonly<Partial<Record<ResourceConstant, number>>>;

/** Who owns a structure. Neutral structures (roads, containers, walls) have no owner. */
export type Ownership = 'me' | 'other' | 'none';

export interface StructureSnapshot {
    readonly id: Id<Structure>;
    readonly structureType: StructureConstant;
    readonly pos: Pos;
    readonly hits: number;
    readonly hitsMax: number;
    readonly owner: Ownership;
    /** Present for structures with a store (spawns, extensions, towers, containers, storage...). */
    readonly store?: EnergyStore;
    /** Present for structures holding anything besides energy (e.g. power in storage or a power spawn). */
    readonly resources?: OtherResources;
    /** Present for power banks: the power inside, ticks until the bank disappears, and the walkable tiles next to it. */
    readonly powerBank?: { readonly power: number; readonly ticksToDecay: number; readonly openSpots: number };
    /** Present for links: ticks until the link can send again. */
    readonly cooldown?: number;
    /** Present for spawns. */
    readonly spawning?: boolean;
    /** Present for spawns while they spawn a creep. */
    readonly spawningCreep?: SpawningSnapshot;
}

export interface SpawningSnapshot {
    readonly name: string;
    /** Ticks the whole spawn takes. */
    readonly needTime: number;
    readonly remainingTime: number;
}

export interface ControllerSnapshot {
    readonly id: Id<StructureController>;
    readonly pos: Pos;
    readonly my: boolean;
    readonly level: number;
    readonly progress: number;
    readonly progressTotal: number;
    readonly ticksToDowngrade: number;
    /** Username of the owner, if the controller is owned. */
    readonly owner?: string;
    /** Present while someone has reserved the controller. */
    readonly reservation?: { readonly username: string; readonly ticksToEnd: number };
    /** Ticks of safe mode left, if active. */
    readonly safeMode?: number;
    readonly safeModeAvailable: number;
    /** Ticks until safe mode can be activated again, if on cooldown. */
    readonly safeModeCooldown?: number;
}

export interface SourceSnapshot {
    readonly id: Id<Source>;
    readonly pos: Pos;
    readonly energy: number;
    readonly energyCapacity: number;
    /** Walkable tiles next to the source: how many creeps can harvest it at once. */
    readonly openSpots: number;
    /**
     * Non-wall tiles within range 2 of the source: those at range 1 are where creeps harvest it,
     * those at range 2 are where a creep can step aside to (see `stepOffHarvestTile`).
     */
    readonly openTiles: readonly { readonly x: number, readonly y: number }[];
}

export interface RuinSnapshot {
    readonly id: Id<Ruin>;
    readonly pos: Pos;
    readonly energy: number;
    readonly resources?: OtherResources;
}

export interface TombstoneSnapshot {
    readonly id: Id<Tombstone>;
    readonly pos: Pos;
    readonly energy: number;
    readonly resources?: OtherResources;
}

export interface DroppedResourceSnapshot {
    readonly id: Id<Resource>;
    readonly pos: Pos;
    readonly resourceType: ResourceConstant;
    readonly amount: number;
}

export interface ConstructionSiteSnapshot {
    readonly id: Id<ConstructionSite>;
    readonly structureType: BuildableStructureConstant;
    readonly pos: Pos;
    readonly progress: number;
    readonly progressTotal: number;
}

/** Number of active (undamaged) body parts of each type. */
export type BodyPartCounts = Readonly<Partial<Record<BodyPartConstant, number>>>;

export interface CreepSnapshotBase {
    readonly id: Id<Creep>;
    readonly name: string;
    readonly pos: Pos;
    readonly hits: number;
    readonly hitsMax: number;
    readonly activeParts: BodyPartCounts;
    readonly store: EnergyStore;
    /** Present while the creep carries anything besides energy. */
    readonly resources?: OtherResources;
    readonly spawning: boolean;
    /** Undefined while spawning. */
    readonly ticksToLive?: number;
}

export interface MyCreepSnapshot extends CreepSnapshotBase {
    readonly memory: Readonly<CreepMemory>;
}

export interface HostileCreepSnapshot extends CreepSnapshotBase {
    readonly owner: string;
}

export interface RoomSnapshot {
    readonly name: RoomName;
    readonly tick: number;
    readonly controller: ControllerSnapshot | null;
    readonly energyAvailable: number;
    readonly energyCapacityAvailable: number;
    readonly sources: readonly SourceSnapshot[];
    /** All visible structures in the room, including spawns, towers, roads and walls. */
    readonly structures: readonly StructureSnapshot[];
    readonly constructionSites: readonly ConstructionSiteSnapshot[];
    readonly ruins: readonly RuinSnapshot[];
    readonly tombstones: readonly TombstoneSnapshot[];
    readonly droppedResources: readonly DroppedResourceSnapshot[];
    /**
     * My creeps physically in this room this tick, from any base. This is about location only:
     * a task's creeps come from grouping `Game.creeps` by `memory.taskName`, not from this list.
     */
    readonly creepsPresent: readonly MyCreepSnapshot[];
    readonly hostileCreeps: readonly HostileCreepSnapshot[];
}
