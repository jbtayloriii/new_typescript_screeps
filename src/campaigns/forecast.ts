import { towerDamageAt } from "defense/safe_mode";
import { IntelMap } from "intel/types";
import { getRange } from "snapshot/queries";
import { WorldSnapshot } from "snapshot/world";
import { bodyCost } from "spawning/body";
import { roomLinearDistance } from "utils/room_names";
import { shortNumber } from "utils/string_utils";
import { focus, hitsLeft } from "./kinds/attack";
import { resolveEdge, successPath } from "./plan";
import { allocateSpawns, CampaignBase, fixedBody, nodeNeeds, previewSpawns, spawnBases, SpawnPreview, TICKS_PER_ROOM } from "./spawning";
import { meetingPointOf, needsScout, objectivesLeft } from "./target";
import { Campaign, NodeRun, PlanNode, UNIT_ROLES, UnitSpec } from "./types";
import { campaignCreeps } from "./units";

/** Spawning for a later node starts at most this many ticks before it's expected to start. */
export const MAX_SPAWN_AHEAD = 500;
/** `group`: ticks to gather once the last creep has reached the meeting point. */
export const GROUP_TICKS = 25;
/** `starve`: the dance (stepping out to heal) stretches the drain by this much. */
export const DANCE_FACTOR = 1.5;
/** `starve`: their storage and terminal holding this much can keep refilling the towers. */
export const STALL_STORED = 10_000;
/** A node's units with less than this to live when it starts are flagged. */
export const MIN_TTL_AT_START = 300;
/** Under the towers' focus, a creep that would die within this many ticks: clearly impossible. */
export const WORN_DOWN_TICKS = 5;

/** What a unit (or a node's units) can do, from its fixed bodies. Per tick for the powers. */
export interface Power {
    readonly creeps: number;
    readonly cost: number;
    readonly spawnTicks: number;
    readonly hits: number;
    /** The fewest hits of any one creep: towers focus one creep at a time. Infinity with none. */
    readonly weakest: number;
    readonly heal: number;
    /** Hits taken off structures: dismantling, attacking and shooting together. */
    readonly breaks: number;
    readonly work: number;
}

const NO_POWER: Power = { creeps: 0, cost: 0, spawnTicks: 0, hits: 0, weakest: Infinity, heal: 0, breaks: 0, work: 0 };

function addPower(a: Power, b: Power, times = 1): Power {
    return {
        creeps: a.creeps + b.creeps * times,
        cost: a.cost + b.cost * times,
        spawnTicks: a.spawnTicks + b.spawnTicks * times,
        hits: a.hits + b.hits * times,
        weakest: times > 0 && b.creeps > 0 ? Math.min(a.weakest, b.weakest) : a.weakest,
        heal: a.heal + b.heal * times,
        breaks: a.breaks + b.breaks * times,
        work: a.work + b.work * times,
    };
}

/** A unit's power at the deployment's body energy; undefined if a body can't be built. */
export function unitPower(spec: UnitSpec, energy: number): Power | undefined {
    let power = NO_POWER;
    for (const role of UNIT_ROLES) {
        const n = spec[role] ?? 0;
        if (n === 0) {
            continue;
        }
        const body = fixedBody(role, spec.tough, energy);
        if (!body) {
            return undefined;
        }
        const count = (part: BodyPartConstant) => body.filter(p => p === part).length;
        power = addPower(power, {
            creeps: 1,
            cost: bodyCost(body),
            spawnTicks: body.length * CREEP_SPAWN_TIME,
            hits: body.length * 100,
            weakest: body.length * 100,
            heal: count(HEAL) * HEAL_POWER,
            breaks: count(WORK) * DISMANTLE_POWER + count(ATTACK) * ATTACK_POWER + count(RANGED_ATTACK) * RANGED_ATTACK_POWER,
            work: count(WORK),
        }, n);
    }
    return power;
}

/** The node's units together (units whose bodies can't be built count for nothing). */
export function nodePower(c: Campaign, node: PlanNode, energy: number): Power {
    return node.units.reduce((sum, u) => {
        const spec = c.units[u];
        const power = spec ? unitPower(spec, energy) : undefined;
        return power ? addPower(sum, power) : sum;
    }, NO_POWER);
}

