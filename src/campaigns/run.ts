import { IntelMap } from "intel/types";
import { JournalEvent, JournalEventKind } from "journal/types";
import { hostileSafeModeEnd, SAFE_MODE_SPAWN_LEAD } from "military/safe_mode";
import { MyCreepSnapshot } from "snapshot/types";
import { WorldSnapshot } from "snapshot/world";
import { RUNTIMES } from "./kinds";
import { meetingPos, RunContext } from "./kinds/runtime";
import { estimateNode, intelChecks, MAX_SPAWN_AHEAD } from "./forecast";
import { allocateSpawns, CampaignBase, maintainSpawns, nodeNeeds, spawnBases } from "./spawning";
import { bodyCost } from "spawning/body";
import { resolveEdge, SAFE_MODE_WAIT } from "./plan";
import { objectivesFor, objectivesLeft } from "./target";
import { Campaign, Deployment, DeploymentEnd, DeploymentRecord, NodeRun, PlanNode, READY, RESUME, SAFE_MODE_NODE, StepKind } from "./types";
import { campaignCreeps, isNodeComplete, missingRoles, unitCreeps } from "./units";

/** A deployment ends (back to ready) after this long, whatever is running: about two creep lives. */
export const MAX_DEPLOYMENT_TICKS = 2 * CREEP_LIFE_TIME;
/** Finished deployments kept in a campaign's history. */
export const HISTORY_LENGTH = 5;
/** Step kinds that send units into the target room, so the target's safe mode interrupts them. */
const SENDS_UNITS_IN: ReadonlySet<StepKind> = new Set<StepKind>(['attack', 'dismantle', 'starve']);

export interface CampaignChanges {
    readonly updates: readonly { readonly id: string; readonly patch: Partial<Campaign> }[];
    readonly events: readonly JournalEvent[];
    /** Campaigns that met their goal, so the target can be looted. */
    readonly done: readonly Campaign[];
    /** Creeps a helper base spawned, to hand to the campaign's lead base. */
    readonly handoffs: readonly { readonly creepName: string; readonly baseRoomName: RoomName }[];
}

export interface CampaignPlanInput {
    readonly world: WorldSnapshot;
    readonly intel: IntelMap;
    readonly campaigns: readonly Campaign[];
    /** The bases that can spawn for campaigns. Without them, nothing is planned to spawn. */
    readonly bases?: readonly CampaignBase[];
}

export function campaignEvent(c: Campaign, tick: number, kind: JournalEventKind, note: string): JournalEvent {
    return { tick, kind, room: c.targetRoom, campaign: c.id, base: c.leadBase, note };
}

/** The patch that starts a deployment at the plan's start node. `creeps`: survivors that count. */
export function startDeployment(c: Campaign, tick: number, creeps: readonly string[]): Partial<Campaign> {
    const number = (c.deployments ?? 0) + 1;
    const deployment: Deployment = {
        number,
        startedAt: tick,
        running: { id: c.plan.start, startedAt: tick },
        path: [],
        creeps: [...creeps],
        spawned: 0,
        lost: 0,
        ...(c.target ? { objectivesAtStart: objectivesLeft(c.target).length } : {}),
    };
    return { status: 'active', deployment, deployments: number };
}

/**
 * The patch that ends the running deployment, recording it in the history: `done` (goal met),
 * back to `ready` (the plan said so, or `aborted`), or `cancelled`.
 */
export function endDeployment(c: Campaign, end: DeploymentEnd, reason: string, tick: number): Partial<Campaign> {
    const d = c.deployment;
    const status = end === 'done' ? 'done' : end === 'cancelled' ? 'cancelled' : 'ready';
    const ended = end === 'done' || end === 'cancelled' ? { endedAt: tick } : {};
    if (!d) {
        return { status, ...ended };
    }
    const left = end === 'done' ? 0 : c.target ? objectivesLeft(c.target).length : undefined;
    const record: DeploymentRecord = {
        number: d.number,
        startedAt: d.startedAt,
        endedAt: tick,
        end,
        reason,
        path: d.path,
        spawned: d.spawned,
        lost: d.lost,
        ...(d.objectivesAtStart !== undefined && left !== undefined ? { destroyed: d.objectivesAtStart - left } : {}),
        survivors: d.creeps.length,
    };
    return { status, ...ended, deployment: undefined, history: [...(c.history ?? []), record].slice(-HISTORY_LENGTH) };
}

