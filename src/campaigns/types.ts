/**
 * Campaigns: a goal against one target room, planned as a state machine of steps, checked, then
 * deployed. See docs/CAMPAIGNS.md. Saved in `Memory.campaigns` under short ids (`c1`).
 */

/**
 * - draft: being edited. `check` turns it ready if it passes.
 * - ready: checked; can be deployed. Any edit sends it back to draft.
 * - active: a deployment is running.
 * - done: the goal was met. cancelled: given up from the console.
 */
export type CampaignStatus = 'draft' | 'ready' | 'active' | 'done' | 'cancelled';

/** What has to be destroyed. It becomes a list of objectives once the room is scouted. */
export type CampaignGoal =
    | { readonly kind: 'spawnsTowers' }
    | { readonly kind: 'allOwned'; readonly ramparts?: boolean }
    | { readonly kind: 'structures'; readonly types: readonly StructureConstant[] };

export type UnitRole = 'melee' | 'ranged' | 'healer' | 'dismantler';

export const UNIT_ROLES: readonly UnitRole[] = ['melee', 'ranged', 'healer', 'dismantler'];

/** A unit's make-up: how many creeps of each role, and whether their bodies get TOUGH. */
export type UnitSpec = Readonly<Partial<Record<UnitRole, number>>> & { readonly tough?: boolean };

export type StepKind = 'scout' | 'group' | 'attack' | 'dismantle' | 'starve' | 'wait';

/** Where an edge goes: a node id, `ready` (end the deployment) or `resume` (back to the interrupted node). */
export type Target = string;
export const READY = 'ready';
export const RESUME = 'resume';
/** The running node's id while the built-in safe mode wait runs (not a valid node id). */
export const SAFE_MODE_NODE = '(safe mode)';

/** Step parameters, checked per kind (see `campaigns/steps.ts`). */
export type StepParams = { readonly [key: string]: number | boolean };

export interface PlanNode {
    readonly id: string;
    readonly kind: StepKind;
    readonly units: readonly string[];
    readonly params?: StepParams;
    /** Ticks, including time spent spawning its units; then the outcome is `timeout`. */
    readonly timeout?: number;
    /** Outcome → the next node. Outcomes not listed use the defaults (see `resolveEdge`). */
    readonly next?: { readonly [outcome: string]: Target };
}

export interface CampaignPlan {
    readonly start: string;
    readonly nodes: readonly PlanNode[];
}

export type TemplateName = 'assault' | 'siege' | 'drain';

/** The result of `cmd.campaign.check`, saved with a hash of what it checked. */
export interface CampaignCheck {
    readonly tick: number;
    readonly hash: string;
    readonly problems: readonly string[];
    readonly warnings: readonly string[];
}

/** One structure the goal needs gone, as last seen. */
export interface Objective {
    readonly id: Id<Structure>;
    readonly type: StructureConstant;
    readonly x: number;
    readonly y: number;
    readonly hits: number;
    /** Hits of their rampart on the same tile, which takes the damage first. */
    readonly rampartHits?: number;
    readonly lastSeen: number;
    /** Tick it was seen gone. */
    readonly destroyedAt?: number;
}

/** A wall, rampart or other structure in the way, to break to get through. */
export interface Barrier {
    readonly x: number;
    readonly y: number;
    readonly hits: number;
    readonly type: StructureConstant;
}

/** Which edge of a room: where units come in, or leave towards the target. */
export type RoomSide = 'top' | 'right' | 'bottom' | 'left';

/**
 * The walls and ramparts to break to reach the objectives (docs/CAMPAIGNS.md, "Scouting and the
 * breach"), planned from the side facing the meeting point.
 */
export interface BreachPlan {
    readonly plannedAt: number;
    readonly entrance: RoomSide | 'any';
    /** In the order they're met. */
    readonly barriers: readonly Barrier[];
    /** The planned paths, each from the entrance (or an earlier path) on, as tiles y * 50 + x. */
    readonly paths: readonly (readonly number[])[];
    /** Ticks to break every barrier at BREACH_POWER. */
    readonly breakTicks: number;
    /** Objectives no path reaches, even through barriers. */
    readonly unreachable: readonly Id<Structure>[];
    /** What it was planned from, to replan only when that changes. */
    readonly signature: string;
}

/** Where units gather before going in: chosen from the route, unless set with `cmd.campaign.meet`. */
export interface MeetingPoint {
    readonly x: number;
    readonly y: number;
    readonly roomName: RoomName;
}

/** How the lead base's units get to the target (see `planApproach`). */
export interface Approach {
    readonly plannedAt: number;
    /** The lead base it was planned from: planned again if that changes. */
    readonly from: RoomName;
    /** Rooms after `from`, ending with the target; empty if there's no route. */
    readonly route: readonly RoomName[];
    /** The target's side they come in by. */
    readonly entrance?: RoomSide;
    /** The last safe room on the route, and a roomy tile in it near the exit. */
    readonly meeting?: MeetingPoint;
}

