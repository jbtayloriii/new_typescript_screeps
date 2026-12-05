import { describe, expect, test } from '@jest/globals';
import {
    FIRST_MINER_PRIORITY, HARVESTER_BODY, HARVESTER_PRIORITY, isMiner, isRetiring, LINK_MINER_BODY, linkMining, MINER_BODY,
    minerBody, minersAtWork, mineTask, needsHauling, REPLACEMENT_MINER_PRIORITY, SMALL_MINER_BODY,
} from './mine_task';
import { aRoom, energy, RoomSnapshotBuilder } from 'testing/builders/room_snapshot_builder';
import { aBaseMemory, aTaskContext } from 'testing/builders/context';
import { MineTaskMemory, TaskMemory } from './types';
import { WorkerState } from './behaviors';

const SOURCE = 'src1' as Id<Source>;
const TILE = { x: 21, y: 21 };
const minerParts = { [WORK]: 5, [MOVE]: 1 };
const miner = (extra = {}) => ({ memory: { taskName: 'm', baseRoomName: 'W1N1' }, activeParts: minerParts, ...extra });
const harvester = (extra: Partial<CreepMemory> = {}) =>
    ({ memory: { taskName: 'm', baseRoomName: 'W1N1', ...extra }, activeParts: { [WORK]: 1, [CARRY]: 1, [MOVE]: 1 } });
const task: MineTaskMemory = { name: 'm', roomName: 'W1N1', type: 'mine', sourceId: SOURCE, containerTile: TILE };
const haulTask: TaskMemory = { name: 'haul', roomName: 'W1N1', type: 'haul' };

/** A room with the source (RCL 2 unless given); `rich` rooms can afford the full miner. */
function room(opts: { rich?: boolean, openSpots?: number, rcl?: number } = {}): RoomSnapshotBuilder {
    const builder = aRoom().withRcl(opts.rcl ?? 2).withSource(20, 20, { id: SOURCE, openSpots: opts.openSpots ?? 8 });
    return opts.rich ? builder.withEnergy(550, 550) : builder.withEnergy(300, 300);
}

function ctx(builder: RoomSnapshotBuilder, t: MineTaskMemory = task) {
    const home = builder.build();
    return aTaskContext(home, {
        creeps: home.creepsPresent.filter(c => c.memory.taskName === t.name),
        baseTasks: [t, haulTask],
        baseMemory: aBaseMemory({ sourceDistances: { [SOURCE]: 10 } }),
    });
}

describe('isRetiring', () => {
    const creep = (ticksToLive?: number) => aRoom().withMyCreep('c', 1, 1, { activeParts: minerParts, ticksToLive }).build().creepsPresent[0];

    test('is true when remaining life is less than spawn time plus the walk', () => {
        // 6 parts × 3 ticks to spawn + 10 tiles × 5 ticks per tile = 68
        expect(isRetiring(creep(67), 10)).toBe(true);
        expect(isRetiring(creep(68), 10)).toBe(false);
        expect(isRetiring(creep(undefined), 10)).toBe(false);
    });
});

describe('mineTask.getSpawnRequests at RCL 1', () => {
    test('requests harvesters, the first urgent', () => {
        expect(mineTask.getSpawnRequests(task, ctx(room({ rcl: 1 })))).toEqual([
            { taskName: 'm', priority: HARVESTER_PRIORITY, body: HARVESTER_BODY, urgent: true },
            { taskName: 'm', priority: HARVESTER_PRIORITY - 10, body: HARVESTER_BODY, urgent: false },
        ]);
    });

    test('never more harvesters than the source has open tiles', () => {
        expect(mineTask.getSpawnRequests(task, ctx(room({ rcl: 1, openSpots: 1 })))).toHaveLength(1);
        expect(mineTask.getSpawnRequests(task, ctx(room({ rcl: 1, openSpots: 1 }).withMyCreep('h', 19, 19, harvester())))).toEqual([]);
    });
});

