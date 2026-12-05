import { describe, expect, test } from '@jest/globals';
import { FILLER_BODY, FILLER_PRIORITY, fillerWorking, fillTask, haulerDelivery } from './fill_task';
import { haulTask } from './haul_task';
import { aRoom, energy, RoomSnapshotBuilder } from 'testing/builders/room_snapshot_builder';
import { aTaskContext } from 'testing/builders/context';
import { MyCreepSnapshot } from 'snapshot/types';
import { deliverEnergy, deliverToStorage, WorkerState } from './behaviors';
import { FillTaskMemory, TaskMemory } from './types';

const task: FillTaskMemory = { name: 'fill', roomName: 'W1N1', type: 'fill' };
const haul: TaskMemory = { name: 'haul', roomName: 'W1N1', type: 'haul' };
const STORAGE_POS = { x: 20, y: 20 };

/** A base with a storage at 20,20 and an extension at 25,25. */
function base(opts: { stored?: number, extensionEnergy?: number } = {}): RoomSnapshotBuilder {
    return aRoom().withEnergy(300, 800)
        .withStructure(STRUCTURE_STORAGE, STORAGE_POS.x, STORAGE_POS.y, { id: 'storage' as Id<Structure>, store: energy(opts.stored ?? 5000, 1000000) })
        .withStructure(STRUCTURE_EXTENSION, 25, 25, { id: 'ext' as Id<Structure>, store: energy(opts.extensionEnergy ?? 0, 50) });
}

const filler = (extra: Partial<MyCreepSnapshot> = {}): Partial<MyCreepSnapshot> =>
    ({ memory: { taskName: 'fill', baseRoomName: 'W1N1' }, activeParts: { [CARRY]: 4, [MOVE]: 4 }, ...extra });

function fillerCtx(builder: RoomSnapshotBuilder) {
    const home = builder.build();
    return aTaskContext(home, { creeps: home.creepsPresent.filter(c => c.memory.taskName === 'fill'), baseTasks: [task, haul] });
}

describe('fillTask.getSpawnRequests', () => {
    test('asks for one filler, urgently while it has none, and only with a storage', () => {
        expect(fillTask.getSpawnRequests(task, fillerCtx(base()))).toEqual([
            { taskName: 'fill', priority: FILLER_PRIORITY, body: FILLER_BODY, urgent: true },
        ]);
        expect(fillTask.getSpawnRequests(task, fillerCtx(aRoom()))).toEqual([]);
        expect(fillTask.getSpawnRequests(task, fillerCtx(base().withMyCreep('f', 21, 21, filler())))).toEqual([]);
    });

    test('replaces a filler about to die, without making it urgent', () => {
        const requests = fillTask.getSpawnRequests(task, fillerCtx(base().withMyCreep('f', 21, 21, filler({ ticksToLive: 20 }))));
        expect(requests).toEqual([expect.objectContaining({ urgent: false })]);
    });
});

