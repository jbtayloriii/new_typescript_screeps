import { MyCreepSnapshot } from "snapshot/types";
import { COLORS, Panel, Row } from "visuals/types";
import {
    formatCheckSummary, formatDeployment, formatEdges, formatGoal, formatLastDeployment, formatNodeKind, formatStatus, formatTarget, formatUnit,
} from "./format";
import { spawnPoints } from "./plan";
import { Campaign } from "./types";
import { campaignCreeps, formatStrength, unitCreeps } from "./units";

/**
 * The campaign panel (docs/CAMPAIGNS.md, "Visuals"), drawn in the HUD stack of the room chosen
 * with `cmd.campaign.visuals`: what's known of the target, the plan (✓ nodes run this deployment,
 * ▶ the running one, ▸ the start), the units (with their creeps while deployed) and the check.
 * `creeps`: all of my creeps, to count the units'.
 */
export function campaignPanel(c: Campaign, tick: number, creeps: readonly MyCreepSnapshot[] = []): Panel {
    const rows: Row[] = [];
    rows.push({ text: `goal: ${formatGoal(c.goal)} · led by ${c.leadBase}` });
    rows.push(...formatTarget(c, tick).map(l => ({ text: `${l.warn ? '! ' : ''}${l.text}`, ...(l.warn ? { color: COLORS.warn } : {}) })));
    rows.push(...formatDeployment(c, tick).map(text => ({ text, color: COLORS.good })));
    const last = formatLastDeployment(c);
    if (last && !c.deployment) {
        rows.push({ text: last, color: COLORS.dim });
    }

    rows.push({ text: 'Plan', color: COLORS.dim });
    const spawns = spawnPoints(c.plan);
    const idWidth = Math.max(...c.plan.nodes.map(n => n.id.length), 4) + 2;
    const kindWidth = Math.max(...c.plan.nodes.map(n => formatNodeKind(n).length), 4) + 2;
    for (const node of c.plan.nodes) {
        const d = c.deployment;
        const marker = d?.running.id === node.id || d?.interrupted?.id === node.id ? '▶'
            : d?.path.some(p => p.node === node.id) ? '✓'
                : !d && node.id === c.plan.start ? '▸' : '○';
        const spawned = spawns.get(node.id);
        const spawnNote = spawned ? `  (spawns ${spawned.join(', ')})` : '';
        rows.push({ text: `${marker} ${node.id.padEnd(idWidth)}${formatNodeKind(node).padEnd(kindWidth)}${formatEdges(c, node)}${spawnNote}` });
    }

    rows.push({ text: 'Units', color: COLORS.dim });
    const mine = campaignCreeps(creeps, c.id);
    for (const [name, spec] of Object.entries(c.units)) {
        rows.push({ text: `  ${name.padEnd(8)}${c.deployment ? formatStrength(spec, unitCreeps(mine, name)) : formatUnit(spec)}` });
    }

    const check = c.check;
    const summary = formatCheckSummary(c);
    const color = !check ? COLORS.dim : summary.startsWith('ok') ? (check.warnings.length > 0 ? COLORS.warn : COLORS.good) : COLORS.bad;
    rows.push({ text: `check: ${summary}`, color });
    if (check && summary.startsWith(`${check.problems.length} problem`)) {
        rows.push(...check.problems.slice(0, 3).map(p => ({ text: `  ✗ ${p}`, color: COLORS.bad })));
    }

    const template = c.template ? ` ${c.template}` : '';
    return { title: `${c.id}${template} → ${c.targetRoom} · ${formatStatus(c)} · tick ${tick}`, rows };
}

/** Panels for the campaigns shown in a room this tick. */
export function campaignPanelsIn(campaigns: readonly Campaign[], roomName: RoomName, tick: number,
    creeps: readonly MyCreepSnapshot[] = []): Panel[] {
    return campaigns
        .filter(c => c.display && c.display.room === roomName && tick < c.display.until)
        .map(c => campaignPanel(c, tick, creeps));
}

/** Rooms with a campaign panel on this tick. */
export function roomsWithCampaignPanels(campaigns: readonly Campaign[], tick: number): Set<RoomName> {
    return new Set(campaigns.filter(c => c.display && tick < c.display.until).map(c => c.display!.room));
}
