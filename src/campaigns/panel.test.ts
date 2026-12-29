import { describe, expect, test } from '@jest/globals';
import { COLORS } from 'visuals/types';
import { campaignPanel, campaignPanelsIn, roomsWithCampaignPanels } from './panel';
import { runCheck } from './plan';
import { fromTemplate } from './templates';
import { Campaign } from './types';
import { aCampaign, deployedAt } from 'testing/builders/campaign';
import { formatAssault, formatDeployment, formatSpawns } from './format';

function campaign(overrides: Partial<Campaign> = {}): Campaign {
    const { plan, units } = fromTemplate('drain', undefined, 0);
    return {
        id: 'c1', targetRoom: 'W3N3', status: 'draft', createdAt: 0, template: 'drain', goal: { kind: 'spawnsTowers' },
        leadBase: 'W1N1', helpers: 'auto', units, plan, ...overrides,
    };
}

describe('campaignPanel', () => {
    test('the goal, the plan with the start marked and where units spawn, the units, the check', () => {
        const panel = campaignPanel(campaign(), 500);
        expect(panel.title).toBe('c1 drain → W3N3 · draft · tick 500');
        expect(panel.rows.map(r => r.text)).toEqual([
            'goal: spawns + towers · led by W1N1',
            'target: not seen yet; the scout step will scout it',
            'meeting point: planned next tick',
            'Plan',
            '▸ scout   scout             success → drain',
            '○ drain   starve bait       success, failed, stalled, ignored → group  (spawns bait)',
            '○ group   group main+bait   success → attack  (spawns main)',
            '○ attack  attack main+bait  success → ready',
            'Units',
            '  main    2 melee, 1 ranged, 1 healer',
            '  bait    2 healer',
            'check: not run',
        ]);
        expect(panel.rows[panel.rows.length - 1].color).toBe(COLORS.dim);
    });

    test('a passing check is green; problems are red and listed', () => {
        const ok = campaign({ status: 'ready', ...fromTemplate('assault', undefined, 0) });
        const checked = campaignPanel({ ...ok, check: runCheck(ok, 400) }, 500);
        expect(checked.rows[checked.rows.length - 1]).toEqual({ text: 'check: ok at t400', color: COLORS.good });

        const bad = campaign({ units: { main: { melee: 1 } } });
        const rows = campaignPanel({ ...bad, check: runCheck(bad, 400) }, 500).rows;
        expect(rows.filter(r => r.color === COLORS.bad).map(r => r.text)).toEqual([
            'check: 3 problems at t400',
            '  ✗ node drain: unit bait isn\'t defined',
            '  ✗ node group: unit bait isn\'t defined',
            '  ✗ node attack: unit bait isn\'t defined',
        ]);
    });
});

describe('which rooms show which panels', () => {
    test('only campaigns whose panel is on in that room, until it expires', () => {
        const shown = [
            campaign({ id: 'c1', display: { room: 'W1N1', until: 600 } }),
            campaign({ id: 'c2', display: { room: 'W3N3', until: 600 } }),
            campaign({ id: 'c3' }),
        ];
        expect(campaignPanelsIn(shown, 'W1N1', 500).map(p => p.title)).toEqual(['c1 drain → W3N3 · draft · tick 500']);
        expect(campaignPanelsIn(shown, 'W1N1', 600)).toEqual([]);
        expect([...roomsWithCampaignPanels(shown, 500)]).toEqual(['W1N1', 'W3N3']);
    });
});

describe('formatSpawns', () => {
    const slots = {
        plannedAt: 100, readyAt: 400, slots: [
            { id: '2', unit: 'main', role: 'melee' as const, base: 'W2N1', startAt: 200 },
            { id: '1', unit: 'main', role: 'healer' as const, base: 'W1N1', startAt: 100 },
            { id: '3', unit: 'main', role: 'melee' as const, base: 'W1N1', startAt: 190 },
        ],
    };

    test("the running node's slots, by base, in the deployment lines and so the panel", () => {
        const c = deployedAt(aCampaign(), { id: 'group', spawns: slots }, 100);
        const line = 'spawning: ready ~t400 · W1N1 healer now, melee in 40 · W2N1 melee in 50';
        expect(formatSpawns(c, 150)).toBe(line);
        expect(campaignPanel(c, 150).rows.map(r => r.text)).toContain(line);
        expect(formatSpawns(deployedAt(aCampaign(), { id: 'group' }, 100), 150)).toBeUndefined();
    });

    test('slots spawning ahead for a later node get their own line', () => {
        const c = deployedAt(aCampaign(), { id: 'group', formed: true }, 100, { ahead: { node: 'attack', spawns: slots } });
        expect(formatDeployment(c, 150)).toContain('spawning ahead for attack: ready ~t400 · W1N1 healer now, melee in 40 · W2N1 melee in 50');
    });

    test("during the safe mode wait, the interrupted node's", () => {
        const c = deployedAt(aCampaign(), { id: '(safe mode)' }, 100, { interrupted: { id: 'attack', startedAt: 90, spawns: slots } });
        expect(formatSpawns(c, 300)).toBe('spawning: ready ~t400 · W1N1 healer now, melee now · W2N1 melee now');
    });
});

describe('formatAssault', () => {
    test('retreats with the reason, pulled back members while engaged; nothing for other kinds', () => {
        expect(formatAssault('attack', { mode: 'retreat', retreats: 2, stalls: 1, why: 'm1 at 25% with no healer in reach' }))
            .toBe('retreating to heal (2 so far, 1 without progress): m1 at 25% with no healer in reach');
        expect(formatAssault('dismantle', { mode: 'engage', retreats: 0, stalls: 0, pulled: 'h1,m1' })).toBe('engaged · pulled back to heal: h1, m1');
        expect(formatAssault('attack', { mode: 'engage', retreats: 0, stalls: 0 })).toBeUndefined();
        expect(formatAssault('starve', { mode: 'retreat', retreats: 1, stalls: 0 })).toBeUndefined();
    });
});
