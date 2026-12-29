/**
 * The event journal: a short record of major events (attacks, defenses, claims, power harvests), so scripts can
 * find the ticks to pull room history for (see scripts/capture-event.js and docs/EVENT_JOURNAL.md).
 *
 * Events are queued in `Memory.journal.pending` and moved into memory segment JOURNAL_SEGMENT
 * once it's loaded (see `flushJournal`).
 */

export type JournalEventKind =
    /** An attack, defend, escort, claim or powerHarvest directive was created. */
    | 'directiveCreated'
    /** ... finished or was cancelled. */
    | 'directiveEnded'
    /** A claim moved to its next phase (see `ClaimPhase`). */
    | 'claimPhase'
    /** A power harvest broke its bank. */
    | 'powerBankBroken'
    /** A squad left the rally point to fight (home defenders: the first one spawned). */
    | 'squadEngage'
    /** A squad fell below its retreat threshold and is going back to the rally point. */
    | 'squadRetreat'
    /** A retreating squad has healed and is going back in. */
    | 'squadRecover'
    /** A squad out in the field was called back to the rally point (the target's safe mode). */
    | 'squadRecall'
    /** The first member of a squad reached the target room. */
    | 'squadArrived'
    /** Another player's safe mode was seen in a room one of our military directives targets. */
    | 'hostileSafeMode'
    /** We activated safe mode in one of our rooms. */
    | 'safeModeActivated'
    /** One of our structures was destroyed while defending a base's own room. */
    | 'structureLost'
    /** A base's controller is no longer ours (downgraded or attacked), so the base was removed. */
    | 'baseLost'
    /** A campaign deployment started (`cmd.campaign.start`). */
    | 'campaignStart'
    /** A campaign node ended: its outcome and the node it led to. */
    | 'campaignNode'
    /** A campaign met its goal. */
    | 'campaignDone'
    /** A campaign deployment ended without meeting the goal (or was aborted): back to ready. */
    | 'campaignReady'
    /** A campaign was cancelled. */
    | 'campaignCancelled';

export interface JournalEvent {
    readonly tick: number;
    readonly kind: JournalEventKind;
    /** The room it's about: the directive's target room, or the room the event happened in. */
    readonly room: RoomName;
    readonly directive?: string;
    /** The campaign (e.g. "c1"). */
    readonly campaign?: string;
    /** The base running the directive or squad. */
    readonly base?: RoomName;
    /** The squad's task name. Its creeps are named `<task>_<spawn tick>_<n>`. */
    readonly task?: string;
    /** Human-readable detail, e.g. "4 of 4 members" or "cancelled: cancelled from the console". */
    readonly note?: string;
}

/** Saved in `Memory.journal`. */
export interface JournalMemory {
    /** Events not yet written to the segment. */
    pending: JournalEvent[];
}

/** The segment's contents, as JSON. */
export interface JournalSegment {
    readonly v: 1;
    readonly events: readonly JournalEvent[];
}