export interface EstimateInput {
    readonly tick: number;
    /** The deployment's body energy (the lead base's capacity). */
    readonly energy: number;
    readonly intel: IntelMap;
}

export interface Estimate {
    /** Infinity if it can't end by itself (nothing to break with). */
    readonly ticks: number;
    readonly notes: readonly string[];
}

function towersOf(c: Campaign, intel: IntelMap): readonly { x: number; y: number; energy: number }[] {
    return c.target?.towers ?? intel[c.targetRoom]?.defense?.towers ?? [];
}

/**
 * Roughly how long a node takes (docs/CAMPAIGNS.md, "Steps": `estimate`), from what's known now.
 * With `run`, the node is running: the ticks it has left. Spawning isn't counted here: the dry
 * run and spawning ahead place it. Capped by the node's timeout.
 * - `scout`: the trip from the lead base to the target if it needs scouting, else nothing;
 * - `group`: GROUP_TICKS once everyone is there (running and still spawning: until its slots are ready);
 * - `wait`: its conditions (ticks, untilTick, the target's safe mode);
 * - `attack`, `dismantle`: a room's walk in, then what's left to break (breach and objectives,
 *   from the target record) at the units' power;
 * - `starve`: the fullest tower's shots (TOWER_ENERGY_COST each, one a tick), stretched by DANCE_FACTOR.
 */
export function estimateNode(node: PlanNode, c: Campaign, input: EstimateInput, run?: NodeRun): Estimate {
    const elapsed = run ? input.tick - run.startedAt : 0;
    const estimate = estimateKind(node, c, input, elapsed, run);
    if (node.timeout === undefined) {
        return estimate;
    }
    return { ...estimate, ticks: Math.min(estimate.ticks, Math.max(0, node.timeout - elapsed)) };
}

function estimateKind(node: PlanNode, c: Campaign, input: EstimateInput, elapsed: number, run?: NodeRun): Estimate {
    const approach = Math.max(0, TICKS_PER_ROOM - elapsed);
    switch (node.kind) {
        case 'scout': {
            if (!needsScout(c, input.tick)) {
                return { ticks: 0, notes: ['target seen lately'] };
            }
            const trip = roomLinearDistance(c.leadBase, c.targetRoom) * TICKS_PER_ROOM;
            return { ticks: Math.max(0, trip - elapsed), notes: [] };
        }
        case 'group': {
            const spawning = run && !run.formed && run.spawns ? Math.max(0, run.spawns.readyAt - input.tick) : 0;
            return { ticks: spawning + (run?.formed ? 0 : GROUP_TICKS), notes: [] };
        }
        case 'wait': {
            const p = node.params ?? {};
            const waits = [0];
            if (typeof p.ticks === 'number') waits.push(p.ticks - elapsed);
            if (typeof p.untilTick === 'number') waits.push(p.untilTick - input.tick);
            const safeModeEnd = input.intel[c.targetRoom]?.controller?.safeModeEnd;
            if (p.untilSafeModeEnds === true && safeModeEnd !== undefined) waits.push(safeModeEnd - input.tick);
            return { ticks: Math.max(...waits), notes: [] };
        }
        case 'attack':
        case 'dismantle': {
            if (!c.target) {
                return { ticks: approach, notes: ['no target record yet: breaking time unknown'] };
            }
            const power = nodePower(c, node, input.energy).breaks;
            const hits = hitsLeft(c);
            if (hits > 0 && power === 0) {
                return { ticks: Infinity, notes: ['its units can\'t break anything'] };
            }
            return { ticks: approach + (hits > 0 ? Math.ceil(hits / power) : 0), notes: [] };
        }
        case 'starve': {
            const towers = towersOf(c, input.intel);
            const fullest = Math.max(0, ...towers.map(t => t.energy));
            const stored = input.intel[c.targetRoom]?.defense?.storedEnergy ?? 0;
            const notes = stored >= STALL_STORED ? [`storage ${shortNumber(stored)}: may stall`] : [];
            return { ticks: Math.ceil(fullest / TOWER_ENERGY_COST * DANCE_FACTOR), notes };
        }
    }
}

