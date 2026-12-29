import { HIGHWAY_MAX_TICKS, isBlockedRoom, pathExits, planHighwaySurvey } from "highways/highways";
import { IntelMap } from "intel/types";
import { WorldSnapshot } from "snapshot/world";
import { encodeRoute } from "tasks/remote_roads";
import { REMOTE_DISTANCE_ESTIMATE } from "tasks/remote_mine_task";
import { basePlanCoordToBuildingObj } from "utils/string_utils";
import { chooseOverflowUpgradeSpots, chooseUpgradeSpots, findOperatorTile, UpgradeSpotInput } from "pathfinding/base_layout_utils";

/** A remote room the survey should measure: its name and source positions (from intel). */
export interface RemoteToSurvey {
    readonly targetRoom: RoomName;
    readonly sources: readonly { readonly id: string; readonly x: number; readonly y: number }[];
}

/** Rooms a path to a remote may cross (the base, the remote, and a room in between). */
const REMOTE_PATH_MAX_ROOMS = 4;

/**
 * One-time measurements of a base that need game APIs (PathFinder, terrain), saved in BaseMemory
 * so pure decisions can use them. Runs for any field still missing, so existing bases fill them
 * in on the next tick:
 * - path lengths from the spawn to each source and each remote source;
 * - a road route to each remote room (built later, in stages: see `tasks/remote_roads.ts`);
 * - the power operator's tile, for bases whose layout was planned before the planner saved it;
 * - upgrade spots, for bases whose layout was planned before the planner chose them, and
 *   overflow upgrade spots (recomputed after a replan, which clears them).
 * Remote measurements for rooms that are no longer remotes are dropped.
 */
export function surveyBase(room: Room, baseMemory: BaseMemory, remotes: readonly RemoteToSurvey[] = []): void {
    const [x, y] = baseMemory.initialSpawn.split('_').map(Number);
    const spawnPos = new RoomPosition(x, y, room.name);

    if (!baseMemory.sourceDistances) {
        const distances: { [sourceId: string]: number } = {};
        for (const source of room.find(FIND_SOURCES)) {
            distances[source.id] = PathFinder.search(spawnPos, { pos: source.pos, range: 1 }, { maxRooms: 1 }).path.length;
        }
        baseMemory.sourceDistances = distances;
    }

    if (baseMemory.operatorTile === undefined) {
        baseMemory.operatorTile = findOperatorTile(baseMemory.baseLayout);
    }

    if ((!baseMemory.upgradeSpots || !baseMemory.overflowUpgradeSpots) && baseMemory.controllerContainer && room.controller) {
        const terrain = room.getTerrain();
        const structures = room.find(FIND_STRUCTURES);
        const tile = (p: RoomPosition) => `${p.x}_${p.y}`;
        const blocked = new Set([
            ...structures.filter(s => s.structureType !== STRUCTURE_ROAD && s.structureType !== STRUCTURE_RAMPART).map(s => tile(s.pos)),
            ...room.find(FIND_SOURCES).map(s => tile(s.pos)),
            ...room.find(FIND_MINERALS).map(m => tile(m.pos)),
        ]);
        const input: UpgradeSpotInput = {
            layout: baseMemory.baseLayout,
            controller: { x: room.controller.pos.x, y: room.controller.pos.y },
            container: baseMemory.controllerContainer,
            spawn: { x, y },
            isWall: (wx, wy) => terrain.get(wx, wy) === TERRAIN_MASK_WALL,
            blocked,
            builtRoads: new Set(structures.filter(s => s.structureType === STRUCTURE_ROAD).map(s => tile(s.pos))),
        };
        baseMemory.upgradeSpots ??= chooseUpgradeSpots(input);
        baseMemory.overflowUpgradeSpots ??= chooseOverflowUpgradeSpots({ ...input, upgradeSpots: baseMemory.upgradeSpots });
    }

    surveyRemotes(room, baseMemory, spawnPos, remotes);
}

