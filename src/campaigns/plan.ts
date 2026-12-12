import { isStepKind, outcomesOf, STEP_KINDS, STRUCTURE_HITTERS } from "./steps";
import { Campaign, CampaignCheck, CampaignPlan, PlanNode, READY, RESUME, Target, UNIT_ROLES, UnitSpec } from "./types";

/**
 * The state machine of a campaign's plan (docs/CAMPAIGNS.md, "The plan: a state machine"), and
 * the checks `cmd.campaign.check` runs on it. All pure.
 */

/** The default `safeMode` edge: wait at the meeting point until safe mode ends, then resume. */
export const SAFE_MODE_WAIT = 'wait, then resume';

/**
 * Where a node's outcome leads: its `next` entry, else the default. `success` goes to the next
 * node in the list (`ready` after the last), `safeMode` waits and resumes, anything else goes to
 * `ready`.
 */
export function resolveEdge(plan: CampaignPlan, node: PlanNode, outcome: string): Target {
    const explicit = node.next?.[outcome];
    if (explicit !== undefined) {
        return explicit;
    }
    if (outcome === 'success') {
        const i = plan.nodes.findIndex(n => n.id === node.id);
        return plan.nodes[i + 1]?.id ?? READY;
    }
    return outcome === 'safeMode' ? SAFE_MODE_WAIT : READY;
}

/** Every outcome of a node with where it leads, in outcome order. */
export function edgesOf(plan: CampaignPlan, node: PlanNode): { outcome: string; target: Target }[] {
    const outcomes = isStepKind(node.kind) ? outcomesOf(node.kind) : Object.keys(node.next ?? {});
    return outcomes.map(outcome => ({ outcome, target: resolveEdge(plan, node, outcome) }));
}

function nodeById(plan: CampaignPlan, id: string): PlanNode | undefined {
    return plan.nodes.find(n => n.id === id);
}

/** Node ids reachable from `start` by any edge. */
export function reachableNodes(plan: CampaignPlan): Set<string> {
    const seen = new Set<string>();
    const queue = nodeById(plan, plan.start) ? [plan.start] : [];
    while (queue.length > 0) {
        const id = queue.shift()!;
        if (seen.has(id)) continue;
        seen.add(id);
        const node = nodeById(plan, id)!;
        for (const { target } of edgesOf(plan, node)) {
            if (nodeById(plan, target) && !seen.has(target)) queue.push(target);
        }
    }
    return seen;
}

/** The nodes visited by following `success` edges from `start`, until `ready` or a repeat. */
export function successPath(plan: CampaignPlan): PlanNode[] {
    const path: PlanNode[] = [];
    let node = nodeById(plan, plan.start);
    while (node && !path.includes(node)) {
        path.push(node);
        node = nodeById(plan, resolveEdge(plan, node, 'success'));
    }
    return path;
}

/**
 * Which node spawns each unit: the first node that uses it, along the success path first, then
 * the other reachable nodes in list order. Node id → unit names.
 */
export function spawnPoints(plan: CampaignPlan): Map<string, string[]> {
    const reachable = reachableNodes(plan);
    const order = [...successPath(plan), ...plan.nodes.filter(n => reachable.has(n.id))];
    const spawned = new Set<string>();
    const points = new Map<string, string[]>();
    for (const node of order) {
        for (const unit of node.units) {
            if (!spawned.has(unit)) {
                spawned.add(unit);
                points.set(node.id, [...(points.get(node.id) ?? []), unit]);
            }
        }
    }
    return points;
}

/** Creeps in a unit. */
export function unitSize(unit: UnitSpec): number {
    return UNIT_ROLES.reduce((sum, role) => sum + (unit[role] ?? 0), 0);
}

function canHitStructures(units: readonly string[], specs: Campaign['units']): boolean {
    return units.some(u => STRUCTURE_HITTERS.some(role => (specs[u]?.[role] ?? 0) > 0));
}

