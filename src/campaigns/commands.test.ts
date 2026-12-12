import { describe, expect, test } from '@jest/globals';
import { createTestMemory } from 'testing/memory';
import { createCampaignCommands, MAX_UNIT_CREEPS } from './commands';
import { CampaignStore } from './store';
import { VISUALS_DURATION } from 'visuals/settings';
import { aRoom } from 'testing/builders/room_snapshot_builder';
import { worldOf } from 'testing/builders/world';
import { CampaignBase } from './spawning';

function setup() {
    const memory = createTestMemory();
    const base = { currentControllerLevelPlan: 0, lastBaseLayoutPlanTick: 0, initialSpawn: '10_10', baseLayout: {} };
    memory.bases_v3['W1N1'] = base;
    memory.bases_v3['W9N9'] = base;
    let tick = 1000;
    const cmd = createCampaignCommands(() => memory, () => tick);
    return { memory, cmd, setTick: (t: number) => { tick = t; } };
}

describe('cmd.campaign.new', () => {
    test('a draft from a template, led by the closest base', () => {
        const { cmd, memory } = setup();
        expect(cmd.new('W3N3')).toContain('Created c1 (target looks unknown; units sized to that)');
        expect(memory.campaigns.c1).toMatchObject({
            targetRoom: 'W3N3', status: 'draft', template: 'assault', leadBase: 'W1N1', helpers: 'auto',
            goal: { kind: 'spawnsTowers' }, units: { main: { melee: 2, ranged: 1, healer: 1 } }, createdAt: 1000,
        });
        expect(memory.campaigns.c1.plan.nodes.map(n => n.id)).toEqual(['scout', 'group', 'attack']);
    });

    test('templates, goals and the lead base can be chosen', () => {
        const { cmd, memory } = setup();
        cmd.new('W3N3', { template: 'drain', goal: 'allOwned', base: 'W9N9' });
        expect(memory.campaigns.c1).toMatchObject({ template: 'drain', goal: { kind: 'allOwned' }, leadBase: 'W9N9' });
        cmd.new('W4N4', { goal: ['tower'] });
        expect(memory.campaigns.c2.goal).toEqual({ kind: 'structures', types: ['tower'] });
        cmd.new('W4N4', { goal: { kind: 'allOwned', ramparts: true } });
        expect(memory.campaigns.c3.goal).toEqual({ kind: 'allOwned', ramparts: true });
    });

    test('refuses bad input', () => {
        const { cmd, memory } = setup();
        expect(cmd.new('nowhere')).toBe('Invalid room name: nowhere');
        expect(cmd.new('W3N3', { base: 'W2N2' })).toBe('Not a base: W2N2');
        expect(cmd.new('W3N3', { template: 'blitz' })).toBe('Unknown template blitz. Templates: assault, siege, drain.');
        expect(cmd.new('W3N3', { goal: [] })).toContain('A goal list needs structure types');
        expect(cmd.new('W3N3', { goal: 'everything' as never })).toContain('Unknown goal');
        expect(Object.keys(memory.campaigns)).toEqual([]);
    });
});

