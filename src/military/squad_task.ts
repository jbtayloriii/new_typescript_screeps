import { Intent } from "intents/types";
import { JournalEvent, JournalEventKind } from "journal/types";
import { getMyStructures, getRange } from "snapshot/queries";
import { MyCreepSnapshot, Pos, RoomSnapshot } from "snapshot/types";
import { SpawnRequest, SquadTaskMemory, TaskContext, TaskDefinition } from "tasks/types";
import { SCOUT_BODY } from "tasks/scout_task";
import { chooseTarget, CombatRole, CombatTarget, decideCombat, StructureTargets } from "./combat";
import { enemyProfile, HOME_DEFENSE_PRIORITY } from "./home_defense";
import { hostileSafeModeEnd, SAFE_MODE_SPAWN_LEAD } from "./safe_mode";
import {
    DEFAULT_SQUAD_SIZE, FORMING_SQUAD_PRIORITY, homeDefenseComposition, Mission, MISSION_PRIORITY, RETREAT_BELOW, RETREAT_RECOVER, SQUAD_BODIES,
    squadComposition, SquadState,
} from "./squads";

/** The leader waits for members farther away than this (outside combat). */
export const COHESION_RANGE = 3;
/** Members count as gathered at the rally point within this range. */
export const RALLY_RANGE = 4;
/**
 * A squad still incomplete once a member has waited this many ticks at the rally point (counted
 * from its spawn) moves out with the members it has, if that's at least half the squad, rather
 * than waiting while their lives run out. Missing members then join it wherever it is.
 */
export const RALLY_TIMEOUT = 500;
/** Escorts engage hostiles within this range of the creeps they guard. */
export const ESCORT_GUARD_RANGE = 6;
/** Any squad member fights back against hostiles this close, wherever it is. */
const SELF_DEFENSE_RANGE = 3;

const ROOM_CENTER_RANGE = 20;

const ROLE_ORDER: readonly CombatRole[] = ['melee', 'ranged', 'healer'];

/** The squad's members: its creeps except an attack's scout (see `scouting`). */
export function squadMembers(ctx: TaskContext): MyCreepSnapshot[] {
    return ctx.creeps.filter(c => c.memory.role !== 'scout');
}

/** True while an attack scouts its target first (the directive's `attackPhase`). */
export function isScouting(task: SquadTaskMemory, ctx: TaskContext): boolean {
    return task.mission === 'attack' && ctx.directives[task.directiveId]?.attackPhase === 'scouting';
}

function roleOf(creep: MyCreepSnapshot): CombatRole {
    const role = creep.memory.role;
    return role === 'melee' || role === 'ranged' || role === 'healer' ? role : 'melee';
}

function isOnEdge(pos: Pos): boolean {
    return pos.x === 0 || pos.y === 0 || pos.x === 49 || pos.y === 49;
}

/** The squad's leader: fighters before healers, then by name, so it's stable tick to tick. */
export function chooseLeader(members: readonly MyCreepSnapshot[]): MyCreepSnapshot | null {
    return [...members].sort((a, b) =>
        ROLE_ORDER.indexOf(roleOf(a)) - ROLE_ORDER.indexOf(roleOf(b)) || a.name.localeCompare(b.name))[0] ?? null;
}

/** True for a squad defending its own base's room (see `military/home_defense.ts`). */
export function isHomeDefense(task: SquadTaskMemory, ctx: TaskContext): boolean {
    return task.mission === 'defend' && task.targetRoom === ctx.home.name;
}

/**
 * The tick the target room's safe mode ends, if it's on and holds this squad back. Escorts guard
 * creeps rather than a room, and home defense fights in our own room, so neither is held.
 */
export function safeModeHold(task: SquadTaskMemory, ctx: TaskContext): number | undefined {
    if (task.mission === 'escort' || isHomeDefense(task, ctx)) {
        return undefined;
    }
    return hostileSafeModeEnd(task.targetRoom, ctx.world, ctx.intel);
}

/** The roles a squad wants. Home defense counters the attackers seen (see `enemyProfile`). */
function rolesFor(task: SquadTaskMemory, ctx: TaskContext): CombatRole[] {
    const directive = ctx.directives[task.directiveId];
    const size = directive?.size ?? DEFAULT_SQUAD_SIZE[task.mission];
    if (isHomeDefense(task, ctx)) {
        return homeDefenseComposition(size, directive?.threat ? enemyProfile(directive.threat) : 'mixed');
    }
    return squadComposition(task.mission, size);
}

