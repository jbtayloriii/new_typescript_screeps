import { describe, expect, test } from '@jest/globals';
import { aCampaign, aTargetRecord, campaignMemory, deployedAt } from 'testing/builders/campaign';
import { aTaskContext } from 'testing/builders/context';
import { aRoom } from 'testing/builders/room_snapshot_builder';
import { worldOf } from 'testing/builders/world';
import { FORMING_SQUAD_PRIORITY } from 'military/squads';
import { MyCreepSnapshot, RoomSnapshot } from 'snapshot/types';
import { planTasks } from 'tasks/task_planning';
import { CampaignTaskMemory } from 'tasks/types';
import { campaignTask, MIN_REUSE_TTL } from './campaign_task';
import { Campaign, SAFE_MODE_NODE } from './types';
import { exactBody, fixedBody } from './spawning';

const TASK: CampaignTaskMemory = { type: 'campaign', name: 'W1N1_campaign_1', roomName: 'W1N1', campaignId: 'c1' };

function context(c: Campaign, opts: { creeps?: MyCreepSnapshot[]; rooms?: RoomSnapshot[]; tick?: number } = {}) {
    const home = aRoom('W1N1').withTick(opts.tick ?? 1000).withRcl(4).withSpawn(10, 10).build();
    const world = worldOf([home, ...(opts.rooms ?? [])]);
    return aTaskContext(home, { world, creeps: opts.creeps ?? world.myCreeps, campaigns: { c1: c } });
}

const slot = (id: string, role: 'melee' | 'healer' | 'dismantler', base = 'W1N1', startAt = 1000) => ({ id, unit: 'main', role, base, startAt });

/** Running `group`, with spawn slots, bodies built for 1300 energy. */
function spawningGroup(slots: ReturnType<typeof slot>[], c: Campaign = aCampaign(), extra: Partial<Campaign['deployment']> = {}): Campaign {
    return deployedAt(c, { id: 'group', spawns: { plannedAt: 900, readyAt: 1400, slots } }, 900, { bodyEnergy: 1300, ...extra });
}

describe('campaign task: spawning', () => {
    test("this base's slots whose start has come, with the deployment's bodies", () => {
        const c = spawningGroup([slot('1', 'melee'), slot('2', 'healer', 'W1N1', 1001), slot('3', 'healer', 'W2N3')],
            aCampaign({ units: { main: { melee: 1, healer: 2, tough: true } } }));
        expect(campaignTask.getSpawnRequests(TASK, context(c))).toEqual([{
            taskName: TASK.name, priority: FORMING_SQUAD_PRIORITY, body: exactBody(fixedBody('melee', true, 1300)!),
            memory: { role: 'melee', campaign: 'c1', unit: 'main', slot: '1' },
        }]);
        expect(campaignTask.getSpawnRequests(TASK, context(c, { tick: 1001 })).map(r => r.memory?.slot)).toEqual(['1', '2']);
        const helper = { ...TASK, roomName: 'W2N3', helper: true };
        expect(campaignTask.getSpawnRequests(helper, { ...context(c), home: aRoom('W2N3').build() }).map(r => r.memory?.slot)).toEqual(['3']);
    });

    test('not for a slot whose creep has started', () => {
        const c = spawningGroup([slot('1', 'melee')]);
        const ctx = context(c, { rooms: [aRoom('W2N1').withMyCreep('m1', 5, 25, { spawning: true, memory: { ...campaignMemory('melee', 'main'), slot: '1' } }).build()] });
        expect(campaignTask.getSpawnRequests(TASK, ctx)).toEqual([]);
    });

    test('nothing once formed, paused, between deployments, or early in a safe mode wait', () => {
        const slots = [slot('1', 'melee'), slot('2', 'healer')];
        const formed = spawningGroup(slots);
        expect(campaignTask.getSpawnRequests(TASK, context({ ...formed, deployment: { ...formed.deployment!, running: { ...formed.deployment!.running, formed: true } } }))).toEqual([]);
        expect(campaignTask.getSpawnRequests(TASK, context(spawningGroup(slots, aCampaign(), { pausedAt: 950 })))).toEqual([]);
        expect(campaignTask.getSpawnRequests(TASK, context(aCampaign()))).toEqual([]);
        const running = spawningGroup(slots).deployment!.running;
        const waiting = deployedAt(aCampaign(), { id: SAFE_MODE_NODE }, 100, { interrupted: running, bodyEnergy: 1300 });
        const safe = (ticks: number) => [aRoom('W3N1').withRcl(5, { my: false, owner: 'them', safeMode: ticks }).build()];
        expect(campaignTask.getSpawnRequests(TASK, context(waiting, { rooms: safe(1000) }))).toEqual([]);
        expect(campaignTask.getSpawnRequests(TASK, context(waiting, { rooms: safe(100) }))).toHaveLength(2);
    });

    test('the scout step: a scout from the lead base, unless the target was seen lately', () => {
        // A scout node has no units, so it's formed from its first tick.
        const c = deployedAt(aCampaign(), { id: 'scout', formed: true });
        expect(campaignTask.getSpawnRequests(TASK, context(c)).map(r => r.memory)).toEqual([{ role: 'scout', campaign: 'c1' }]);
        expect(campaignTask.getSpawnRequests(TASK, context({ ...c, target: aTargetRecord(900) }))).toEqual([]);
        expect(campaignTask.getSpawnRequests({ ...TASK, helper: true }, context(c))).toEqual([]);
    });

    test('slots spawning ahead for a later node: after the running node\'s own, and not during a safe mode wait', () => {
        const ahead = { node: 'attack', spawns: { plannedAt: 900, readyAt: 1400, slots: [slot('9', 'healer')] } };
        const both = spawningGroup([slot('1', 'melee')], aCampaign(), { ahead });
        expect(campaignTask.getSpawnRequests(TASK, context(both)).map(r => [r.memory?.slot, r.priority]))
            .toEqual([['1', FORMING_SQUAD_PRIORITY], ['9', FORMING_SQUAD_PRIORITY - 1]]);
        const formed = { ...both, deployment: { ...both.deployment!, running: { ...both.deployment!.running, formed: true } } };
        expect(campaignTask.getSpawnRequests(TASK, context(formed)).map(r => r.memory?.slot)).toEqual(['9']);
        const waiting = deployedAt(aCampaign(), { id: SAFE_MODE_NODE }, 100, { interrupted: formed.deployment!.running, bodyEnergy: 1300, ahead });
        expect(campaignTask.getSpawnRequests(TASK, context(waiting, { rooms: [aRoom('W3N1').withRcl(5, { my: false, owner: 'them', safeMode: 100 }).build()] })))
            .toEqual([]);
    });

    test('dismantlers get WORK bodies', () => {
        const c = spawningGroup([slot('1', 'dismantler')], aCampaign({ units: { main: { dismantler: 1 } } }));
        expect(campaignTask.getSpawnRequests(TASK, context(c))[0].body).toEqual(exactBody(fixedBody('dismantler', false, 1300)!));
    });

    test('a helper task does nothing with creeps, and ends once it has no slots or creeps', () => {
        const helper = { ...TASK, roomName: 'W2N3', helper: true };
        const c = spawningGroup([slot('1', 'melee', 'W2N3')]);
        const ctx = { ...context(c), home: aRoom('W2N3').build(), creeps: [] };
        expect(campaignTask.decide(helper, ctx)).toEqual([]);
        expect(campaignTask.isDone(helper, ctx)).toBe(false);
        expect(campaignTask.isDone(helper, { ...ctx, campaigns: { c1: spawningGroup([slot('1', 'melee')]) } })).toBe(true);
    });
});