describe('editing', () => {
    test('units: added, changed, removed; bad specs are refused', () => {
        const { cmd, memory } = setup();
        cmd.new('W3N3');
        expect(cmd.unit('c1', 'bait', { healer: 2, tough: true })).toBe('c1: unit bait is 2 healer (tough). Draft until cmd.campaign.check(\'c1\') passes.');
        expect(memory.campaigns.c1.units.bait).toEqual({ healer: 2, tough: true });
        expect(cmd.unit('c1', 'bait', { archer: 2 } as never)).toContain('Unknown roles: archer');
        expect(cmd.unit('c1', 'bait', { melee: 1.5 })).toBe('melee must be a whole number: 1.5');
        expect(cmd.unit('c1', 'bait', { melee: MAX_UNIT_CREEPS + 1 })).toBe(`A unit has 1 to ${MAX_UNIT_CREEPS} creeps (this has ${MAX_UNIT_CREEPS + 1}).`);
        expect(cmd.unit('c1', '2bad', { melee: 1 })).toContain('Unit names are letters');
        cmd.removeUnit('c1', 'bait');
        expect(memory.campaigns.c1.units.bait).toBeUndefined();
        expect(cmd.removeUnit('c1', 'bait')).toBe('c1 has no unit bait');
    });

    test('nodes: added last or after another, replaced in place, removed', () => {
        const { cmd, memory } = setup();
        cmd.new('W3N3');
        const ids = () => memory.campaigns.c1.plan.nodes.map(n => n.id);
        expect(cmd.node('c1', 'pause', 'wait', { params: { ticks: 50 } })).toContain('added node pause: wait (ticks 50), last in the list');
        expect(cmd.node('c1', 'pause', 'wait', { params: { ticks: 50 }, after: 'scout' })).toContain('replaced node pause: wait (ticks 50), before group in the list');
        expect(ids()).toEqual(['scout', 'pause', 'group', 'attack']);
        cmd.node('c1', 'group', 'group', { units: ['main'], params: { quorum: 0.5 } });
        expect(ids()).toEqual(['scout', 'pause', 'group', 'attack']);
        expect(memory.campaigns.c1.plan.nodes[2].params).toEqual({ quorum: 0.5 });
        expect(cmd.node('c1', 'x', 'wait', { after: 'nope' })).toBe('c1 has no other node nope to put x after');
        expect(cmd.node('c1', 'ready', 'wait')).toContain('Node ids are');
        expect(cmd.node('c1', 'x', 'charge')).toBe('Unknown kind charge. Kinds: scout, group, attack, dismantle, starve, wait.');
        expect(cmd.removeNode('c1', 'scout')).toContain('removed node scout; start is pause');
        expect(memory.campaigns.c1.plan.start).toBe('pause');
    });

    test('edges: set, reset to the default; unknown outcomes are refused', () => {
        const { cmd, memory } = setup();
        cmd.new('W3N3');
        expect(cmd.edge('c1', 'attack', 'failed', 'group')).toContain('attack failed → group');
        expect(memory.campaigns.c1.plan.nodes[2].next).toEqual({ failed: 'group' });
        expect(cmd.edge('c1', 'attack', 'failed', null)).toContain('attack failed is back to its default');
        expect(memory.campaigns.c1.plan.nodes[2].next).toBeUndefined();
        expect(cmd.edge('c1', 'attack', 'stalled', 'ready')).toBe('attack has no outcome \'stalled\'. Outcomes: success, failed, timeout, safeMode.');
        expect(cmd.edge('c1', 'nope', 'failed', 'ready')).toBe('c1 has no node nope');
    });

    test('start node, helper bases and the meeting point', () => {
        const { cmd, memory } = setup();
        cmd.new('W3N3');
        cmd.startAt('c1', 'group');
        expect(memory.campaigns.c1.plan.start).toBe('group');
        expect(cmd.startAt('c1', 'nope')).toBe('c1 has no node nope');
        expect(cmd.bases('c1', ['W1N1', 'W9N9'])).toContain('helpers W9N9');
        expect(cmd.bases('c1', ['W5N5'])).toBe('Not bases: W5N5');
        cmd.bases('c1', 'auto');
        expect(memory.campaigns.c1.helpers).toBe('auto');
        cmd.meet('c1', 'W3N4', 20, 30);
        expect(memory.campaigns.c1.meetingPoint).toEqual({ x: 20, y: 30, roomName: 'W3N4' });
        expect(cmd.meet('c1', 'W3N4', 0, 30)).toBe('The meeting point must be within 1-48: (0, 30)');
    });

    test('every edit makes the campaign a draft again; ended campaigns can\'t be edited', () => {
        const { cmd, memory } = setup();
        cmd.new('W3N3');
        cmd.check('c1');
        expect(memory.campaigns.c1.status).toBe('ready');
        cmd.unit('c1', 'main', { melee: 3 });
        expect(memory.campaigns.c1).toMatchObject({ status: 'draft' });
        expect(memory.campaigns.c1.check).toBeUndefined();
        cmd.cancel('c1');
        expect(cmd.unit('c1', 'main', { melee: 1 })).toBe('c1 is cancelled.');
        expect(cmd.unit('c9', 'main', { melee: 1 })).toBe('No campaign c9');
    });
});

