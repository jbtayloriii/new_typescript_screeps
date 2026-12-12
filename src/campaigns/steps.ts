import { StepKind, UnitRole } from "./types";

/**
 * What the plan checks need to know about each step kind: outcomes, units and parameters. How
 * each kind runs (`advance` and `decide`) is in `campaigns/kinds/`.
 */
export interface StepInfo {
    /** Its own outcomes besides the common ones (COMMON_OUTCOMES). */
    readonly outcomes: readonly string[];
    /** Whether the node needs units of its own: scouts are automatic, a wait may have none. */
    readonly units: 'none' | 'optional' | 'required';
    /** Parameters it takes, and their types. Anything else is a typo. */
    readonly params: { readonly [key: string]: 'number' | 'boolean' };
    /** Its units destroy structures, so it can meet the campaign's goal. */
    readonly meetsGoal: boolean;
    /** Roles it's meant for: a node with none of them gets a warning. */
    readonly expects?: readonly UnitRole[];
    /** One line for the console. */
    readonly description: string;
    /** Set for kinds that can't run yet: which step of docs/CAMPAIGNS.md "Suggested order" adds them. */
    readonly notYet?: string;
}

/** Outcomes every node can have. */
export const COMMON_OUTCOMES: readonly string[] = ['success', 'failed', 'timeout', 'safeMode'];

export const STEP_KINDS: { readonly [K in StepKind]: StepInfo } = {
    scout: {
        outcomes: [], units: 'none', params: { stay: 'boolean' }, meetsGoal: false,
        description: 'scout the target (skipped with fresh intel)',
    },
    group: {
        outcomes: [], units: 'required', params: { quorum: 'number' }, meetsGoal: false,
        description: 'spawn the units and gather them at the meeting point',
    },
    attack: {
        outcomes: [], units: 'required', params: {}, meetsGoal: true, expects: ['melee', 'ranged', 'dismantler'],
        description: 'fight: creeps, then the breach, then the objectives',
    },
    dismantle: {
        outcomes: [], units: 'required', params: {}, meetsGoal: true, expects: ['dismantler'],
        description: 'dismantlers break the breach, then the objectives (fewest hits first); the guard keeps creeps off them',
    },
    starve: {
        outcomes: ['stalled', 'ignored'], units: 'required', params: { emptyBelow: 'number', window: 'number' }, meetsGoal: false,
        expects: ['healer'],
        description: 'draw tower fire from the room edge until the towers run dry',
        notYet: 'step 6',
    },
    wait: {
        outcomes: [], units: 'optional', params: { ticks: 'number', untilTick: 'number', untilSafeModeEnds: 'boolean' }, meetsGoal: false,
        description: 'wait at the meeting point',
    },
};

export const STEP_KIND_NAMES = Object.keys(STEP_KINDS) as StepKind[];

export function isStepKind(kind: string): kind is StepKind {
    return kind in STEP_KINDS;
}

/** Every outcome a node of this kind can end with. */
export function outcomesOf(kind: StepKind): string[] {
    return [...COMMON_OUTCOMES, ...STEP_KINDS[kind].outcomes];
}

/** Roles that can damage structures. */
export const STRUCTURE_HITTERS: readonly UnitRole[] = ['melee', 'ranged', 'dismantler'];
