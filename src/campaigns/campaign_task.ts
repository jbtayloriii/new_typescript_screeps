import { Intent } from "intents/types";
import { hostileSafeModeEnd, SAFE_MODE_SPAWN_LEAD } from "military/safe_mode";
import { FORMING_SQUAD_PRIORITY, MISSION_PRIORITY } from "military/squads";
import { rallyPoint, RALLY_RANGE } from "military/squad_task";
import { getRange } from "snapshot/queries";
import { MyCreepSnapshot } from "snapshot/types";
import { decideRecycle } from "tasks/creep_assignment";
import { SCOUT_BODY } from "tasks/scout_task";
import { CampaignTaskMemory, SpawnRequest, TaskContext, TaskDefinition } from "tasks/types";
import { RUNTIMES } from "./kinds";
import { holdAt } from "./kinds/moves";
import { meetingPos, RunContext } from "./kinds/runtime";
import { scoutIntents, scoutsOf } from "./kinds/scout";
import { needsScout } from "./target";
import { Campaign, NodeRun, PlanNode, SAFE_MODE_NODE, SpawnSlot } from "./types";
import { exactBody, fixedBody } from "./spawning";
import { nodeCreeps } from "./units";

/**
 * Creeps left from a deployment count towards the next one if they have this long to live when
 * it starts; older ones are recycled while the campaign waits.
 */
export const MIN_REUSE_TTL = 600;

function campaignOf(task: CampaignTaskMemory, ctx: TaskContext): Campaign | undefined {
    return ctx.campaigns[task.campaignId];
}

/** The node whose units spawn and act now: the running one, or the one safe mode interrupted. */
function activeNode(c: Campaign): { node: PlanNode; run: NodeRun; held: boolean } | undefined {
    const d = c.deployment;
    if (!d) {
        return undefined;
    }
    const held = d.running.id === SAFE_MODE_NODE;
    const run = held ? d.interrupted : d.running;
    const node = run && c.plan.nodes.find(n => n.id === run.id);
    return node && run ? { node, run, held } : undefined;
}

/**
 * Runs a campaign in a base (docs/CAMPAIGNS.md, "How it runs"); `planCampaigns` decides what
 * runs and who spawns what, this turns it into spawns and creep intents. The lead base's task does
 * both; a helper base's task (`helper`) only spawns, and its creeps are handed to the lead base.
 *
 * Spawning: the running node's spawn slots for this base (and those spawning ahead for a later
 * node; see `withAhead` in run.ts) whose start tick has come and whose creep hasn't started yet, at FORMING_SQUAD_PRIORITY (ahead of most of the economy, below
 * miners, fillers, the first hauler and home defense), with this deployment's fixed bodies. The
 * lead base also spawns the scout step's scout if the target needs one. Nothing spawns while
 * paused, or during a safe mode wait until SAFE_MODE_SPAWN_LEAD ticks of it are left.
 *
 * Creeps: the running node's step decides for its units' creeps; the other units' creeps (and
 * everyone during a safe mode wait or a pause) wait at the meeting point. Between deployments,
 * creeps go home and wait, and those with under MIN_REUSE_TTL to live are recycled.
 */