/** The journal event for a deployment's end. */
export function endEvent(c: Campaign, end: DeploymentEnd, reason: string, tick: number): JournalEvent {
    const kind: JournalEventKind = end === 'done' ? 'campaignDone' : end === 'cancelled' ? 'campaignCancelled' : 'campaignReady';
    const number = c.deployment ? `deployment ${c.deployment.number} ` : '';
    return campaignEvent(c, tick, kind, `${number}${end}: ${reason}`);
}

/**
 * Runs the active campaigns' deployments for this tick (docs/CAMPAIGNS.md, "How it runs"). Pure:
 * returns patches and journal events. Per campaign, in order:
 * 1. Counts creeps spawned and lost.
 * 2. Goal met (a visible target with no objectives left): `done`, whatever is running.
 * 3. Paused: nothing else.
 * 4. Past MAX_DEPLOYMENT_TICKS: back to `ready`.
 * 5. The built-in safe mode wait: `resume` once the target's safe mode is off.
 * 6. The running node: `formed` once all its units' creeps exist; until then, its spawn slots
 *    (`maintainSpawns`: which base spawns each missing creep, and when). Then its outcome, if any:
 *    `safeMode` (a node sending units into the target, while it's in safe mode), `timeout`, or
 *    whatever its step's `advance` says. The outcome's edge fires: the next node starts, the
 *    safe mode wait starts (saving the node for `resume`), or the deployment ends.
 * Creeps spawned by helper bases are handed to the lead base once they've spawned.
 */
export function planCampaigns(input: CampaignPlanInput): CampaignChanges {
    const updates: { id: string; patch: Partial<Campaign> }[] = [];
    const events: JournalEvent[] = [];
    const done: Campaign[] = [];
    const handoffs: { creepName: string; baseRoomName: RoomName }[] = [];
    for (const c of input.campaigns) {
        if (c.status !== 'active' || !c.deployment) {
            continue;
        }
        const creeps = campaignCreeps(input.world.myCreeps, c.id);
        const result = runDeployment(c, c.deployment, creeps, input);
        updates.push({ id: c.id, patch: result.patch });
        events.push(...result.events);
        if (result.patch.status === 'done') {
            done.push(c);
        }
        handoffs.push(...creeps
            .filter(cr => !cr.spawning && cr.memory.baseRoomName !== c.leadBase)
            .map(cr => ({ creepName: cr.name, baseRoomName: c.leadBase })));
    }
    return { updates, events, done, handoffs };
}

/** The node run with its spawn slots brought up to date, or dropped once it's formed. */
function withSpawns(c: Campaign, d: Deployment, node: PlanNode, run: NodeRun, creeps: readonly MyCreepSnapshot[], input: CampaignPlanInput):
    { run: NodeRun; nextSlot?: number } {
    if (run.formed || node.units.length === 0 || !input.bases || d.bodyEnergy === undefined) {
        return { run: run.spawns ? { ...run, spawns: undefined } : run };
    }
    const { spawns, nextSlot } = maintainSpawns(c, node, run.spawns, d.nextSlot ?? 1, {
        world: input.world, intel: input.intel, bases: input.bases, creeps, meetRoom: meetingPos(c).roomName, bodyEnergy: d.bodyEnergy,
    });
    return { run: { ...run, spawns }, nextSlot };
}

/**
 * The next node along the `success` edges after `node` that brings in units not yet complete
 * (not used by `node`), with those units and the nodes in between (they bring in none).
 */
function nextNewUnits(c: Campaign, node: PlanNode, creeps: readonly MyCreepSnapshot[]):
    { node: PlanNode; units: string[]; between: PlanNode[] } | undefined {
    const between: PlanNode[] = [];
    const visited = new Set([node.id]);
    let next = c.plan.nodes.find(n => n.id === resolveEdge(c.plan, node, 'success'));
    while (next && !visited.has(next.id)) {
        visited.add(next.id);
        const units = next.units.filter(u => {
            const spec = c.units[u];
            return spec && !node.units.includes(u) && missingRoles(spec, unitCreeps(creeps, u)).length > 0;
        });
        if (units.length > 0) {
            return { node: next, units, between };
        }
        between.push(next);
        next = c.plan.nodes.find(n => n.id === resolveEdge(c.plan, next!, 'success'));
    }
    return undefined;
}

/**
 * Spawning ahead (docs/CAMPAIGNS.md, "Spawning"): once the running node and those before the next
 * node with new units are expected to end (`estimateNode`) within the time those units take to
 * spawn and reach the meeting point (capped at MAX_SPAWN_AHEAD), their slots are planned, so they
 * arrive about when the node starts. Kept up to date like the running node's (`maintainSpawns`);
 * dropped if the next node with new units changes.
 */
