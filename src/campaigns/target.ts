import { isAttackableHostileStructure } from "intel/record_intel";
import { IntelMap } from "intel/types";
import { ATTACK_INTEL_MAX_AGE } from "military/attack_profile";
import { RoomSnapshot, StructureSnapshot } from "snapshot/types";
import { TerrainView, WorldSnapshot } from "snapshot/world";
import { BreachPlan, Campaign, CampaignGoal, MeetingPoint, Objective, RoomSide, TargetRecord } from "./types";
import { breakTicks, isObstacle, planBreach } from "./breach";
import { APPROACH_REPLAN_INTERVAL, planApproach } from "./meeting";
import { hashText } from "./plan";
import { exitTiles, ROOM_SIDES, sideToward, tileFromSide } from "./room_edges";
import { CampaignStore } from "./store";

/** A visible target is recorded again at most this often. */
export const TARGET_REFRESH_INTERVAL = 25;
/** Older than this, the `scout` step scouts again instead of ending at once. */
export const TARGET_MAX_AGE = ATTACK_INTEL_MAX_AGE;
/** How many drain tiles to keep. */
const DRAIN_TILES = 3;

/** The structures the goal needs gone, in a visible target room. */
export function objectivesFor(goal: CampaignGoal, room: RoomSnapshot): StructureSnapshot[] {
    switch (goal.kind) {
        case 'spawnsTowers':
            return room.structures.filter(s => s.owner === 'other'
                && (s.structureType === STRUCTURE_SPAWN || s.structureType === STRUCTURE_TOWER));
        case 'allOwned':
            return room.structures.filter(s => isAttackableHostileStructure(s)
                || (goal.ramparts === true && s.owner === 'other' && s.structureType === STRUCTURE_RAMPART));
        case 'structures':
            // Not only theirs: walls have no owner.
            return room.structures.filter(s => s.owner !== 'me' && s.structureType !== STRUCTURE_CONTROLLER
                && goal.types.includes(s.structureType));
    }
}

/** Where units gather: set by hand, or the approach's. */
export function meetingPointOf(c: Campaign): MeetingPoint | undefined {
    return c.meetingPoint ?? c.approach?.meeting;
}

/** The target's side units come in by: facing a hand-set meeting room next to it, or the route's. */
export function entranceOf(c: Campaign): RoomSide | 'any' {
    const manual = c.meetingPoint ? sideToward(c.targetRoom, c.meetingPoint.roomName) : undefined;
    return manual ?? c.approach?.entrance ?? 'any';
}

/** True if the `scout` step would send a scout: the target was never seen, or not for a while. */
export function needsScout(c: Campaign, tick: number): boolean {
    return c.target === undefined || tick - c.target.seenAt > TARGET_MAX_AGE;
}

export function objectivesLeft(target: TargetRecord): Objective[] {
    return target.objectives.filter(o => o.destroyedAt === undefined);
}

/**
 * The campaign's record of a visible target: objectives (new ones added, missing ones marked
 * destroyed), towers, the breach (planned again only when the barriers or objectives changed;
 * otherwise just its hits updated), and the drain tiles.
 */
export function recordTarget(previous: TargetRecord | undefined, room: RoomSnapshot, goal: CampaignGoal,
    entrance: RoomSide | 'any', terrain: TerrainView, tick: number): TargetRecord {
    const rampartHits = new Map(room.structures
        .filter(s => s.structureType === STRUCTURE_RAMPART && s.owner === 'other')
        .map(s => [`${s.pos.x},${s.pos.y}`, s.hits]));
    const current = objectivesFor(goal, room);
    const objectives: Objective[] = current.map(s => {
        const rampart = s.structureType === STRUCTURE_RAMPART ? undefined : rampartHits.get(`${s.pos.x},${s.pos.y}`);
        return {
            id: s.id, type: s.structureType, x: s.pos.x, y: s.pos.y, hits: s.hits,
            ...(rampart !== undefined ? { rampartHits: rampart } : {}),
            lastSeen: tick,
        };
    });
    const seen = new Set(current.map(s => s.id));
    for (const o of previous?.objectives ?? []) {
        if (!seen.has(o.id)) {
            objectives.push(o.destroyedAt !== undefined ? o : { ...o, destroyedAt: tick });
        }
    }
    const towers = room.structures
        .filter(s => s.structureType === STRUCTURE_TOWER && s.owner === 'other')
        .map(s => ({ x: s.pos.x, y: s.pos.y, energy: s.store?.energy ?? 0 }));
    const owner = room.controller?.owner;
    return {
        seenAt: tick,
        ...(owner !== undefined ? { owner } : {}),
        objectives,
        towers,
        breach: breach(previous?.breach, room, current, entrance, terrain, tick),
        drainTiles: drainTiles(terrain, entrance, towers),
    };
}