function hasRole(units: readonly string[], specs: Campaign['units'], roles: readonly string[]): boolean {
    return units.some(u => roles.some(role => (specs[u]?.[role as keyof UnitSpec] ?? 0) > 0));
}

/** A node that can meet the goal: a kind that destroys structures, with units that can hit them. */
function meetsGoal(node: PlanNode, units: Campaign['units']): boolean {
    return isStepKind(node.kind) && STEP_KINDS[node.kind].meetsGoal && canHitStructures(node.units, units);
}

/**
 * The state machine checks (docs/CAMPAIGNS.md, "Checking a campaign"). Problems stop the campaign
 * from being ready; warnings don't.
 */
export function checkPlan(campaign: Campaign): { problems: string[]; warnings: string[] } {
    const { plan, units } = campaign;
    const problems: string[] = [];
    const warnings: string[] = [];

    if (campaign.goal.kind === 'structures' && campaign.goal.types.length === 0) {
        problems.push('the goal names no structure types');
    }
    if (plan.nodes.length === 0) {
        problems.push('the plan has no nodes');
        return { problems, warnings };
    }

    const ids = plan.nodes.map(n => n.id);
    for (const id of new Set(ids.filter((id, i) => ids.indexOf(id) !== i))) {
        problems.push(`more than one node is called ${id}`);
    }
    if (!nodeById(plan, plan.start)) {
        problems.push(`the start node ${plan.start} doesn't exist`);
    }

    const hasSafeModeEdge = plan.nodes.some(n => n.next?.safeMode !== undefined);
    for (const node of plan.nodes) {
        const where = `node ${node.id}`;
        if (!isStepKind(node.kind)) {
            problems.push(`${where}: unknown kind ${node.kind}`);
            continue;
        }
        const info = STEP_KINDS[node.kind];
        if (info.notYet) {
            problems.push(`${where}: ${node.kind} steps can't run yet (docs/CAMPAIGNS.md "Suggested order", ${info.notYet})`);
        }

        // Edges.
        const outcomes = outcomesOf(node.kind);
        for (const [outcome, target] of Object.entries(node.next ?? {})) {
            if (!outcomes.includes(outcome)) {
                problems.push(`${where}: ${node.kind} has no outcome '${outcome}' (it has ${outcomes.join(', ')})`);
            }
            if (target !== READY && target !== RESUME && !nodeById(plan, target)) {
                problems.push(`${where}: ${outcome} goes to ${target}, which isn't a node`);
            }
            if (target === RESUME && !hasSafeModeEdge) {
                problems.push(`${where}: ${outcome} goes to resume, but no node has a safeMode edge, so nothing is ever interrupted`);
            }
        }

        // Units.
        for (const unit of node.units) {
            if (!units[unit]) {
                problems.push(`${where}: unit ${unit} isn't defined`);
            }
        }
        if (info.units === 'required' && node.units.length === 0) {
            problems.push(`${where}: ${node.kind} needs units`);
        }
        if (info.units === 'none' && node.units.length > 0) {
            warnings.push(`${where}: ${node.kind} doesn't use units (${node.units.join(', ')} ignored)`);
        }
        const defined = node.units.filter(u => units[u]);
        if (info.meetsGoal && defined.length > 0 && !canHitStructures(defined, units)) {
            problems.push(`${where}: none of its units can damage structures`);
        } else if (info.expects && defined.length > 0 && !hasRole(defined, units, info.expects)) {
            warnings.push(`${where}: ${node.kind} is meant for ${info.expects.join(' / ')}, and its units have none`);
        }
        const towers = campaign.target?.towers.filter(t => t.energy > 0).length ?? 0;
        if (node.kind === 'dismantle' && towers > 0 && defined.length > 0 && !hasRole(defined, units, ['healer'])) {
            warnings.push(`${where}: dismantle under ${towers} armed tower${towers === 1 ? '' : 's'} (last seen) without healers`);
        }

        // Parameters.
        for (const [key, value] of Object.entries(node.params ?? {})) {
            const type = info.params[key];
            if (!type) {
                const known = Object.keys(info.params);
                problems.push(`${where}: unknown parameter ${key}${known.length > 0 ? ` (${node.kind} takes ${known.join(', ')})` : ''}`);
            } else if (typeof value !== type) {
                problems.push(`${where}: ${key} should be a ${type}`);
            }
        }
        if (node.kind === 'wait' && !['ticks', 'untilTick', 'untilSafeModeEnds'].some(k => node.params?.[k] !== undefined)) {
            problems.push(`${where}: wait needs ticks, untilTick or untilSafeModeEnds`);
        }
        const quorum = node.params?.quorum;
        if (node.kind === 'group' && typeof quorum === 'number' && (quorum <= 0 || quorum > 1)) {
            problems.push(`${where}: quorum is a fraction of the units, above 0 and up to 1`);
        }
        if (node.timeout !== undefined && (!Number.isInteger(node.timeout) || node.timeout <= 0)) {
            problems.push(`${where}: timeout should be a whole number of ticks`);
        }
    }

    for (const [name, spec] of Object.entries(units)) {
        if (unitSize(spec) === 0) {
            problems.push(`unit ${name} has no creeps`);
        }
        if (!plan.nodes.some(n => n.units.includes(name))) {
            warnings.push(`unit ${name} isn't used by any node`);
        }
    }

    // The graph as a whole (only once its nodes are sound, so the messages aren't repeated).
    if (problems.length === 0) {
        const reachable = reachableNodes(plan);
        for (const node of plan.nodes.filter(n => !reachable.has(n.id))) {
            warnings.push(`node ${node.id} can't be reached from ${plan.start}`);
        }
        if (!plan.nodes.some(n => reachable.has(n.id) && meetsGoal(n, units))) {
            problems.push('no reachable node can meet the goal: it needs an attack or dismantle node with units that can damage structures');
        }
        // A loop with no way out only ends at the deployment's time limit.
        const exits = (id: string): boolean => {
            const seen = new Set<string>();
            const queue = [id];
            while (queue.length > 0) {
                const current = nodeById(plan, queue.shift()!)!;
                if (seen.has(current.id)) continue;
                seen.add(current.id);
                if (meetsGoal(current, units)) return true;
                for (const { target } of edgesOf(plan, current)) {
                    if (target === READY || target === RESUME) return true;
                    if (nodeById(plan, target)) queue.push(target);
                }
            }
            return false;
        };
        // Appending a node after the attack makes the attack's default success fall through to it.
        for (const node of plan.nodes.filter(n => reachable.has(n.id) && meetsGoal(n, units) && n.next?.success === undefined)) {
            const target = resolveEdge(plan, node, 'success');
            if (target !== READY) {
                warnings.push(`node ${node.id}: success goes on to ${target}, only because it's next in the list; `
                    + `set next: { success: 'ready' }, or move ${target} with after`);
            }
        }
        for (const id of reachable) {
            if (!exits(id)) {
                warnings.push(`node ${id} is in a loop that never reaches ready or the goal; only the time limit ends it`);
            }
        }
    }
    return { problems, warnings };
}

/** A short hash of everything `check` looks at, to tell whether a saved check is still current. */
export function planHash(campaign: Campaign): string {
    return hashText(JSON.stringify([campaign.goal, campaign.leadBase, campaign.helpers, campaign.units, campaign.plan, campaign.meetingPoint ?? null]));
}

/** A short hash of some text (djb2), to tell whether something changed without keeping it. */
export function hashText(text: string): string {
    let hash = 5381;
    for (let i = 0; i < text.length; i++) {
        hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
    }
    return (hash >>> 0).toString(36);
}

/** Runs the checks and returns the result to save on the campaign. */
export function runCheck(campaign: Campaign, tick: number): CampaignCheck {
    return { tick, hash: planHash(campaign), ...checkPlan(campaign) };
}

/** True if the campaign's saved check passed and still matches its plan. */
export function isCheckCurrent(campaign: Campaign): boolean {
    return campaign.check !== undefined && campaign.check.problems.length === 0 && campaign.check.hash === planHash(campaign);
}
