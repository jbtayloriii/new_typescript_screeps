import { TaskMemory } from "tasks/types";
import { RoomIntel } from "intel/types";
import { Directive } from "directives/types";
import { VisualSettings } from "visuals/types";
import { JournalMemory } from "journal/types";
import { Campaign } from "campaigns/types";

/** A string that is of type "x_y", e.g. "33_4" */
type CoordinateString = string;

/** A string that is of type "x_y_type", e.g. "33_4_Spawn" */
type BasePlanningCoordinateString = string;

type Coordinate = { x: number, y: number };

/**
 * Maps a controller level (1-8) to the planned construction coordinates unlocked at that level.
 *
 * This is a plain object rather than a Map because it is stored in Memory, which is
 * JSON-serialized each tick (a Map would serialize to `{}`). Keys become strings after a
 * round trip, but numeric indexing still works.
 */
type BaseLayoutMap = { [controllerLevel: number]: BasePlanningCoordinateString[] };

declare global {
  type RoomName = string;

  interface Memory {
    // Version of the last migration applied; see memory/migrations.ts
    memoryVersion: number;
    bases_v3: { [roomName: string]: BaseMemory };
    // Each base's tasks, keyed by the base's room name. See tasks/types.ts.
    tasks: { [roomName: string]: TaskMemory[] };
    // Monotonic counter used to generate unique task names
    nextTaskId: number;
    // What we know about rooms we've seen. See intel/types.ts.
    intel: { [roomName: string]: RoomIntel };
    // Empire-level goals by id (e.g. "d3"). See directives/types.ts.
    directives: { [id: string]: Directive };
    // Counter for directive ids
    nextDirectiveId: number;
    // Attack campaigns by id (e.g. "c1"). See campaigns/types.ts and docs/CAMPAIGNS.md.
    campaigns: { [id: string]: Campaign };
    // Counter for campaign ids
    nextCampaignId: number;
    // Rooms with the HUD on (see visuals/ and docs/VISUALS.md)
    visuals: { [roomName: string]: VisualSettings };
    // Major events waiting to be written to the journal segment (see journal/)
    journal: JournalMemory;

    log: LogMemory;
  }

  interface BaseMemory {
    // Holds the current level of controller that base layout construction has been planned
    currentControllerLevelPlan: number

    // Holds the last time the base layout has been converted to construction plans, or 0 if it has never been done
    lastBaseLayoutPlanTick: number;

    // Holds the coordinate string of the initial spawn for a base
    initialSpawn: CoordinateString;

    // Holds the computed base layout, mapped to different controller levels
    baseLayout: BaseLayoutMap;

    // The planner version that made baseLayout (missing means 1). An older version replans (see base/base.ts)
    layoutVersion?: number;

    // Shortfalls and failed checks from the last plan, e.g. "only 13 grid slots fit". See cmd.layout
    layoutWarnings?: string[];

    // Path length from the initial spawn to each source, filled in by base/survey.ts
    sourceDistances?: { [sourceId: string]: number };

    // Tile for the container upgraders draw from, chosen by the layout planner (kept when replanning)
    controllerContainer?: Coordinate;

    // Tiles upgraders stand on for life, off roads, next to the controller container. From the layout
    // planner, or base/survey.ts for bases planned before them (see chooseUpgradeSpots)
    upgradeSpots?: Coordinate[];

    // Tiles near the controller where overflow upgraders stand when the upgrade spots can't hold the
    // upgrade budget (see chooseOverflowUpgradeSpots). From base/survey.ts; recomputed after a replan
    overflowUpgradeSpots?: Coordinate[];

    // Where the power operator stands: the core's center, touching both storage and the power spawn.
    // Null if the layout has no such tile (a nuker took the power spawn's place in the core): no operator. From the
    // layout planner, or base/survey.ts for bases planned before it (see findOperatorTile)
    operatorTile?: Coordinate | null;

    // Path length from the initial spawn to each remote source, filled in by base/survey.ts
    remoteDistances?: { [sourceId: string]: number };

    // Planned road route to each remote room, filled in by base/survey.ts (see tasks/remote_roads.ts)
    remoteRoutes?: { [targetRoom: string]: RemoteRoute };

    // The highway rooms the base can reach, while it scouts them. Filled in by base/survey.ts
    highways?: HighwaySurvey;
  }

  interface CreepMemory {
    /**
     * The task this creep belongs to. This is the only saved link between creeps and tasks:
     * tasks never store their creeps. An empty or unknown name means the creep is an orphan.
     */
    taskName: string;

    /** The base (room name) that owns this creep, wherever the creep currently is. */
    baseRoomName: RoomName;

    /** The creep's state in its task's state machine (e.g. gathering vs working). */
    state?: number;

    /** The object the creep is currently working on, if its task remembers one. */
    targetId?: Id<_HasId>;

    /** The tile a static creep works from (an upgrader's upgrade spot), in its base room. */
    spot?: Coordinate;

    /** The creep's job within a task with several kinds of creeps (e.g. remote mining). */
    role?: 'miner' | 'hauler' | 'claimer' | 'pioneer' | 'reserver' | 'scout' | 'melee' | 'ranged' | 'healer' | 'dismantler' | 'overflowUpgrader'
      | 'powerAttacker' | 'powerHealer' | 'powerHauler';

    /** The room the creep is heading to, for tasks that move between rooms. */
    targetRoom?: RoomName;

    /**
     * Claim pioneers: the claim directive they help. Kept when the creep is handed over to the new
     * base (unlike the fields above), so the parent base can count its helpers there.
     */
    helperFor?: string;

    /** Power harvest attackers and healers: the pair they belong to. */
    pair?: number;

    /** Squad members: set once the creep has reached the squad's target room (see journal/). */
    arrived?: boolean;

    /** Campaign creeps: the campaign (e.g. "c1") and the unit within it (e.g. "main"). */
    campaign?: string;
    unit?: string;
    /** Campaign creeps: the spawn slot it was spawned for (see `SpawnSlot`). */
    slot?: string;
  }

  /** See highways/highways.ts. */
  interface HighwaySurvey {
    /** Tick the reachable rooms were last worked out. */
    plannedAt: number;
    /** Rooms still to search a path to (one a tick). */
    queue: RoomName[];
    /** Rooms within reach. */
    paths: { [highwayRoom: string]: HighwayPath };
  }

  interface HighwayPath {
    /** Ticks to walk there from the spawn, for a creep that keeps full speed on plains. */
    ticks: number;
    /** The tile to leave each room by, from the base to the room before the highway room. */
    exits: { x: number; y: number; roomName: RoomName }[];
  }

  /** Where an attacker and healer pair stands at a power bank (see highways/harvest.ts). */
  interface HarvestStation {
    attacker: Coordinate;
    healer: Coordinate;
    /** Ticks to walk there from where the path comes into the room. */
    ticks: number;
  }

  /** A road route, compactly: per room, tile indexes (y * 50 + x). */
  type RemoteRoute = { room: RoomName; tiles: number[] }[];

  interface LogMemory {
    lastReportedDate: number;
    infoMessages: string[];
    warningMessages: string[];
  }
}
