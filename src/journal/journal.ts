import { Directive, DirectiveType, isEnded, isMilitary } from "directives/types";
import { IntelMap } from "intel/types";
import { JournalEvent, JournalMemory, JournalSegment } from "./types";

/** The memory segment holding the journal. Segments 50-89 are kept for the flight recorder (docs/ROOM_REPLAY.md). */
export const JOURNAL_SEGMENT = 90;
/** Events kept in the segment; older ones are dropped. */
export const MAX_JOURNAL_EVENTS = 300;
/** Segments hold 100 KB; stay well under it whatever the notes hold. */
export const MAX_JOURNAL_BYTES = 90_000;
/** Pending events kept if the segment can't be written for a while (oldest dropped first). */
export const MAX_PENDING_EVENTS = 100;

/** Directive types whose life is journaled: attacks, defenses, claims and power harvests. */
export function isJournaled(type: DirectiveType): boolean {
    return isMilitary(type) || type === 'claim' || type === 'powerHarvest';
}

function journalMemory(memory: Memory): JournalMemory {
    memory.journal ??= { pending: [] };
    return memory.journal;
}

/** Queues an event; `flushJournal` writes it to the segment. */
export function recordEvent(memory: Memory, event: JournalEvent): void {
    const pending = journalMemory(memory).pending;
    pending.push(event);
    if (pending.length > MAX_PENDING_EVENTS) {
        pending.splice(0, pending.length - MAX_PENDING_EVENTS);
    }
}

/** The parts of `RawMemory` the journal uses, so tests can pass a fake. */
export interface SegmentAccess {
    readonly segments: { [id: number]: string | undefined };
    setActiveSegments(ids: number[]): void;
}

/** Parses the segment's text; anything unreadable counts as an empty journal. */
export function parseJournal(text: string | undefined): JournalEvent[] {
    if (!text) {
        return [];
    }
    try {
        const parsed = JSON.parse(text) as Partial<JournalSegment>;
        return Array.isArray(parsed.events) ? [...parsed.events] : [];
    } catch {
        return [];
    }
}

/** The segment's text for these events: the newest MAX_JOURNAL_EVENTS that fit in MAX_JOURNAL_BYTES. */
export function serializeJournal(events: readonly JournalEvent[]): string {
    let kept = events.slice(-MAX_JOURNAL_EVENTS);
    let text = JSON.stringify({ v: 1, events: kept });
    while (text.length > MAX_JOURNAL_BYTES && kept.length > 0) {
        kept = kept.slice(Math.max(1, Math.floor(kept.length / 10)));
        text = JSON.stringify({ v: 1, events: kept });
    }
    return text;
}

/** Heap state for `flushJournal`: reset with the global, so each reset waits for the segment again. */
export interface FlushState {
    /** First tick (since the last global reset) the segment was requested. */
    requestedAt?: number;
}

const heapState: FlushState = {};

/**
 * Run once a tick, at the end. Keeps the journal segment loaded and, when events are pending and
 * the segment is readable, appends them and clears the queue. A segment is only readable on the
 * tick after it's requested, and one never written reads as undefined, so undefined counts as
 * empty only from the tick after the first request since the last global reset. (Trusting it
 * sooner could overwrite the journal with just the pending events.)
 */
export function flushJournal(memory: Memory, raw: SegmentAccess, tick: number, state: FlushState = heapState): void {
    const journal = journalMemory(memory);
    raw.setActiveSegments([JOURNAL_SEGMENT]);
    state.requestedAt ??= tick;
    if (journal.pending.length === 0) {
        return;
    }
    const text = raw.segments[JOURNAL_SEGMENT];
    if (text === undefined && state.requestedAt >= tick) {
        return;
    }
    raw.segments[JOURNAL_SEGMENT] = serializeJournal([...parseJournal(text), ...journal.pending]);
    journal.pending = [];
}