/** What forecasting needs: the world, intel and the bases (see `Headquarters.campaignBases`). */
export interface ForecastInput {
    readonly world: WorldSnapshot;
    readonly intel: IntelMap;
    readonly bases: readonly CampaignBase[];
}

export interface TimelineEntry {
    readonly node: string;
    /** Ticks after the deployment starts. `end` is Infinity if the node can't end by itself. */
    readonly start: number;
    readonly end: number;
    /** Units first used here, spawning ahead of it: their spawn window. */
    readonly spawns: readonly { readonly units: string; readonly from: number; readonly to: number }[];
    /** Least time to live of its units' creeps when it starts. */
    readonly oldest?: { readonly unit: string; readonly ttl: number };
    readonly notes: readonly string[];
}

/**
 * The dry run (docs/CAMPAIGNS.md, "Checking a campaign"): follow the `success` edges from the
 * start with each node's estimate. Units first used by a node spawn ahead of it, so they're ready
 * when it's expected to start (capped at MAX_SPAWN_AHEAD); the node waits for them if they're
 * late. Survivors count, with the life they have left. Each unit's spawning is planned on its own
 * (`allocateSpawns` from now), so units overlapping on the same spawns come out a little early.
 */
export function dryRun(c: Campaign, input: ForecastInput, energy: number): { entries: TimelineEntry[]; warnings: string[] } {
    const creeps = campaignCreeps(input.world.myCreeps, c.id);
    const meetRoom = meetingPointOf(c)?.roomName ?? c.targetRoom;
    const born = new Map<string, number[]>();
    const seen = new Set<string>();
    const entries: TimelineEntry[] = [];
    const warnings: string[] = [];
    let t = 0;
    for (const node of successPath(c.plan)) {
        const fresh = node.units.filter(u => !seen.has(u) && c.units[u]);
        fresh.forEach(u => seen.add(u));
        let ready = t;
        const spawns: TimelineEntry['spawns'][number][] = [];
        if (fresh.length > 0) {
            for (const cr of creeps.filter(cr => cr.memory.unit !== undefined && fresh.includes(cr.memory.unit))) {
                addBirth(born, cr.memory.unit!, -(CREEP_LIFE_TIME - (cr.ticksToLive ?? CREEP_LIFE_TIME)));
            }
            const needs = nodeNeeds(c, { ...node, units: fresh }, creeps, energy);
            if (needs.length > 0) {
                const { chosen } = spawnBases(c, input.bases, meetRoom, needs.map(n => bodyCost(n.body)), input.world, input.intel);
                const allocation = allocateSpawns(needs, chosen, 0);
                const from = Math.max(0, t - allocation.readyAt, t - MAX_SPAWN_AHEAD);
                for (const p of allocation.placed) {
                    addBirth(born, p.unit, from + p.startAt + p.body.length * CREEP_SPAWN_TIME);
                }
                spawns.push({ units: fresh.join('+'), from, to: from + allocation.readyAt });
                ready = Math.max(ready, from + allocation.readyAt);
            }
        }
        const start = ready;
        const estimate = estimateNode(node, c, { tick: input.world.tick, energy, intel: input.intel });
        const oldest = node.units
            .flatMap(u => (born.get(u) ?? []).map(b => ({ unit: u, ttl: Math.round(CREEP_LIFE_TIME - (start - b)) })))
            .sort((a, b) => a.ttl - b.ttl)[0];
        if (oldest && oldest.ttl < MIN_TTL_AT_START) {
            warnings.push(`${node.id}: ${oldest.unit}'s oldest creep has ~${Math.max(0, oldest.ttl)} ticks to live when it starts (~${start} ticks in)`);
        }
        const end = start + estimate.ticks;
        entries.push({ node: node.id, start, end, spawns, ...(oldest ? { oldest } : {}), notes: estimate.notes });
        if (!Number.isFinite(end)) {
            warnings.push(`${node.id}: ${estimate.notes.join('; ') || 'can\'t end by itself'}`);
            break;
        }
        t = end;
    }
    const last = entries[entries.length - 1];
    if (last && Number.isFinite(last.end) && last.end > 2 * CREEP_LIFE_TIME) {
        warnings.push(`the dry run takes ~${last.end} ticks, past the deployment limit (${2 * CREEP_LIFE_TIME})`);
    }
    return { entries, warnings };
}

