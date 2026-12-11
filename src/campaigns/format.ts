import { edgesOf, isCheckCurrent, planHash, SAFE_MODE_WAIT, spawnPoints } from "./plan";
import { shortNumber } from "utils/string_utils";
import { BREACH_POWER } from "./breach";
import { meetingPointOf, needsScout, objectivesLeft } from "./target";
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
export function formatCampaign(c: Campaign, tick: number): string {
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

    lines.push(...formatTarget(c, tick).map(l => `  ${l.warn ? '! ' : ''}${l.text}`));
    lines.push(`  check: ${formatCheckSummary(c)}`);
    return lines.join('\n');
}

/**
 * What the campaign knows about its target and the way in: when it was seen (and so whether the
 * `scout` step will scout), objectives left, the breach, and the meeting point. Lines marked
 * `warn` need a look.
 */
export function formatTarget(c: Campaign, tick: number): { text: string; warn?: boolean }[] {
    const lines: { text: string; warn?: boolean }[] = [];
    const target = c.target;
    const scout = needsScout(c, tick);
    if (!target) {
        lines.push({ text: 'target: not seen yet; the scout step will scout it' });
    } else {
        const age = tick - target.seenAt;
        lines.push({ text: `target: seen ${age} ticks ago; the scout step ${scout ? 'will scout again' : 'will end at once'}` });
        const left = objectivesLeft(target);
        const byType = new Map<string, number>();
        for (const o of left) {
            byType.set(o.type, (byType.get(o.type) ?? 0) + 1);
        }
        const kinds = [...byType].map(([type, n]) => `${n} ${type}`).join(', ');
        lines.push({ text: `objectives: ${left.length} of ${target.objectives.length} left${kinds ? ` (${kinds})` : ''}` });
        const breach = target.breach;
        if (breach) {
            lines.push({ text: formatBreach(breach.barriers, breach.breakTicks) });
            if (breach.unreachable.length > 0) {
                lines.push({ text: `${plural(breach.unreachable.length, 'objective')} out of reach, even through walls`, warn: true });
            }
        }
    }
    lines.push(formatMeeting(c));
    return lines;
}

function formatBreach(barriers: readonly { readonly type: string; readonly hits: number }[], ticks: number): string {
    if (barriers.length === 0) {
        return 'breach: nothing in the way';
    }
    const ramparts = barriers.filter(b => b.type === STRUCTURE_RAMPART).length;
    const walls = barriers.filter(b => b.type === STRUCTURE_WALL).length;
    const other = barriers.length - ramparts - walls;
    const parts = [
        ramparts > 0 ? plural(ramparts, 'rampart') : '',
        walls > 0 ? plural(walls, 'wall') : '',
        other > 0 ? `${other} other` : '',
    ].filter(p => p);
    const hits = barriers.reduce((sum, b) => sum + b.hits, 0);
    return `breach: ${parts.join(', ')} · ${shortNumber(hits)} hits · ~${ticks} ticks at ${BREACH_POWER / DISMANTLE_POWER} WORK`;
}

function formatMeeting(c: Campaign): { text: string; warn?: boolean } {
    const meet = meetingPointOf(c);
    const approach = c.approach;
    const where = meet ? `${meet.roomName} ${meet.x},${meet.y}` : '';
    if (c.meetingPoint) {
        return { text: `meeting point: ${where} (set by hand)` };
    }
    if (!approach) {
        return { text: 'meeting point: planned next tick' };
    }
    if (approach.route.length === 0) {
        return { text: `meeting point: no route from ${approach.from} that avoids other players' rooms`, warn: true };
    }
    const entrance = approach.entrance ? `, in from the ${approach.entrance}` : '';
    return meet
        ? { text: `meeting point: ${where} (route ${approach.route.join(' → ')}${entrance})` }
        : { text: `meeting point: none on the route ${approach.route.join(' → ')}`, warn: true };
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
export function formatCheck(c: Campaign, targetLine: string, tick: number): string {
    const check = c.check!;
    const lines = [`${c.id} ${c.targetRoom} led by ${c.leadBase}: destroy ${formatGoal(c.goal)}`, `  ${targetLine}`];
    lines.push(...formatTarget(c, tick).map(l => `  ${l.warn ? '! ' : ''}${l.text}`));
    const summary = check.problems.length === 0 ? 'ok' : plural(check.problems.length, 'problem');
    lines.push(`  plan: ${summary}${check.warnings.length > 0 ? `, ${plural(check.warnings.length, 'warning')}` : ''}`);
    lines.push(...check.problems.map(p => `  ✗ ${p}`));
    lines.push(...check.warnings.map(w => `  ! ${w}`));
    lines.push(check.problems.length === 0
        ? `  → ready. Deploying comes later (docs/CAMPAIGNS.md, "Suggested order" step 3).`
        : `  → fix the problems, then cmd.campaign.check('${c.id}') again.`);
    return lines.join('\n');
}
