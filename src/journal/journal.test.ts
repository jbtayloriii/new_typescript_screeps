import { describe, expect, test } from '@jest/globals';
import { createTestMemory } from 'testing/memory';
import { Directive } from 'directives/types';
import { RoomIntel } from 'intel/types';
import {
    flushJournal, hostileSafeModeEvents, JOURNAL_SEGMENT, MAX_JOURNAL_BYTES, MAX_JOURNAL_EVENTS, MAX_PENDING_EVENTS, parseJournal, readJournal,
    recordEvent, SegmentAccess, serializeJournal, structuresLostEvents,
} from './journal';
import { JournalEvent } from './types';

const ev = (tick: number, note?: string): JournalEvent => ({ tick, kind: 'squadArrived', room: 'W2N1', ...(note ? { note } : {}) });

/** A fake RawMemory: segments requested on one tick are readable from the next. */
function fakeRaw(initial?: string): SegmentAccess & { active: number[] } {
    const raw = { segments: {} as { [id: number]: string | undefined }, active: [] as number[], setActiveSegments(ids: number[]) { raw.active = ids; } };
    if (initial !== undefined) {
        raw.segments[JOURNAL_SEGMENT] = initial;
    }
    return raw;
}

const directive = (overrides: Partial<Directive> = {}): Directive => ({
    id: 'd1', type: 'attack', targetRoom: 'W2N1', source: 'manual', status: 'active', createdAt: 1, baseRoomName: 'W1N1', ...overrides,
});

const intel = (safeModeEnd?: number, owner = 'enemy'): RoomIntel => ({
    lastSeen: 100, sources: [], keeperLairs: 0, hostileCombatCreeps: 0, controller: { x: 1, y: 1, level: 2, owner, safeModeEnd },
});

describe('journal queue and segment', () => {
    test('recordEvent queues events, dropping the oldest past MAX_PENDING_EVENTS', () => {
        const memory = createTestMemory();
        for (let t = 0; t < MAX_PENDING_EVENTS + 5; t++) {
            recordEvent(memory, ev(t));
        }
        expect(memory.journal.pending).toHaveLength(MAX_PENDING_EVENTS);
        expect(memory.journal.pending[0].tick).toBe(5);
    });

    test('flush keeps the segment active, waits a tick for it to load, then appends and clears the queue', () => {
        const memory = createTestMemory();
        const raw = fakeRaw();
        const state = {};
        recordEvent(memory, ev(10));
        flushJournal(memory, raw, 10, state);
        expect(raw.active).toEqual([JOURNAL_SEGMENT]);
        expect(memory.journal.pending).toHaveLength(1);
        expect(raw.segments[JOURNAL_SEGMENT]).toBeUndefined();

        // Next tick: never written, so still undefined, which now counts as empty.
        flushJournal(memory, raw, 11, state);
        expect(memory.journal.pending).toEqual([]);
        expect(parseJournal(raw.segments[JOURNAL_SEGMENT])).toEqual([ev(10)]);

        recordEvent(memory, ev(12));
        flushJournal(memory, raw, 12, state);
        expect(parseJournal(raw.segments[JOURNAL_SEGMENT])).toEqual([ev(10), ev(12)]);
        expect(readJournal(memory, raw)).toEqual([ev(10), ev(12)]);
    });

    test('an existing segment is appended to, and an unreadable one starts over', () => {
        const memory = createTestMemory();
        recordEvent(memory, ev(5));
        const raw = fakeRaw(serializeJournal([ev(1)]));
        flushJournal(memory, raw, 5, {});
        expect(parseJournal(raw.segments[JOURNAL_SEGMENT])).toEqual([ev(1), ev(5)]);

        expect(parseJournal('not json')).toEqual([]);
        expect(parseJournal('')).toEqual([]);
    });

    test('after a global reset, an unloaded segment is not taken as empty until a tick has passed', () => {
        const memory = createTestMemory();
        recordEvent(memory, ev(20));
        // A fresh heap: the segment (which has events) isn't loaded yet this tick.
        const raw = fakeRaw();
        flushJournal(memory, raw, 20, {});
        expect(memory.journal.pending).toHaveLength(1);
        expect(raw.segments[JOURNAL_SEGMENT]).toBeUndefined();
    });

    test('pending events are included in reads before they are flushed', () => {
        const memory = createTestMemory();
        recordEvent(memory, ev(3));
        expect(readJournal(memory, fakeRaw(serializeJournal([ev(1)])))).toEqual([ev(1), ev(3)]);
    });

    test('the segment keeps the newest events within the count and size limits', () => {
        const many = Array.from({ length: MAX_JOURNAL_EVENTS + 10 }, (_, t) => ev(t));
        const kept = parseJournal(serializeJournal(many));
        expect(kept).toHaveLength(MAX_JOURNAL_EVENTS);
        expect(kept.at(-1)!.tick).toBe(MAX_JOURNAL_EVENTS + 9);

        const big = Array.from({ length: MAX_JOURNAL_EVENTS }, (_, t) => ev(t, 'x'.repeat(1000)));
        const text = serializeJournal(big);
        expect(text.length).toBeLessThanOrEqual(MAX_JOURNAL_BYTES);
        expect(parseJournal(text).at(-1)!.tick).toBe(MAX_JOURNAL_EVENTS - 1);
    });
});

describe('world events', () => {
    test('a hostile safe mode in a targeted room is journaled once, when first seen or renewed', () => {
        const directives = [directive(), directive({ id: 'd2', type: 'escort' }), directive({ id: 'd3', targetRoom: 'W3N1', status: 'done' })];
        const after = { W2N1: intel(900), W3N1: intel(900) };
        expect(hostileSafeModeEvents({}, after, directives, 100, 'me')).toEqual([
            { tick: 100, kind: 'hostileSafeMode', room: 'W2N1', directive: 'd1', base: 'W1N1', note: 'until 900 (enemy)' },
        ]);
        // Same safe mode as before: nothing new.
        expect(hostileSafeModeEvents({ W2N1: intel(900) }, after, directives, 101, 'me')).toEqual([]);
        // Renewed, ended, or our own: only the renewal counts.
        expect(hostileSafeModeEvents({ W2N1: intel(900) }, { W2N1: intel(1900) }, directives, 950, 'me')).toHaveLength(1);
        expect(hostileSafeModeEvents({}, { W2N1: intel(90) }, directives, 100, 'me')).toEqual([]);
        expect(hostileSafeModeEvents({}, { W2N1: intel(900, 'me') }, directives, 100, 'me')).toEqual([]);
        // Claims aren't military.
        expect(hostileSafeModeEvents({}, after, [directive({ type: 'claim' })], 100, 'me')).toEqual([]);
    });

    test('structures lost come from destroyed-object events, not creeps', () => {
        const d = directive({ type: 'defend', targetRoom: 'W1N1' });
        const log = [
            { event: EVENT_OBJECT_DESTROYED, objectId: 'ext1', data: { type: 'extension' } },
            { event: EVENT_OBJECT_DESTROYED, objectId: 'c1', data: { type: 'creep' } },
            { event: EVENT_ATTACK, objectId: 'c2' },
        ];
        expect(structuresLostEvents(log, d, 50)).toEqual([
            { tick: 50, kind: 'structureLost', room: 'W1N1', directive: 'd1', base: 'W1N1', note: 'extension ext1' },
        ]);
    });
});
