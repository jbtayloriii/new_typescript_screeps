import { edgesOf, isCheckCurrent, planHash, SAFE_MODE_WAIT, spawnPoints } from "./plan";
import { Campaign, CampaignGoal, PlanNode, READY, UnitRole, UnitSpec } from "./types";

/** Console text for campaigns (`cmd.campaign.show`, `list`, `check`). */

export function formatGoal(goal: CampaignGoal): string {
    switch (goal.kind) {
        case 'spawnsTowers':
            return 'spawns + towers';
        case 'allOwned':
            return goal.ramparts ? 'all owned structures, ramparts too' : 'all owned structures';
        case 'structures':
            return goal.types.join(', ');
    }
}

const DISPLAY_ORDER: readonly UnitRole[] = ['dismantler', 'melee', 'ranged', 'healer'];

/** "3 dismantler, 1 melee (tough)" */
export function formatUnit(unit: UnitSpec): string {
    const parts = DISPLAY_ORDER.filter(role => (unit[role] ?? 0) > 0).map(role => `${unit[role]} ${role}`);
    return `${parts.join(', ') || 'no creeps'}${unit.tough ? ' (tough)' : ''}`;
}

/** The status, with a note when a ready campaign's check no longer matches it (edited by hand). */
export function formatStatus(c: Campaign): string {
    return c.status === 'ready' && !isCheckCurrent(c) ? 'ready, check out of date' : c.status;
}

/** One line per campaign for `cmd.campaign.list`. */
export function formatCampaignLine(c: Campaign): string {
    const template = c.template ? ` ${c.template}` : '';
    return `${c.id} ${c.targetRoom} [${formatStatus(c)}]${template}, led by ${c.leadBase} · goal: ${formatGoal(c.goal)} · ${c.plan.nodes.length} nodes`;
}

/** The default target of an outcome, so `show` can leave out edges that weren't changed. */
function isDefault(outcome: string, target: string): boolean {
    return outcome === 'safeMode' ? target === SAFE_MODE_WAIT : outcome !== 'success' && target === READY;
}

/** "success → drain · stalled, ignored → group": the success edge and every edge that isn't a default. */
export function formatEdges(c: Campaign, node: PlanNode): string {
    const groups = new Map<string, string[]>();
    for (const { outcome, target } of edgesOf(c.plan, node)) {
        if (outcome === 'success' || !isDefault(outcome, target)) {
            groups.set(target, [...(groups.get(target) ?? []), outcome]);
        }
    }
    return [...groups].map(([target, outcomes]) => `${outcomes.join(', ')} → ${target}`).join(' · ');
}

/** "starve bait (emptyBelow 50, timeout 800)" */
export function formatNodeKind(node: PlanNode): string {
    const extras = [
        ...Object.entries(node.params ?? {}).map(([k, v]) => `${k} ${v}`),
        ...(node.timeout !== undefined ? [`timeout ${node.timeout}`] : []),
    ];
    const units = node.units.length > 0 ? ` ${node.units.join('+')}` : '';
    return `${node.kind}${units}${extras.length > 0 ? ` (${extras.join(', ')})` : ''}`;
}

/** `cmd.campaign.show`: everything about a campaign, with the plan's default edges filled in. */
export function formatCampaign(c: Campaign): string {
    const helpers = c.helpers === 'auto' ? 'helpers auto' : c.helpers.length > 0 ? `helpers ${c.helpers.join(', ')}` : 'no helpers';
    const template = c.template ? ` ${c.template},` : '';
    const lines = [`${c.id} ${c.targetRoom} [${formatStatus(c)}]${template} led by ${c.leadBase}, ${helpers} · goal: ${formatGoal(c.goal)}`];

    const units = Object.entries(c.units);
    lines.push(`  units: ${units.length > 0 ? units.map(([name, spec]) => `${name} ${formatUnit(spec)}`).join(' · ') : 'none'}`);
    lines.push(`  start: ${c.plan.start}`);

    const spawns = spawnPoints(c.plan);
    const idWidth = Math.max(...c.plan.nodes.map(n => n.id.length), 4) + 2;
    const kindWidth = Math.max(...c.plan.nodes.map(n => formatNodeKind(n).length), 4) + 2;
    const edgeWidth = Math.max(...c.plan.nodes.map(n => formatEdges(c, n).length), 4) + 2;
    for (const node of c.plan.nodes) {
        const spawned = spawns.get(node.id);
        const spawnNote = spawned ? `spawns ${spawned.join(', ')}` : '';
        lines.push(`  ${node.id.padEnd(idWidth)}${formatNodeKind(node).padEnd(kindWidth)}${formatEdges(c, node).padEnd(edgeWidth)}${spawnNote}`.trimEnd());
    }
    lines.push(`  every node, unless listed: other outcomes → ready · safeMode → ${SAFE_MODE_WAIT}`);

    const meet = c.meetingPoint;
    lines.push(`  meeting point: ${meet ? `${meet.roomName} ${meet.x},${meet.y}` : 'chosen when scouting'}`);
    lines.push(`  check: ${formatCheckSummary(c)}`);
    return lines.join('\n');
}

/** "not run", "ok at t81200 (1 warning)", "2 problems at t81200", or "out of date (changed since t81200)" after a hand edit to Memory. */
export function formatCheckSummary(c: Campaign): string {
    const check = c.check;
    if (!check) {
        return 'not run';
    }
    if (check.hash !== planHash(c)) {
        return `out of date (changed since t${check.tick})`;
    }
    const warnings = check.warnings.length > 0 ? ` (${plural(check.warnings.length, 'warning')})` : '';
    return check.problems.length === 0 ? `ok at t${check.tick}${warnings}` : `${plural(check.problems.length, 'problem')} at t${check.tick}${warnings}`;
}

export function plural(n: number, word: string): string {
    return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** `cmd.campaign.check`: the result, with the target's intel line (see `formatAttackIntel`). */
export function formatCheck(c: Campaign, targetLine: string): string {
    const check = c.check!;
    const lines = [`${c.id} ${c.targetRoom} led by ${c.leadBase}: destroy ${formatGoal(c.goal)}`, `  ${targetLine}`];
    const summary = check.problems.length === 0 ? 'ok' : plural(check.problems.length, 'problem');
    lines.push(`  plan: ${summary}${check.warnings.length > 0 ? `, ${plural(check.warnings.length, 'warning')}` : ''}`);
    lines.push(...check.problems.map(p => `  ✗ ${p}`));
    lines.push(...check.warnings.map(w => `  ! ${w}`));
    lines.push(check.problems.length === 0
        ? `  → ready. Deploying comes later (docs/CAMPAIGNS.md, "Suggested order" step 3).`
        : `  → fix the problems, then cmd.campaign.check('${c.id}') again.`);
    return lines.join('\n');
}
