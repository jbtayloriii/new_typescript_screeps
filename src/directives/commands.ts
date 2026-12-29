import { shortNumber } from "utils/string_utils";
import { isValidRoomName, roomLinearDistance } from "utils/room_names";
import { DirectiveStore } from "./store";
import { Directive, DirectiveType, isEnded, isMilitary } from "./types";
import { MAX_SQUAD_SIZE } from "military/squads";
import { assessClaim, ClaimAssessment } from "./claim_phases";
import { DirectivePlanInput } from "./planning";
import { FULL_EXTENSION_STAMPS } from "./spawn_position";
import { summarizeLayout } from "visuals/layout_overlay";
import { VISUALS_DURATION } from "visuals/settings";
import { JournalEvent } from "journal/types";
import { formatEvent } from "journal/journal";
import { IntelMap, PowerBankIntel, RoomIntel } from "intel/types";
import { assessHarvest, HarvestAssessment } from "highways/harvest";
import { getMyStructures, powerIn } from "snapshot/queries";
import { knownPowerBanks } from "highways/highways";
import { armedTowers, attackProfile } from "military/attack_profile";

/**
 * Console commands, installed as the global `cmd` (see main.ts). Each returns a message for the
 * console. They only create or cancel directives; the empire planner and bases do the rest.
 *
 *   cmd.remoteMine('W1N2')                remote mine W1N2 from the closest base
 *   cmd.scout('W5N5', { base: 'W1N1' })   scout a room from a given base
 *   cmd.claim('W2N3', { x: 20, y: 25 })   claim a room, with the first spawn at (20, 25)
 *   cmd.loot('W4N4')                      carry a room's loose energy home
 *   cmd.highways()                        highway rooms in reach and the power banks seen there
 *   cmd.powerHarvest('W10S14', { check: true })  dry run of harvesting a power bank
 *   cmd.list() / cmd.list(true)           active directives / including finished ones
 *   cmd.cancel('d3')                      cancel a directive
 *   cmd.layout('W1N1')                    print a base's planned layout and show it in the room
 *   cmd.journal(20, 'W12S15')             the last 20 journal events, for one room
 */
export interface Commands {
    help(): string;
    list(includeEnded?: boolean): string;
    cancel(id: string): string;
    remoteMine(room: RoomName, opts?: { base?: RoomName }): string;
    scout(room: RoomName, opts?: { base?: RoomName }): string;
    claim(room: RoomName, opts?: { base?: RoomName, x?: number, y?: number, force?: boolean }): string;
    evaluate(room: RoomName, opts?: { base?: RoomName, x?: number, y?: number }): string;
    loot(room: RoomName, opts?: { base?: RoomName }): string;
    attack(room: RoomName, opts?: { base?: RoomName, size?: number }): string;
    defend(room: RoomName, opts?: { base?: RoomName, size?: number }): string;
    escort(directiveId: string, opts?: { size?: number }): string;
    highwayScout(base: RoomName): string;
    highways(base?: RoomName): string;
    powerHarvest(room: RoomName, opts?: { base?: RoomName, check?: boolean, force?: boolean }): string;
    layout(room: RoomName, mode?: 'off'): string;
    journal(count?: number, room?: RoomName): string;
}