/** What the campaign knows about its target, refreshed whenever the room is visible. */
export interface TargetRecord {
    readonly seenAt: number;
    readonly owner?: string;
    readonly objectives: readonly Objective[];
    readonly towers: readonly { readonly x: number; readonly y: number; readonly energy: number }[];
    readonly breach?: BreachPlan;
    /** Tiles just inside the room, on the entrance side, as far from the towers as there are. */
    readonly drainTiles: readonly { readonly x: number; readonly y: number }[];
}

/** Step state: plain JSON, each kind its own shape (see `campaigns/kinds/`). */
export type StepState = { readonly [key: string]: number | boolean | string | undefined };

/** One creep still to spawn for a node: which unit and role, the base, and when it starts. */
export interface SpawnSlot {
    /** Unique within the campaign; the creep carries it in `memory.slot`. */
    readonly id: string;
    readonly unit: string;
    readonly role: UnitRole;
    readonly base: RoomName;
    /** The tick its spawn request is queued, so the unit arrives together (see `allocateSpawns`). */
    readonly startAt: number;
}

/** Who spawns what for a node, until its units are formed. */
export interface SpawnAllocation {
    readonly plannedAt: number;
    /** When the last creep should reach the meeting point. */
    readonly readyAt: number;
    /** The creeps not yet spawning. */
    readonly slots: readonly SpawnSlot[];
}

/** A node while it runs (or waits for `resume`). */
export interface NodeRun {
    /** The node's id, or SAFE_MODE_NODE for the built-in wait for safe mode to end. */
    readonly id: string;
    readonly startedAt: number;
    /**
     * Every unit of the node has had all its creeps at once: it spawns no more. Nodes spawn their
     * missing creeps when they start, not replacements for creeps lost while they run.
     */
    readonly formed?: boolean;
    readonly state?: StepState;
    /** Until formed: who spawns its missing creeps, and when. */
    readonly spawns?: SpawnAllocation;
}

/** One node that ran, and how it ended. */
export interface PathEntry {
    readonly node: string;
    readonly outcome: string;
    readonly tick: number;
}

/** How a deployment ended. */
export type DeploymentEnd = 'ready' | 'done' | 'aborted' | 'cancelled';

/** The running deployment (`cmd.campaign.start`), until it ends. */
export interface Deployment {
    /** 1 for the campaign's first deployment, and so on. */
    readonly number: number;
    readonly startedAt: number;
    readonly running: NodeRun;
    /** The node a safe mode interrupted, for `resume`. */
    readonly interrupted?: NodeRun;
    readonly path: readonly PathEntry[];
    /** The campaign's creeps seen alive, to count spawns and losses. */
    readonly creeps: readonly string[];
    readonly spawned: number;
    readonly lost: number;
    /** Objectives left when it started (from the target record), for the history. */
    readonly objectivesAtStart?: number;
    /** Set by `cmd.campaign.pause`: nothing advances or spawns, units wait at the meeting point. */
    readonly pausedAt?: number;
    /**
     * The energy every creep's body is built for: the lead base's capacity when the deployment
     * started. Every base builds the same bodies, and only spawns those it can afford.
     */
    readonly bodyEnergy?: number;
    /** The next spawn slot id. */
    readonly nextSlot?: number;
    /**
     * Spawning ahead: slots for the units a later node brings in, planned once the nodes before it
     * are expected to end within the time those units take to spawn (see `withAhead` in run.ts).
     * They become that node's slots when it starts.
     */
    readonly ahead?: { readonly node: string; readonly spawns: SpawnAllocation };
}

/** A finished deployment, kept in the campaign's history. */
export interface DeploymentRecord {
    readonly number: number;
    readonly startedAt: number;
    readonly endedAt: number;
    readonly end: DeploymentEnd;
    readonly reason: string;
    readonly path: readonly PathEntry[];
    readonly spawned: number;
    readonly lost: number;
    /** Objectives destroyed during it, if the target was seen at both ends. */
    readonly destroyed?: number;
    /** Creeps alive when it ended. */
    readonly survivors: number;
}

export interface Campaign {
    readonly id: string;
    readonly targetRoom: RoomName;
    readonly status: CampaignStatus;
    readonly createdAt: number;
    readonly endedAt?: number;
    /** The template it was made from, for display. */
    readonly template?: TemplateName;
    readonly goal: CampaignGoal;
    /** The base that runs the campaign. */
    readonly leadBase: RoomName;
    /** Bases that spawn creeps for it besides the lead base: every suitable one ('auto'), or these. */
    readonly helpers: 'auto' | readonly RoomName[];
    readonly units: { readonly [name: string]: UnitSpec };
    readonly plan: CampaignPlan;
    /** Set by hand with `cmd.campaign.meet`; otherwise the approach's is used. */
    readonly meetingPoint?: MeetingPoint;
    /** The route in and the meeting point chosen on it, from the lead base. */
    readonly approach?: Approach;
    /** The target as last seen (see `campaigns/target.ts`). */
    readonly target?: TargetRecord;
    readonly check?: CampaignCheck;
    /** The campaign panel, while it's on (`cmd.campaign.visuals`). */
    readonly display?: { readonly room: RoomName; readonly until: number };
    /** While active. */
    readonly deployment?: Deployment;
    /** Deployments so far (including a running one). */
    readonly deployments?: number;
    /** The last HISTORY_LENGTH deployments, oldest first. */
    readonly history?: readonly DeploymentRecord[];
}
