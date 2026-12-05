import { describe, expect, test } from '@jest/globals';
import { assignSpots, OVERFLOW_UPGRADER_ROLE, STATIC_UPGRADER_BODY, UPGRADER_BODY, upgradeTask } from './upgrade_task';
import { aRoom, energy, RoomSnapshotBuilder } from 'testing/builders/room_snapshot_builder';
import { aBaseMemory, aTaskContext } from 'testing/builders/context';
import { MyCreepSnapshot } from 'snapshot/types';
import { buildBody } from 'spawning/body';
import { WorkerState } from './behaviors';

const task = { name: 'u', roomName: 'W1N1', type: 'upgrade' as const };
// Controller at 25,25 (aRoom's default); the container 2 below it.
const CONTAINER = { x: 25, y: 27 };
const SPOTS = [CONTAINER, { x: 24, y: 26 }, { x: 26, y: 26 }];

function room(opts: { container?: boolean, containerEnergy?: number } = {}): RoomSnapshotBuilder {
    const b = aRoom().withRcl(4).withEnergy(800, 800).withSpawn(25, 40);
    return opts.container === false ? b
        : b.withStructure(STRUCTURE_CONTAINER, CONTAINER.x, CONTAINER.y, { id: 'cc' as Id<Structure>, owner: 'none', store: energy(opts.containerEnergy ?? 1000, 2000) });
}

const upgrader = (extra: Partial<MyCreepSnapshot> = {}, memory: Partial<CreepMemory> = {}): Partial<MyCreepSnapshot> => ({
    memory: { taskName: 'u', baseRoomName: 'W1N1', ...memory },
    activeParts: { [WORK]: 5, [CARRY]: 1, [MOVE]: 3 },
    ...extra,
});

function ctx(builder: RoomSnapshotBuilder, spots = SPOTS, incomePerTick = 10) {
    const home = builder.build();
    return aTaskContext(home, {
        economy: { incomePerTick },
        baseMemory: aBaseMemory({ controllerContainer: CONTAINER, upgradeSpots: spots }),
    });
}

describe('STATIC_UPGRADER_BODY', () => {
    test('carries enough to upgrade at full rate every tick, even at its largest', () => {
        const body = buildBody(STATIC_UPGRADER_BODY, 50 * 1000)!;
        const work = body.filter(p => p === WORK).length;
        expect(work).toBe(31);
        expect(body.filter(p => p === CARRY).length * CARRY_CAPACITY).toBeGreaterThanOrEqual(2 * work);
        expect(body.length).toBeLessThanOrEqual(MAX_CREEP_SIZE);
    });
});

describe('upgradeTask.getSpawnRequests with upgrade spots', () => {
    test('static bodies, capped to the WORK still missing and to one upgrader per spot', () => {
        // 9 WORK budget; 800 energy → 1 + 2×2 = 5 WORK, then 4 more → 2 repeats asked for.
        const requests = upgradeTask.getSpawnRequests(task, ctx(room()));
        expect(requests.map(r => r.body)).toEqual([
            { ...STATIC_UPGRADER_BODY, maxRepeats: 4 },
            { ...STATIC_UPGRADER_BODY, maxRepeats: 2 },
        ]);
        expect(upgradeTask.getSpawnRequests(task, ctx(room(), [CONTAINER]))).toHaveLength(1);
    });

    test('walking upgraders until the controller container is built', () => {
        const requests = upgradeTask.getSpawnRequests(task, ctx(room({ container: false })));
        expect(requests[0].body.pattern).toEqual(UPGRADER_BODY.pattern);
    });

    test('replaces an upgrader before it dies', () => {
        const healthy = upgradeTask.getSpawnRequests(task, ctx(room().withMyCreep('a', 25, 27, upgrader()), [CONTAINER]));
        expect(healthy).toEqual([]);
        // 9 parts spawn in 27 ticks, plus 13+5 tiles at 1 tick/tile.
        const retiring = upgradeTask.getSpawnRequests(task, ctx(room().withMyCreep('a', 25, 27, upgrader({ ticksToLive: 40 })), [CONTAINER]));
        expect(retiring).toHaveLength(1);
    });
});

