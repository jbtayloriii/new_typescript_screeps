import { describe, expect, test } from '@jest/globals';
import { aCampaign, aTargetRecord, campaignMemory, deployedAt } from 'testing/builders/campaign';
import { aRoom } from 'testing/builders/room_snapshot_builder';
import { worldOf } from 'testing/builders/world';
import { RoomSnapshot } from 'snapshot/types';
import { CampaignBase } from './spawning';
import { endDeployment, HISTORY_LENGTH, MAX_DEPLOYMENT_TICKS, planCampaigns, startDeployment } from './run';
import { Campaign, DeploymentRecord, SAFE_MODE_NODE } from './types';

const home = (tick: number) => aRoom('W1N1').withTick(tick).withRcl(4).withSpawn(10, 10).build();

/** Their room, visible: a spawn (so the goal isn't met), and safe mode if given. */
const target = (safeMode?: number) => aRoom('W3N1')
    .withRcl(5, { my: false, owner: 'them', ...(safeMode ? { safeMode } : {}) })
    .withSpawn(25, 25, { owner: 'other' })
    .build();

/** The main unit gathered at the meeting point (W2N1 5,25). */
const gathered = () => aRoom('W2N1')
    .withMyCreep('m1', 5, 26, { memory: campaignMemory('melee', 'main') })
    .withMyCreep('h1', 6, 25, { memory: campaignMemory('healer', 'main') })
    .build();

function run(c: Campaign, tick: number, ...rooms: RoomSnapshot[]) {
    const changes = planCampaigns({ world: worldOf([home(tick), ...rooms]), intel: {}, campaigns: [c] });
    const patch = changes.updates[0]?.patch ?? {};
    return { changes, patch, d: patch.deployment, events: changes.events.map(e => `${e.kind} ${e.note}`) };
}

