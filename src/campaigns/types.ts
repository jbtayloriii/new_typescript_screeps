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
    /** Set by hand with `cmd.campaign.meet`; otherwise chosen when scouting. */
    readonly meetingPoint?: { readonly x: number; readonly y: number; readonly roomName: RoomName };
    readonly check?: CampaignCheck;
    /** The campaign panel, while it's on (`cmd.campaign.visuals`). */
    readonly display?: { readonly room: RoomName; readonly until: number };
}