export const campaignTask: TaskDefinition<CampaignTaskMemory> = {
    getSpawnRequests(task, ctx) {
        const c = campaignOf(task, ctx);
        const active = c && c.status === 'active' && c.deployment && c.deployment.pausedAt === undefined ? activeNode(c) : undefined;
        if (!c || !active) {
            return [];
        }
        if (active.held) {
            const end = hostileSafeModeEnd(c.targetRoom, ctx.world, ctx.intel);
            if (end !== undefined && end - ctx.world.tick > SAFE_MODE_SPAWN_LEAD) {
                return [];
            }
        }
        const requests: SpawnRequest[] = [];
        const creeps = ctx.world.myCreeps.filter(cr => cr.memory.campaign === c.id);
        if (!task.helper && active.node.kind === 'scout' && needsScout(c, ctx.world.tick) && scoutsOf(creeps).length === 0) {
            requests.push({ taskName: task.name, priority: MISSION_PRIORITY.attack, body: SCOUT_BODY, memory: { role: 'scout', campaign: c.id } });
        }
        const started = new Set(creeps.map(cr => cr.memory.slot));
        const due = activeSlots(c)
            .filter(slot => slot.base === ctx.home.name && slot.startAt <= ctx.world.tick && !started.has(slot.id));
        due.forEach((slot, i) => {
            const spec = c.units[slot.unit];
            // Deployments from before bodies were fixed have no bodyEnergy: this base's capacity.
            const body = fixedBody(slot.role, spec?.tough, c.deployment?.bodyEnergy ?? ctx.home.energyCapacityAvailable);
            if (!body) {
                return;
            }
            requests.push({
                taskName: task.name,
                priority: FORMING_SQUAD_PRIORITY - i,
                body: exactBody(body),
                memory: { role: slot.role, campaign: c.id, unit: slot.unit, slot: slot.id },
            });
        });
        return requests;
    },

    decide(task, ctx) {
        const c = campaignOf(task, ctx);
        if (!c || task.helper) {
            // A helper's creeps are handed to the lead base once they've spawned.
            return [];
        }
        const creeps = ctx.creeps.filter(cr => !cr.spawning);
        if (c.status !== 'active' || !c.deployment) {
            return betweenDeployments(creeps, ctx);
        }
        const runCtx: RunContext = { world: ctx.world, intel: ctx.intel, creeps: ctx.creeps };
        const meet = meetingPos(c);
        const active = activeNode(c);
        if (!active || active.held || c.deployment.pausedAt !== undefined) {
            return [...holdAt(creeps.filter(cr => cr.memory.role !== 'scout'), meet, ctx.world), ...stayingScouts(c, creeps)];
        }
        const { node, run } = active;
        const runtime = RUNTIMES[node.kind];
        const members = nodeCreeps(creeps, node);
        const scouts = scoutsOf(creeps);
        const intents: Intent[] = runtime
            ? runtime.decide(node, run, c, node.kind === 'scout' ? [...members, ...scouts] : members, runCtx)
            : [];
        const others = creeps.filter(cr => !members.includes(cr) && cr.memory.role !== 'scout');
        intents.push(...holdAt(others, meet, ctx.world));
        if (node.kind !== 'scout') {
            intents.push(...stayingScouts(c, scouts));
        }
        return intents;
    },

    isDone(task, ctx) {
        const c = campaignOf(task, ctx);
        if (!c || c.status === 'done' || c.status === 'cancelled') {
            return true;
        }
        if (task.helper) {
            return ctx.creeps.length === 0 && !helpsNow(c, ctx.home.name);
        }
        return c.status !== 'active' && ctx.creeps.length === 0;
    },
};

/** True if the base has spawn slots in the campaign's running (or interrupted) node. */
export function helpsNow(c: Campaign, base: RoomName): boolean {
    return c.status === 'active' && activeSlots(c).some(s => s.base === base);
}

/**
 * The slots to spawn now: the active node's until it's formed, then those spawning ahead for a
 * later node (not during a safe mode wait: the interrupted node comes first).
 */
function activeSlots(c: Campaign): readonly SpawnSlot[] {
    const active = activeNode(c);
    const own = active && !active.run.formed ? active.run.spawns?.slots ?? [] : [];
    const ahead = active && !active.held ? c.deployment?.ahead?.spawns.slots ?? [] : [];
    return [...own, ...ahead];
}

/** Scouts keep their place in the target room if a scout node said `stay`. */
function stayingScouts(c: Campaign, creeps: readonly MyCreepSnapshot[]): Intent[] {
    const stay = c.plan.nodes.some(n => n.kind === 'scout' && n.params?.stay === true);
    return stay ? scoutIntents(c, scoutsOf(creeps)) : [];
}

/** Between deployments: creeps that can still be used wait at home; the rest are recycled. */
function betweenDeployments(creeps: readonly MyCreepSnapshot[], ctx: TaskContext): Intent[] {
    const rally = rallyPoint(ctx.home);
    return creeps.flatMap((creep): Intent[] => {
        if (creep.memory.role === 'scout' || (creep.ticksToLive ?? CREEP_LIFE_TIME) < MIN_REUSE_TTL) {
            return decideRecycle(creep, ctx.home);
        }
        return getRange(creep.pos, rally) > RALLY_RANGE
            ? [{ kind: 'move', creepName: creep.name, target: rally, range: RALLY_RANGE - 1 }]
            : [];
    });
}
