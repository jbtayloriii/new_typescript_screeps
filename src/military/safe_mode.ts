import { IntelMap } from "intel/types";
import { WorldSnapshot } from "snapshot/world";

/**
 * Squads held by a target's safe mode start spawning again once this few ticks of it are left,
 * so they're formed when it ends rather than waiting at the rally point while their lives run out.
 */
export const SAFE_MODE_SPAWN_LEAD = 300;

/**
 * The tick another player's safe mode in `roomName` ends, or undefined if it isn't on. While it's
 * on, our creeps there can't attack, heal or dismantle, but the owner's creeps and towers can still
 * hit them, so a squad going in just dies.
 *
 * Uses the room itself when visible (so a safe mode switched on as the squad arrives is seen
 * straight away), else intel.
 */
export function hostileSafeModeEnd(roomName: RoomName, world: WorldSnapshot, intel: IntelMap): number | undefined {
    const visible = world.getRoom(roomName);
    if (visible) {
        const controller = visible.controller;
        return controller && !controller.my && controller.safeMode ? world.tick + controller.safeMode : undefined;
    }
    const controller = intel[roomName]?.controller;
    const end = controller?.safeModeEnd;
    return end !== undefined && end > world.tick && controller?.owner !== world.myUsername ? end : undefined;
}
