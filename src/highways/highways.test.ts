import { describe, expect, test } from '@jest/globals';
import { RoomIntel } from 'intel/types';
import { aRoom } from 'testing/builders/room_snapshot_builder';
import { worldOf, WorldOptions } from 'testing/builders/world';
import { HIGHWAY_MAX_ROOMS, HIGHWAY_REPLAN_INTERVAL, highwayRoomsNear, highwaysToCheck, knownPowerBanks, nextExit, pathExits, planHighwaySurvey } from './highways';

const intel = (overrides: Partial<RoomIntel> = {}): RoomIntel =>
    ({ lastSeen: 1, sources: [], keeperLairs: 0, hostileCombatCreeps: 0, ...overrides });
const owned = intel({ controller: { x: 25, y: 25, level: 5, owner: 'them' } });
const at = (roomName: string, x = 25, y = 25) => ({ x, y, roomName });

// W12S14 (base) - W11S14 - W10S14 - W10S13, and W12S13 - W11S13 - W10S13 as another way round.
const exits = {
    W12S14: ['W11S14', 'W12S13'], W11S14: ['W12S14', 'W10S14'], W10S14: ['W11S14', 'W10S13'],
    W12S13: ['W12S14', 'W11S13'], W11S13: ['W12S13', 'W10S13'], W10S13: ['W11S13', 'W10S14'],
};
const world = (tick = 100, opts: WorldOptions = {}) => worldOf([aRoom('W12S14').withTick(tick).withRcl(8).build()], { exits, ...opts });

describe('highwayRoomsNear', () => {
    test('finds highway rooms, closest first', () => {
        expect(highwayRoomsNear('W12S14', world(), {})).toEqual(['W10S14', 'W10S13']);
    });

    test("goes round other players' rooms, and leaves out rooms with no other way in", () => {
        expect(highwayRoomsNear('W12S14', world(), { W11S14: owned })).toEqual(['W10S13', 'W10S14']);
        expect(highwayRoomsNear('W12S14', world(), { W11S14: owned, W11S13: owned })).toEqual([]);
        expect(highwayRoomsNear('W12S14', world(), { W11S14: intel({ keeperLairs: 4 }), W11S13: owned })).toEqual([]);
        expect(highwayRoomsNear('W12S14', world(100, { roomStatus: { W10S13: 'closed', W10S14: 'closed' } }), {})).toEqual([]);
    });

    test('walks through my own rooms, and stops at the room limit', () => {
        const mine = intel({ controller: { x: 25, y: 25, level: 5, owner: 'me' } });
        expect(highwayRoomsNear('W12S14', world(), { W11S14: mine })).toContain('W10S14');
        const line = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`W10S${i + 1}`, [`W10S${i + 2}`]]));
        expect(highwayRoomsNear('W10S1', worldOf([aRoom('W10S1').build()], { exits: line }), {})).toHaveLength(HIGHWAY_MAX_ROOMS);
    });
});

describe('planHighwaySurvey', () => {
    const path = (...rooms: string[]) => ({ ticks: 100, exits: rooms.map(r => at(r, 49, 20)) });

    test('starts by queueing every room, then waits for the replan', () => {
        const first = planHighwaySurvey(undefined, 'W12S14', world(), {});
        expect(first).toEqual({ plannedAt: 100, queue: ['W10S14', 'W10S13'], paths: {} });
        expect(planHighwaySurvey(first, 'W12S14', world(101), {})).toBe(first);
    });

    test('a replan searches again only what is missing or now blocked', () => {
        const saved = { plannedAt: 100, queue: [], paths: { W10S14: path('W12S14', 'W11S14'), W10S13: path('W12S14', 'W12S13', 'W11S13') } };
        const later = world(100 + HIGHWAY_REPLAN_INTERVAL);
        expect(planHighwaySurvey(saved, 'W12S14', later, {})).toMatchObject({ queue: [], paths: saved.paths });
        const blocked = planHighwaySurvey(saved, 'W12S14', later, { W11S14: owned });
        expect(blocked.queue).toEqual(['W10S14']);
        expect(Object.keys(blocked.paths)).toEqual(['W10S13']);
    });
});

describe('following a path', () => {
    test('its exits are the last tile in each room', () => {
        expect(pathExits([at('W12S14', 48, 20), at('W12S14', 49, 21), at('W11S14', 0, 21), at('W11S14', 49, 5), at('W10S14', 0, 5)]))
            .toEqual([at('W12S14', 49, 21), at('W11S14', 49, 5)]);
    });

    test('heads for the exit of the current room, and for the target there or off the path', () => {
        const exits = [at('W12S14', 49, 21), at('W11S14', 49, 5)];
        expect(nextExit(at('W11S14', 0, 21), 'W10S14', exits)).toEqual(at('W11S14', 49, 5));
        expect(nextExit(at('W10S14'), 'W10S14', exits)).toBeNull();
        expect(nextExit(at('W9S9'), 'W10S14', exits)).toBeNull();
    });

    test('uses the last exit of a room the path leaves twice', () => {
        const exits = [at('W12S14', 49, 5), at('W12S13', 10, 49), at('W12S14', 49, 40)];
        expect(nextExit(at('W12S14'), 'W11S14', exits)).toEqual(at('W12S14', 49, 40));
    });
});

describe('checking rooms', () => {
    test('rooms due a look: never seen first (the closest), then the longest unseen', () => {
        const survey = { plannedAt: 1, queue: [], paths: Object.fromEntries(
            [['W10S1', 50], ['W10S2', 90], ['W10S3', 60], ['W10S4', 70]].map(([room, ticks]) => [room, { ticks: ticks as number, exits: [] }])) };
        const seen = { W10S1: intel({ lastSeen: 950 }), W10S3: intel({ lastSeen: 500 }) };
        expect(highwaysToCheck(survey, seen, 1000, 100)).toEqual(['W10S4', 'W10S2', 'W10S3']);
        expect(highwaysToCheck(undefined, seen, 1000, 100)).toEqual([]);
    });

    test('forgets banks after their last tick', () => {
        const bank = { id: 'b' as Id<Structure>, x: 1, y: 1, power: 1000, hits: 2000000, decaysAt: 600, openSpots: 3 };
        const seen = { W10S1: intel({ powerBanks: [bank] }) };
        expect(knownPowerBanks(seen, 'W10S1', 599)).toEqual([bank]);
        expect(knownPowerBanks(seen, 'W10S1', 600)).toEqual([]);
        expect(knownPowerBanks(seen, 'W10S2', 1)).toEqual([]);
    });
});
