import { describe, expect, test } from '@jest/globals';
import { decideBaseIntents } from './base_tick';
import { aRoom } from 'testing/builders/room_snapshot_builder';
import { aBaseMemory } from 'testing/builders/context';
import { worldOf } from 'testing/builders/world';
import { TaskMemory } from 'tasks/types';

describe('the base report', () => {
    const SOURCE = 'src1' as Id<Source>;
    const tasks: TaskMemory[] = [
        { name: 'm', roomName: 'W1N1', type: 'mine', sourceId: SOURCE, containerTile: { x: 21, y: 21 } },
        { name: 'u', roomName: 'W1N1', type: 'upgrade' },
        { name: 'rm', roomName: 'W1N1', type: 'remoteMine', targetRoom: 'W1N2', directiveId: 'd3' },
    ];

    function plan(report: boolean) {
        const home = aRoom().withTick(500).withRcl(2, { progress: 250, progressTotal: 1000 }).withEnergy(300, 550)
            .withSource(20, 20, { id: SOURCE, openSpots: 1 }).withSpawn(10, 10)
            .withMyCreep('h1', 19, 19, { memory: { taskName: 'm', baseRoomName: 'W1N1', state: 0 }, ticksToLive: 80 })
            .build();
        return decideBaseIntents({
            world: worldOf([home]), home, baseMemory: aBaseMemory(), tasks, creeps: home.creepsPresent, intel: {}, directives: {},
        }, { report });
    }

    test('is only built when asked for', () => {
        expect(plan(false).report).toBeUndefined();
    });

    test('summarizes the room, tasks and spawn queue', () => {
        const report = plan(true).report!;
        expect(report).toMatchObject({
            roomName: 'W1N1', tick: 500, rcl: 2, rclProgress: 0.25, energyAvailable: 300, energyCapacity: 550,
            spawns: { total: 1, busy: 0 },
        });

        const mine = report.tasks.find(t => t.type === 'mine')!;
        expect(mine).toMatchObject({ wanted: 2, detail: '1 tile, no container' });
        expect(mine.creeps).toEqual([{ name: 'h1', role: undefined, state: 0, ticksToLive: 80, spawning: false, miner: false }]);

        expect(report.tasks.find(t => t.type === 'remoteMine')).toMatchObject({ label: 'W1N2 (d3)' });
        expect(report.tasks.find(t => t.type === 'upgrade')!.detail).toMatch(/^WORK 0\/\d+$/);

        // The miner (550) is the top request, and the room only has 300 energy
        expect(report.spawnQueue[0]).toMatchObject({ taskName: 'm', taskType: 'mine', status: 'waiting', cost: 550 });
    });

    test('lists the creeps being spawned, most nearly done first', () => {
        const home = aRoom().withTick(500).withEnergy(300, 550).withSource(20, 20, { id: SOURCE, openSpots: 1 })
            .withSpawn(10, 10, { spawning: true, spawningCreep: { name: 'u_1', needTime: 27, remainingTime: 20 } })
            .withSpawn(12, 10, { spawning: true, spawningCreep: { name: 'm_1', needTime: 18, remainingTime: 5 } })
            .withMyCreep('u_1', 10, 10, { spawning: true, ticksToLive: undefined, activeParts: { [WORK]: 2, [CARRY]: 1, [MOVE]: 2 }, memory: { taskName: 'u', baseRoomName: 'W1N1' } })
            .withMyCreep('m_1', 12, 10, { spawning: true, ticksToLive: undefined, activeParts: { [WORK]: 5, [MOVE]: 1 }, memory: { taskName: 'm', baseRoomName: 'W1N1' } })
            .build();
        const { report } = decideBaseIntents({
            world: worldOf([home]), home, baseMemory: aBaseMemory(), tasks, creeps: home.creepsPresent, intel: {}, directives: {},
        }, { report: true });
        expect(report!.spawning).toEqual([
            { creepName: 'm_1', taskType: 'mine', body: [WORK, WORK, WORK, WORK, WORK, MOVE], needTime: 18, remainingTime: 5 },
            { creepName: 'u_1', taskType: 'upgrade', body: [WORK, WORK, CARRY, MOVE, MOVE], needTime: 27, remainingTime: 20 },
        ]);
        expect(report!.spawns).toEqual({ total: 2, busy: 2 });
    });
});