function addBirth(born: Map<string, number[]>, unit: string, tick: number): void {
    born.set(unit, [...born.get(unit) ?? [], tick]);
}

/** "timeline: scout 0–150 · drain 150–830 (bait spawns 0–110) · attack 855–1.4k (main oldest ~1k to live)" */
export function formatTimeline(entries: readonly TimelineEntry[]): string {
    const at = (n: number) => Number.isFinite(n) ? shortNumber(Math.round(n)) : '?';
    return `timeline: ${entries.map(e => {
        const extra = [
            ...e.spawns.map(s => `${s.units} spawns ${at(s.from)}–${at(s.to)}`),
            ...(e.oldest ? [`${e.oldest.unit} oldest ~${at(Math.max(0, e.oldest.ttl))} to live`] : []),
            ...e.notes,
        ];
        return `${e.node} ${at(e.start)}–${at(e.end)}${extra.length > 0 ? ` (${extra.join(', ')})` : ''}`;
    }).join(' · ')}`;
}

/**
 * The checks against intel (docs/CAMPAIGNS.md, "Checking a campaign"), warnings unless clearly
 * impossible: survivors that count, the target's safe mode (on now, or charges ready), tower
 * damage where `attack` and `dismantle` units fight against their healing (as one pool: towers
 * focusing one creep is worse), a breach that takes half a creep's life or more, and towers a
 * `starve` may not drain because their storage keeps them full.
 */
/** Hits to break where the units first fight (see `focus`): the breach, else the first objective. */
function hitsAtFocus(c: Campaign): number {
    const barriers = c.target?.breach?.barriers ?? [];
    if (barriers.length > 0) {
        return barriers.reduce((sum, b) => sum + b.hits, 0);
    }
    return (c.target ? objectivesLeft(c.target)[0]?.hits : undefined) ?? 0;
}

/**
 * The towers against a fighting node's units where they first fight. Towers focus one creep, and
 * all the units' healing goes to it: the weakest dies in its hits over the damage left after
 * healing, then the next. A problem if a creep would die within WORN_DOWN_TICKS, or they'd all
 * die before breaking what's there; a warning if creeps die while they break it.
 */
export function towerCheck(node: PlanNode, power: Power, towers: number, damage: number, toBreak: number):
    { text: string; problem?: true; warning?: true } {
    const net = Math.round(damage - power.heal);
    const text = `${node.id}: ${towers} tower${towers === 1 ? '' : 's'} do ${Math.round(damage)}/tick where it fights; its units heal ${power.heal}`;
    if (net <= 0) {
        return { text: `${text}: they outheal them` };
    }
    const firstDeath = Math.ceil(power.weakest / net);
    const wipe = Math.ceil(power.hits / net);
    const work = power.breaks > 0 ? Math.ceil(toBreak / power.breaks) : 0;
    const breaking = work > 0 ? `breaking ${shortNumber(toBreak)} hits there takes ~${work}` : '';
    if (firstDeath <= WORN_DOWN_TICKS || (work > 0 && wipe < work)) {
        const all = work > 0 && wipe < work ? `, and all ${power.creeps} within ~${wipe} (${breaking})` : '';
        return { text: `${text}: focused, a creep (${shortNumber(power.weakest)} hits) dies within ${firstDeath} ticks${all}`, problem: true };
    }
    if (firstDeath < work) {
        return { text: `${text}: focused, a creep dies every ~${firstDeath} ticks, and ${breaking}: expect losses`, warning: true };
    }
    return { text: `${text}: worn down ${net}/tick; the first creep would last ~${firstDeath} ticks`, warning: true };
}