describe('planCampaigns', () => {
    test('only active campaigns run', () => {
        expect(run(aCampaign(), 100).changes.updates).toEqual([]);
    });

    test('a scout node with a fresh target ends at once, and the next node starts', () => {
        const c = deployedAt(aCampaign({ target: aTargetRecord(1000) }), { id: 'scout' }, 1000);
        const { d, events } = run(c, 1050);
        expect(d?.running).toEqual({ id: 'group', startedAt: 1050 });
        expect(d?.path).toEqual([{ node: 'scout', outcome: 'success', tick: 1050 }]);
        expect(events).toEqual(['campaignNode scout success (seen 50 ticks ago) → group']);
    });

    test('counts the creeps spawned and lost', () => {
        const c = deployedAt(aCampaign(), { id: 'group' }, 100, { creeps: ['m0', 'm1'], spawned: 2, lost: 0 });
        const { d } = run(c, 150, aRoom('W2N1')
            .withMyCreep('m1', 5, 26, { memory: campaignMemory('melee', 'main') })
            .withMyCreep('h1', 30, 30, { memory: campaignMemory('healer', 'main') })
            .withMyCreep('other', 30, 31)
            .build());
        expect(d).toMatchObject({ creeps: ['m1', 'h1'], spawned: 3, lost: 1 });
    });

    test('group: success once all its units are there; the node is formed once they exist', () => {
        const c = deployedAt(aCampaign(), { id: 'group' }, 100);
        expect(run(c, 150, gathered()).d?.running).toEqual({ id: 'attack', startedAt: 150 });

        const halfway = aRoom('W2N1').withMyCreep('m1', 5, 26, { memory: campaignMemory('melee', 'main') }).build();
        expect(run(c, 150, halfway).d?.running).toEqual({ id: 'group', startedAt: 100 });
        const far = aRoom('W2N1')
            .withMyCreep('m1', 5, 26, { memory: campaignMemory('melee', 'main') })
            .withMyCreep('h1', 30, 25, { memory: campaignMemory('healer', 'main') })
            .build();
        expect(run(c, 150, far).d?.running).toEqual({ id: 'group', startedAt: 100, formed: true });
    });

    test('the goal met with vision: done, whatever is running, and recorded', () => {
        const c = deployedAt(aCampaign({ target: aTargetRecord(90) }), { id: 'attack', formed: true }, 100,
            { objectivesAtStart: 1, creeps: ['m1', 'h1'], spawned: 2 });
        const { patch, changes, events } = run(c, 400, aRoom('W3N1').withRcl(5, { my: false, owner: 'them' }).build(), gathered());
        expect(patch).toMatchObject({ status: 'done', endedAt: 400, deployment: undefined });
        expect(patch.history).toEqual([{
            number: 1, startedAt: 100, endedAt: 400, end: 'done', reason: 'goal met', path: [],
            spawned: 2, lost: 0, destroyed: 1, survivors: 2,
        }]);
        expect(events).toEqual(['campaignDone deployment 1 done: goal met']);
        expect(changes.done.map(x => x.id)).toEqual(['c1']);
    });

    test('an attack whose units are gone fails: back to ready, by the default edge', () => {
        const c = deployedAt(aCampaign(), { id: 'attack', formed: true, startedAt: 200 }, 100, { creeps: ['m1'] });
        const { patch, events } = run(c, 300, target());
        expect(patch).toMatchObject({ status: 'ready', deployment: undefined });
        expect(patch.history?.[0]).toMatchObject({
            end: 'ready', reason: 'attack failed (units lost)', lost: 1, survivors: 0,
            path: [{ node: 'attack', outcome: 'failed', tick: 300 }],
        });
        expect(events).toEqual(['campaignNode attack failed (units lost) → ready', 'campaignReady deployment 1 ready: attack failed (units lost)']);
    });

    test("the target's safe mode interrupts an attack; the wait resumes it afterwards", () => {
        const c = deployedAt(aCampaign(), { id: 'attack', formed: true, startedAt: 150, state: { mode: 'engage', retreats: 1, stalls: 0 } }, 100);
        const first = run(c, 200, target(500), gathered());
        expect(first.d?.running).toEqual({ id: SAFE_MODE_NODE, startedAt: 200 });
        expect(first.d?.interrupted).toMatchObject({ id: 'attack', startedAt: 150, state: { retreats: 1 } });
        expect(first.events).toEqual(['campaignNode attack safeMode (until 700) → wait for safe mode to end']);

        const waiting = { ...c, deployment: first.d! };
        expect(run(waiting, 600, target(100), gathered()).d?.running.id).toBe(SAFE_MODE_NODE);
        const after = run(waiting, 700, target(), gathered());
        // Its saved state is back, and the wait doesn't count towards its time.
        expect(after.d?.running).toMatchObject({ id: 'attack', startedAt: 650, state: { retreats: 1 } });
        expect(after.d?.interrupted).toBeUndefined();
        expect(after.events).toEqual(['campaignNode safe mode over: resume attack']);
    });

    test('an explicit safeMode edge still saves the node for resume', () => {
        const plan = aCampaign().plan;
        const c = deployedAt(aCampaign({
            plan: {
                ...plan,
                nodes: [
                    ...plan.nodes.slice(0, 2),
                    { ...plan.nodes[2], next: { safeMode: 'hold' } },
                    { id: 'hold', kind: 'wait', units: ['main'], params: { ticks: 10 }, next: { success: 'resume' } },
                ],
            },
        }), { id: 'attack', formed: true }, 100);
        const held = run(c, 200, target(500), gathered()).d!;
        expect(held.running).toEqual({ id: 'hold', startedAt: 200 });
        expect(held.interrupted?.id).toBe('attack');
        const resumed = run({ ...c, deployment: held }, 210, target(490), gathered()).d!;
        expect(resumed.running).toMatchObject({ id: 'attack', startedAt: 100, formed: true });
    });

    test('a dismantle node runs: its dismantlers lost, it fails back to ready', () => {
        const plan = { start: 'group', nodes: [{ id: 'group', kind: 'group' as const, units: ['main'] }, { id: 'dismantle', kind: 'dismantle' as const, units: ['main'] }] };
        const c = deployedAt(aCampaign({ plan, units: { main: { dismantler: 1, melee: 1 } } }), { id: 'dismantle', formed: true }, 100, { creeps: ['m1'] });
        const guard = aRoom('W3N1').withRcl(5, { my: false, owner: 'them' }).withSpawn(25, 25, { owner: 'other' })
            .withMyCreep('m1', 30, 25, { memory: campaignMemory('melee', 'main') }).build();
        const { patch, events } = run(c, 300, guard);
        expect(patch).toMatchObject({ status: 'ready', deployment: undefined });
        expect(events).toEqual(['campaignNode dismantle failed (dismantlers lost) → ready', 'campaignReady deployment 1 ready: dismantle failed (dismantlers lost)']);
    });

    test("a node's timeout", () => {
        const plan = aCampaign().plan;
        const c = deployedAt(aCampaign({ plan: { ...plan, nodes: [plan.nodes[0], { ...plan.nodes[1], timeout: 50 }, plan.nodes[2]] } }),
            { id: 'group' }, 100);
        expect(run(c, 149).d?.running.id).toBe('group');
        expect(run(c, 150).patch).toMatchObject({ status: 'ready', history: [{ reason: 'group timeout (50 ticks)' }] });
    });

    test('the deployment time limit ends it, whatever runs', () => {
        const c = deployedAt(aCampaign(), { id: 'group' }, 100);
        expect(run(c, 100 + MAX_DEPLOYMENT_TICKS).patch).toMatchObject({ status: 'ready', history: [{ reason: `time limit (${MAX_DEPLOYMENT_TICKS} ticks)` }] });
    });

    test('nothing advances while paused (the goal is still checked)', () => {
        const c = deployedAt(aCampaign({ target: aTargetRecord(1000) }), { id: 'scout' }, 1000, { pausedAt: 1010 });
        expect(run(c, 1050).d?.running.id).toBe('scout');
        expect(run(c, 1050, aRoom('W3N1').build()).patch.status).toBe('done');
    });
});