function withAhead(c: Campaign, d: Deployment, node: PlanNode, run: NodeRun, creeps: readonly MyCreepSnapshot[], input: CampaignPlanInput): Deployment {
    const drop = d.ahead ? { ...d, ahead: undefined } : d;
    const next = input.bases && d.bodyEnergy !== undefined ? nextNewUnits(c, node, creeps) : undefined;
    if (!next || !input.bases || d.bodyEnergy === undefined) {
        return drop;
    }
    const target: PlanNode = { ...next.node, units: next.units };
    const spawnInput = {
        world: input.world, intel: input.intel, bases: input.bases, creeps, meetRoom: meetingPos(c).roomName, bodyEnergy: d.bodyEnergy,
    };
    const nextSlot = d.nextSlot ?? 1;
    if (d.ahead?.node === next.node.id) {
        const kept = maintainSpawns(c, target, d.ahead.spawns, nextSlot, spawnInput);
        return { ...d, ahead: { node: next.node.id, spawns: kept.spawns }, nextSlot: kept.nextSlot };
    }
    const estimates = { tick: input.world.tick, energy: d.bodyEnergy, intel: input.intel };
    const remaining = estimateNode(node, c, estimates, run).ticks
        + next.between.reduce((sum, n) => sum + estimateNode(n, c, estimates).ticks, 0);
    const needs = nodeNeeds(c, target, creeps, d.bodyEnergy);
    if (!Number.isFinite(remaining) || needs.length === 0) {
        return drop;
    }
    const { chosen } = spawnBases(c, input.bases, spawnInput.meetRoom, needs.map(n => bodyCost(n.body)), input.world, input.intel);
    const takes = allocateSpawns(needs, chosen, input.world.tick).readyAt - input.world.tick;
    if (remaining > Math.min(takes, MAX_SPAWN_AHEAD)) {
        return drop;
    }
    const planned = maintainSpawns(c, target, undefined, nextSlot, spawnInput);
    return { ...d, ahead: { node: next.node.id, spawns: planned.spawns }, nextSlot: planned.nextSlot };
}

function runDeployment(c: Campaign, before: Deployment, creeps: readonly MyCreepSnapshot[], input: CampaignPlanInput):
    { patch: Partial<Campaign>; events: JournalEvent[] } {
    const { world, intel } = input;
    const tick = world.tick;
    const events: JournalEvent[] = [];
    const names = creeps.map(cr => cr.name);
    const known = new Set(before.creeps);
    const alive = new Set(names);
    let d: Deployment = {
        ...before,
        creeps: names,
        spawned: before.spawned + names.filter(n => !known.has(n)).length,
        lost: before.lost + before.creeps.filter(n => !alive.has(n)).length,
    };
    // Bodies are fixed for the deployment: what the lead base can build when it starts.
    const lead = input.bases?.find(b => b.roomName === c.leadBase);
    if (d.bodyEnergy === undefined && lead) {
        d = { ...d, bodyEnergy: lead.energyCapacity };
    }
    const end = (how: DeploymentEnd, reason: string, deployment: Deployment = d) => {
        const current = { ...c, deployment };
        events.push(endEvent(current, how, reason, tick));
        return { patch: endDeployment(current, how, reason, tick), events };
    };

    const room = world.getRoom(c.targetRoom);
    if (room && objectivesFor(c.goal, room).length === 0) {
        return end('done', 'goal met');
    }
    if (d.pausedAt !== undefined) {
        return { patch: { deployment: d }, events };
    }
    if (tick - d.startedAt >= MAX_DEPLOYMENT_TICKS) {
        return end('ready', `time limit (${MAX_DEPLOYMENT_TICKS} ticks)`);
    }

    const safeModeEnd = hostileSafeModeEnd(c.targetRoom, world, intel);
    const run = d.running;
    if (run.id === SAFE_MODE_NODE) {
        if (safeModeEnd !== undefined) {
            // The interrupted node's creeps spawn in time to be there when safe mode ends.
            const held = d.interrupted && c.plan.nodes.find(n => n.id === d.interrupted!.id);
            if (held && d.interrupted && safeModeEnd - tick <= SAFE_MODE_SPAWN_LEAD) {
                const kept = withSpawns(c, d, held, d.interrupted, creeps, input);
                d = { ...d, interrupted: kept.run, ...(kept.nextSlot !== undefined ? { nextSlot: kept.nextSlot } : {}) };
            }
            return { patch: { deployment: d }, events };
        }
        const resumed = d.interrupted;
        if (!resumed) {
            return end('ready', 'nothing to resume after safe mode');
        }
        // The wait doesn't count towards the interrupted node's timeout.
        d = {
            ...d,
            running: { ...resumed, startedAt: resumed.startedAt + (tick - run.startedAt) },
            interrupted: undefined,
            path: [...d.path, { node: SAFE_MODE_NODE, outcome: 'success', tick }],
        };
        events.push(campaignEvent(c, tick, 'campaignNode', `safe mode over: resume ${resumed.id}`));
        return { patch: { deployment: d }, events };
    }

    const node = c.plan.nodes.find(n => n.id === run.id);
    const runtime = node ? RUNTIMES[node.kind] : undefined;
    if (!node || !runtime) {
        return end('ready', node ? `${node.kind} steps can't run yet` : `node ${run.id} is gone`);
    }
    let current: NodeRun = !run.formed && isNodeComplete(c, node, creeps) ? { ...run, formed: true } : run;
    const spawning = withSpawns(c, d, node, current, creeps, input);
    current = spawning.run;
    if (spawning.nextSlot !== undefined) {
        d = { ...d, nextSlot: spawning.nextSlot };
    }
    d = withAhead(c, d, node, current, creeps, input);
    const ctx: RunContext = { world, intel, creeps };
    let outcome: string | undefined;
    let note: string | undefined;
    if (SENDS_UNITS_IN.has(node.kind) && safeModeEnd !== undefined) {
        outcome = 'safeMode';
        note = `until ${safeModeEnd}`;
    } else if (node.timeout !== undefined && tick - current.startedAt >= node.timeout) {
        outcome = 'timeout';
        note = `${node.timeout} ticks`;
    } else {
        const advanced = runtime.advance(node, current, c, ctx);
        if (advanced.state) {
            current = { ...current, state: advanced.state };
        }
        outcome = advanced.outcome;
        note = advanced.note;
        const ruledOut = node.kind === 'scout' && outcome === 'success' ? checkAfterScouting(c, d, input) : undefined;
        if (ruledOut) {
            outcome = 'failed';
            note = ruledOut;
        }
    }
    d = { ...d, running: current };
    if (!outcome) {
        return { patch: { deployment: d }, events };
    }
    return fire(c, d, node, outcome, note, tick, events, end);
}