describe('mineTask.getSpawnRequests from RCL 2, before the full miner is affordable', () => {
    test('small miners share the source until their WORK adds up to 5', () => {
        // At 300 capacity each is [WORK, WORK, MOVE] (2 WORK), the last sized to what's missing.
        expect(mineTask.getSpawnRequests(task, ctx(room()))).toEqual([
            { taskName: 'm', priority: FIRST_MINER_PRIORITY, body: { ...SMALL_MINER_BODY, maxRepeats: 4 }, memory: { role: 'miner' } },
            { taskName: 'm', priority: REPLACEMENT_MINER_PRIORITY - 1, body: { ...SMALL_MINER_BODY, maxRepeats: 2 }, memory: { role: 'miner' } },
            { taskName: 'm', priority: REPLACEMENT_MINER_PRIORITY - 2, body: { ...SMALL_MINER_BODY, maxRepeats: 0 }, memory: { role: 'miner' } },
        ]);
    });

    test('one miner per open tile: a single-tile source gets one', () => {
        // W11S12's only source had one open tile.
        expect(mineTask.getSpawnRequests(task, ctx(room({ openSpots: 1 })))).toEqual([
            { taskName: 'm', priority: FIRST_MINER_PRIORITY, body: { ...SMALL_MINER_BODY, maxRepeats: 4 }, memory: { role: 'miner' } },
        ]);
        const working = room({ openSpots: 1 }).withMyCreep('a', 21, 21, miner({ activeParts: { [WORK]: 2, [MOVE]: 1 }, ticksToLive: 1000 }));
        expect(mineTask.getSpawnRequests(task, ctx(working))).toEqual([]);
    });

    test('counts the WORK of the miners already working', () => {
        const one = room().withMyCreep('a', 21, 21, miner({ activeParts: { [WORK]: 2, [MOVE]: 1 }, ticksToLive: 1000 }));
        expect(mineTask.getSpawnRequests(task, ctx(one))).toEqual([
            { taskName: 'm', priority: REPLACEMENT_MINER_PRIORITY, body: { ...SMALL_MINER_BODY, maxRepeats: 2 }, memory: { role: 'miner' } },
            { taskName: 'm', priority: REPLACEMENT_MINER_PRIORITY - 1, body: { ...SMALL_MINER_BODY, maxRepeats: 0 }, memory: { role: 'miner' } },
        ]);
    });
});

describe('minerBody', () => {
    test('the full miner once affordable, else a small one capped to the WORK still missing', () => {
        expect(minerBody(550, 5)).toBe(MINER_BODY);
        expect(minerBody(550, 3)).toEqual({ ...SMALL_MINER_BODY, maxRepeats: 2 });
        expect(minerBody(300, 5)).toEqual({ ...SMALL_MINER_BODY, maxRepeats: 4 });
    });
});

describe('minersAtWork', () => {
    test('true once a miner of one of the base\'s mine tasks is out of the spawn', () => {
        expect(minersAtWork([task], room().withMyCreep('h', 21, 21, harvester()).build())).toBe(false);
        expect(minersAtWork([task], room().withMyCreep('a', 21, 21, miner({ spawning: true })).build())).toBe(false);
        expect(minersAtWork([task], room().withMyCreep('a', 21, 21, miner()).build())).toBe(true);
        expect(minersAtWork([], room().withMyCreep('a', 21, 21, miner()).build())).toBe(false);
    });
});

describe('mineTask.getSpawnRequests once a miner is affordable', () => {
    test('requests the first miner at top priority when nobody works the source', () => {
        expect(mineTask.getSpawnRequests(task, ctx(room({ rich: true })))).toEqual([
            { taskName: 'm', priority: FIRST_MINER_PRIORITY, body: MINER_BODY, memory: { role: 'miner' } },
        ]);
    });

    test('while harvesters work the source, the miner is a lower-priority replacement', () => {
        expect(mineTask.getSpawnRequests(task, ctx(room({ rich: true }).withMyCreep('h', 19, 19, harvester())))).toEqual([
            expect.objectContaining({ priority: REPLACEMENT_MINER_PRIORITY, body: MINER_BODY }),
        ]);
    });

    test('requests nothing while a miner has plenty of life left, and a replacement early', () => {
        expect(mineTask.getSpawnRequests(task, ctx(room({ rich: true }).withMyCreep('a', 21, 21, miner({ ticksToLive: 1000 }))))).toEqual([]);
        expect(mineTask.getSpawnRequests(task, ctx(room({ rich: true }).withMyCreep('a', 21, 21, miner({ ticksToLive: 30 }))))).toEqual([
            expect.objectContaining({ priority: REPLACEMENT_MINER_PRIORITY }),
        ]);
    });

    test('on collapse (nobody here, not enough energy for a miner), requests an urgent harvester', () => {
        const collapsed = aRoom().withRcl(3).withEnergy(100, 800).withSource(20, 20, { id: SOURCE });
        expect(mineTask.getSpawnRequests(task, ctx(collapsed))).toEqual([
            { taskName: 'm', priority: HARVESTER_PRIORITY, body: HARVESTER_BODY, urgent: true },
        ]);
    });
});

