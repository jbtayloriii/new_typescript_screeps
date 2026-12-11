import { StructureSnapshot } from "snapshot/types";
import { TerrainView } from "snapshot/world";
import { exitTiles, isEdgeTile, ROOM_SIDES } from "./room_edges";
import { Barrier, RoomSide } from "./types";

/** Hits per tick a breach is planned against: 25 WORK dismantling (DISMANTLE_POWER 50). */
export const BREACH_POWER = 1250;
/** Added to every barrier's cost, so a free detour beats breaking a weak wall. */
export const BARRIER_BASE_COST = 10;
const PLAIN_COST = 1;
const SWAMP_COST = 5;

/** Structures a creep can walk over; anything else is in the way (their ramparts too). */
const WALKABLE: ReadonlySet<string> = new Set<string>([STRUCTURE_ROAD, STRUCTURE_CONTAINER, STRUCTURE_PORTAL]);
/** In the way, and can't be broken. */
const UNBREAKABLE: ReadonlySet<string> = new Set<string>([STRUCTURE_CONTROLLER, STRUCTURE_KEEPER_LAIR]);

/**
 * True if the structure stops our creeps: anything but roads, containers and portals, and of
 * ramparts only other players' (we treat theirs as closed, though a public one isn't).
 */
export function isObstacle(s: StructureSnapshot): boolean {
    if (s.structureType === STRUCTURE_RAMPART) {
        return s.owner === 'other';
    }
    return !WALKABLE.has(s.structureType);
}

export function breakTicks(hits: number): number {
    return Math.ceil(hits / BREACH_POWER);
}

export interface BreachInput {
    readonly terrain: TerrainView;
    /** Every structure in the room. */
    readonly structures: readonly StructureSnapshot[];
    /** Other tiles nothing can cross (sources and minerals). */
    readonly blocked?: readonly { readonly x: number; readonly y: number }[];
    readonly objectives: readonly { readonly id: Id<Structure>; readonly x: number; readonly y: number }[];
    /** Where units come in; 'any' (or a side with no exits) starts from every exit. */
    readonly entrance: RoomSide | 'any';
}

export interface BreachResult {
    /** The entrance actually used: 'any' if the given side had no exits. */
    readonly entrance: RoomSide | 'any';
    readonly barriers: readonly Barrier[];
    readonly paths: readonly (readonly number[])[];
    readonly breakTicks: number;
    readonly unreachable: readonly Id<Structure>[];
}

const index = (x: number, y: number) => y * 50 + x;

/**
 * Plans the walls and ramparts to break to reach every objective (docs/CAMPAIGNS.md, "Scouting
 * and the breach"): a shortest path from the entrance to a tile next to each objective, where a
 * barrier costs BARRIER_BASE_COST plus the ticks to break it.
 *
 * Objectives reachable without breaking anything are reached at once. Of the rest, the cheapest
 * is broken through to; then everything it opened up (the path, the broken barriers, the
 * destroyed objective) is free, and the search runs again from there. Each objective's own
 * rampart is in the breach, after the path to it.
 */
export function planBreach(input: BreachInput): BreachResult {
    const impassable = new Uint8Array(2500);
    const terrainCost = new Float64Array(2500);
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            const i = index(x, y);
            if (input.terrain.isWall(x, y)) {
                impassable[i] = 1;
            }
            terrainCost[i] = input.terrain.isSwamp(x, y) ? SWAMP_COST : PLAIN_COST;
        }
    }
    for (const b of input.blocked ?? []) {
        impassable[index(b.x, b.y)] = 1;
    }
    const barriersAt = new Map<number, StructureSnapshot[]>();
    for (const s of input.structures) {
        if (!isObstacle(s)) {
            continue;
        }
        const i = index(s.pos.x, s.pos.y);
        if (UNBREAKABLE.has(s.structureType)) {
            impassable[i] = 1;
        } else {
            barriersAt.set(i, [...barriersAt.get(i) ?? [], s]);
        }
    }

    const broken = new Set<Id<Structure>>();
    const barrierCost = (i: number) => (barriersAt.get(i) ?? [])
        .filter(s => !broken.has(s.id))
        .reduce((sum, s) => sum + BARRIER_BASE_COST + breakTicks(s.hits), 0);

    let entrance = input.entrance;
    let starts = entrance === 'any' ? [] : exitTiles(input.terrain, entrance);
    if (starts.length === 0) {
        entrance = 'any';
        starts = ROOM_SIDES.flatMap(side => exitTiles(input.terrain, side));
    }
    const sources = new Set(starts.map(t => index(t.x, t.y)));

    const barriers: Barrier[] = [];
    const paths: number[][] = [];
    const unreachable: Id<Structure>[] = [];
    let remaining = [...input.objectives];

    const breakOn = (i: number) => {
        for (const s of barriersAt.get(i) ?? []) {
            if (!broken.has(s.id)) {
                broken.add(s.id);
                barriers.push({ x: s.pos.x, y: s.pos.y, hits: s.hits, type: s.structureType });
            }
        }
    };

    while (remaining.length > 0) {
        const { dist, prev } = search(sources, impassable, terrainCost, barrierCost);
        const reach = remaining.map(o => ({ o, ...nearestNeighbour(o, dist) }));
        const reachable = reach.filter(r => r.goal >= 0);
        for (const r of reach.filter(r => r.goal < 0)) {
            unreachable.push(r.o.id);
        }
        if (reachable.length === 0) {
            break;
        }
        const traced = reachable.map(r => ({ ...r, path: trace(r.goal, prev) }));
        const free = traced.filter(t => t.path.every(i => barrierCost(i) === 0));
        const taken = free.length > 0 ? free : [traced.reduce((a, b) => b.dist < a.dist ? b : a)];
        for (const t of taken) {
            if (free.length === 0) {
                // The path from the entrance (or an earlier path) to the objective, and what's on it.
                paths.push(t.path);
                t.path.forEach(breakOn);
            }
            // Their rampart over the objective, then the objective itself: both gone once it's reached.
            const ownTile = index(t.o.x, t.o.y);
            for (const s of barriersAt.get(ownTile) ?? []) {
                if (s.structureType === STRUCTURE_RAMPART && !broken.has(s.id)) {
                    broken.add(s.id);
                    barriers.push({ x: s.pos.x, y: s.pos.y, hits: s.hits, type: s.structureType });
                }
            }
            for (const s of barriersAt.get(ownTile) ?? []) {
                broken.add(s.id);
            }
            t.path.forEach(i => sources.add(i));
        }
        const done = new Set(taken.map(t => t.o.id));
        remaining = reachable.map(r => r.o).filter(o => !done.has(o.id));
    }

    return {
        entrance,
        barriers,
        paths,
        breakTicks: barriers.reduce((sum, b) => sum + breakTicks(b.hits), 0),
        unreachable,
    };
}

