import { describe, expect, test } from '@jest/globals';
import { createTestMemory } from 'testing/memory';
import { COLORS, DrawCommand } from 'visuals/types';
import { campaignMarkers, isDisplayed } from './markers';
import { CampaignStore } from './store';
import { TARGET_MAX_AGE } from './target';
import { Campaign, TargetRecord } from './types';

const TARGET: TargetRecord = {
    seenAt: 1000,
    objectives: [
        { id: 'spawn1' as Id<Structure>, type: STRUCTURE_SPAWN, x: 25, y: 25, hits: 5000, rampartHits: 50_000, lastSeen: 1000 },
        { id: 'tower1' as Id<Structure>, type: STRUCTURE_TOWER, x: 20, y: 20, hits: 3000, lastSeen: 900, destroyedAt: 1000 },
    ],
    towers: [{ x: 3, y: 20, energy: 800 }],
    breach: {
        plannedAt: 1000, entrance: 'left', signature: 'x', breakTicks: 40, unreachable: [],
        barriers: [{ x: 22, y: 25, hits: 49_000, type: STRUCTURE_RAMPART }, { x: 25, y: 25, hits: 50_000, type: STRUCTURE_RAMPART }],
        paths: [[25 * 50 + 1, 25 * 50 + 2, 25 * 50 + 3]],
    },
    drainTiles: [{ x: 1, y: 48 }],
};

function campaign(patch: Partial<Campaign> = {}): Campaign {
    const store = new CampaignStore(createTestMemory());
    const c = store.add({
        targetRoom: 'W3N3', goal: { kind: 'spawnsTowers' }, leadBase: 'W1N3', helpers: 'auto',
        units: {}, plan: { start: 'scout', nodes: [] },
    }, 1);
    return store.update(c.id, patch)!;
}

const glyphs = (commands: readonly DrawCommand[] = []) =>
    commands.flatMap(c => c.kind === 'glyph' ? [c] : []);

describe('campaignMarkers', () => {
    test('nothing before scouting, without a meeting point', () => {
        expect(campaignMarkers(campaign(), 1000).size).toBe(0);
    });

    test('target room: barriers numbered in order, objectives, drain tiles, paths, tower ranges', () => {
        const commands = campaignMarkers(campaign({ target: TARGET }), 1000).get('W3N3')!;
        const texts = glyphs(commands).map(g => g.text);
        expect(texts).toEqual(expect.arrayContaining(['1', '49k', '2', '50k', 'S', '5k · R 50k', '✕', '◇']));
        expect(commands.filter(c => c.kind === 'line')).toHaveLength(1);
        expect(commands.find(c => c.kind === 'line')).toMatchObject({ points: [[1, 25], [2, 25], [3, 25]] });
        // Tower ranges 5 and 20, kept inside the room.
        const outlines = commands.flatMap(c => c.kind === 'outline' && c.color === COLORS.bad ? [c] : []);
        expect(outlines.map(o => [o.x, o.y, o.width, o.height])).toEqual([
            [-0.5, 14.5, 9, 11],
            [-0.5, -0.5, 24, 41],
        ]);
    });

    test('objectives fade once the target record is old', () => {
        const commands = campaignMarkers(campaign({ target: TARGET }), 1001 + TARGET_MAX_AGE).get('W3N3')!;
        const spawn = glyphs(commands).find(g => g.text === 'S')!;
        expect(spawn.opacity).toBeLessThan(0.5);
        expect(glyphs(commands).some(g => g.text.includes(`${1 + TARGET_MAX_AGE}t ago`))).toBe(true);
    });

    test('the meeting point: set by hand, or the approach', () => {
        const auto = campaign({ approach: { plannedAt: 1, from: 'W1N3', route: ['W2N3', 'W3N3'], meeting: { roomName: 'W2N3', x: 5, y: 20 } } });
        expect(glyphs(campaignMarkers(auto, 1000).get('W2N3')).map(g => g.text)).toEqual(['⚑', 'c1 meet']);
        const manual = campaign({ ...auto, meetingPoint: { roomName: 'W3N2', x: 25, y: 45 } });
        const markers = campaignMarkers(manual, 1000);
        expect(markers.has('W2N3')).toBe(false);
        expect(markers.has('W3N2')).toBe(true);
    });
});

describe('isDisplayed', () => {
    test('until the display expires', () => {
        expect(isDisplayed(campaign(), 10)).toBe(false);
        expect(isDisplayed(campaign({ display: { room: 'W1N3', until: 20 } }), 19)).toBe(true);
        expect(isDisplayed(campaign({ display: { room: 'W1N3', until: 20 } }), 20)).toBe(false);
    });
});