function breach(previous: BreachPlan | undefined, room: RoomSnapshot, objectives: readonly StructureSnapshot[],
    entrance: RoomSide | 'any', terrain: TerrainView, tick: number): BreachPlan {
    const obstacles = room.structures.filter(isObstacle);
    const signature = breachSignature(entrance, objectives, obstacles);
    if (previous && previous.signature === signature) {
        // Same barriers, give or take some hits: keep the plan, with today's hits.
        const hits = new Map(obstacles.map(s => [`${s.pos.x},${s.pos.y},${s.structureType}`, s.hits]));
        const barriers = previous.barriers.map(b => ({ ...b, hits: hits.get(`${b.x},${b.y},${b.type}`) ?? b.hits }));
        return { ...previous, barriers, breakTicks: barriers.reduce((sum, b) => sum + breakTicks(b.hits), 0) };
    }
    const plan = planBreach({
        terrain,
        structures: room.structures,
        blocked: room.sources.map(s => s.pos),
        objectives: objectives.map(s => ({ id: s.id, x: s.pos.x, y: s.pos.y })),
        entrance,
    });
    return { plannedAt: tick, ...plan, signature };
}

/**
 * What a breach is planned from: the entrance, the objectives, and every obstacle's position and
 * rough hits (in steps of about 19%), so repairs and decay don't replan it every time.
 */
export function breachSignature(entrance: RoomSide | 'any', objectives: readonly StructureSnapshot[],
    obstacles: readonly StructureSnapshot[]): string {
    const ids = objectives.map(s => s.id).sort();
    const tiles = obstacles
        .map(s => `${s.pos.x},${s.pos.y},${s.structureType},${Math.round(Math.log2(Math.max(1, s.hits)) * 4)}`)
        .sort();
    return hashText(`${entrance}|${ids.join(',')}|${tiles.join(';')}`);
}

/**
 * Where `starve` healers stand: just inside the room on the entrance side, next to an exit to
 * step out by, as far from their towers as possible (tower damage falls off with range).
 */
export function drainTiles(terrain: TerrainView, entrance: RoomSide | 'any',
    towers: readonly { readonly x: number; readonly y: number; readonly energy: number }[]): { x: number; y: number }[] {
    const armed = towers.filter(t => t.energy >= TOWER_ENERGY_COST);
    const shooters = armed.length > 0 ? armed : towers;
    if (shooters.length === 0) {
        return [];
    }
    const sides = entrance === 'any' ? ROOM_SIDES : [entrance];
    const candidates: { x: number; y: number; range: number }[] = [];
    for (const side of sides) {
        const exits = new Set(exitTiles(terrain, side).map(t => `${t.x},${t.y}`));
        for (let a = 1; a <= 48; a++) {
            const { x, y } = tileFromSide(side, 1, a);
            if (terrain.isWall(x, y)) {
                continue;
            }
            const nextToExit = [a - 1, a, a + 1].some(n => {
                const e = tileFromSide(side, 0, n);
                return exits.has(`${e.x},${e.y}`);
            });
            if (nextToExit) {
                const range = Math.min(...shooters.map(t => Math.max(Math.abs(t.x - x), Math.abs(t.y - y))));
                candidates.push({ x, y, range });
            }
        }
    }
    return candidates
        .sort((a, b) => b.range - a.range)
        .slice(0, DRAIN_TILES)
        .map(({ x, y }) => ({ x, y }));
}

/**
 * Keeps each live campaign's approach and target record up to date: the approach when it's
 * missing, was planned from another base, or is old; the target whenever it's visible (at most
 * every TARGET_REFRESH_INTERVAL ticks). Run after intel is recorded.
 */
export function refreshCampaignTargets(store: CampaignStore, world: WorldSnapshot, intel: IntelMap): void {
    for (const c of store.all()) {
        if (c.status === 'done' || c.status === 'cancelled') {
            continue;
        }
        let campaign = c;
        const approach = campaign.approach;
        if (!approach || approach.from !== campaign.leadBase || world.tick - approach.plannedAt >= APPROACH_REPLAN_INTERVAL) {
            campaign = store.update(c.id, { approach: planApproach(world, intel, c.leadBase, c.targetRoom) }) ?? campaign;
        }
        const room = world.getRoom(c.targetRoom);
        if (room && (!campaign.target || world.tick - campaign.target.seenAt >= TARGET_REFRESH_INTERVAL)) {
            store.update(c.id, {
                target: recordTarget(campaign.target, room, campaign.goal, entranceOf(campaign), world.getTerrain(c.targetRoom), world.tick),
            });
        }
    }
}
