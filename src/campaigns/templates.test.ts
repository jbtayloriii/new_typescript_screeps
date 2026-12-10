import { describe, expect, test } from '@jest/globals';
import { RoomIntel } from 'intel/types';
import { fromTemplate, mainUnit } from './templates';

const NONE = { attack: 0, ranged: 0, work: 0, heal: 0 };
const intel = (defense: Partial<NonNullable<RoomIntel['defense']>> = {}): RoomIntel => ({
    lastSeen: 1000, sources: [], keeperLairs: 0, hostileCombatCreeps: 0,
    defense: { towers: [], spawns: 1, ramparts: { count: 0 }, threat: NONE, storedEnergy: 0, ...defense },
});
const armed = (n: number) => Array.from({ length: n }, (_, i) => ({ x: i, y: i, energy: 1000 }));

describe('mainUnit', () => {
    test('undefended: dismantlers and a melee guard', () => {
        expect(mainUnit('assault', 'undefended', intel())).toEqual({ dismantler: 3, melee: 1 });
    });

    test('static: a healer per tower that can fire, up to 3', () => {
        expect(mainUnit('siege', 'static', intel({ towers: armed(2) }))).toEqual({ dismantler: 2, melee: 1, healer: 2 });
        expect(mainUnit('siege', 'static', intel({ towers: armed(6) }))).toEqual({ dismantler: 2, melee: 1, healer: 3 });
    });

    test('defended or unknown: today\'s squad, with dismantlers for a siege', () => {
        expect(mainUnit('assault', 'defended', intel())).toEqual({ melee: 2, ranged: 1, healer: 1 });
        expect(mainUnit('assault', 'unknown', undefined)).toEqual({ melee: 2, ranged: 1, healer: 1 });
        expect(mainUnit('siege', 'unknown', undefined)).toEqual({ dismantler: 2, melee: 1, ranged: 1, healer: 1 });
    });
});

describe('fromTemplate', () => {
    test('plans are straight lines from scout; drain adds bait healers', () => {
        expect(fromTemplate('assault', undefined, 0).plan.nodes.map(n => `${n.id}:${n.kind}`)).toEqual(['scout:scout', 'group:group', 'attack:attack']);
        expect(fromTemplate('siege', undefined, 0).plan.nodes.map(n => n.kind)).toEqual(['scout', 'group', 'dismantle']);
        const drain = fromTemplate('drain', intel({ towers: armed(1) }), 1000);
        expect(drain.plan.nodes.map(n => n.kind)).toEqual(['scout', 'starve', 'group', 'attack']);
        expect(drain.units).toEqual({ main: { dismantler: 2, melee: 1, healer: 1 }, bait: { healer: 2 } });
        expect(drain.profile).toBe('static');
    });

    test('each call returns its own copy of the plan', () => {
        const a = fromTemplate('assault', undefined, 0).plan;
        (a.nodes as unknown[]).length = 0;
        expect(fromTemplate('assault', undefined, 0).plan.nodes).toHaveLength(3);
    });
});