/** The squad's state: the most common state among members that have one, else RALLY. */
export function currentSquadState(members: readonly MyCreepSnapshot[]): SquadState {
    const counts = new Map<number, number>();
    for (const m of members) {
        if (m.memory.state !== undefined) {
            counts.set(m.memory.state, (counts.get(m.memory.state) ?? 0) + 1);
        }
    }
    let best: number = SquadState.RALLY;
    let bestCount = 0;
    for (const [state, count] of counts) {
        if (count > bestCount) {
            best = state;
            bestCount = count;
        }
    }
    return best as SquadState;
}

/** The squad's total hits as a fraction of total max hits. */
export function squadHealth(members: readonly MyCreepSnapshot[]): number {
    const max = members.reduce((sum, m) => sum + m.hitsMax, 0);
    return max === 0 ? 1 : members.reduce((sum, m) => sum + m.hits, 0) / max;
}

/**
 * The next squad state:
 * - RALLY → ENGAGE once every role is filled, nobody is spawning, and all are at the rally point
 *   (or straight away when `rallies` is false: home defenders fight as soon as they spawn). Also
 *   once a member has waited RALLY_TIMEOUT, if at least half the squad has spawned and gathered:
 *   those members move out, and the rest follow as they spawn;
 * - ENGAGE → RETREAT below RETREAT_BELOW total health;
 * - RETREAT → ENGAGE once back above RETREAT_RECOVER.
 */
export function nextSquadState(
    state: SquadState,
    members: readonly MyCreepSnapshot[],
    wanted: number,
    rally: Pos,
    rallies = true): SquadState {
    switch (state) {
        case SquadState.RALLY: {
            if (!rallies) {
                return SquadState.ENGAGE;
            }
            const present = members.filter(m => !m.spawning);
            const gathered = present.every(m => getRange(m.pos, rally) <= RALLY_RANGE);
            const complete = members.length >= wanted && present.length === members.length;
            const waitedTooLong = present.some(m => m.ticksToLive !== undefined && m.ticksToLive < CREEP_LIFE_TIME - RALLY_TIMEOUT);
            const enough = present.length >= Math.ceil(wanted / 2);
            return gathered && (complete || (waitedTooLong && enough)) ? SquadState.ENGAGE : SquadState.RALLY;
        }
        case SquadState.ENGAGE:
            return squadHealth(members) < RETREAT_BELOW ? SquadState.RETREAT : SquadState.ENGAGE;
        case SquadState.RETREAT:
            return squadHealth(members) >= RETREAT_RECOVER ? SquadState.ENGAGE : SquadState.RETREAT;
    }
}

/** Where the squad gathers and retreats to: next to the home spawn, else the home room's center. */
export function rallyPoint(home: RoomSnapshot): Pos {
    return getMyStructures(home, STRUCTURE_SPAWN)[0]?.pos ?? { x: 25, y: 25, roomName: home.name };
}

