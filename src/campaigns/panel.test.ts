import { describe, expect, test } from '@jest/globals';
import { COLORS } from 'visuals/types';
import { campaignPanel, campaignPanelsIn, roomsWithCampaignPanels } from './panel';
import { runCheck } from './plan';
import { fromTemplate } from './templates';
import { Campaign } from './types';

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
            'check: 4 problems at t400',
            '  ✗ node drain: starve steps can\'t run yet (docs/CAMPAIGNS.md "Suggested order", step 6)',
            '  ✗ node drain: unit bait isn\'t defined',
            '  ✗ node group: unit bait isn\'t defined',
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