describe('upgradeTask.decide with upgrade spots', () => {
    test('walks to its spot and remembers it, upgrading on the way once in range', () => {
        const c = ctx(room().withMyCreep('a', 26, 28, upgrader({ store: energy(20, 50) })));
        expect(upgradeTask.decide(task, c)).toEqual([
            { kind: 'setCreepMemory', creepName: 'a', patch: { spot: CONTAINER, targetId: undefined } },
            { kind: 'move', creepName: 'a', target: { ...CONTAINER, roomName: 'W1N1' }, range: 0 },
            { kind: 'upgrade', creepName: 'a', targetId: c.home.controller!.id },
        ]);
    });

    test('at its spot: upgrades, and withdraws in the same tick once the next tick would run short', () => {
        // 5 WORK: withdraw below 10 energy, so 5 are left for the next tick's upgrade.
        const at = (stored: number) => ctx(room().withMyCreep('a', 24, 26, upgrader({ store: energy(stored, 100) }, { spot: { x: 24, y: 26 } })));
        const enough = at(10);
        expect(upgradeTask.decide(task, enough)).toEqual([{ kind: 'upgrade', creepName: 'a', targetId: enough.home.controller!.id }]);
        const low = at(9);
        expect(upgradeTask.decide(task, low)).toEqual([
            { kind: 'upgrade', creepName: 'a', targetId: low.home.controller!.id },
            { kind: 'withdraw', creepName: 'a', targetId: 'cc', resource: RESOURCE_ENERGY },
        ]);
    });

    test('withdraws from the controller link next to it before the container', () => {
        // The link at 23,26 is next to the spot at 24,26 but not to the container's tile.
        const withLink = (linkEnergy: number, at = { x: 24, y: 26 }) => ctx(room()
            .withStructure(STRUCTURE_LINK, 23, 26, { id: 'link' as Id<Structure>, store: energy(linkEnergy, 800) })
            .withMyCreep('a', at.x, at.y, upgrader({ store: energy(0, 100) }, { spot: at })));
        const withdrawFrom = (c: ReturnType<typeof ctx>) => upgradeTask.decide(task, c)
            .filter(i => i.kind === 'withdraw').map(i => 'targetId' in i && i.targetId);
        expect(withdrawFrom(withLink(400))).toEqual(['link']);
        expect(withdrawFrom(withLink(0))).toEqual(['cc']);
        expect(withdrawFrom(withLink(400, CONTAINER))).toEqual(['cc']);
    });

    test('waits at its spot while the container is empty', () => {
        const c = ctx(room({ containerEnergy: 0 }).withMyCreep('a', 24, 26, upgrader({ store: energy(0, 50) }, { spot: { x: 24, y: 26 } })));
        expect(upgradeTask.decide(task, c)).toEqual([]);
    });

    test('an upgrader without a free spot walks for its energy as before', () => {
        const c = ctx(room().withMyCreep('a', 25, 27, upgrader({}, { spot: CONTAINER })).withMyCreep('b', 30, 30, upgrader({ store: energy(0, 50) })), [CONTAINER]);
        const intents = upgradeTask.decide(task, c);
        expect(intents.filter(i => 'creepName' in i && i.creepName === 'b')).toContainEqual(
            { kind: 'move', creepName: 'b', target: { ...CONTAINER, roomName: 'W1N1' }, range: 1 });
    });
});

