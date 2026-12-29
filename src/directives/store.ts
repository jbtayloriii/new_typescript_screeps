import { Directive, DirectiveSpec, isEnded } from "./types";
import { DirectiveChanges } from "./planning";
import { claimPhaseEvent, directiveCreatedEvent, directiveEndedEvent, isJournaled, powerBankBrokenEvent, recordEvent } from "journal/journal";

/** Done directives are kept this long (for `cmd.list(true)`), cancelled ones longer (see below). */
export const DONE_DIRECTIVE_TTL = 5000;
/** Cancelled directives also stop the automatic planner recreating them, so they're kept longer. */
export const CANCELLED_DIRECTIVE_TTL = 50000;

/**
 * Typed access to `Memory.directives`. Takes the Memory object so tests can pass a fake.
 *
 * Attack, defend, escort, claim and power harvest directives being created or ended, claims
 * changing phase and power banks breaking
 * are recorded in the event journal (see journal/), whether the change came from the planner or
 * the console.
 */
export class DirectiveStore {
    constructor(private readonly memory: Memory) { }

    all(): Directive[] {
        return Object.values(this.memory.directives);
    }

    get(id: string): Directive | undefined {
        return this.memory.directives[id];
    }

    /** Saves a new directive: active right away if it already has a base, else pending. */
    add(spec: DirectiveSpec, tick: number): Directive {
        const directive: Directive = {
            ...spec,
            id: `d${this.memory.nextDirectiveId++}`,
            status: spec.baseRoomName ? 'active' : 'pending',
            createdAt: tick,
        };
        this.memory.directives[directive.id] = directive;
        if (isJournaled(directive.type)) {
            recordEvent(this.memory, directiveCreatedEvent(directive, tick));
        }
        return directive;
    }

    /** Merges changes into a directive. Keys set to undefined are removed. */
    update(id: string, patch: Partial<Directive>, tick?: number): void {
        const existing = this.memory.directives[id];
        if (!existing) {
            return;
        }
        const updated: Record<string, unknown> = { ...existing, ...patch };
        for (const key of Object.keys(updated)) {
            if (updated[key] === undefined) {
                delete updated[key];
            }
        }
        this.memory.directives[id] = updated as unknown as Directive;
        if (tick !== undefined && existing.type === 'claim' && 'phase' in patch && patch.phase !== existing.phase) {
            recordEvent(this.memory, claimPhaseEvent(this.memory.directives[id], tick));
        }
        if (tick !== undefined && patch.harvestPhase === 'hauling' && existing.harvestPhase !== 'hauling') {
            recordEvent(this.memory, powerBankBrokenEvent(this.memory.directives[id], tick));
        }
    }

    end(id: string, status: 'done' | 'cancelled', reason: string, tick: number): void {
        const existing = this.memory.directives[id];
        this.update(id, { status, reason, endedAt: tick });
        if (existing && !isEnded(existing) && isJournaled(existing.type)) {
            recordEvent(this.memory, directiveEndedEvent(this.memory.directives[id], tick));
        }
    }

    /** Saves the planner's changes: ends first, then updates, then new directives. */
    apply(changes: DirectiveChanges, tick: number): void {
        changes.end.forEach(e => this.end(e.id, e.status, e.reason, tick));
        changes.update.forEach(u => this.update(u.id, u.patch, tick));
        changes.create.forEach(spec => this.add(spec, tick));
    }

    /** Deletes ended directives past their time to live. */
    prune(tick: number): void {
        for (const directive of this.all()) {
            if (!isEnded(directive) || directive.endedAt === undefined) {
                continue;
            }
            const ttl = directive.status === 'cancelled' ? CANCELLED_DIRECTIVE_TTL : DONE_DIRECTIVE_TTL;
            if (tick - directive.endedAt > ttl) {
                delete this.memory.directives[directive.id];
            }
        }
    }
}
