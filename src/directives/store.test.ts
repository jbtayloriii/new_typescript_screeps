import { describe, expect, test } from '@jest/globals';
import { CANCELLED_DIRECTIVE_TTL, DirectiveStore, DONE_DIRECTIVE_TTL } from './store';
import { createTestMemory } from 'testing/memory';

describe('DirectiveStore', () => {
    test('adds directives with short ids, active only when given a base', () => {
        const store = new DirectiveStore(createTestMemory());
        const pending = store.add({ type: 'scout', targetRoom: 'W5N5', source: 'manual' }, 10);
        const active = store.add({ type: 'remoteMine', targetRoom: 'W1N2', source: 'auto', baseRoomName: 'W1N1' }, 10);

        expect(pending).toEqual({ type: 'scout', targetRoom: 'W5N5', source: 'manual', id: 'd0', status: 'pending', createdAt: 10 });
        expect(active).toMatchObject({ id: 'd1', status: 'active' });
    });

    test('updates (removing undefined keys), ends and prunes', () => {
        const memory = createTestMemory();
        const store = new DirectiveStore(memory);
        const done = store.add({ type: 'scout', targetRoom: 'W5N5', source: 'manual' }, 0);
        const cancelled = store.add({ type: 'scout', targetRoom: 'W6N6', source: 'manual' }, 0);
        store.update(done.id, { reason: 'waiting' });
        store.update(done.id, { reason: undefined });
        expect(store.get(done.id)).not.toHaveProperty('reason');

        store.end(done.id, 'done', 'scouted', 100);
        store.end(cancelled.id, 'cancelled', 'by hand', 100);
        store.prune(100 + DONE_DIRECTIVE_TTL + 1);
        expect(store.get(done.id)).toBeUndefined();
        expect(store.get(cancelled.id)).toMatchObject({ status: 'cancelled', endedAt: 100 });
        store.prune(100 + CANCELLED_DIRECTIVE_TTL + 1);
        expect(store.all()).toEqual([]);
    });

    test('applies planner changes', () => {
        const store = new DirectiveStore(createTestMemory());
        const d = store.add({ type: 'scout', targetRoom: 'W5N5', source: 'manual' }, 0);
        store.apply({
            create: [{ type: 'claim', targetRoom: 'W2N2', source: 'flag', flagName: 'f' }],
            update: [{ id: d.id, patch: { status: 'active', baseRoomName: 'W1N1' } }],
            end: [], intents: [], handoffs: [],
        }, 5);
        expect(store.get(d.id)).toMatchObject({ status: 'active', baseRoomName: 'W1N1' });
        expect(store.all().map(x => x.type)).toEqual(['scout', 'claim']);
    });

    test('journals a power harvest: started, the bank broken (once), ended', () => {
        const memory = createTestMemory();
        const store = new DirectiveStore(memory);
        const d = store.add({ type: 'powerHarvest', targetRoom: 'W10S14', source: 'auto', baseRoomName: 'W11S14', reason: '3000 power, 90 ticks away' }, 10);
        store.update(d.id, { harvestPhase: 'hauling', loosePower: 3000 }, 1700);
        store.update(d.id, { loosePower: 1700 }, 1701);
        store.end(d.id, 'done', '2950 of 3000 power brought home', 1900);
        const common = { room: 'W10S14', directive: d.id, base: 'W11S14' };
        expect(memory.journal.pending).toEqual([
            { tick: 10, kind: 'directiveCreated', ...common, note: 'powerHarvest (auto) - 3000 power, 90 ticks away' },
            { tick: 1700, kind: 'powerBankBroken', ...common, note: '3000 power, 1690 ticks after the start' },
            { tick: 1900, kind: 'directiveEnded', ...common, note: 'powerHarvest done: 2950 of 3000 power brought home' },
        ]);
    });

    test('journals attack, defend, escort and claim directives starting and ending, and claim phases', () => {
        const memory = createTestMemory();
        const store = new DirectiveStore(memory);
        store.add({ type: 'scout', targetRoom: 'W5N5', source: 'manual' }, 1);
        const attack = store.add({ type: 'attack', targetRoom: 'W2N1', source: 'manual', baseRoomName: 'W1N1', size: 4 }, 2);
        const claim = store.add({ type: 'claim', targetRoom: 'W3N1', source: 'flag', flagName: 'f' }, 3);
        store.apply({
            create: [], end: [{ id: attack.id, status: 'done', reason: 'room cleared' }],
            update: [{ id: claim.id, patch: { phase: 'evaluating', baseRoomName: 'W1N1' } }, { id: claim.id, patch: { reason: 'waiting' } }],
            intents: [], handoffs: [],
        }, 10);
        // Ending an ended directive again records nothing.
        store.end(attack.id, 'cancelled', 'again', 11);

        expect(memory.journal.pending).toEqual([
            { tick: 2, kind: 'directiveCreated', room: 'W2N1', directive: 'd1', base: 'W1N1', note: 'attack (manual) size 4' },
            { tick: 3, kind: 'directiveCreated', room: 'W3N1', directive: 'd2', note: 'claim (flag)' },
            { tick: 10, kind: 'directiveEnded', room: 'W2N1', directive: 'd1', base: 'W1N1', note: 'attack done: room cleared' },
            { tick: 10, kind: 'claimPhase', room: 'W3N1', directive: 'd2', base: 'W1N1', note: 'evaluating' },
        ]);
    });
});