describe('overflow upgraders', () => {
    // A base whose container has only its own tile as a spot (W13S14), with a full storage.
    const OVERFLOW = [{ x: 22, y: 23 }, { x: 28, y: 23 }];
    const full = (stored = 1000000) => room().withStructure(STRUCTURE_STORAGE, 25, 35, { id: 'st' as Id<Structure>, store: energy(stored, 1000000) });
    function octx(builder: RoomSnapshotBuilder, overflowUpgradeSpots = OVERFLOW, incomePerTick = 10) {
        const home = builder.build();
        return aTaskContext(home, {
            economy: { incomePerTick },
            baseMemory: aBaseMemory({ controllerContainer: CONTAINER, upgradeSpots: [CONTAINER], overflowUpgradeSpots }),
        });
    }
    const overflowUpgrader = (extra: Partial<MyCreepSnapshot> = {}, memory: Partial<CreepMemory> = {}) =>
        upgrader({ activeParts: { [WORK]: 4, [CARRY]: 4, [MOVE]: 4 }, store: energy(0, 200), ...extra }, { role: OVERFLOW_UPGRADER_ROLE, ...memory });

    test('a full storage fills the overflow spots once the static spots are taken', () => {
        // Budget: 9 from income + 39 from 980k stored above the reserve. One static spot (5 WORK at 800).
        const requests = upgradeTask.getSpawnRequests(task, octx(full()));
        expect(requests.map(r => [r.body.pattern, r.memory?.role, r.priority])).toEqual([
            [STATIC_UPGRADER_BODY.pattern, undefined, 85],
            [UPGRADER_BODY.pattern, OVERFLOW_UPGRADER_ROLE, 50],
            [UPGRADER_BODY.pattern, OVERFLOW_UPGRADER_ROLE, 45],
        ]);
    });

    test('none while the budget fits the static spots, without a storage, or with every overflow spot taken', () => {
        // A small storage and income: the static upgrader covers the budget.
        expect(upgradeTask.getSpawnRequests(task, octx(full(1000), OVERFLOW, 2)).map(r => r.memory?.role)).toEqual([undefined]);
        expect(upgradeTask.getSpawnRequests(task, octx(room())).map(r => r.memory?.role)).toEqual([undefined]);
        const busy = full().withMyCreep('s', 25, 27, upgrader({ activeParts: { [WORK]: 5, [CARRY]: 2, [MOVE]: 3 } }))
            .withMyCreep('o1', 22, 23, overflowUpgrader()).withMyCreep('o2', 28, 23, overflowUpgrader());
        expect(upgradeTask.getSpawnRequests(task, octx(busy))).toEqual([]);
    });

    test('take energy from storage, never the controller container', () => {
        const c = octx(full().withMyCreep('o', 25, 30, overflowUpgrader()));
        expect(upgradeTask.decide(task, c)).toContainEqual({ kind: 'move', creepName: 'o', target: c.home.structures.find(s => s.id === 'st')!.pos, range: 1 });
        const atStorage = octx(full().withMyCreep('o', 25, 34, overflowUpgrader()));
        expect(upgradeTask.decide(task, atStorage)).toContainEqual({ kind: 'withdraw', creepName: 'o', targetId: 'st', resource: RESOURCE_ENERGY });
    });

    test('walk to their spot, remembering it, and upgrade there', () => {
        const working = { state: WorkerState.WORKING };
        const away = octx(full().withMyCreep('o', 25, 30, overflowUpgrader({ store: energy(200, 200) }, working)));
        expect(upgradeTask.decide(task, away)).toEqual([
            { kind: 'move', creepName: 'o', target: { x: 22, y: 23, roomName: 'W1N1' }, range: 0 },
            { kind: 'setCreepMemory', creepName: 'o', patch: { spot: { x: 22, y: 23 } } },
        ]);
        const there = octx(full().withMyCreep('o', 22, 23, overflowUpgrader({ store: energy(200, 200) }, { ...working, spot: { x: 22, y: 23 } })));
        expect(upgradeTask.decide(task, there)).toEqual([{ kind: 'upgrade', creepName: 'o', targetId: there.home.controller!.id }]);
    });

    test('skip a spot something has been built on', () => {
        const built = full().withStructure(STRUCTURE_EXTENSION, 22, 23);
        expect(upgradeTask.getSpawnRequests(task, octx(built)).filter(r => r.memory?.role === OVERFLOW_UPGRADER_ROLE)).toHaveLength(1);
    });
});

describe('assignSpots', () => {
    const spots = SPOTS.map(s => ({ ...s, roomName: 'W1N1' }));
    const creep = (name: string, spot?: { x: number, y: number }) =>
        aRoom().withMyCreep(name, 1, 1, { memory: { taskName: 'u', baseRoomName: 'W1N1', spot } }).build().creepsPresent[0];

    test('keeps remembered spots, gives the rest the first free ones, and leaves extras out', () => {
        const assigned = assignSpots([creep('new'), creep('old', SPOTS[0]), creep('mid', SPOTS[2]), creep('extra')], spots);
        expect(assigned.get('old')).toEqual(spots[0]);
        expect(assigned.get('mid')).toEqual(spots[2]);
        // 'extra' comes before 'new' by name, so it gets the last free spot.
        expect(assigned.get('extra')).toEqual(spots[1]);
        expect(assigned.has('new')).toBe(false);
    });

    test('two creeps remembering one spot: the first by name keeps it', () => {
        const assigned = assignSpots([creep('b', SPOTS[0]), creep('a', SPOTS[0])], spots);
        expect(assigned.get('a')).toEqual(spots[0]);
        expect(assigned.get('b')).toEqual(spots[1]);
    });
});