/** Everything in the journal this tick: the segment (if loaded) and what's still pending, oldest first. */
export function readJournal(memory: Memory, raw: SegmentAccess): JournalEvent[] {
    return [...parseJournal(raw.segments[JOURNAL_SEGMENT]), ...(memory.journal?.pending ?? [])];
}

/** One line per event, for the console (`cmd.journal`). */
export function formatEvent(e: JournalEvent): string {
    const parts = [`${e.tick}`, e.kind, e.room];
    if (e.directive) parts.push(e.directive);
    if (e.campaign) parts.push(e.campaign);
    if (e.base) parts.push(`from ${e.base}`);
    if (e.task) parts.push(`task ${e.task}`);
    if (e.note) parts.push(`- ${e.note}`);
    return parts.join(' ');
}

function directiveEvent(d: Directive, tick: number, kind: JournalEvent['kind'], note: string): JournalEvent {
    return { tick, kind, room: d.targetRoom, directive: d.id, ...(d.baseRoomName ? { base: d.baseRoomName } : {}), note };
}

export function directiveCreatedEvent(d: Directive, tick: number): JournalEvent {
    const details = [d.type, `(${d.source})`];
    if (d.size !== undefined) details.push(`size ${d.size}`);
    if (d.escortedId) details.push(`escorting ${d.escortedId}`);
    if (d.reason) details.push(`- ${d.reason}`);
    return directiveEvent(d, tick, 'directiveCreated', details.join(' '));
}

export function directiveEndedEvent(d: Directive, tick: number): JournalEvent {
    return directiveEvent(d, tick, 'directiveEnded', `${d.type} ${d.status}${d.reason ? `: ${d.reason}` : ''}`);
}

export function claimPhaseEvent(d: Directive, tick: number): JournalEvent {
    return directiveEvent(d, tick, 'claimPhase', `${d.phase ?? 'scouting'}${d.reason ? `: ${d.reason}` : ''}`);
}

export function powerBankBrokenEvent(d: Directive, tick: number): JournalEvent {
    return directiveEvent(d, tick, 'powerBankBroken', `${d.loosePower ?? 0} power, ${tick - d.createdAt} ticks after the start`);
}

/**
 * Another player's safe mode newly seen (or renewed) in a room targeted by an active military
 * directive, comparing intel before and after this tick's update. One event per room.
 */
export function hostileSafeModeEvents(
    before: IntelMap,
    after: IntelMap,
    directives: readonly Directive[],
    tick: number,
    myUsername: string | undefined): JournalEvent[] {
    const events: JournalEvent[] = [];
    const seen = new Set<RoomName>();
    for (const d of directives) {
        if (!isMilitary(d.type) || isEnded(d) || seen.has(d.targetRoom)) {
            continue;
        }
        const controller = after[d.targetRoom]?.controller;
        const end = controller?.safeModeEnd;
        if (end === undefined || end <= tick || controller?.owner === myUsername
            || before[d.targetRoom]?.controller?.safeModeEnd === end) {
            continue;
        }
        seen.add(d.targetRoom);
        events.push(directiveEvent(d, tick, 'hostileSafeMode', `until ${end}${controller?.owner ? ` (${controller.owner})` : ''}`));
    }
    return events;
}

/** The parts of a room event log entry this uses (see `Room.getEventLog`). */
export interface DestroyedEvent {
    readonly event: number;
    readonly objectId: string;
    readonly data?: { readonly type?: string };
}

/** Our structures destroyed this tick in a base defending its own room, from the room's event log. */
export function structuresLostEvents(log: readonly DestroyedEvent[], d: Directive, tick: number): JournalEvent[] {
    return log
        .filter(e => e.event === EVENT_OBJECT_DESTROYED && e.data?.type !== undefined && e.data.type !== 'creep')
        .map(e => directiveEvent(d, tick, 'structureLost', `${e.data!.type} ${e.objectId}`));
}