export function intelChecks(c: Campaign, input: ForecastInput, energy: number): SpawnPreview & { warnings: string[] } {
    const lines: string[] = [];
    const warnings: string[] = [];
    const problems: string[] = [];
    const tick = input.world.tick;

    const survivors = campaignCreeps(input.world.myCreeps, c.id);
    if (survivors.length > 0) {
        const byUnit = new Map<string, number>();
        survivors.forEach(cr => byUnit.set(cr.memory.unit ?? 'none', (byUnit.get(cr.memory.unit ?? 'none') ?? 0) + 1));
        lines.push(`${survivors.length} creep${survivors.length === 1 ? '' : 's'} left from before count towards the units: ${[...byUnit].map(([u, n]) => `${u} ${n}`).join(', ')}`);
    }

    const controller = input.intel[c.targetRoom]?.controller;
    if (controller?.safeModeEnd !== undefined && controller.safeModeEnd > tick) {
        warnings.push(`the target is in safe mode until t${controller.safeModeEnd}: attack and dismantle wait it out`);
    } else if ((controller?.safeModeAvailable ?? 0) > 0 && (controller?.safeModeCooldownEnd ?? 0) <= tick) {
        warnings.push(`they have ${controller!.safeModeAvailable} safe mode charge${controller!.safeModeAvailable === 1 ? '' : 's'} ready: they can turn it on when we arrive`);
    }

    if (!c.target) {
        warnings.push(`${c.targetRoom} hasn't been seen: its towers, walls and safe mode aren't checked yet. `
            + `They're checked once the scout sees it, and the deployment ends there if they rule the plan out`);
    }

    const armed = towersOf(c, input.intel).filter(t => t.energy >= TOWER_ENERGY_COST);
    const where = focus(c);
    const damage = armed.reduce((sum, t) => sum + towerDamageAt(getRange(where, { x: t.x, y: t.y, roomName: c.targetRoom })), 0);
    const toBreak = hitsAtFocus(c);
    const fighting = c.plan.nodes.filter(n => n.kind === 'attack' || n.kind === 'dismantle');
    for (const node of damage > 0 ? fighting : []) {
        const check = towerCheck(node, nodePower(c, node, energy), armed.length, damage, toBreak);
        (check.problem ? problems : check.warning ? warnings : lines).push(check.text);
    }

    const barriers = c.target?.breach?.barriers ?? [];
    const breaker = successPath(c.plan).find(n => n.kind === 'attack' || n.kind === 'dismantle');
    if (barriers.length > 0 && breaker) {
        const hits = barriers.reduce((sum, b) => sum + b.hits, 0);
        const power = nodePower(c, breaker, energy).breaks;
        const ticks = power > 0 ? Math.ceil(hits / power) : Infinity;
        const text = `breach: ${barriers.length} barrier${barriers.length === 1 ? '' : 's'} (${shortNumber(hits)} hits), `
            + (Number.isFinite(ticks) ? `~${ticks} ticks at ${breaker.id}'s ${power}/tick` : `nothing in ${breaker.id} to break them`);
        // The target summary already shows the breach; only a long one is worth a warning.
        if (ticks > CREEP_LIFE_TIME / 2) {
            warnings.push(`${text}: half a creep's life or more`);
        }
    }

    const stored = input.intel[c.targetRoom]?.defense?.storedEnergy ?? 0;
    for (const node of c.plan.nodes.filter(n => n.kind === 'starve')) {
        if (stored >= STALL_STORED) {
            const total = towersOf(c, input.intel).reduce((sum, t) => sum + t.energy, 0);
            warnings.push(`${node.id}: towers ${shortNumber(total)} energy, storage ${shortNumber(stored)}: it may stall (stalled → ${resolveEdge(c.plan, node, 'stalled')})`);
        }
    }
    return { lines, warnings, problems };
}

/**
 * Everything `check` adds with the world and the bases: the spawning preview (`previewSpawns`),
 * the intel checks and the dry-run timeline.
 */
export function forecastCampaign(c: Campaign, input: ForecastInput): { lines: string[]; warnings: string[]; problems: string[] } {
    const preview = previewSpawns(c, input);
    const lead = input.bases.find(b => b.roomName === c.leadBase);
    if (!lead) {
        return { lines: preview.lines, warnings: [], problems: preview.problems };
    }
    const intel = intelChecks(c, input, lead.energyCapacity);
    const timeline = dryRun(c, input, lead.energyCapacity);
    const lines = [...preview.lines, ...intel.lines];
    if (timeline.entries.length > 0) {
        lines.push(formatTimeline(timeline.entries));
    }
    return { lines, warnings: [...intel.warnings, ...timeline.warnings], problems: [...preview.problems, ...intel.problems] };
}