export const HELP = `Directives (empire-level goals):
  cmd.remoteMine(room, { base? })      remote mine a room (overrides the automatic choice)
  cmd.scout(room, { base? })           send a scout to a room once
  cmd.claim(room, { base?, x?, y?, force? })  claim a room: scout, check, wait for the base to be
                                       ready (force skips that), claim, build the spawn; x/y place it
  cmd.evaluate(room, { base?, x?, y? })   dry run of a claim: spawn tile, distances, checks
  cmd.loot(room, { base? })            carry a room's loose energy home (containers, ruins, tombstones,
                                       drops); waits while it's defended. Attacks loot automatically.
  cmd.attack(room, { base?, size? })   attack a room's spawns and towers: an assault campaign (cmd.campaign.help()),
                                       checked and started. size: that many creeps (else sized from intel)
  cmd.defend(room, { base?, size? })   send a squad to keep a room clear (default 2)
  cmd.escort(id, { size? })            guard another directive's creeps (e.g. a claim)
  cmd.highwayScout(base)               watch the highway rooms near a base for power banks (automatic at
                                       RCL 8 with a power spawn or observer; sends a scout without one)
  cmd.highways(base?)                  the highway rooms in reach and the power banks seen there
  cmd.powerHarvest(room, { base?, check?, force? })  break the power bank in a highway room and bring
                                       the power home. check: only show the plan; force: skip the
                                       "not now" checks
  cmd.list(includeEnded?)              list directives
  cmd.cancel(id)                       cancel a directive
  cmd.layout(room, 'off'?)             print a base's layout and warnings; show it in the room
  cmd.journal(count?, room?)           the last journal events (attacks, defenses, claims), default 20
Campaigns (planned attacks): cmd.campaign.help()
Flags: yellow = remote mine, white = scout, purple = claim (spawn on the flag), orange = loot. Remove the flag to cancel.

Visuals (HUD, switches off after 200 ticks):
  cmd.visuals()                        list rooms with visuals on
  cmd.visuals(room)                    toggle the default panels (header, tasks, spawn, economy)
  cmd.visuals(room, 'off' | 'all' | ['tasks', 'spawn'])`;

export function formatDirective(d: Directive): string {
    const parts = [`${d.id} ${d.type} ${d.targetRoom}`, `[${d.status}]`];
    if (d.baseRoomName) parts.push(`from ${d.baseRoomName}`);
    parts.push(`(${d.source}${d.flagName ? ` flag ${d.flagName}` : ''})`);
    if (d.phase && !isEnded(d)) parts.push(d.phase);
    if (d.attackPhase && !isEnded(d)) parts.push(d.attackPhase);
    if (d.type === 'claim' && d.spawnPos) {
        const built = d.spawnProgress !== undefined ? ` ${Math.floor(100 * d.spawnProgress / CONSTRUCTION_COST[STRUCTURE_SPAWN])}%` : '';
        parts.push(`spawn ${d.spawnPos.x},${d.spawnPos.y}${built}`);
    }
    if (d.type === 'powerHarvest' && d.bank && !isEnded(d)) {
        parts.push(d.harvestPhase === 'hauling' ? `hauling, ${d.loosePower ?? 0} power left there`
            : `breaking, ${d.bank.power} power, ${Math.ceil(100 * d.bank.hits / POWER_BANK_HITS)}% hits left`);
    }
    if (d.force) parts.push('forced');
    if (d.size !== undefined) parts.push(`size ${d.size}`);
    if (d.escortedId) parts.push(`escorting ${d.escortedId}`);
    if (d.reason) parts.push(`- ${d.reason}`);
    return parts.join(' ');
}

/**
 * What an attack directive's target looks like from intel (see `military/attack_profile.ts`), as
 * one line under it in `cmd.list`, so it can be checked against the room.
 */
export function formatAttackIntel(intel: RoomIntel | undefined, tick: number): string {
    const profile = attackProfile(intel, tick);
    if (!intel) {
        return `target: ${profile}, no intel`;
    }
    const parts = [`target: ${profile}, intel ${tick - intel.lastSeen} ticks old`];
    const d = intel.defense;
    if (d) {
        const energy = d.towers.reduce((sum, t) => sum + t.energy, 0);
        parts.push(`towers ${armedTowers(intel)}/${d.towers.length} armed (${shortNumber(energy)} energy)`);
        parts.push(`spawns ${d.spawns}`);
        const key = d.ramparts.minKeyHits === undefined ? '' : `, weakest over a spawn/tower ${shortNumber(d.ramparts.minKeyHits)}`;
        parts.push(`ramparts ${d.ramparts.count}${key}`);
        const t = d.threat;
        parts.push(`creep parts ${t.attack} attack, ${t.ranged} ranged, ${t.work} work, ${t.heal} heal`);
        parts.push(`stored ${shortNumber(d.storedEnergy)}`);
    } else {
        parts.push(`combat creeps ${intel.hostileCombatCreeps}`, `towers ${armedTowers(intel)}`, `structures ${intel.hostileStructures ?? 0}`);
    }
    return parts.join(' · ');
}

