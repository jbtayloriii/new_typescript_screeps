import { describe, expect, test } from '@jest/globals';
import { checkPlan, isCheckCurrent, planHash, reachableNodes, resolveEdge, runCheck, SAFE_MODE_WAIT, spawnPoints, successPath } from './plan';
import { Campaign, CampaignPlan, PlanNode } from './types';
import { fromTemplate, TEMPLATE_NAMES } from './templates';

const node = (id: string, kind: PlanNode['kind'], units: string[] = [], extra: Partial<PlanNode> = {}): PlanNode => ({ id, kind, units, ...extra });

function campaign(plan: CampaignPlan, overrides: Partial<Campaign> = {}): Campaign {
    return {
        id: 'c1', targetRoom: 'W3N3', status: 'draft', createdAt: 0, goal: { kind: 'spawnsTowers' },
        leadBase: 'W1N1', helpers: 'auto', units: { main: { melee: 2, healer: 1 } }, plan, ...overrides,
    };
}

const assault: CampaignPlan = {
    start: 'scout',
    nodes: [node('scout', 'scout'), node('group', 'group', ['main']), node('attack', 'attack', ['main'])],
};

describe('resolveEdge', () => {
    test('success goes to the next node in the list, then ready; failures go to ready; safe mode waits', () => {
        const [scout, , attack] = assault.nodes;
        expect(resolveEdge(assault, scout, 'success')).toBe('group');
        expect(resolveEdge(assault, attack, 'success')).toBe('ready');
        expect(resolveEdge(assault, scout, 'failed')).toBe('ready');
        expect(resolveEdge(assault, scout, 'timeout')).toBe('ready');
        expect(resolveEdge(assault, scout, 'safeMode')).toBe(SAFE_MODE_WAIT);
    });

    test('next overrides the defaults', () => {
        const retry = node('attack', 'attack', ['main'], { next: { failed: 'group', success: 'ready' } });
        const plan = { ...assault, nodes: [assault.nodes[0], assault.nodes[1], retry] };
        expect(resolveEdge(plan, retry, 'failed')).toBe('group');
        expect(resolveEdge(plan, retry, 'timeout')).toBe('ready');
    });
});

describe('graph helpers', () => {
    const drain = fromTemplate('drain', undefined, 0).plan;

    test('reachable nodes follow every edge', () => {
        const plan: CampaignPlan = { ...assault, nodes: [...assault.nodes, node('spare', 'wait', [], { params: { ticks: 10 } })] };
        // The attack's success goes to the next node in the list: spare.
        expect([...reachableNodes(plan)]).toEqual(['scout', 'group', 'attack', 'spare']);
        const island: CampaignPlan = { ...assault, nodes: [...assault.nodes.slice(0, 2), node('attack', 'attack', ['main'], { next: { success: 'ready' } }), node('spare', 'wait')] };
        expect(reachableNodes(island).has('spare')).toBe(false);
    });

    test('the success path, and where each unit spawns: the first node that uses it', () => {
        expect(successPath(drain).map(n => n.id)).toEqual(['scout', 'drain', 'group', 'attack']);
        expect([...spawnPoints(drain)]).toEqual([['drain', ['bait']], ['group', ['main']]]);
    });

    test('the success path stops at a loop', () => {
        const loop: CampaignPlan = { start: 'a', nodes: [node('a', 'wait', [], { next: { success: 'b' } }), node('b', 'wait', [], { next: { success: 'a' } })] };
        expect(successPath(loop).map(n => n.id)).toEqual(['a', 'b']);
    });
});