describe('fillTask.decide', () => {
    test('delivers what it carries to whatever needs energy', () => {
        const ctx = fillerCtx(base().withMyCreep('f', 24, 24, filler({ store: energy(100, 200) })));
        expect(fillTask.decide(task, ctx)).toContainEqual(
            { kind: 'transfer', creepName: 'f', targetId: 'ext', resource: RESOURCE_ENERGY });
    });

    test('keeps the core link full once there is a controller link, after everything else', () => {
        const withLinks = (extensionEnergy: number) => fillerCtx(base({ extensionEnergy })
            .withRcl(5)
            .withStructure(STRUCTURE_LINK, 21, 20, { id: 'core' as Id<Structure>, store: energy(0, 800) })
            .withStructure(STRUCTURE_LINK, 26, 27, { id: 'ctrl' as Id<Structure>, store: energy(0, 800) })
            .withMyCreep('f', 21, 21, filler({ store: energy(200, 200) })));
        // The extension is out of reach, so the filler walks there (remembering it).
        expect(fillTask.decide(task, withLinks(0))).toContainEqual(
            { kind: 'setCreepMemory', creepName: 'f', patch: { targetId: 'ext' } });
        expect(fillTask.decide(task, withLinks(50))).toContainEqual(
            { kind: 'transfer', creepName: 'f', targetId: 'core', resource: RESOURCE_ENERGY });
    });

    test('empties the core link into storage while the controller link does not need it', () => {
        const draining = (carried: number) => fillerCtx(base({ extensionEnergy: 50 }).withRcl(5)
            .withStructure(STRUCTURE_LINK, 21, 20, { id: 'core' as Id<Structure>, store: energy(400, 800) })
            .withMyCreep('f', 21, 21, filler({ store: energy(carried, 200) })));
        expect(fillTask.decide(task, draining(0))).toEqual(
            [{ kind: 'withdraw', creepName: 'f', targetId: 'core', resource: RESOURCE_ENERGY }]);
        expect(fillTask.decide(task, draining(200))).toEqual(
            [{ kind: 'transfer', creepName: 'f', targetId: 'storage', resource: RESOURCE_ENERGY }]);
    });

    test('leaves the core link alone without a controller link', () => {
        const ctx = fillerCtx(base({ extensionEnergy: 50 }).withRcl(5)
            .withStructure(STRUCTURE_LINK, 21, 20, { id: 'core' as Id<Structure>, store: energy(0, 800) })
            .withMyCreep('f', 21, 21, filler({ store: energy(200, 200) })));
        expect(fillTask.decide(task, ctx).filter(i => i.kind === 'transfer')).toEqual([]);
    });

    test('goes back to the extensions once they need energy, even after feeding the controller container', () => {
        // W13S14: the filler remembered the controller container and kept feeding it while the spawn starved.
        const ctx = fillerCtx(base()
            .withRcl(5)
            .withStructure(STRUCTURE_CONTAINER, 27, 25, { id: 'cc' as Id<Structure>, owner: 'none', store: energy(500, 2000) })
            .withMyCreep('f', 26, 26, filler({ store: energy(200, 200) })));
        const remembering = { ...ctx, creeps: ctx.creeps.map(c => ({ ...c, memory: { ...c.memory, targetId: 'cc' as Id<_HasId> } })) };
        expect(fillTask.decide(task, remembering)).toContainEqual(
            { kind: 'transfer', creepName: 'f', targetId: 'ext', resource: RESOURCE_ENERGY });
    });

    test('tops up from storage when empty, or when nothing needs energy', () => {
        const empty = fillerCtx(base().withMyCreep('f', 21, 21, filler({ store: energy(0, 200) })));
        expect(fillTask.decide(task, empty)).toEqual(
            [{ kind: 'withdraw', creepName: 'f', targetId: 'storage', resource: RESOURCE_ENERGY }]);
        const nothingToFill = fillerCtx(base({ extensionEnergy: 50 }).withMyCreep('f', 21, 21, filler({ store: energy(100, 200) })));
        expect(fillTask.decide(task, nothingToFill)).toEqual(
            [{ kind: 'withdraw', creepName: 'f', targetId: 'storage', resource: RESOURCE_ENERGY }]);
    });

    test('waits by storage when full and nothing needs energy', () => {
        const far = fillerCtx(base({ extensionEnergy: 50 }).withMyCreep('f', 30, 30, filler({ store: energy(200, 200) })));
        expect(fillTask.decide(task, far)).toEqual(
            [{ kind: 'move', creepName: 'f', target: { ...STORAGE_POS, roomName: 'W1N1' }, range: 2 }]);
        const near = fillerCtx(base({ extensionEnergy: 50 }).withMyCreep('f', 21, 21, filler({ store: energy(200, 200) })));
        expect(fillTask.decide(task, near)).toEqual([]);
    });

    test('ends when the storage is gone', () => {
        expect(fillTask.isDone(task, fillerCtx(base()))).toBe(false);
        expect(fillTask.isDone(task, fillerCtx(aRoom()))).toBe(true);
    });
});

describe('haulerDelivery', () => {
    test('storage only while a spawned filler is in the base', () => {
        const ctx = (b: RoomSnapshotBuilder) => aTaskContext(b.build(), { baseTasks: [task, haul] });
        expect(haulerDelivery(ctx(base().withMyCreep('f', 21, 21, filler())))).toBe(deliverToStorage);
        expect(fillerWorking(ctx(base().withMyCreep('f', 21, 21, filler({ spawning: true }))))).toBe(false);
        expect(haulerDelivery(ctx(base().withMyCreep('f', 21, 21, filler({ spawning: true }))))).toBe(deliverEnergy);
        expect(haulerDelivery(ctx(base()))).toBe(deliverEnergy);
    });

    test('with storage full, haulers deliver everywhere else as before', () => {
        const full = aRoom()
            .withStructure(STRUCTURE_STORAGE, 20, 20, { store: energy(1000, 1000) })
            .withStructure(STRUCTURE_EXTENSION, 25, 25, { id: 'ext' as Id<Structure>, store: energy(0, 50) })
            .withMyCreep('h', 24, 24, { store: energy(100, 100) }).build();
        expect(deliverToStorage(full.creepsPresent[0], full).action).toEqual(
            { kind: 'transfer', creepName: 'h', targetId: 'ext', resource: RESOURCE_ENERGY });
    });

    test('a loaded hauler skips the extensions for storage while the filler works', () => {
        const loaded = { memory: { taskName: 'haul', baseRoomName: 'W1N1', state: WorkerState.WORKING }, activeParts: { [CARRY]: 2, [MOVE]: 2 }, store: energy(100, 100) };
        const home = (withFiller: boolean) => {
            const b = base().withMyCreep('h', 21, 21, loaded);
            return (withFiller ? b.withMyCreep('f', 30, 30, filler()) : b).build();
        };
        const decide = (withFiller: boolean) => {
            const h = home(withFiller);
            return haulTask.decide(haul, aTaskContext(h, { creeps: h.creepsPresent.filter(c => c.name === 'h'), baseTasks: [task, haul] }));
        };
        expect(decide(true)).toContainEqual({ kind: 'transfer', creepName: 'h', targetId: 'storage', resource: RESOURCE_ENERGY });
        expect(decide(false)).toContainEqual({ kind: 'move', creepName: 'h', target: { x: 25, y: 25, roomName: 'W1N1' }, range: 1 });
    });
});
