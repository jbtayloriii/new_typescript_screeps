import { describe, expect, test } from '@jest/globals';
import { Directive } from 'directives/types';
import { RoomIntel } from 'intel/types';
import { aBaseMemory, aTaskContext, TaskContextOptions } from 'testing/builders/context';
import { aRoom, RoomSnapshotBuilder } from 'testing/builders/room_snapshot_builder';
import { HIGHWAY_SCOUT_INTERVAL, highwayScoutTask, OBSERVE_INTERVAL } from './highway_scout_task';
import { SCOUT_BODY, SCOUT_PRIORITY } from './scout_task';
import { HighwayScoutTaskMemory } from './types';

const TICK = 5000;
const task: HighwayScoutTaskMemory = { name: 'h', roomName: 'W11S14', type: 'highwayScout', targetRoom: 'W11S14', directiveId: 'd1' };
const seen = (ago: number): RoomIntel => ({ lastSeen: TICK - ago, sources: [], keeperLairs: 0, hostileCombatCreeps: 0 });
const exit = { x: 49, y: 20, roomName: 'W11S14' };
const highways = { plannedAt: 1, queue: [], paths: { W10S14: { ticks: 60, exits: [exit] }, W10S15: { ticks: 110, exits: [exit] } } };
const home = (rcl = 8) => aRoom('W11S14').withTick(TICK).withRcl(rcl);
const ctx = (room: RoomSnapshotBuilder, opts: TaskContextOptions = {}) =>
    aTaskContext(room.build(), { baseMemory: aBaseMemory({ highways }), ...opts });

describe('highwayScoutTask with an observer', () => {
    const observing = (rcl = 8) => home(rcl).withStructure(STRUCTURE_OBSERVER, 10, 10, { id: 'obs' as Id<Structure> });

    test('looks at the room unseen for longest, and needs no scout', () => {
        const c = ctx(observing(), { intel: { W10S14: seen(200), W10S15: seen(300) } });
        expect(highwayScoutTask.decide(task, c)).toEqual([{ kind: 'observeRoom', observerId: 'obs', roomName: 'W10S15' }]);
        expect(highwayScoutTask.getSpawnRequests(task, ctx(observing()))).toEqual([]);
    });

    test('rests while every room was seen recently', () => {
        const c = ctx(observing(), { intel: { W10S14: seen(OBSERVE_INTERVAL - 1), W10S15: seen(1) } });
        expect(highwayScoutTask.decide(task, c)).toEqual([]);
    });

    test('an observer below RCL 8 does not work, so a scout goes', () => {
        expect(highwayScoutTask.decide(task, ctx(observing(7)))).toEqual([]);
        expect(highwayScoutTask.getSpawnRequests(task, ctx(observing(7)))).toHaveLength(1);
    });
});

describe('highwayScoutTask without an observer', () => {
    const fresh = { W10S14: seen(HIGHWAY_SCOUT_INTERVAL - 1), W10S15: seen(1) };

    test('sends one scout, only while a room is due', () => {
        expect(highwayScoutTask.getSpawnRequests(task, ctx(home()))).toEqual([{ taskName: 'h', priority: SCOUT_PRIORITY, body: SCOUT_BODY }]);
        expect(highwayScoutTask.getSpawnRequests(task, ctx(home().withMyCreep('s', 20, 20)))).toEqual([]);
        expect(highwayScoutTask.getSpawnRequests(task, ctx(home(), { intel: fresh }))).toEqual([]);
        expect(highwayScoutTask.getSpawnRequests(task, ctx(home(), { baseMemory: aBaseMemory() }))).toEqual([]);
    });

    const scoutAt = (roomName: string, targetRoom?: string) =>
        aRoom(roomName).withMyCreep('s', 5, 5, { memory: { taskName: 'h', baseRoomName: 'W11S14', targetRoom } }).build().creepsPresent;

    test('the scout leaves by the saved exit, then heads into the highway room', () => {
        expect(highwayScoutTask.decide(task, ctx(home(), { creeps: scoutAt('W11S14') }))).toEqual([
            { kind: 'move', creepName: 's', target: exit, range: 0 },
            { kind: 'setCreepMemory', creepName: 's', patch: { targetRoom: 'W10S14' } },
        ]);
        expect(highwayScoutTask.decide(task, ctx(home(), { creeps: scoutAt('W10S14', 'W10S14') }))).toEqual([
            { kind: 'move', creepName: 's', target: { x: 25, y: 25, roomName: 'W10S14' }, range: 20 },
        ]);
    });

    test('goes on to the next room once one is seen, and waits off the exits when none is due', () => {
        expect(highwayScoutTask.decide(task, ctx(home(), { creeps: scoutAt('W10S14', 'W10S14'), intel: { W10S14: seen(0) } })))
            .toContainEqual({ kind: 'setCreepMemory', creepName: 's', patch: { targetRoom: 'W10S15' } });
        expect(highwayScoutTask.decide(task, ctx(home(), { creeps: scoutAt('W10S14', 'W10S14'), intel: fresh }))).toEqual([
            { kind: 'move', creepName: 's', target: { x: 25, y: 25, roomName: 'W10S14' }, range: 20 },
            { kind: 'setCreepMemory', creepName: 's', patch: { targetRoom: undefined } },
        ]);
    });

    test('ends with its directive', () => {
        const d1: Directive = { id: 'd1', type: 'highwayScout', targetRoom: 'W11S14', source: 'auto', status: 'active', createdAt: 1 };
        expect(highwayScoutTask.isDone(task, ctx(home(), { directives: { d1 } }))).toBe(false);
        expect(highwayScoutTask.isDone(task, ctx(home(), { directives: { d1: { ...d1, status: 'cancelled' } } }))).toBe(true);
    });
});