describe('checkPlan', () => {
    const problems = (c: Campaign) => checkPlan(c).problems;
    const warnings = (c: Campaign) => checkPlan(c).warnings;

    test('every template passes, apart from steps that can\'t run yet', () => {
        for (const template of TEMPLATE_NAMES) {
            const { plan, units } = fromTemplate(template, undefined, 0);
            const result = checkPlan(campaign(plan, { units }));
            expect(result.warnings).toEqual([]);
            expect(result.problems.filter(p => !p.includes('can\'t run yet'))).toEqual([]);
        }
        expect(checkPlan(campaign(fromTemplate('assault', undefined, 0).plan, { units: fromTemplate('assault', undefined, 0).units })))
            .toEqual({ problems: [], warnings: [] });
        expect(checkPlan(campaign(fromTemplate('siege', undefined, 0).plan, { units: fromTemplate('siege', undefined, 0).units })))
            .toEqual({ problems: [], warnings: [] });
        expect(problems(campaign(fromTemplate('drain', undefined, 0).plan, { units: fromTemplate('drain', undefined, 0).units })))
            .toEqual(['node drain: starve steps can\'t run yet (docs/CAMPAIGNS.md "Suggested order", step 6)']);
    });

    test('a dismantle node without healers, under towers that were last seen with energy', () => {
        const plan = { start: 'd', nodes: [node('d', 'dismantle', ['main'])] };
        const units = { main: { dismantler: 2, melee: 1 } };
        const towers = (energy: number) => ({ seenAt: 0, objectives: [], drainTiles: [], towers: [{ x: 1, y: 1, energy }, { x: 2, y: 2, energy }] });
        expect(warnings(campaign(plan, { units, target: towers(500) }))).toEqual(['node d: dismantle under 2 armed towers (last seen) without healers']);
        expect(warnings(campaign(plan, { units, target: towers(0) }))).toEqual([]);
        expect(warnings(campaign(plan, { units: { main: { ...units.main, healer: 1 } }, target: towers(500) }))).toEqual([]);
    });

    test('an empty plan, a missing start, duplicate ids', () => {
        expect(problems(campaign({ start: '', nodes: [] }))).toEqual(['the plan has no nodes']);
        expect(problems(campaign({ ...assault, start: 'nope' }))).toContain('the start node nope doesn\'t exist');
        const twice: CampaignPlan = { ...assault, nodes: [...assault.nodes, node('group', 'group', ['main'])] };
        expect(problems(campaign(twice))).toContain('more than one node is called group');
    });

    test('edges: unknown outcomes and targets, and resume with nothing to resume', () => {
        const bad = node('attack', 'attack', ['main'], { next: { sucess: 'ready', failed: 'regroup', timeout: 'resume' } });
        const result = problems(campaign({ ...assault, nodes: [assault.nodes[0], assault.nodes[1], bad] }));
        expect(result).toEqual([
            'node attack: attack has no outcome \'sucess\' (it has success, failed, timeout, safeMode)',
            'node attack: failed goes to regroup, which isn\'t a node',
            'node attack: timeout goes to resume, but no node has a safeMode edge, so nothing is ever interrupted',
        ]);
        // With a safeMode edge to a wait that resumes, it's fine.
        const ok: CampaignPlan = {
            start: 'scout',
            nodes: [
                node('scout', 'scout'), node('group', 'group', ['main']),
                node('attack', 'attack', ['main'], { next: { safeMode: 'hold', success: 'ready' } }),
                node('hold', 'wait', ['main'], { params: { untilSafeModeEnds: true }, next: { success: 'resume' } }),
            ],
        };
        expect(problems(campaign(ok))).toEqual([]);
    });

    test('units: undefined, missing, unused, and ignored by scouts', () => {
        const plan: CampaignPlan = { start: 'scout', nodes: [node('scout', 'scout', ['main']), node('group', 'group'), node('attack', 'attack', ['main', 'ghost'])] };
        const c = campaign(plan, { units: { main: { melee: 2 }, spare: { healer: 1 } } });
        expect(problems(c)).toEqual(['node group: group needs units', 'node attack: unit ghost isn\'t defined']);
        expect(warnings(c)).toEqual(['node scout: scout doesn\'t use units (main ignored)', 'unit spare isn\'t used by any node']);
    });

    test('roles: an attack that can\'t damage structures is a problem; a step without its usual roles is a warning', () => {
        const healers = campaign(assault, { units: { main: { healer: 3 } } });
        expect(problems(healers)).toContain('node attack: none of its units can damage structures');
        const siege: CampaignPlan = { start: 'scout', nodes: [node('scout', 'scout'), node('group', 'group', ['main']), node('dismantle', 'dismantle', ['main'])] };
        expect(warnings(campaign(siege))).toEqual(['node dismantle: dismantle is meant for dismantler, and its units have none']);
    });

    test('parameters: unknown keys, wrong types, a wait with nothing to wait for, quorum and timeout ranges', () => {
        const plan: CampaignPlan = {
            start: 'scout',
            nodes: [
                node('scout', 'scout', [], { params: { stay: 1 } }),
                node('pause', 'wait'),
                node('group', 'group', ['main'], { params: { quorum: 2, qorum: 1 }, timeout: -5 }),
                node('attack', 'attack', ['main']),
            ],
        };
        expect(problems(campaign(plan))).toEqual([
            'node scout: stay should be a boolean',
            'node pause: wait needs ticks, untilTick or untilSafeModeEnds',
            'node group: unknown parameter qorum (group takes quorum)',
            'node group: quorum is a fraction of the units, above 0 and up to 1',
            'node group: timeout should be a whole number of ticks',
        ]);
    });

    test('the goal: some reachable node must be able to meet it', () => {
        const noAttack: CampaignPlan = { start: 'scout', nodes: [node('scout', 'scout'), node('group', 'group', ['main'])] };
        expect(problems(campaign(noAttack))).toEqual([
            'no reachable node can meet the goal: it needs an attack or dismantle node with units that can damage structures',
        ]);
        expect(problems(campaign(assault, { goal: { kind: 'structures', types: [] } }))).toContain('the goal names no structure types');
    });

    test('unreachable nodes, and loops with no way out, are warnings', () => {
        const island: CampaignPlan = { ...assault, nodes: [...assault.nodes, node('spare', 'wait', [], { params: { ticks: 5 } })] };
        const unreachable = { ...island, nodes: island.nodes.map(n => n.id === 'attack' ? { ...n, next: { success: 'ready' } } : n) };
        expect(warnings(campaign(unreachable))).toEqual(['node spare can\'t be reached from scout']);

        const trap: CampaignPlan = {
            start: 'scout',
            nodes: [
                node('scout', 'scout', [], { next: { success: 'attack' } }),
                node('a', 'wait', [], { params: { ticks: 5 }, next: { success: 'b', failed: 'b', timeout: 'b' } }),
                node('b', 'wait', [], { params: { ticks: 5 }, next: { success: 'a', failed: 'a', timeout: 'a' } }),
                node('attack', 'attack', ['main'], { next: { success: 'a' } }),
            ],
        };
        expect(warnings(campaign(trap))).toEqual([
            'node a is in a loop that never reaches ready or the goal; only the time limit ends it',
            'node b is in a loop that never reaches ready or the goal; only the time limit ends it',
        ]);
    });
});

describe('saved checks', () => {
    test('a check is current until the plan changes', () => {
        const c = campaign(assault);
        const checked = { ...c, check: runCheck(c, 100) };
        expect(isCheckCurrent(checked)).toBe(true);
        expect(isCheckCurrent({ ...checked, units: { main: { melee: 3 } } })).toBe(false);
        expect(planHash(c)).toBe(planHash(campaign(assault)));
    });

    test('a check with problems is never current', () => {
        const c = campaign(assault, { units: {} });
        expect(isCheckCurrent({ ...c, check: runCheck(c, 100) })).toBe(false);
    });
});