/** A harvest plan as console lines (see `cmd.powerHarvest`). */
export function formatHarvest(room: RoomName, base: RoomName, bank: PowerBankIntel | undefined, a: HarvestAssessment): string {
    const lines = [`${room} from ${base}:`];
    if (bank && a.pairs > 0) {
        lines.push(`  bank ${bank.power} power · ${a.travel} ticks away · room for ${a.stations.length} pair${a.stations.length === 1 ? '' : 's'} at once`);
        lines.push(`  ~${a.breakTicks} ticks to break · ${a.pairs} pairs + ${a.haulers} haulers · ${shortNumber(a.energy)} energy`);
    }
    if (a.blocker) {
        lines.push(`  can't harvest: ${a.blocker}`);
    } else {
        lines.push(a.holds.length === 0 ? '  ok' : `  not now (force skips): ${a.holds.join('; ')}`);
    }
    return lines.join('\n');
}

/** A base's highway rooms, closest first, with their power banks (see `cmd.highways`). */
export function formatHighways(base: RoomName, survey: HighwaySurvey | undefined, intel: IntelMap, tick: number): string {
    if (!survey) {
        return `${base}: not scouting highways (cmd.highwayScout('${base}') starts it)`;
    }
    const paths = Object.entries(survey.paths).sort(([, a], [, b]) => a.ticks - b.ticks);
    const searching = survey.queue.length > 0 ? `, ${survey.queue.length} still to search` : '';
    const lines = [`${base}: ${paths.length} highway room${paths.length === 1 ? '' : 's'} in reach${searching}`];
    for (const [room, path] of paths) {
        const seen = intel[room] ? `seen ${tick - intel[room].lastSeen} ago` : 'not seen yet';
        const banks = knownPowerBanks(intel, room, tick).map(b =>
            ` · bank at ${b.x},${b.y}: ${b.power} power, ${shortNumber(b.hits)} hits, ${b.decaysAt - tick} ticks left, ${b.openSpots} open tiles`);
        lines.push(`  ${room} · ${path.ticks} ticks away · ${seen}${banks.join('')}`);
    }
    return lines.join('\n');
}

/** A claim evaluation as console lines (see `cmd.evaluate`). */
export function formatClaimAssessment(room: RoomName, baseRoomName: RoomName, a: ClaimAssessment): string {
    if (a.noIntel) {
        return `No intel for ${room}: run cmd.scout('${room}') first (or cmd.claim, which scouts it).`;
    }
    const lines = [`${room} from ${baseRoomName}:`];
    if (a.cancel) {
        lines.push(`  can't claim: ${a.cancel}`);
        return lines.join('\n');
    }
    const e = a.evaluation!;
    lines.push(`  spawn ${e.spawnPos.x},${e.spawnPos.y} · sources ${e.sourceDistances.join(', ')} · controller ${e.controllerDistance} (walking)`);
    lines.push(`  extension stamps ${e.extensionStamps}/${FULL_EXTENSION_STAMPS} · route ${a.route!.length} room${a.route!.length === 1 ? '' : 's'}: ${a.route!.join(' → ')}`);
    lines.push(`  room: ${a.hold ? `hold (${a.hold})` : 'ok'} · base: ${a.notReady ? `not ready (${a.notReady})` : 'ready'}`);
    for (const w of e.warnings) lines.push(`  warning: ${w}`);
    return lines.join('\n');
}

/**
 * `getBuilt` returns "x_y_structureType" for every structure and construction site in a room, or
 * undefined without vision. It's only used for `cmd.layout`'s built/planned counts.
 * `getPlanInput` gives what the empire planner sees this tick, for `cmd.evaluate`.
 * `getJournal` gives the event journal, oldest first, for `cmd.journal`.
 */
