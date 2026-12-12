import { formatAttackIntel, formatDirective } from "directives/commands";
import { DirectiveStore } from "directives/store";
import { isEnded } from "directives/types";
import { recordEvent } from "journal/journal";
import { MAX_SQUAD_SIZE, squadComposition } from "military/squads";
import { isValidRoomName, roomLinearDistance } from "utils/room_names";
import { VISUALS_DURATION } from "visuals/settings";
import { WorldSnapshot } from "snapshot/world";
import { formatCampaign, formatCampaignLine, formatCheck, formatNodeKind, formatUnit } from "./format";
import { runCheck } from "./plan";
import { isStepKind, outcomesOf, STEP_KIND_NAMES, STEP_KINDS } from "./steps";
import { CampaignStore } from "./store";
import { needsScout } from "./target";
import { campaignEvent, endDeployment, endEvent, startDeployment } from "./run";
import { fromTemplate, isTemplateName, TEMPLATE_NAMES } from "./templates";
import { forecastCampaign } from "./forecast";
import { CampaignBase } from "./spawning";
import { Campaign, CampaignCheck, CampaignGoal, PlanNode, READY, RESUME, StepParams, UNIT_ROLES, UnitSpec } from "./types";

/** Most creeps in one unit. */
export const MAX_UNIT_CREEPS = 10;

/** A goal as typed in the console: a kind, a goal object, or a list of structure types. */
export type GoalInput = 'spawnsTowers' | 'allOwned' | CampaignGoal | readonly StructureConstant[];

export interface NodeOptions {
    readonly units?: readonly string[];
    readonly params?: StepParams;
    readonly next?: { readonly [outcome: string]: string };
    readonly timeout?: number;
    /** Put the node right after this one in the list (the list order decides default `success` edges). */
    readonly after?: string;
}

export interface CampaignCommands {
    help(): string;
    "new"(room: RoomName, opts?: { goal?: GoalInput; template?: string; base?: RoomName }): string;
    show(id: string): string;
    list(includeEnded?: boolean): string;
    unit(id: string, name: string, spec: UnitSpec): string;
    removeUnit(id: string, name: string): string;
    node(id: string, nodeId: string, kind: string, opts?: NodeOptions): string;
    removeNode(id: string, nodeId: string): string;
    edge(id: string, nodeId: string, outcome: string, target: string | null): string;
    startAt(id: string, nodeId: string): string;
    bases(id: string, bases: 'auto' | readonly RoomName[]): string;
    meet(id: string, room: RoomName, x: number, y: number): string;
    check(id: string): string;
    scout(id: string, opts?: { force?: boolean }): string;
    start(id: string): string;
    pause(id: string): string;
    resume(id: string): string;
    abort(id: string): string;
    cancel(id: string): string;
    /** `cmd.attack`: an assault campaign, checked and started in one go. */
    attack(room: RoomName, opts?: { base?: RoomName; size?: number }): string;
    visuals(id: string, room?: RoomName | 'off'): string;
}

/** What the spawning checks need: this tick's world, and the bases that could spawn (`Headquarters.campaignBases`). */
export interface CampaignWorld {
    readonly world: WorldSnapshot;
    readonly bases: readonly CampaignBase[];
}

export const CAMPAIGN_HELP = `Campaigns (docs/CAMPAIGNS.md). Plan, check, then deploy:
  cmd.campaign.new(room, { goal?, template?, base? })   a draft from a template: ${TEMPLATE_NAMES.join(', ')} (default assault)
        goal: 'spawnsTowers' (default), 'allOwned', { kind: 'allOwned', ramparts: true }, or ['tower', 'spawn']
        base: the lead base (default: the closest)
  cmd.campaign.show(id) / list(includeEnded?)
  cmd.campaign.unit(id, name, { melee?, ranged?, healer?, dismantler?, tough? })   add or change a unit
  cmd.campaign.removeUnit(id, name)
  cmd.campaign.node(id, nodeId, kind, { units?, params?, next?, timeout?, after? })   add a node, or replace the one with that id
        kinds: ${STEP_KIND_NAMES.join(', ')} · next: { outcome: nodeId | 'ready' | 'resume' }
        after: put it after that node. Unless next says otherwise, success goes to the next node in the list
  cmd.campaign.removeNode(id, nodeId)
  cmd.campaign.edge(id, nodeId, outcome, target)        set one edge (null: back to the default)
  cmd.campaign.startAt(id, nodeId)                      the node a deployment starts at
  cmd.campaign.bases(id, ['W1N1', ...] | 'auto')        helper bases
  cmd.campaign.meet(id, room, x, y)                     the meeting point (default: the last safe room on the route)
  cmd.campaign.check(id)                                check the plan, spawning and intel, with a dry-run timeline;
                                                        ready if it passes
  cmd.campaign.scout(id, { force? })                    scout the target now, from the lead base (if not seen lately)
  cmd.campaign.start(id)                                check, then deploy (again): runs the plan from its start node
  cmd.campaign.pause(id) / resume(id)                   hold everything at the meeting point, then carry on
  cmd.campaign.abort(id)                                end this deployment: back to ready (survivors wait at home)
  cmd.campaign.cancel(id)                               give up on the campaign
  cmd.attack(room, { base?, size? })                    shortcut: an assault campaign, checked and started
  cmd.campaign.visuals(id, room? | 'off')               the campaign panel in a room (default: the lead base), and its
                                                        markers in the target and meeting rooms`;