describe('mineTask.decide: harvesters', () => {
    test('walk their energy back while there is no container (or no hauler)', () => {
        const c = ctx(room().withSpawn(10, 10, { energy: 0 })
            .withMyCreep('h', 11, 11, { ...harvester({ state: WorkerState.WORKING }), store: energy(50) }));
        expect(mineTask.decide(task, c)).toContainEqual(
            { kind: 'transfer', creepName: 'h', targetId: c.home.structures[0].id, resource: RESOURCE_ENERGY });
    });

    test('park on the container and keep harvesting once a hauler exists, even when full', () => {
        const c = ctx(room().withStructure(STRUCTURE_CONTAINER, 21, 21, { owner: 'none' })
            .withMyCreep('h', 21, 21, { ...harvester({ state: WorkerState.WORKING }), store: energy(50) })
            .withMyCreep('hauler', 30, 30, { memory: { taskName: 'haul', baseRoomName: 'W1N1' } }));
        expect(mineTask.decide(task, c)).toEqual([{ kind: 'harvest', creepName: 'h', targetId: SOURCE }]);
    });

    test('without a hauler, a harvester on the container still delivers its own energy', () => {
        const c = ctx(room().withSpawn(10, 10, { energy: 0 }).withStructure(STRUCTURE_CONTAINER, 21, 21, { owner: 'none' })
            .withMyCreep('h', 21, 21, { ...harvester({ state: WorkerState.WORKING }), store: energy(50) }));
        expect(mineTask.decide(task, c)[0]).toMatchObject({ kind: 'move', creepName: 'h' });
    });

    test('only one harvester parks; the other keeps walking', () => {
        const c = ctx(room().withStructure(STRUCTURE_CONTAINER, 21, 21, { owner: 'none' })
            .withMyCreep('h1', 15, 15, harvester({ state: WorkerState.GATHERING }))
            .withMyCreep('h2', 21, 21, harvester({ state: WorkerState.GATHERING }))
            .withMyCreep('hauler', 30, 30, { memory: { taskName: 'haul', baseRoomName: 'W1N1' } }));
        const intents = mineTask.decide(task, c);
        // h2 is on the tile, so it parks; h1 walks to the source to harvest.
        expect(intents).toContainEqual({ kind: 'harvest', creepName: 'h2', targetId: SOURCE });
        expect(intents).toContainEqual(expect.objectContaining({ kind: 'move', creepName: 'h1', range: 1 }));
    });

    test('are released once a miner works the source', () => {
        const c = ctx(room({ rich: true }).withMyCreep('a', 21, 21, miner()).withMyCreep('h', 19, 19, harvester()));
        expect(mineTask.decide(task, c)).toContainEqual({ kind: 'setCreepMemory', creepName: 'h', patch: { taskName: '' } });
    });
});

describe('mineTask.decide: miners', () => {
    test('walk to the container tile, then harvest', () => {
        const walking = ctx(room({ rich: true }).withStructure(STRUCTURE_CONTAINER, 21, 21, { owner: 'none' }).withMyCreep('a', 10, 10, miner()));
        expect(mineTask.decide(task, walking)).toEqual([
            { kind: 'move', creepName: 'a', target: { x: 21, y: 21, roomName: 'W1N1' }, range: 0 },
        ]);
        const parked = ctx(room({ rich: true }).withStructure(STRUCTURE_CONTAINER, 21, 21, { owner: 'none' }).withMyCreep('a', 21, 21, miner()));
        expect(mineTask.decide(task, parked)).toEqual([{ kind: 'harvest', creepName: 'a', targetId: SOURCE }]);
    });

    test('a replacement mines from beside the tile while the old miner still holds it', () => {
        const c = ctx(room({ rich: true }).withStructure(STRUCTURE_CONTAINER, 21, 21, { owner: 'none' })
            .withMyCreep('old', 21, 21, miner()).withMyCreep('new', 19, 19, miner()));
        expect(mineTask.decide(task, c)).toEqual([
            { kind: 'harvest', creepName: 'old', targetId: SOURCE },
            { kind: 'harvest', creepName: 'new', targetId: SOURCE },
        ]);
    });

    test('without a known tile, mine from anywhere next to the source', () => {
        const c = ctx(room({ rich: true }).withMyCreep('a', 10, 10, miner()), { ...task, containerTile: undefined });
        expect(mineTask.decide({ ...task, containerTile: undefined }, c)).toEqual([
            { kind: 'move', creepName: 'a', target: c.home.sources[0].pos, range: 1 },
        ]);
    });

    test('wait instead of harvesting an empty source', () => {
        const c = ctx(aRoom().withRcl(2).withEnergy(550, 550).withSource(20, 20, { id: SOURCE, energy: 0 })
            .withStructure(STRUCTURE_CONTAINER, 21, 21, { owner: 'none' }).withMyCreep('a', 21, 21, miner()));
        expect(mineTask.decide(task, c)).toEqual([]);
    });
});