export function createCommands(
    getMemory: () => Memory,
    getTick: () => number,
    getBuilt: (room: RoomName) => ReadonlySet<string> | undefined = () => undefined,
    getPlanInput?: () => DirectivePlanInput,
    getJournal: () => readonly JournalEvent[] = () => getMemory().journal?.pending ?? []): Commands {
    const store = () => new DirectiveStore(getMemory());

    function addDirective(
        type: DirectiveType,
        room: RoomName,
        base?: RoomName,
        spawnPos?: { x: number, y: number },
        extra: { size?: number, escortedId?: string, force?: boolean } = {}): string {
        if (!isValidRoomName(room)) {
            return `Invalid room name: ${room}`;
        }
        if (base !== undefined && !getMemory().bases_v3[base]) {
            return `Not a base: ${base}`;
        }
        if (extra.size !== undefined && (!Number.isInteger(extra.size) || extra.size < 1 || extra.size > MAX_SQUAD_SIZE)) {
            return `Size must be a whole number from 1 to ${MAX_SQUAD_SIZE}: ${extra.size}`;
        }
        const existing = store().all().find(d => d.type === type && d.targetRoom === room && !isEnded(d)
            && (type !== 'escort' || d.escortedId === extra.escortedId));
        if (existing) {
            return `Already exists: ${formatDirective(existing)}`;
        }
        const created = store().add({ type, targetRoom: room, source: 'manual', baseRoomName: base, spawnPos, ...extra }, getTick());
        return `Created ${formatDirective(created)}`;
    }

    return {
        help: () => HELP,

        list(includeEnded = false) {
            const shown = store().all().filter(d => includeEnded || !isEnded(d));
            const intel = getMemory().intel ?? {};
            const line = (d: Directive) => d.type === 'attack' && !isEnded(d)
                ? `${formatDirective(d)}\n    ${formatAttackIntel(intel[d.targetRoom], getTick())}`
                : formatDirective(d);
            return shown.length === 0 ? 'No directives.' : shown.map(line).join('\n');
        },

        cancel(id: string) {
            const directive = store().get(id);
            if (!directive) {
                return `No directive ${id}`;
            }
            if (isEnded(directive)) {
                return `Already ${directive.status}: ${formatDirective(directive)}`;
            }
            store().end(id, 'cancelled', 'cancelled from the console', getTick());
            return `Cancelled ${formatDirective(store().get(id)!)}`;
        },

        remoteMine: (room, opts = {}) => addDirective('remoteMine', room, opts.base),
        scout: (room, opts = {}) => addDirective('scout', room, opts.base),
        claim(room, opts = {}) {
            const hasPos = opts.x !== undefined && opts.y !== undefined;
            if (hasPos && (opts.x! < 1 || opts.x! > 48 || opts.y! < 1 || opts.y! > 48)) {
                return `Spawn position must be within 1-48: (${opts.x}, ${opts.y})`;
            }
            return addDirective('claim', room, opts.base, hasPos ? { x: opts.x!, y: opts.y! } : undefined,
                opts.force ? { force: true } : {});
        },

        evaluate(room, opts = {}) {
            if (!isValidRoomName(room)) {
                return `Invalid room name: ${room}`;
            }
            if (!getPlanInput) {
                return 'cmd.evaluate needs the game world.';
            }
            const input = getPlanInput();
            const base = opts.base !== undefined
                ? input.bases.find(b => b.roomName === opts.base)
                : [...input.bases].sort((a, b) => roomLinearDistance(a.roomName, room) - roomLinearDistance(b.roomName, room))[0];
            if (!base) {
                return opts.base !== undefined ? `Not a base: ${opts.base}` : 'No bases.';
            }
            const spawnPos = opts.x !== undefined && opts.y !== undefined ? { x: opts.x, y: opts.y } : undefined;
            const assessment = assessClaim(room, base, { world: input.world, intel: input.intel, directives: input.directives }, { spawnPos });
            return formatClaimAssessment(room, base.roomName, assessment);
        },

        // The directive's room is the base itself.
        highwayScout: (base) => addDirective('highwayScout', base, base),

        highways(base) {
            const { bases_v3: bases, intel } = getMemory();
            if (base !== undefined && !bases[base]) {
                return `Not a base: ${base}`;
            }
            const shown = base !== undefined ? [base] : Object.keys(bases);
            return shown.length === 0 ? 'No bases.' : shown.map(b => formatHighways(b, bases[b].highways, intel ?? {}, getTick())).join('\n');
        },

        powerHarvest(room, opts = {}) {
            if (!isValidRoomName(room)) {
                return `Invalid room name: ${room}`;
            }
            if (!getPlanInput) {
                return 'cmd.powerHarvest needs the game world.';
            }
            const { world, bases, intel, directives } = getPlanInput();
            const pathFrom = (b: RoomName) => getMemory().bases_v3[b]?.highways?.paths[room];
            const base = opts.base !== undefined
                ? bases.find(b => b.roomName === opts.base)
                : [...bases].sort((a, b) => (pathFrom(a.roomName)?.ticks ?? 1e6) - (pathFrom(b.roomName)?.ticks ?? 1e6))[0];
            if (!base) {
                return opts.base !== undefined ? `Not a base: ${opts.base}` : 'No bases.';
            }
            const running = directives.filter(d => d.type === 'powerHarvest' && !isEnded(d));
            const existing = running.find(d => d.targetRoom === room);
            if (existing) {
                return `Already exists: ${formatDirective(existing)}`;
            }
            const bank = [...knownPowerBanks(intel, room, world.tick)].sort((a, b) => b.power - a.power)[0];
            const path = pathFrom(base.roomName);
            const home = world.getRoom(base.roomName);
            const assessment = assessHarvest({
                tick: world.tick, bank, path, terrain: world.getTerrain(room),
                energyCapacity: base.energyCapacity, storageEnergy: base.storageEnergy, underAttack: base.underAttack,
                powerStock: home ? getMyStructures(home, STRUCTURE_STORAGE).reduce((sum, s) => sum + powerIn(s), 0) : 0,
                harvesting: running.some(d => d.baseRoomName === base.roomName),
                hostilesLastSeen: intel[room]?.hostilesLastSeen,
            });
            const plan = formatHarvest(room, base.roomName, bank, assessment);
            if (opts.check || assessment.blocker || (assessment.holds.length > 0 && !opts.force)) {
                return plan;
            }
            // Its own copy of the path, so the harvest doesn't depend on scouting going on.
            const created = store().add({ type: 'powerHarvest', targetRoom: room, source: 'manual', baseRoomName: base.roomName,
                bank, highway: path, ...(opts.force ? { force: true } : {}) }, getTick());
            return `Created ${formatDirective(created)}\n${plan}`;
        },

        layout(room, mode) {
            const memory = getMemory();
            const base = memory.bases_v3[room];
            if (!base) {
                return `Not a base: ${room}`;
            }
            memory.visuals ??= {};
            const current = memory.visuals[room];
            const isOn = current !== undefined && getTick() < current.until;
            const others = isOn ? current.panels.filter(p => p !== 'layout') : [];
            if (mode === 'off') {
                if (others.length > 0) {
                    memory.visuals[room] = { panels: others, until: current!.until };
                } else {
                    delete memory.visuals[room];
                }
                return `Layout overlay off in ${room}.`;
            }
            memory.visuals[room] = { panels: [...others, 'layout'], until: getTick() + VISUALS_DURATION };
            return `${summarizeLayout(room, base, getBuilt(room))}\nLayout overlay on in ${room} for ${VISUALS_DURATION} ticks (cmd.layout('${room}', 'off') to hide).`;
        },

        journal(count = 20, room) {
            const events = getJournal().filter(e => room === undefined || e.room === room).slice(-count);
            return events.length === 0 ? 'No journal events.' : events.map(formatEvent).join('\n');
        },

        loot(room, opts = {}) {
            if (isValidRoomName(room) && !getMemory().intel?.[room]) {
                return `No intel for ${room}: run cmd.scout('${room}') first.`;
            }
            return addDirective('loot', room, opts.base);
        },
        attack: (room, opts = {}) => addDirective('attack', room, opts.base, undefined, { size: opts.size }),
        defend: (room, opts = {}) => addDirective('defend', room, opts.base, undefined, { size: opts.size }),
        escort(directiveId, opts = {}) {
            const escorted = store().get(directiveId);
            if (!escorted) {
                return `No directive ${directiveId}`;
            }
            if (isEnded(escorted) || isMilitary(escorted.type)) {
                return `Can't escort ${formatDirective(escorted)}`;
            }
            // The escort's base is set from the escorted directive by the planner.
            return addDirective('escort', escorted.targetRoom, undefined, undefined, { size: opts.size, escortedId: directiveId });
        },
    };
}