describe('cmd.campaign.check', () => {
    test('ready when it passes, draft with problems', () => {
        const { cmd, memory } = setup();
        cmd.new('W3N3');
        expect(cmd.check('c1')).toBe([
            'c1 W3N3 led by W1N1: destroy spawns + towers',
            '  target: unknown, no intel',
            '  target: not seen yet; the scout step will scout it',
            '  meeting point: planned next tick',
            '  plan: ok',
            '  → ready: cmd.campaign.start(\'c1\')',
        ].join('\n'));
        expect(memory.campaigns.c1).toMatchObject({ status: 'ready', check: { tick: 1000, problems: [], warnings: [] } });

        cmd.node('c1', 'oops', 'attack', { units: ['ghost'] });
        expect(cmd.check('c1')).toContain('  plan: 1 problem\n  ✗ node oops: unit ghost isn\'t defined\n  → fix the problems');
        expect(memory.campaigns.c1.status).toBe('draft');
        // The whole-graph warnings come once the nodes are sound.
        cmd.unit('c1', 'ghost', { melee: 1 });
        expect(cmd.check('c1')).toContain('  plan: ok, 1 warning\n  ! node attack: success goes on to oops, only because it\'s next in the list');
        expect(memory.campaigns.c1.status).toBe('ready');
    });

    test('with bases: the bodies, what each base spawns, and the bases left out; a body the lead can\'t build stops it', () => {
        const memory = createTestMemory();
        memory.bases_v3['W1N1'] = { currentControllerLevelPlan: 0, lastBaseLayoutPlanTick: 0, initialSpawn: '10_10', baseLayout: {} };
        const base = (roomName: RoomName, overrides: Partial<CampaignBase> = {}): CampaignBase =>
            ({ roomName, energyCapacity: 1300, storageEnergy: 100_000, underAttack: false, spawnBusy: [0], ...overrides });
        let bases = [base('W1N1'), base('W2N3'), base('W5N5', { underAttack: true })];
        const world = worldOf([aRoom('W1N1').withTick(1000).build()]);
        const cmd = createCampaignCommands(() => memory, () => 1000, () => ({ world, bases }));
        cmd.new('W3N3');
        const out = cmd.check('c1');
        expect(out).toMatch(/  bodies at W1N1's 1300 energy: melee \d+ parts \(.+\), healer \d+ parts/);
        expect(out).toMatch(/  spawning for group: ready ~\d+ ticks after start, at W3N3 \(no meeting point yet\)/);
        expect(out).toMatch(/  W1N1 \(lead, ~\d+ ticks away\): \d+ \w+/);
        expect(out).toMatch(/  W2N3 \(helper, up to 50% of its spawn time, ~\d+ ticks away\): /);
        expect(out).toContain('  left out: W5N5 (under attack)');
        expect(memory.campaigns.c1.status).toBe('ready');

        bases = [base('W1N1', { energyCapacity: 200 })];
        expect(cmd.check('c1')).toContain('✗ W1N1\'s 200 energy capacity can\'t build a healer body');
        expect(memory.campaigns.c1.status).toBe('draft');
        expect(cmd.start('c1')).toContain('→ fix the problems');
    });

    test('the doc\'s drain-before-siege example checks clean, but for steps that can\'t run yet', () => {
        const { cmd, memory } = setup();
        cmd.new('W3N3', { template: 'siege' });
        cmd.unit('c1', 'bait', { healer: 2 });
        cmd.node('c1', 'drain', 'starve', { units: ['bait'], next: { stalled: 'group', ignored: 'group', failed: 'group' }, after: 'scout' });
        cmd.node('c1', 'group', 'group', { units: ['main', 'bait'] });
        const out = cmd.check('c1');
        expect(out).toContain('plan: 2 problems');
        expect(out.split('\n').filter(l => l.includes('✗')).every(l => l.includes('can\'t run yet'))).toBe(true);
        expect(memory.campaigns.c1.status).toBe('draft');
    });
});

describe('cmd.campaign.show and list', () => {
    test('show: units, the machine with defaults filled in, where units spawn, the check', () => {
        const { cmd } = setup();
        cmd.new('W3N3', { template: 'drain' });
        cmd.edge('c1', 'attack', 'failed', 'group');
        expect(cmd.show('c1')).toBe([
            'c1 W3N3 [draft] drain, led by W1N1, helpers auto · goal: spawns + towers',
            '  units: main 2 melee, 1 ranged, 1 healer · bait 2 healer',
            '  start: scout',
            '  scout   scout             success → drain',
            '  drain   starve bait       success, failed, stalled, ignored → group  spawns bait',
            '  group   group main+bait   success → attack                           spawns main',
            '  attack  attack main+bait  success → ready · failed → group',
            '  every node, unless listed: other outcomes → ready · safeMode → wait, then resume',
            '  target: not seen yet; the scout step will scout it',
            '  meeting point: planned next tick',
            '  check: not run',
        ].join('\n'));
        expect(cmd.show('c9')).toBe('No campaign c9');
    });

    test('list: open campaigns, or all', () => {
        const { cmd } = setup();
        expect(cmd.list()).toBe('No campaigns.');
        cmd.new('W3N3');
        cmd.new('W4N4', { template: 'siege' });
        cmd.cancel('c2');
        expect(cmd.list()).toBe('c1 W3N3 [draft] assault, led by W1N1 · goal: spawns + towers · 3 nodes');
        expect(cmd.list(true).split('\n')).toHaveLength(2);
    });
});

describe('cmd.campaign.visuals and cancel', () => {
    test('the panel goes in the lead base by default, or a chosen room, for VISUALS_DURATION ticks', () => {
        const { cmd, memory } = setup();
        cmd.new('W3N3');
        expect(cmd.visuals('c1')).toBe(`Campaign panel for c1 on in W1N1 for ${VISUALS_DURATION} ticks, with its markers in the target and meeting rooms.`);
        expect(memory.campaigns.c1.display).toEqual({ room: 'W1N1', until: 1000 + VISUALS_DURATION });
        expect(cmd.visuals('c1')).toBe('Campaign panel for c1 off.');
        cmd.visuals('c1', 'W3N3');
        expect(memory.campaigns.c1.display?.room).toBe('W3N3');
        cmd.visuals('c1', 'off');
        expect(memory.campaigns.c1.display).toBeUndefined();
        // Turning the panel on isn't an edit.
        cmd.check('c1');
        cmd.visuals('c1');
        expect(memory.campaigns.c1.status).toBe('ready');
    });

    test('cancel ends it and turns its panel off', () => {
        const { cmd, memory } = setup();
        cmd.new('W3N3');
        cmd.visuals('c1');
        expect(cmd.cancel('c1')).toBe('Cancelled c1.');
        expect(memory.campaigns.c1).toMatchObject({ status: 'cancelled', endedAt: 1000 });
        expect(memory.campaigns.c1.display).toBeUndefined();
        expect(cmd.cancel('c1')).toBe('c1 is already cancelled.');
    });
});

describe('cmd.campaign.scout', () => {
    test('sends a scout from the lead base, once', () => {
        const { cmd, memory } = setup();
        cmd.new('W3N3');
        expect(cmd.scout('c1')).toMatch(/^c1: scouting W3N3 from W1N1: d\d+ scout W3N3/);
        expect(Object.values(memory.directives)).toMatchObject([{ type: 'scout', targetRoom: 'W3N3', baseRoomName: 'W1N1' }]);
        expect(cmd.scout('c1')).toMatch(/^c1: already scouting: d\d+ scout W3N3/);
    });

    test('not while the target record is fresh, unless forced', () => {
        const { cmd, memory } = setup();
        cmd.new('W3N3');
        new CampaignStore(memory).update('c1', { target: { seenAt: 900, objectives: [], towers: [], drainTiles: [] } });
        expect(cmd.scout('c1')).toContain('was seen 100 ticks ago, so its scout step would end at once');
        expect(Object.keys(memory.directives)).toHaveLength(0);
        expect(cmd.scout('c1', { force: true })).toContain('scouting W3N3');
    });

    test('shows what it knows of the target', () => {
        const { cmd, memory } = setup();
        cmd.new('W3N3');
        new CampaignStore(memory).update('c1', {
            approach: { plannedAt: 990, from: 'W1N1', route: ['W2N1', 'W3N1'], entrance: 'right', meeting: { roomName: 'W2N1', x: 5, y: 25 } },
            target: {
                seenAt: 900, towers: [], drainTiles: [],
                objectives: [
                    { id: 's1' as Id<Structure>, type: STRUCTURE_SPAWN, x: 25, y: 25, hits: 5000, lastSeen: 900 },
                    { id: 't1' as Id<Structure>, type: STRUCTURE_TOWER, x: 20, y: 20, hits: 3000, lastSeen: 800, destroyedAt: 900 },
                ],
                breach: {
                    plannedAt: 900, entrance: 'right', signature: 'x', breakTicks: 120, unreachable: ['x1' as Id<Structure>],
                    paths: [], barriers: [{ x: 22, y: 25, hits: 150_000, type: STRUCTURE_RAMPART }],
                },
            },
        });
        expect(cmd.show('c1')).toContain([
            '  target: seen 100 ticks ago; the scout step will end at once',
            '  objectives: 1 of 2 left (1 spawn)',
            '  breach: 1 rampart · 150k hits · ~120 ticks at 25 WORK',
            '  ! 1 objective out of reach, even through walls',
            '  meeting point: W2N1 5,25 (route W2N1 → W3N1, in from the right)',
        ].join('\n'));
    });
});

describe('cmd.campaign.start, pause, resume, abort', () => {
    test('start checks, then deploys from the start node; survivors count', () => {
        const { cmd, memory } = setup();
        cmd.new('W3N3');
        memory.creeps = { old1: { taskName: 'x', baseRoomName: 'W1N1', campaign: 'c1', unit: 'main', role: 'melee' } } as Memory['creeps'];
        expect(cmd.start('c1')).toBe('c1: deployment 1 started at scout, with 1 creeps left from before; it will scout the target first.');
        expect(memory.campaigns.c1).toMatchObject({
            status: 'active', deployments: 1, check: { problems: [] },
            deployment: { number: 1, startedAt: 1000, running: { id: 'scout', startedAt: 1000 }, creeps: ['old1'] },
        });
        expect(memory.journal.pending.map(e => `${e.kind} ${e.campaign} ${e.note}`))
            .toEqual(['campaignStart c1 deployment 1 from scout, with 1 creeps left from before']);
        expect(cmd.start('c1')).toBe('c1 is already deployed (deployment 1, running scout).');
        expect(cmd.unit('c1', 'main', { melee: 3 })).toBe('c1 is deployed: abort it before editing.');
    });

    test("start refuses a plan with problems, and steps that can't run yet", () => {
        const { cmd, memory } = setup();
        cmd.new('W3N3', { template: 'siege' });
        expect(cmd.start('c1')).toContain('✗ node dismantle: dismantle steps can\'t run yet');
        expect(memory.campaigns.c1.status).toBe('draft');
    });

    test('pause and resume: the pause does not count towards the time limits', () => {
        const { cmd, memory, setTick } = setup();
        cmd.new('W3N3');
        cmd.start('c1');
        setTick(1100);
        expect(cmd.pause('c1')).toContain('c1 paused');
        expect(memory.campaigns.c1.deployment?.pausedAt).toBe(1100);
        expect(cmd.pause('c1')).toBe('c1 is already paused (since t1100).');
        setTick(1400);
        expect(cmd.resume('c1')).toBe('c1 resumed after 300 ticks.');
        expect(memory.campaigns.c1.deployment).toMatchObject({ startedAt: 1300, running: { startedAt: 1300 } });
        expect(memory.campaigns.c1.deployment?.pausedAt).toBeUndefined();
        expect(cmd.resume('c1')).toBe('c1 isn\'t paused.');
    });

    test('abort: back to ready, with the deployment in the history', () => {
        const { cmd, memory, setTick } = setup();
        cmd.new('W3N3');
        expect(cmd.abort('c1')).toBe('c1 isn\'t deployed.');
        cmd.start('c1');
        setTick(1200);
        expect(cmd.abort('c1')).toContain('c1: deployment 1 aborted; back to ready.');
        expect(memory.campaigns.c1.status).toBe('ready');
        expect(memory.campaigns.c1.deployment).toBeUndefined();
        expect(memory.campaigns.c1.history).toMatchObject([{ number: 1, end: 'aborted', endedAt: 1200 }]);
        expect(cmd.show('c1')).toContain('last deployment: 1 · ended aborted at t1200 (aborted from the console)');
        // Deploying again counts on.
        cmd.start('c1');
        expect(memory.campaigns.c1.deployment?.number).toBe(2);
    });

    test('cancelling a deployed campaign records the deployment', () => {
        const { cmd, memory } = setup();
        cmd.new('W3N3');
        cmd.start('c1');
        cmd.cancel('c1');
        expect(memory.campaigns.c1).toMatchObject({ status: 'cancelled', endedAt: 1000, history: [{ end: 'cancelled' }] });
        expect(memory.journal.pending.map(e => e.kind)).toEqual(['campaignStart', 'campaignCancelled']);
    });

    test('show and list while deployed', () => {
        const { cmd } = setup();
        cmd.new('W3N3');
        cmd.start('c1');
        expect(cmd.list()).toContain('c1 W3N3 [active: deployment 1, scout] assault');
        expect(cmd.show('c1')).toContain('  deployment 1 since t1000 (0 ticks): scout for 0 ticks\n  creeps: 0 alive, 0 spawned, 0 lost');
    });
});

describe('cmd.attack (cmd.campaign.attack)', () => {
    test('an assault campaign, sized by hand, checked and started', () => {
        const { cmd, memory } = setup();
        const out = cmd.attack('W3N3', { size: 4 });
        expect(out).toMatch(/^Attack on W3N3: campaign c1 \(assault, led by W1N1\)\.\nc1: deployment 1 started at scout/);
        expect(memory.campaigns.c1).toMatchObject({ status: 'active', template: 'assault', units: { main: { melee: 2, ranged: 1, healer: 1 } } });
        expect(cmd.attack('W3N3')).toBe('Campaign c1 already targets W3N3 [active]: cmd.campaign.show(\'c1\').');
        expect(cmd.attack('W4N4', { size: 20 })).toContain('Size must be a whole number');
    });

    test('works detached, as cmd.attack', () => {
        const { cmd } = setup();
        const attack = cmd.attack;
        expect(attack('W3N3', { base: 'W9N9' })).toContain('campaign c1 (assault, led by W9N9)');
    });
});