describe('planCampaigns: spawning from bases', () => {
    const base = (roomName: RoomName, energyCapacity = 1300): CampaignBase =>
        ({ roomName, energyCapacity, storageEnergy: 100_000, underAttack: false, spawnBusy: [0] });
    const runWith = (c: Campaign, tick: number, bases: CampaignBase[], ...rooms: RoomSnapshot[]) =>
        planCampaigns({ world: worldOf([home(tick), ...rooms]), intel: {}, campaigns: [c], bases });

    test("bodies are fixed to the lead base's capacity, and the unformed node gets slots", () => {
        const c = deployedAt(aCampaign(), { id: 'group' }, 100);
        const d = runWith(c, 150, [base('W1N1', 1800), base('W2N1')]).updates[0].patch.deployment;
        expect(d?.bodyEnergy).toBe(1800);
        expect(d?.running.spawns?.slots.map(s => [s.id, s.role, s.base])).toEqual([['1', 'healer', 'W1N1'], ['2', 'melee', 'W2N1']]);
        expect(d?.nextSlot).toBe(3);
    });

    test('a formed node drops its slots; without bases, nothing is planned', () => {
        const c = deployedAt(aCampaign(), { id: 'group' }, 100, { bodyEnergy: 1300 });
        const far = aRoom('W2N1')
            .withMyCreep('m1', 5, 26, { memory: campaignMemory('melee', 'main') })
            .withMyCreep('h1', 30, 25, { memory: campaignMemory('healer', 'main') })
            .build();
        expect(runWith(c, 150, [base('W1N1')], far).updates[0].patch.deployment?.running).toEqual({ id: 'group', startedAt: 100, formed: true });
        expect(run(c, 150).d?.running).toEqual({ id: 'group', startedAt: 100 });
    });

    test('once the scout has seen the target, the intel checks run again: towers that would kill the units end it there', () => {
        // W12S12: `check` ran before anyone had seen the room, and the units went in under two towers.
        const towers = [{ x: 24, y: 25, energy: 1000 }, { x: 26, y: 25, energy: 1000 }];
        const c = deployedAt(aCampaign({ target: aTargetRecord(1000, { towers }) }), { id: 'scout' }, 1000, { bodyEnergy: 1300 });
        const changes = runWith(c, 1050, [base('W1N1')]);
        expect(changes.updates[0].patch.status).toBe('ready');
        expect(changes.events.map(e => e.note)).toEqual([
            expect.stringMatching(/^scout failed \(ruled out after scouting: attack: 2 towers do 1200\/tick where it fights; its units heal \d+: focused, a creep .* dies within 1 ticks.*\) → ready$/),
            expect.stringMatching(/^deployment 1 ready: scout failed/),
        ]);
        // Without towers, on to the group.
        const quiet = deployedAt(aCampaign({ target: aTargetRecord(1000) }), { id: 'scout' }, 1000, { bodyEnergy: 1300 });
        expect(runWith(quiet, 1050, [base('W1N1')]).updates[0].patch.deployment?.running.id).toBe('group');
    });

    describe('spawning ahead', () => {
        const plan = {
            start: 'drain', nodes: [
                { id: 'drain', kind: 'starve' as const, units: ['bait'] },
                { id: 'group', kind: 'group' as const, units: ['main', 'bait'] },
                { id: 'attack', kind: 'attack' as const, units: ['main', 'bait'] },
            ],
        };
        const draining = (towerEnergy: number) => deployedAt(aCampaign({
            plan, units: { bait: { healer: 1 }, main: { melee: 1 } },
            target: aTargetRecord(140, { towers: [{ x: 25, y: 25, energy: towerEnergy }], drainTiles: [{ x: 1, y: 25 }] }),
        }), { id: 'drain', formed: true }, 100, { bodyEnergy: 1300 });
        const bait = () => aRoom('W2N1').withMyCreep('b1', 5, 25, { memory: campaignMemory('healer', 'bait') }).build();

        test("once the drain is expected to end within the main unit's spawn time, the main unit's slots are planned", () => {
            const d = runWith(draining(50), 150, [base('W1N1')], bait()).updates[0].patch.deployment;
            expect(d?.ahead?.node).toBe('group');
            expect(d?.ahead?.spawns.slots.map(s => [s.id, s.unit, s.role, s.base])).toEqual([['1', 'main', 'melee', 'W1N1']]);
            expect(d?.nextSlot).toBe(2);
            // Far from done (1,000 tower energy: ~150 ticks), nothing yet.
            expect(runWith(draining(1000), 150, [base('W1N1')], bait()).updates[0].patch.deployment?.ahead).toBeUndefined();
        });

        test('when the node starts, the slots spawning ahead become its own', () => {
            const ahead = { node: 'group', spawns: { plannedAt: 140, readyAt: 260, slots: [{ id: '1', unit: 'main', role: 'melee' as const, base: 'W1N1', startAt: 150 }] } };
            const c = { ...draining(50), deployment: { ...draining(50).deployment!, ahead } };
            const empty = aRoom('W3N1').withRcl(5, { my: false, owner: 'them' }).withSpawn(25, 25, { owner: 'other' })
                .withTower(25, 26, { owner: 'other', energy: 0 }).build();
            const d = runWith(c, 150, [base('W1N1')], bait(), empty).updates[0].patch.deployment;
            expect(d?.running).toEqual({ id: 'group', startedAt: 150, spawns: ahead.spawns });
            expect(d?.ahead).toBeUndefined();
        });
    });

    test('helper creeps are handed to the lead base once spawned', () => {
        const c = deployedAt(aCampaign(), { id: 'group' }, 100, { bodyEnergy: 1300 });
        const helped = aRoom('W2N1')
            .withMyCreep('m1', 5, 26, { memory: { ...campaignMemory('melee', 'main', ''), baseRoomName: 'W2N1' } })
            .withMyCreep('h1', 30, 25, { spawning: true, memory: { ...campaignMemory('healer', 'main', ''), baseRoomName: 'W2N1' } })
            .build();
        expect(runWith(c, 150, [base('W1N1')], helped).handoffs).toEqual([{ creepName: 'm1', baseRoomName: 'W1N1' }]);
    });
});