const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const RESERVED = new Set([READY, RESUME]);

function parseGoal(input: GoalInput | undefined): CampaignGoal | string {
    if (input === undefined || input === 'spawnsTowers') return { kind: 'spawnsTowers' };
    if (input === 'allOwned') return { kind: 'allOwned' };
    if (Array.isArray(input)) {
        return input.length > 0 && input.every(t => typeof t === 'string')
            ? { kind: 'structures', types: [...input] }
            : 'A goal list needs structure types, e.g. [\'tower\', \'spawn\']';
    }
    const goal = input as CampaignGoal;
    if (goal && (goal.kind === 'spawnsTowers' || goal.kind === 'allOwned' || (goal.kind === 'structures' && goal.types?.length > 0))) {
        return goal;
    }
    return `Unknown goal: ${JSON.stringify(input)}. Use 'spawnsTowers', 'allOwned', { kind: 'allOwned', ramparts: true } or a list of structure types.`;
}

function parseUnit(spec: UnitSpec): UnitSpec | string {
    const unknown = Object.keys(spec ?? {}).filter(k => k !== 'tough' && !(UNIT_ROLES as readonly string[]).includes(k));
    if (unknown.length > 0) {
        return `Unknown roles: ${unknown.join(', ')}. Roles: ${UNIT_ROLES.join(', ')} (and tough: true).`;
    }
    let total = 0;
    for (const role of UNIT_ROLES) {
        const n = spec[role];
        if (n !== undefined && (!Number.isInteger(n) || n < 0)) {
            return `${role} must be a whole number: ${n}`;
        }
        total += n ?? 0;
    }
    if (total < 1 || total > MAX_UNIT_CREEPS) {
        return `A unit has 1 to ${MAX_UNIT_CREEPS} creeps (this has ${total}).`;
    }
    const unit: Record<string, number | boolean> = {};
    for (const role of UNIT_ROLES) if (spec[role]) unit[role] = spec[role]!;
    if (spec.tough) unit.tough = true;
    return unit as UnitSpec;
}

function parseNode(nodeId: string, kind: string, opts: NodeOptions): PlanNode | string {
    if (!NAME.test(nodeId) || RESERVED.has(nodeId)) {
        return `Node ids are letters, digits and _, starting with a letter, and not ready or resume: ${nodeId}`;
    }
    if (!isStepKind(kind)) {
        return `Unknown kind ${kind}. Kinds: ${STEP_KIND_NAMES.join(', ')}.`;
    }
    const units = opts.units ?? [];
    if (!Array.isArray(units) || !units.every(u => typeof u === 'string')) {
        return 'units is a list of unit names, e.g. [\'main\']';
    }
    for (const [key, value] of Object.entries(opts.params ?? {})) {
        if (typeof value !== 'number' && typeof value !== 'boolean') {
            return `Parameter ${key} must be a number or true/false.`;
        }
    }
    for (const [outcome, target] of Object.entries(opts.next ?? {})) {
        if (typeof target !== 'string') {
            return `next.${outcome} must be a node id, 'ready' or 'resume'.`;
        }
    }
    if (opts.timeout !== undefined && typeof opts.timeout !== 'number') {
        return 'timeout is a number of ticks.';
    }
    return {
        id: nodeId, kind, units: [...units],
        ...(opts.params && Object.keys(opts.params).length > 0 ? { params: { ...opts.params } } : {}),
        ...(opts.next && Object.keys(opts.next).length > 0 ? { next: { ...opts.next } } : {}),
        ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
    };
}

