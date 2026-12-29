import { describe, expect, test } from '@jest/globals';
import { bodyCost, countParts } from 'spawning/body';
import { unitParts } from './units';

describe('unitParts', () => {
    test('without TOUGH: the role\'s pattern, working parts before MOVE, HEAL last', () => {
        expect(unitParts('melee', false, 300)).toEqual([ATTACK, ATTACK, MOVE, MOVE]);
        expect(unitParts('healer', false, 1300)).toEqual([MOVE, MOVE, MOVE, MOVE, HEAL, HEAL, HEAL, HEAL]);
        expect(unitParts('dismantler', false, 300)).toEqual([WORK, WORK, MOVE, MOVE]);
    });

    test('TOUGH: one per 3 working parts for melee, in front, with a MOVE for every other part', () => {
        // 9 ATTACK would need 3 TOUGH and 12 MOVE: 1,350 energy.
        const body = unitParts('melee', true, 1300)!;
        expect(countParts(body)).toEqual({ [TOUGH]: 3, [ATTACK]: 8, [MOVE]: 11 });
        expect(body.slice(0, 3)).toEqual([TOUGH, TOUGH, TOUGH]);
        expect(body[body.length - 1]).toBe(MOVE);
        expect(bodyCost(body)).toBeLessThanOrEqual(1300);
    });

    test('TOUGH: one per 4 for healers, and HEAL stays last', () => {
        const body = unitParts('healer', true, 1300)!;
        expect(body).toEqual([TOUGH, MOVE, MOVE, MOVE, MOVE, MOVE, HEAL, HEAL, HEAL, HEAL]);
    });

    test('TOUGH: within 50 parts and the role\'s usual cap', () => {
        // 18 WORK + 6 TOUGH + 24 MOVE: 19 WORK would need 7 TOUGH and 26 MOVE, 52 parts.
        expect(countParts(unitParts('dismantler', true, 10000)!)).toEqual({ [TOUGH]: 6, [WORK]: 18, [MOVE]: 24 });
        expect(countParts(unitParts('melee', true, 10000)!)).toEqual({ [TOUGH]: 4, [ATTACK]: 10, [MOVE]: 14 });
    });

    test('null when not even one working part fits', () => {
        expect(unitParts('healer', true, 300)).toBeNull();
        expect(unitParts('healer', false, 250)).toBeNull();
    });
});