function surveyRemotes(room: Room, baseMemory: BaseMemory, spawnPos: RoomPosition, remotes: readonly RemoteToSurvey[]): void {
    const distances = baseMemory.remoteDistances ?? {};
    const routes = baseMemory.remoteRoutes ?? {};
    const keepSources = new Set(remotes.flatMap(r => r.sources.map(s => s.id)));
    const keepRooms = new Set(remotes.map(r => r.targetRoom));
    for (const id of Object.keys(distances)) {
        if (!keepSources.has(id)) delete distances[id];
    }
    for (const target of Object.keys(routes)) {
        if (!keepRooms.has(target)) delete routes[target];
    }

    const roomCallback = roadPreferringCosts(room.name, baseMemory);
    for (const remote of remotes) {
        if (remote.sources.length === 0 || (routes[remote.targetRoom] && remote.sources.every(s => distances[s.id] !== undefined))) {
            continue;
        }
        let route: RemoteRoute = [];
        for (const source of remote.sources) {
            const result = PathFinder.search(spawnPos, { pos: new RoomPosition(source.x, source.y, remote.targetRoom), range: 1 }, {
                plainCost: 2,
                swampCost: 10,
                maxRooms: REMOTE_PATH_MAX_ROOMS,
                roomCallback,
            });
            if (result.incomplete) {
                // Keep the estimate rather than searching again every tick.
                distances[source.id] = REMOTE_DISTANCE_ESTIMATE;
                continue;
            }
            distances[source.id] = result.path.length;
            route = encodeRoute(result.path, route);
        }
        // Saved even when empty (no complete path), so the search isn't repeated every tick.
        routes[remote.targetRoom] = route;
    }
    baseMemory.remoteDistances = distances;
    baseMemory.remoteRoutes = routes;
}

/** A room counts as reached this close to its center: a few tiles in from the exit. */
const HIGHWAY_ARRIVE_RANGE = 22;
/** Enough for a path HIGHWAY_MAX_TICKS long through winding rooms. */
const HIGHWAY_MAX_OPS = 20000;

/**
 * Keeps `BaseMemory.highways` up to date while the base scouts highways, and drops it otherwise.
 * Searches at most one path a tick, to spread the CPU. Rooms that can't be reached within
 * HIGHWAY_MAX_TICKS are left out, and tried again at the next replan.
 */
export function surveyHighways(baseRoom: RoomName, baseMemory: BaseMemory, world: WorldSnapshot, intel: IntelMap, scouting: boolean): void {
    if (!scouting) {
        delete baseMemory.highways;
        return;
    }
    const survey = baseMemory.highways = planHighwaySurvey(baseMemory.highways, baseRoom, world, intel);
    const target = survey.queue.shift();
    if (!target) {
        return;
    }
    const [x, y] = baseMemory.initialSpawn.split('_').map(Number);
    const costs = roadPreferringCosts(baseRoom, baseMemory);
    // With these costs, the path's cost is the ticks an unburdened creep takes.
    const result = PathFinder.search(new RoomPosition(x, y, baseRoom), { pos: new RoomPosition(25, 25, target), range: HIGHWAY_ARRIVE_RANGE }, {
        plainCost: 1,
        swampCost: 5,
        maxCost: HIGHWAY_MAX_TICKS,
        maxOps: HIGHWAY_MAX_OPS,
        roomCallback: room => isBlockedRoom(room, baseRoom, world, intel) ? false : costs(room),
    });
    // An empty path means the search failed: the base is never in the target room itself.
    if (!result.incomplete && result.path.length > 0) {
        survey.paths[target] = { ticks: result.cost, exits: pathExits(result.path) };
    }
}

/**
 * Cost matrices for planning remote routes: existing roads and the base layout's planned roads
 * are cheap (so routes reuse them), and other buildings and the base's upgrade spots block.
 */
function roadPreferringCosts(homeRoom: RoomName, baseMemory: BaseMemory): (roomName: RoomName) => CostMatrix | boolean {
    return (roomName) => {
        const costs = new PathFinder.CostMatrix();
        if (roomName === homeRoom) {
            for (const coordString of Object.values(baseMemory.baseLayout).flat()) {
                const { coord, structure } = basePlanCoordToBuildingObj(coordString);
                // A rampart can be planned over another structure: it never makes that tile cheaper.
                const cost = structure === STRUCTURE_ROAD ? 1
                    : structure === STRUCTURE_CONTAINER || structure === STRUCTURE_RAMPART ? 2 : 0xff;
                costs.set(coord.x, coord.y, Math.max(costs.get(coord.x, coord.y), cost));
            }
            // Upgraders stand on these for life, so routes go around them.
            for (const spot of [...baseMemory.upgradeSpots ?? [], ...baseMemory.overflowUpgradeSpots ?? []]) {
                costs.set(spot.x, spot.y, 0xff);
            }
        }
        const visible = Game.rooms[roomName];
        if (visible) {
            for (const s of visible.find(FIND_STRUCTURES)) {
                if (s.structureType === STRUCTURE_ROAD) {
                    costs.set(s.pos.x, s.pos.y, 1);
                } else if (s.structureType !== STRUCTURE_CONTAINER && s.structureType !== STRUCTURE_RAMPART) {
                    costs.set(s.pos.x, s.pos.y, 0xff);
                }
            }
        }
        return costs;
    };
}