/** The cheapest tile next to the objective, or goal -1 if none is reachable. */
function nearestNeighbour(o: { x: number; y: number }, dist: Float64Array): { goal: number; dist: number } {
    let goal = -1;
    let best = Infinity;
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            const x = o.x + dx;
            const y = o.y + dy;
            if ((dx === 0 && dy === 0) || x < 0 || y < 0 || x > 49 || y > 49) {
                continue;
            }
            const d = dist[index(x, y)];
            if (d < best) {
                best = d;
                goal = index(x, y);
            }
        }
    }
    return { goal, dist: best };
}

/** The tiles from a source to `goal`, source first. */
function trace(goal: number, prev: Int32Array): number[] {
    const path: number[] = [];
    for (let i = goal; i >= 0; i = prev[i]) {
        path.push(i);
    }
    return path.reverse();
}

/**
 * Dijkstra from every source at once, over 8-way moves. Entering a tile costs its terrain plus
 * the barriers on it. Edge tiles other than sources are never entered: stepping on one leaves the
 * room.
 */
function search(sources: ReadonlySet<number>, impassable: Uint8Array, terrainCost: Float64Array,
    barrierCost: (i: number) => number): { dist: Float64Array; prev: Int32Array } {
    const dist = new Float64Array(2500).fill(Infinity);
    const prev = new Int32Array(2500).fill(-1);
    const heap = new MinHeap();
    for (const s of sources) {
        dist[s] = 0;
        heap.push(s, 0);
    }
    const costs = new Map<number, number>();
    const enterCost = (i: number) => {
        let c = costs.get(i);
        if (c === undefined) {
            c = terrainCost[i] + barrierCost(i);
            costs.set(i, c);
        }
        return c;
    };
    while (heap.size > 0) {
        const { item: i, priority } = heap.pop();
        if (priority > dist[i]) {
            continue;
        }
        const x = i % 50;
        const y = (i - x) / 50;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                const nx = x + dx;
                const ny = y + dy;
                if ((dx === 0 && dy === 0) || nx < 0 || ny < 0 || nx > 49 || ny > 49) {
                    continue;
                }
                const n = index(nx, ny);
                if (impassable[n] || (isEdgeTile(nx, ny) && !sources.has(n))) {
                    continue;
                }
                const d = dist[i] + enterCost(n);
                if (d < dist[n]) {
                    dist[n] = d;
                    prev[n] = i;
                    heap.push(n, d);
                }
            }
        }
    }
    return { dist, prev };
}

/** A binary min-heap of tile indexes by priority (stale entries are skipped by the caller). */
class MinHeap {
    private readonly items: number[] = [];
    private readonly priorities: number[] = [];

    get size(): number {
        return this.items.length;
    }

    push(item: number, priority: number): void {
        this.items.push(item);
        this.priorities.push(priority);
        let i = this.items.length - 1;
        while (i > 0) {
            const parent = (i - 1) >> 1;
            if (this.priorities[parent] <= this.priorities[i]) {
                break;
            }
            this.swap(i, parent);
            i = parent;
        }
    }

    pop(): { item: number; priority: number } {
        const top = { item: this.items[0], priority: this.priorities[0] };
        const lastItem = this.items.pop()!;
        const lastPriority = this.priorities.pop()!;
        if (this.items.length > 0) {
            this.items[0] = lastItem;
            this.priorities[0] = lastPriority;
            let i = 0;
            for (;;) {
                const left = 2 * i + 1;
                const right = left + 1;
                let smallest = i;
                if (left < this.items.length && this.priorities[left] < this.priorities[smallest]) {
                    smallest = left;
                }
                if (right < this.items.length && this.priorities[right] < this.priorities[smallest]) {
                    smallest = right;
                }
                if (smallest === i) {
                    break;
                }
                this.swap(i, smallest);
                i = smallest;
            }
        }
        return top;
    }

    private swap(a: number, b: number): void {
        [this.items[a], this.items[b]] = [this.items[b], this.items[a]];
        [this.priorities[a], this.priorities[b]] = [this.priorities[b], this.priorities[a]];
    }
}