/**
 * The intel checks again once the scout has seen the target (`check` may have run before anyone
 * had): the reason to stop there if they find a problem, before the units go in.
 */
function checkAfterScouting(c: Campaign, d: Deployment, input: CampaignPlanInput): string | undefined {
    if (!input.bases || d.bodyEnergy === undefined) {
        return undefined;
    }
    const { problems } = intelChecks(c, { world: input.world, intel: input.intel, bases: input.bases }, d.bodyEnergy);
    return problems.length > 0 ? `ruled out after scouting: ${problems.join('; ')}` : undefined;
}

/** Follows the edge for a node's outcome. */
function fire(c: Campaign, d: Deployment, node: PlanNode, outcome: string, note: string | undefined, tick: number,
    events: JournalEvent[], end: (how: DeploymentEnd, reason: string, deployment: Deployment) => { patch: Partial<Campaign>; events: JournalEvent[] }):
    { patch: Partial<Campaign>; events: JournalEvent[] } {
    const target = resolveEdge(c.plan, node, outcome);
    const what = `${node.id} ${outcome}${note ? ` (${note})` : ''}`;
    const path = [...d.path, { node: node.id, outcome, tick }];
    const shown = target === SAFE_MODE_WAIT ? 'wait for safe mode to end' : target;
    events.push(campaignEvent(c, tick, 'campaignNode', `${what} → ${shown}`));
    let next: Deployment = { ...d, path };
    if (target === READY) {
        return end('ready', what, next);
    }
    if (target === SAFE_MODE_WAIT) {
        next = { ...next, interrupted: d.running, running: { id: SAFE_MODE_NODE, startedAt: tick } };
    } else if (target === RESUME) {
        if (!d.interrupted) {
            return end('ready', `${what}, with nothing to resume`, next);
        }
        next = { ...next, running: d.interrupted, interrupted: undefined };
    } else {
        // An explicit safeMode edge still saves the node, for a later `resume`.
        const interrupted = outcome === 'safeMode' ? { interrupted: d.running } : {};
        // Units spawned ahead for this node: their slots are its slots now.
        const ahead = d.ahead?.node === target ? d.ahead.spawns : undefined;
        next = {
            ...next, ...interrupted,
            running: { id: target, startedAt: tick, ...(ahead ? { spawns: ahead } : {}) },
            ...(ahead ? { ahead: undefined } : {}),
        };
    }
    return { patch: { deployment: next }, events };
}