describe('campaign task: creeps', () => {
    test("the running node's creeps follow its step; the others wait at the meeting point", () => {
        const c = deployedAt(aCampaign({ units: { main: { melee: 1 }, extra: { ranged: 1 } } }), { id: 'group' });
        const room = aRoom('W1N1')
            .withMyCreep('m1', 20, 20, { memory: campaignMemory('melee', 'main') })
            .withMyCreep('r1', 21, 20, { memory: campaignMemory('ranged', 'extra') })
            .build();
        const intents = campaignTask.decide(TASK, context(c, { rooms: [room] }));
        expect(intents.map(i => i.kind === 'move' && [i.creepName, i.target.roomName])).toEqual([['m1', 'W2N1'], ['r1', 'W2N1']]);
    });

    test('between deployments: home to wait, or recycled if too old to reuse', () => {
        const room = aRoom('W1N1')
            .withMyCreep('young', 30, 30, { memory: campaignMemory('melee', 'main') })
            .withMyCreep('old', 30, 31, { ticksToLive: MIN_REUSE_TTL - 1, memory: campaignMemory('melee', 'main') })
            .build();
        const intents = campaignTask.decide(TASK, context(aCampaign(), { rooms: [room] }));
        expect(intents).toEqual([
            { kind: 'move', creepName: 'young', target: expect.objectContaining({ x: 10, y: 10 }), range: 3 },
            { kind: 'move', creepName: 'old', target: expect.objectContaining({ x: 10, y: 10 }), range: 1 },
        ]);
    });

    test('done once the campaign ends, or is waiting with no creeps', () => {
        expect(campaignTask.isDone(TASK, context(deployedAt(aCampaign(), { id: 'group' })))).toBe(false);
        expect(campaignTask.isDone(TASK, context(aCampaign()))).toBe(true);
        expect(campaignTask.isDone(TASK, context(aCampaign({ status: 'done' })))).toBe(true);
        const left = [aRoom('W1N1').withMyCreep('m1', 30, 30, { memory: campaignMemory('melee', 'main') }).build()];
        expect(campaignTask.isDone(TASK, context(aCampaign(), { rooms: left }))).toBe(false);
    });
});

describe('planTasks', () => {
    test('a campaign task for each active campaign the base leads', () => {
        const home = aRoom('W1N1').withRcl(4).build();
        const input = { world: worldOf([home]), home, baseMemory: aTaskContext(home).baseMemory, tasks: [], creepsByTask: new Map(), intel: {}, directives: [] };
        const c = deployedAt(aCampaign(), { id: 'scout' });
        expect(planTasks({ ...input, campaigns: [c] }).create).toContainEqual({ type: 'campaign', campaignId: 'c1' });
        expect(planTasks({ ...input, tasks: [TASK], campaigns: [c] }).create).not.toContainEqual({ type: 'campaign', campaignId: 'c1' });
    });
});