/** Escorts: the creeps of the escorted directive's task(s) in this base. */
function escortedCreeps(task: SquadTaskMemory, ctx: TaskContext): MyCreepSnapshot[] {
    const escortedId = ctx.directives[task.directiveId]?.escortedId;
    if (!escortedId) {
        return [];
    }
    const taskNames = new Set(ctx.baseTasks.filter(t => 'directiveId' in t && t.directiveId === escortedId).map(t => t.name));
    return ctx.world.myCreeps.filter(c => taskNames.has(c.memory.taskName) && !c.spawning)
        .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Journal events for this tick's squad changes (see journal/): a change of squad state, and the
 * first member reaching the target room (not for home defense, which starts there). Members that
 * reach it are marked `arrived`, so it's recorded once per squad.
 */
export function squadEvents(
    task: SquadTaskMemory,
    ctx: TaskContext,
    state: SquadState,
    next: SquadState,
    members: readonly MyCreepSnapshot[],
    wanted: number): Intent[] {
    const intents: Intent[] = [];
    const event = (kind: JournalEventKind, note: string): JournalEvent =>
        ({ tick: ctx.world.tick, kind, room: task.targetRoom, directive: task.directiveId, base: ctx.home.name, task: task.name, note });
    const health = `${Math.round(100 * squadHealth(members))}% health`;
    if (state !== next) {
        const ev = next === SquadState.ENGAGE && state === SquadState.RALLY ? event('squadEngage', `${task.mission} with ${members.length} of ${wanted} members`)
            : next === SquadState.RETREAT ? event('squadRetreat', `${health}, ${members.length} members`)
                : next === SquadState.ENGAGE ? event('squadRecover', health)
                    : event('squadRecall', (() => {
                        const held = safeModeHold(task, ctx);
                        return held !== undefined ? `held by safe mode until ${held}` : 'back to the rally point';
                    })());
        intents.push({ kind: 'recordEvent', event: ev });
    }
    if (!isHomeDefense(task, ctx)) {
        const reached = members.filter(m => m.pos.roomName === task.targetRoom && !m.memory.arrived);
        if (reached.length > 0 && !squadMembers(ctx).some(c => c.memory.arrived)) {
            intents.push({ kind: 'recordEvent', event: event('squadArrived', `${reached.length} of ${members.length} members, ${health}`) });
        }
        intents.push(...reached.map((m): Intent => ({ kind: 'setCreepMemory', creepName: m.name, patch: { arrived: true } })));
    }
    return intents;
}

const STRUCTURE_TARGETS: Record<Mission, StructureTargets> = {
    attack: 'all',
    defend: 'invaderCores',
    escort: 'none',
};

/**
 * An attack's scout goes to the middle of the target room and stays there: its vision keeps the
 * intel fresh. It isn't part of the squad.
 */
function scoutIntents(task: SquadTaskMemory, ctx: TaskContext): Intent[] {
    const center: Pos = { x: 25, y: 25, roomName: task.targetRoom };
    return ctx.creeps
        .filter(c => c.memory.role === 'scout' && !c.spawning
            && (c.pos.roomName !== task.targetRoom || getRange(c.pos, center) > ROOM_CENTER_RANGE))
        .map((c): Intent => ({ kind: 'move', creepName: c.name, target: center, range: ROOM_CENTER_RANGE }));
}

/** The target for one member: in the mission area per the mission's rules, plus self-defense anywhere. */
function targetFor(member: MyCreepSnapshot, task: SquadTaskMemory, ctx: TaskContext, guarded: readonly MyCreepSnapshot[]): CombatTarget | null {
    const room = ctx.world.getRoom(member.pos.roomName);
    if (!room) {
        return null;
    }
    if (task.mission === 'escort') {
        const threat = chooseTarget(member.pos, room, 'none');
        const nearGuarded = threat && guarded.some(g => getRange(g.pos, threat.pos) <= ESCORT_GUARD_RANGE);
        if (threat && (nearGuarded || getRange(member.pos, threat.pos) <= SELF_DEFENSE_RANGE)) {
            return threat;
        }
        return null;
    }
    if (member.pos.roomName === task.targetRoom) {
        return chooseTarget(member.pos, room, STRUCTURE_TARGETS[task.mission]);
    }
    const nearby = chooseTarget(member.pos, room, 'none');
    return nearby && getRange(member.pos, nearby.pos) <= SELF_DEFENSE_RANGE ? nearby : null;
}

/**
 * A combat squad for an attack, defend or escort directive.
 *
 * Members (melee, ranged, healers; see `squadComposition`) gather at the rally point next to the
 * home spawn until the squad is complete, then move out together: the leader heads for the
 * target (the target room, or the escorted creeps), followers stay next to the leader, and the
 * leader waits for anyone more than COHESION_RANGE behind (except on room-edge tiles, where
 * waiting would bounce it between rooms). In the mission area every member fights (see
 * `decideCombat`). Below 40% total health the squad retreats to the rally point and re-engages
 * at 90%. A replacement for a lost member joins the squad wherever it is.
 *
 * Members spawn at the mission's priority until the first one exists, then the rest of the
 * forming squad at FORMING_SQUAD_PRIORITY. If the squad is still incomplete after RALLY_TIMEOUT,
 * it moves out with what it has (see `nextSquadState`).
 *
 * An attack whose target intel is too old (`attackPhase` 'scouting', set by the planner) first
 * sends a scout, which stays in the room, and spawns no members until the intel is fresh. A squad
 * that has already started forming carries on.
 *
 * While the target room is in another player's safe mode, our creeps there can't attack or heal,
 * so the squad stays at (or goes back to) the rally point, and spawns nothing until
 * SAFE_MODE_SPAWN_LEAD ticks of it are left. Once it ends the squad moves out as usual.
 *
 * Home defense (a defend directive for the base's own room) differs: it spawns at
 * HOME_DEFENSE_PRIORITY (the first defender with the energy available now), counters the
 * attackers seen (`homeDefenseComposition`), and skips the rally, so each defender fights as it
 * spawns.
 */
export const squadTask: TaskDefinition<SquadTaskMemory> = {
    getSpawnRequests(task, ctx) {
        const directive = ctx.directives[task.directiveId];
        if (!directive || directive.status !== 'active') {
            return [];
        }
        const held = safeModeHold(task, ctx);
        if (held !== undefined && held - ctx.world.tick > SAFE_MODE_SPAWN_LEAD) {
            return [];
        }
        const home = isHomeDefense(task, ctx);
        const roles = rolesFor(task, ctx);
        const squad = squadMembers(ctx);
        const requests: SpawnRequest[] = [];
        if (isScouting(task, ctx)) {
            if (!ctx.creeps.some(c => c.memory.role === 'scout')) {
                requests.push({ taskName: task.name, priority: MISSION_PRIORITY[task.mission], body: SCOUT_BODY, memory: { role: 'scout', targetRoom: task.targetRoom } });
            }
            // The squad waits for the scout's report, unless it has already started forming.
            if (squad.length === 0) {
                return requests;
            }
        }
        // Once the first member exists (even still spawning), the rest of a forming squad spawns
        // ahead of most of the economy, so members don't age at the rally point.
        const forming = squad.length > 0 && currentSquadState(squad.filter(c => !c.spawning)) === SquadState.RALLY;
        const basePriority = home ? HOME_DEFENSE_PRIORITY : forming ? FORMING_SQUAD_PRIORITY : MISSION_PRIORITY[task.mission];
        const memberRequests = (): number => requests.filter(r => r.memory?.role !== 'scout').length;
        for (const role of ROLE_ORDER) {
            const have = squad.filter(c => c.memory.role === role).length;
            const want = roles.filter(r => r === role).length;
            for (let i = have; i < want; i++) {
                requests.push({
                    taskName: task.name,
                    priority: basePriority - memberRequests(),
                    body: SQUAD_BODIES[role],
                    memory: { role },
                    // The base is under attack: the first defender spawns with the energy there is now.
                    ...(home && squad.length === 0 && memberRequests() === 0 ? { urgent: true } : {}),
                });
            }
        }
        return requests;
    },

    decide(task, ctx) {
        const directive = ctx.directives[task.directiveId];
        if (!directive) {
            return [];
        }
        const intents: Intent[] = scoutIntents(task, ctx);
        const squad = squadMembers(ctx);
        const members = squad.filter(c => !c.spawning);
        if (members.length === 0) {
            return intents;
        }
        const wanted = rolesFor(task, ctx).length;
        const rally = rallyPoint(ctx.home);
        const state = currentSquadState(members);
        // Held by the target's safe mode: wait at the rally point (members already out come back).
        const next = safeModeHold(task, ctx) !== undefined ? SquadState.RALLY
            : nextSquadState(state, squad, wanted, rally, !isHomeDefense(task, ctx));
        for (const m of squad) {
            // New members (no state yet) join the squad's state, so reinforcements go straight to it.
            if (m.memory.state !== next) {
                intents.push({ kind: 'setCreepMemory', creepName: m.name, patch: { state: next } });
            }
        }
        intents.push(...squadEvents(task, ctx, state, next, members, wanted));

        const leader = chooseLeader(members)!;
        const guarded = task.mission === 'escort' ? escortedCreeps(task, ctx) : [];
        const destination: Pos | null = next !== SquadState.ENGAGE ? rally
            : task.mission === 'escort' ? guarded[0]?.pos ?? rally
                : { x: 25, y: 25, roomName: task.targetRoom };
        const destinationRange = next !== SquadState.ENGAGE ? RALLY_RANGE - 1
            : task.mission === 'escort' ? 2 : ROOM_CENTER_RANGE;

        for (const member of members) {
            const role = roleOf(member);
            const room = ctx.world.getRoom(member.pos.roomName);
            // Retreating squads only fight back; otherwise they fight in the mission area.
            const target = next === SquadState.ENGAGE ? targetFor(member, task, ctx, guarded)
                : room ? (() => {
                    const t = chooseTarget(member.pos, room, 'none');
                    return t && getRange(member.pos, t.pos) <= SELF_DEFENSE_RANGE ? t : null;
                })() : null;

            if (room && (target || role === 'healer')) {
                const follow = member === leader ? destination : leader.pos;
                intents.push(...decideCombat(member, role, target, room, members, follow));
                // A healer leading (healer-only squad) still travels when nobody needs healing.
                if (role === 'healer' && member === leader && destination && !intents.some(i => i.kind === 'move' && i.creepName === member.name)
                    && getRange(member.pos, destination) > destinationRange) {
                    intents.push({ kind: 'move', creepName: member.name, target: destination, range: destinationRange });
                }
                continue;
            }

            if (member === leader) {
                const straggler = members.some(m => m !== leader && getRange(m.pos, leader.pos) > COHESION_RANGE);
                const waiting = next === SquadState.ENGAGE && straggler && !isOnEdge(leader.pos);
                if (!waiting && destination && getRange(leader.pos, destination) > destinationRange) {
                    intents.push({ kind: 'move', creepName: leader.name, target: destination, range: destinationRange });
                }
            } else if (getRange(member.pos, leader.pos) > 1) {
                intents.push({ kind: 'move', creepName: member.name, target: leader.pos, range: 1 });
            }
        }
        return intents;
    },

    isDone(task, ctx) {
        return ctx.directives[task.directiveId]?.status !== 'active';
    },
};
