import { describe, expect, test } from '@jest/globals';
import { worldOf } from 'testing/builders/world';
import { aRoom } from 'testing/builders/room_snapshot_builder';
import { RoomIntel } from 'intel/types';
import { TerrainView } from 'snapshot/world';
import { isSafeToMeet, MEETING_DEPTH, MEETING_HOSTILE_MEMORY, meetingTile, planApproach } from './meeting';

const TICK = 10_000;

function intel(overrides: Partial<RoomIntel> = {}): RoomIntel {
    return { lastSeen: TICK - 100, sources: [], keeperLairs: 0, hostileCombatCreeps: 0, ...overrides };
}

// W1N1 → W2N1 → W3N1, heading west.
const world = (opts: Parameters<typeof worldOf>[1] = {}) =>
    worldOf([aRoom('W1N1').withTick(TICK).build()], { routes: { 'W1N1>W3N1': ['W2N1', 'W3N1'] }, ...opts });

describe('planApproach', () => {
    test('meets in the room before the target, near the exit toward it', () => {
        const approach = planApproach(world(), {}, 'W1N1', 'W3N1');
        expect(approach).toMatchObject({ plannedAt: TICK, from: 'W1N1', route: ['W2N1', 'W3N1'], entrance: 'right' });
        expect(approach.meeting).toMatchObject({ roomName: 'W2N1', x: MEETING_DEPTH });
    });

    test('steps back along the route past rooms that are not safe', () => {
        const approach = planApproach(world(), { W2N1: intel({ hostileTowers: 1 }) }, 'W1N1', 'W3N1');
        expect(approach.meeting).toMatchObject({ roomName: 'W1N1', x: MEETING_DEPTH });
        // Still entering the target from the room before it.
        expect(approach.entrance).toBe('right');
    });

    test("routes around other players' rooms, but not the target", () => {
        const w = world({ routes: { 'W1N1>W3N1': ['W2N1', 'W3N1'] } });
        const theirs = { W3N1: intel({ controller: { x: 1, y: 1, level: 5, owner: 'them' } }) };
        expect(planApproach(w, theirs, 'W1N1', 'W3N1').route).toEqual(['W2N1', 'W3N1']);
        const blocked = { W2N1: intel({ controller: { x: 1, y: 1, level: 5, owner: 'them' } }) };
        expect(planApproach(w, blocked, 'W1N1', 'W3N1')).toEqual({ plannedAt: TICK, from: 'W1N1', route: [] });
    });
});

describe('isSafeToMeet', () => {
    test.each([
        ['no intel', undefined, true],
        ['an empty room', intel(), true],
        ['my own room', intel({ controller: { x: 1, y: 1, level: 3, owner: 'me' } }), true],
        ["someone else's room", intel({ controller: { x: 1, y: 1, level: 3, owner: 'them' } }), false],
        ['a keeper room', intel({ keeperLairs: 3 }), false],
        ['armed towers', intel({ hostileTowers: 1 }), false],
        ['fighters seen recently', intel({ hostilesLastSeen: TICK - 10 }), false],
        ['fighters seen long ago', intel({ hostilesLastSeen: TICK - MEETING_HOSTILE_MEMORY }), true],
    ])('%s', (_name, roomIntel, safe) => {
        expect(isSafeToMeet(roomIntel, 'me', TICK)).toBe(safe);
    });
});

describe('meetingTile', () => {
    test('near the middle of the widest exit', () => {
        // The left edge is wall except y 30-39 (and a single tile at 5).
        const terrain: TerrainView = { isWall: (x, y) => x === 0 && !(y >= 30 && y <= 39) && y !== 5, isSwamp: () => false };
        const tile = meetingTile(terrain, 'left')!;
        expect(tile.x).toBe(MEETING_DEPTH);
        expect(Math.abs(tile.y - 34.5)).toBeLessThanOrEqual(1);
    });

    test('keeps clear of walls', () => {
        // A wall block right where the middle would be.
        const terrain: TerrainView = {
            isWall: (x, y) => x >= 3 && x <= 8 && y >= 20 && y <= 29,
            isSwamp: () => false,
        };
        const tile = meetingTile(terrain, 'left')!;
        expect(tile.y < 18 || tile.y > 31).toBe(true);
    });

    test('none on a side with no exits', () => {
        expect(meetingTile({ isWall: (x) => x === 49, isSwamp: () => false }, 'right')).toBeUndefined();
    });
});