describe('mineTask container site', () => {
    const site = { kind: 'createConstructionSite', pos: { x: 21, y: 21, roomName: 'W1N1' }, structureType: STRUCTURE_CONTAINER };

    test('placed from RCL 2 when the container and its site are both missing', () => {
        expect(mineTask.decide(task, ctx(room()))).toEqual([site]);
        expect(mineTask.decide(task, ctx(room().withConstructionSite(STRUCTURE_CONTAINER, 21, 21)))).toEqual([]);
        const rcl1 = aRoom().withRcl(1).withSource(20, 20, { id: SOURCE });
        expect(mineTask.decide(task, ctx(rcl1))).toEqual([]);
    });
});

describe('needsHauling', () => {
    test('when the container exists or a miner works the source', () => {
        expect(needsHauling(task, room().build())).toBe(false);
        expect(needsHauling(task, room().withStructure(STRUCTURE_CONTAINER, 21, 21, { owner: 'none' }).build())).toBe(true);
        expect(needsHauling(task, room().withMyCreep('a', 19, 19, miner()).build())).toBe(true);
    });
});

describe('link mining', () => {
    // The container tile is 21,21; the source link is next to it at 20,22 (out of the controller's range 3).
    const linkParts = { [WORK]: 5, [CARRY]: 1, [MOVE]: 1 };
    const linkMiner = (stored: number, extra = {}) =>
        miner({ memory: { taskName: 'm', baseRoomName: 'W1N1', role: 'miner' }, activeParts: linkParts, store: energy(stored, 50), ...extra });
    const withLink = (linkEnergy = 0) => aRoom().withRcl(5).withEnergy(1800, 1800)
        .withSource(20, 20, { id: SOURCE })
        .withStructure(STRUCTURE_CONTAINER, 21, 21, { owner: 'none' })
        .withStructure(STRUCTURE_LINK, 20, 22, { id: 'link' as Id<Structure>, store: energy(linkEnergy, 800) });

    test('a source with a link gets a miner with a CARRY part', () => {
        expect(minerBody(1800, 5, true)).toEqual(LINK_MINER_BODY);
        expect(minerBody(1800, 5, false)).toEqual(MINER_BODY);
        expect(mineTask.getSpawnRequests(task, ctx(withLink()))).toEqual([
            { taskName: 'm', priority: FIRST_MINER_PRIORITY, body: LINK_MINER_BODY, memory: { role: 'miner' } },
        ]);
    });

    test('miners are known by their role, or by having no CARRY', () => {
        const home = withLink().withMyCreep('l', 21, 21, linkMiner(0)).withMyCreep('old', 19, 19, miner())
            .withMyCreep('h', 19, 21, harvester()).build();
        expect(home.creepsPresent.map(isMiner)).toEqual([true, true, false]);
    });

    test('transfers into the link as it harvests, once the next harvest would not fit', () => {
        // 5 WORK harvest 10 a tick: at 40 of 50 the next harvest still fits, at 41 it doesn't.
        const intentsAt = (stored: number, linkEnergy = 0) =>
            mineTask.decide(task, ctx(withLink(linkEnergy).withMyCreep('a', 21, 21, linkMiner(stored))));
        expect(intentsAt(39)).toEqual([{ kind: 'harvest', creepName: 'a', targetId: SOURCE }]);
        expect(intentsAt(40)).toEqual([
            { kind: 'harvest', creepName: 'a', targetId: SOURCE },
            { kind: 'transfer', creepName: 'a', targetId: 'link', resource: RESOURCE_ENERGY },
        ]);
        // A full link: keep harvesting; the rest drops into the container.
        expect(intentsAt(50, 800)).toEqual([{ kind: 'harvest', creepName: 'a', targetId: SOURCE }]);
    });

    test('the source no longer counts for hauling once a link miner works it', () => {
        expect(linkMining(task, withLink().withMyCreep('a', 21, 21, linkMiner(0)).build())).toBe(true);
        expect(linkMining(task, withLink().withMyCreep('a', 21, 21, miner()).build())).toBe(false);
        expect(linkMining(task, room().withMyCreep('a', 21, 21, linkMiner(0)).build())).toBe(false);
    });
});