/**
 * `cmd.campaign`: makes and edits campaigns (docs/CAMPAIGNS.md, "Console"). Every edit makes the
 * campaign a draft again, until `check` passes. Plan problems are left to `check`, so nodes and
 * units can be added in any order; only typos in a single argument are refused straight away.
 */
export function createCampaignCommands(getMemory: () => Memory, getTick: () => number, getWorld?: () => CampaignWorld): CampaignCommands {
    const store = () => new CampaignStore(getMemory());

    /**
     * The plan's checks, and with a world, the forecast: spawning, the checks against intel and the
     * dry run (`forecastCampaign`). With the lines to show for them.
     */
    function fullCheck(c: Campaign, tick: number): { check: CampaignCheck; spawnLines: string[] } {
        const check = runCheck(c, tick);
        if (!getWorld) {
            return { check, spawnLines: [] };
        }
        const { world, bases } = getWorld();
        const forecast = forecastCampaign(c, { world, intel: getMemory().intel, bases });
        return {
            check: { ...check, problems: [...check.problems, ...forecast.problems], warnings: [...check.warnings, ...forecast.warnings] },
            spawnLines: forecast.lines,
        };
    }

    /** Applies an edit to a campaign that can still be edited, and makes it a draft. */
    function edit(id: string, change: (c: Campaign) => Partial<Campaign> | string, describe: string | ((c: Campaign) => string)): string {
        const c = store().get(id);
        if (!c) {
            return `No campaign ${id}`;
        }
        if (c.status === 'active') {
            return `${id} is deployed: abort it before editing.`;
        }
        if (c.status === 'done' || c.status === 'cancelled') {
            return `${id} is ${c.status}.`;
        }
        const patch = change(c);
        if (typeof patch === 'string') {
            return patch;
        }
        const updated = store().update(id, { ...patch, status: 'draft', check: undefined })!;
        const what = typeof describe === 'string' ? describe : describe(updated);
        return `${id}: ${what}. Draft until cmd.campaign.check('${id}') passes.`;
    }

    /** A new draft from a template, or why not. */
    function create(room: RoomName, opts: { goal?: GoalInput; template?: string; base?: RoomName }): { c: Campaign; profile: string } | string {
        if (!isValidRoomName(room)) {
            return `Invalid room name: ${room}`;
        }
        const memory = getMemory();
        const bases = Object.keys(memory.bases_v3);
        if (opts.base !== undefined && !memory.bases_v3[opts.base]) {
            return `Not a base: ${opts.base}`;
        }
        const leadBase = opts.base ?? [...bases].sort((a, b) =>
            roomLinearDistance(a, room) - roomLinearDistance(b, room) || a.localeCompare(b))[0];
        if (!leadBase) {
            return 'No bases to run a campaign from.';
        }
        const template = opts.template ?? 'assault';
        if (!isTemplateName(template)) {
            return `Unknown template ${template}. Templates: ${TEMPLATE_NAMES.join(', ')}.`;
        }
        const goal = parseGoal(opts.goal);
        if (typeof goal === 'string') {
            return goal;
        }
        const { plan, units, profile } = fromTemplate(template, memory.intel[room], getTick());
        const c = store().add({ targetRoom: room, template, goal, leadBase, helpers: 'auto', units, plan }, getTick());
        return { c, profile };
    }

    const commands: CampaignCommands = {
        help: () => `${CAMPAIGN_HELP}\nStep kinds:\n${describeStepKinds().split('\n').map(l => `  ${l}`).join('\n')}`,

        new(room, opts = {}) {
            const created = create(room, opts);
            return typeof created === 'string' ? created
                : `Created ${created.c.id} (target looks ${created.profile}; units sized to that):\n${formatCampaign(created.c, getTick())}`;
        },

        show(id) {
            const c = store().get(id);
            return c ? formatCampaign(c, getTick()) : `No campaign ${id}`;
        },

        list(includeEnded = false) {
            const shown = store().all().filter(c => includeEnded || (c.status !== 'done' && c.status !== 'cancelled'));
            return shown.length === 0 ? 'No campaigns.' : shown.map(formatCampaignLine).join('\n');
        },

        unit(id, name, spec) {
            if (!NAME.test(name)) {
                return `Unit names are letters, digits and _, starting with a letter: ${name}`;
            }
            const unit = parseUnit(spec);
            if (typeof unit === 'string') {
                return unit;
            }
            return edit(id, c => ({ units: { ...c.units, [name]: unit } }), `unit ${name} is ${formatUnit(unit)}`);
        },

        removeUnit(id, name) {
            return edit(id, c => {
                if (!c.units[name]) return `${id} has no unit ${name}`;
                const units = { ...c.units };
                delete units[name];
                return { units };
            }, `removed unit ${name}`);
        },

        node(id, nodeId, kind, opts = {}) {
            const node = parseNode(nodeId, kind, opts);
            if (typeof node === 'string') {
                return node;
            }
            let replaced = false;
            return edit(id, c => {
                replaced = c.plan.nodes.some(n => n.id === nodeId);
                if (opts.after !== undefined && (opts.after === nodeId || !c.plan.nodes.some(n => n.id === opts.after))) {
                    return `${id} has no other node ${opts.after} to put ${nodeId} after`;
                }
                let nodes: PlanNode[];
                if (opts.after !== undefined) {
                    nodes = c.plan.nodes.filter(n => n.id !== nodeId);
                    nodes.splice(nodes.findIndex(n => n.id === opts.after) + 1, 0, node);
                } else {
                    nodes = replaced ? c.plan.nodes.map(n => n.id === nodeId ? node : n) : [...c.plan.nodes, node];
                }
                return { plan: { start: c.plan.nodes.length === 0 ? nodeId : c.plan.start, nodes } };
            }, c => {
                const i = c.plan.nodes.findIndex(n => n.id === nodeId);
                const position = i === c.plan.nodes.length - 1 ? 'last' : `before ${c.plan.nodes[i + 1].id}`;
                return `${replaced ? 'replaced' : 'added'} node ${nodeId}: ${formatNodeKind(node)}, ${position} in the list`;
            });
        },

        removeNode(id, nodeId) {
            return edit(id, c => {
                if (!c.plan.nodes.some(n => n.id === nodeId)) return `${id} has no node ${nodeId}`;
                const nodes = c.plan.nodes.filter(n => n.id !== nodeId);
                return { plan: { start: c.plan.start === nodeId ? nodes[0]?.id ?? '' : c.plan.start, nodes } };
            }, c => `removed node ${nodeId}${c.plan.start ? `; start is ${c.plan.start}` : ''}`);
        },

        edge(id, nodeId, outcome, target) {
            return edit(id, c => {
                const node = c.plan.nodes.find(n => n.id === nodeId);
                if (!node) return `${id} has no node ${nodeId}`;
                if (isStepKind(node.kind) && !outcomesOf(node.kind).includes(outcome)) {
                    return `${node.kind} has no outcome '${outcome}'. Outcomes: ${outcomesOf(node.kind).join(', ')}.`;
                }
                if (target !== null && typeof target !== 'string') {
                    return 'The target is a node id, \'ready\', \'resume\' or null.';
                }
                const next = { ...node.next };
                if (target === null) delete next[outcome]; else next[outcome] = target;
                const updated: PlanNode = { ...node, next };
                if (Object.keys(next).length === 0) delete (updated as { next?: unknown }).next;
                return { plan: { ...c.plan, nodes: c.plan.nodes.map(n => n === node ? updated : n) } };
            }, target === null ? `${nodeId} ${outcome} is back to its default` : `${nodeId} ${outcome} → ${target}`);
        },

        startAt(id, nodeId) {
            return edit(id, c => c.plan.nodes.some(n => n.id === nodeId)
                ? { plan: { ...c.plan, start: nodeId } }
                : `${id} has no node ${nodeId}`, `starts at ${nodeId}`);
        },

        bases(id, bases) {
            const memory = getMemory();
            if (bases !== 'auto') {
                if (!Array.isArray(bases)) return 'Give a list of base rooms, or \'auto\'.';
                const unknown = bases.filter(b => !memory.bases_v3[b]);
                if (unknown.length > 0) return `Not bases: ${unknown.join(', ')}`;
            }
            return edit(id, c => ({ helpers: bases === 'auto' ? 'auto' : bases.filter(b => b !== c.leadBase) }),
                c => `helpers ${c.helpers === 'auto' ? 'auto' : c.helpers.join(', ') || 'none'}`);
        },

        meet(id, room, x, y) {
            if (!isValidRoomName(room)) {
                return `Invalid room name: ${room}`;
            }
            if (![x, y].every(v => Number.isInteger(v) && v >= 1 && v <= 48)) {
                return `The meeting point must be within 1-48: (${x}, ${y})`;
            }
            return edit(id, () => ({ meetingPoint: { x, y, roomName: room } }), `meeting point ${room} ${x},${y}`);
        },

        check(id) {
            const c = store().get(id);
            if (!c) {
                return `No campaign ${id}`;
            }
            if (c.status === 'done' || c.status === 'cancelled') {
                return `${id} is ${c.status}.`;
            }
            const { check, spawnLines } = fullCheck(c, getTick());
            const status = c.status === 'active' ? 'active' : check.problems.length === 0 ? 'ready' : 'draft';
            const updated = store().update(id, { check, status })!;
            const memory = getMemory();
            return formatCheck(updated, formatAttackIntel(memory.intel[c.targetRoom], getTick()), getTick(), spawnLines);
        },

        scout(id, opts = {}) {
            const c = store().get(id);
            if (!c) {
                return `No campaign ${id}`;
            }
            if (c.status === 'done' || c.status === 'cancelled') {
                return `${id} is ${c.status}.`;
            }
            if (!needsScout(c, getTick()) && !opts.force) {
                return `${id}: ${c.targetRoom} was seen ${getTick() - c.target!.seenAt} ticks ago, so its scout step would end at once.`
                    + ` cmd.campaign.scout('${id}', { force: true }) to scout anyway.`;
            }
            const directives = new DirectiveStore(getMemory());
            const existing = directives.all().find(d => d.type === 'scout' && d.targetRoom === c.targetRoom && !isEnded(d));
            if (existing) {
                return `${id}: already scouting: ${formatDirective(existing)}`;
            }
            const created = directives.add({ type: 'scout', targetRoom: c.targetRoom, source: 'manual', baseRoomName: c.leadBase }, getTick());
            return `${id}: scouting ${c.targetRoom} from ${c.leadBase}: ${formatDirective(created)}. The target record fills in once it can see the room.`;
        },

        cancel(id) {
            const c = store().get(id);
            if (!c) {
                return `No campaign ${id}`;
            }
            if (c.status === 'done' || c.status === 'cancelled') {
                return `${id} is already ${c.status}.`;
            }
            if (c.deployment) {
                const reason = 'cancelled from the console';
                recordEvent(getMemory(), endEvent(c, 'cancelled', reason, getTick()));
                store().update(id, { ...endDeployment(c, 'cancelled', reason, getTick()), display: undefined });
            } else {
                store().update(id, { status: 'cancelled', endedAt: getTick(), display: undefined });
            }
            return `Cancelled ${id}.`;
        },

        start(id) {
            const c = store().get(id);
            if (!c) {
                return `No campaign ${id}`;
            }
            if (c.status === 'active') {
                return `${id} is already deployed (deployment ${c.deployment?.number}, running ${c.deployment?.running.id}).`;
            }
            if (c.status === 'done' || c.status === 'cancelled') {
                return `${id} is ${c.status}.`;
            }
            const memory = getMemory();
            if (!memory.bases_v3[c.leadBase]) {
                return `${id}: its lead base ${c.leadBase} isn't a base any more.`;
            }
            const tick = getTick();
            const { check, spawnLines } = fullCheck(c, tick);
            if (check.problems.length > 0) {
                const updated = store().update(id, { check, status: 'draft' })!;
                return formatCheck(updated, formatAttackIntel(memory.intel[c.targetRoom], tick), tick, spawnLines);
            }
            // Creeps left from the last deployment count towards the units.
            const survivors = Object.entries(memory.creeps ?? {}).filter(([, m]) => m.campaign === id).map(([name]) => name);
            const updated = store().update(id, { check, ...startDeployment(c, tick, survivors) })!;
            const left = survivors.length > 0 ? `, with ${survivors.length} creeps left from before` : '';
            recordEvent(memory, campaignEvent(updated, tick, 'campaignStart', `deployment ${updated.deployments} from ${c.plan.start}${left}`));
            const scout = needsScout(c, tick) ? 'it will scout the target first' : 'the target was seen lately, so it won\'t scout';
            const warnings = check.warnings.length > 0 ? `\n${check.warnings.map(w => `  ! ${w}`).join('\n')}` : '';
            return `${id}: deployment ${updated.deployments} started at ${c.plan.start}${left}; ${scout}.${warnings}`;
        },

        pause(id) {
            const c = store().get(id);
            const d = c?.deployment;
            if (!c || !d) {
                return c ? `${id} isn't deployed.` : `No campaign ${id}`;
            }
            if (d.pausedAt !== undefined) {
                return `${id} is already paused (since t${d.pausedAt}).`;
            }
            store().update(id, { deployment: { ...d, pausedAt: getTick() } });
            return `${id} paused: its creeps wait at the meeting point, and nothing spawns. cmd.campaign.resume('${id}') to carry on.`;
        },

        resume(id) {
            const c = store().get(id);
            const d = c?.deployment;
            if (!c || !d) {
                return c ? `${id} isn't deployed.` : `No campaign ${id}`;
            }
            if (d.pausedAt === undefined) {
                return `${id} isn't paused.`;
            }
            // The pause doesn't count towards the time limits.
            const paused = getTick() - d.pausedAt;
            const later = <T extends { startedAt: number }>(r: T): T => ({ ...r, startedAt: r.startedAt + paused });
            store().update(id, {
                deployment: {
                    ...d,
                    pausedAt: undefined,
                    startedAt: d.startedAt + paused,
                    running: later(d.running),
                    ...(d.interrupted ? { interrupted: later(d.interrupted) } : {}),
                },
            });
            return `${id} resumed after ${paused} ticks.`;
        },

        abort(id) {
            const c = store().get(id);
            if (!c || !c.deployment) {
                return c ? `${id} isn't deployed.` : `No campaign ${id}`;
            }
            const reason = 'aborted from the console';
            recordEvent(getMemory(), endEvent(c, 'aborted', reason, getTick()));
            store().update(id, endDeployment(c, 'aborted', reason, getTick()));
            return `${id}: deployment ${c.deployment.number} aborted; back to ready. Its creeps wait at ${c.leadBase} (cmd.campaign.start('${id}') to go again).`;
        },

        attack(room, opts = {}) {
            if (opts.size !== undefined && (!Number.isInteger(opts.size) || opts.size < 1 || opts.size > MAX_SQUAD_SIZE)) {
                return `Size must be a whole number from 1 to ${MAX_SQUAD_SIZE}: ${opts.size}`;
            }
            const live = store().all().find(c => c.targetRoom === room && (c.status === 'active' || c.status === 'ready' || c.status === 'draft'));
            if (live) {
                return `Campaign ${live.id} already targets ${room} [${live.status}]: cmd.campaign.show('${live.id}').`;
            }
            const created = create(room, { base: opts.base, template: 'assault' });
            if (typeof created === 'string') {
                return created;
            }
            const { c } = created;
            if (opts.size !== undefined) {
                const roles = squadComposition('attack', opts.size);
                const main: Record<string, number> = {};
                for (const role of roles) {
                    main[role] = (main[role] ?? 0) + 1;
                }
                store().update(c.id, { units: { ...c.units, main } });
            }
            return `Attack on ${room}: campaign ${c.id} (assault, led by ${c.leadBase}).\n${commands.start(c.id)}`;
        },

        visuals(id, room) {
            const c = store().get(id);
            if (!c) {
                return `No campaign ${id}`;
            }
            const on = c.display !== undefined && getTick() < c.display.until;
            if (room === 'off' || (room === undefined && on)) {
                store().update(id, { display: undefined });
                return `Campaign panel for ${id} off.`;
            }
            const where = room ?? c.leadBase;
            if (!isValidRoomName(where)) {
                return `Invalid room name: ${where}`;
            }
            store().update(id, { display: { room: where, until: getTick() + VISUALS_DURATION } });
            return `Campaign panel for ${id} on in ${where} for ${VISUALS_DURATION} ticks, with its markers in the target and meeting rooms.`;
        },
    };
    return commands;
}

/** Kinds and what they do, for the help text and errors. */
export function describeStepKinds(): string {
    return STEP_KIND_NAMES.map(k => `${k}: ${STEP_KINDS[k].description}`).join('\n');
}