describe('startDeployment and endDeployment', () => {
    test('numbered, from the start node, with survivors and the objectives left', () => {
        const c = aCampaign({ deployments: 2, target: aTargetRecord(50) });
        expect(startDeployment(c, 100, ['m1'])).toEqual({
            status: 'active',
            deployments: 3,
            deployment: {
                number: 3, startedAt: 100, running: { id: 'scout', startedAt: 100 }, path: [], creeps: ['m1'], spawned: 0, lost: 0,
                objectivesAtStart: 1,
            },
        });
    });

    test(`the history keeps the last ${HISTORY_LENGTH}`, () => {
        const old: DeploymentRecord[] = Array.from({ length: HISTORY_LENGTH }, (_, i) => ({
            number: i + 1, startedAt: i, endedAt: i, end: 'ready', reason: 'x', path: [], spawned: 0, lost: 0, survivors: 0,
        }));
        const c = deployedAt(aCampaign({ history: old }), { id: 'group' }, 100, { number: 6 });
        const patch = endDeployment(c, 'aborted', 'aborted from the console', 200);
        expect(patch.status).toBe('ready');
        expect(patch.history?.map(h => h.number)).toEqual([2, 3, 4, 5, 6]);
        expect(endDeployment(c, 'cancelled', 'x', 200)).toMatchObject({ status: 'cancelled', endedAt: 200 });
    });
});
