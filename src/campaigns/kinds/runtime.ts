import { IntelMap } from "intel/types";
import { Intent } from "intents/types";
import { MyCreepSnapshot, Pos } from "snapshot/types";
import { WorldSnapshot } from "snapshot/world";
import { meetingPointOf } from "../target";
import { Campaign, NodeRun, PlanNode, StepState } from "../types";

/** What a step sees: the world, intel, and the campaign's creeps (spawning included). */
export interface RunContext {
    readonly world: WorldSnapshot;
    readonly intel: IntelMap;
    readonly creeps: readonly MyCreepSnapshot[];
}

export interface Advance {
    readonly state?: StepState;
    /** Set once the step ends. */
    readonly outcome?: string;
    /** Why, for the journal and the history ("units lost", "3 of 4 gathered"). */
    readonly note?: string;
}

/**
 * How a step kind runs (docs/CAMPAIGNS.md, "Steps"). Both functions are pure.
 * - `advance` runs in the empire planner each tick the node runs: its new state, and an outcome
 *   once it ends.
 * - `decide` runs in the lead base's campaign task: intents for the node's creeps (spawned ones,
 *   of the node's units; the scout step gets the scouts).
 */
export interface StepRuntime {
    advance(node: PlanNode, run: NodeRun, c: Campaign, ctx: RunContext): Advance;
    decide(node: PlanNode, run: NodeRun, c: Campaign, creeps: readonly MyCreepSnapshot[], ctx: RunContext): Intent[];
}

/** Where units gather: the meeting point, or the lead base's middle if there's none. */
export function meetingPos(c: Campaign): Pos {
    const meet = meetingPointOf(c);
    return meet ? { x: meet.x, y: meet.y, roomName: meet.roomName } : { x: 25, y: 25, roomName: c.leadBase };
}

/** The target room's middle, for creeps heading there. */
export function targetCenter(c: Campaign): Pos {
    return { x: 25, y: 25, roomName: c.targetRoom };
}
