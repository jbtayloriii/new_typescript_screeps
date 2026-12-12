import { ErrorMapper } from "./third_party/error_mapper";
import { Headquarters } from "./headquarters";
import { MemoryUtil } from "./memory_util";
import { Logger } from "logging/logger";
import { maybeGeneratePixel } from "cpu";
import { removeDeadCreepMemory } from "memory/creep_memory";
import { createWorldSnapshot } from "snapshot/world";
import { createCommands } from "directives/commands";
import { createVisualsCommand } from "visuals/commands";
import { createCampaignCommands } from "campaigns/commands";
import { builtStructureKeys } from "base/layout";
import { flushJournal, readJournal } from "journal/journal";

// Make sure to both initialize memory before looping over the HQ, but also to do so in the game loop
console.log(`---Full object reset at ${Game.time}---`);
MemoryUtil.initializeMemory();

const globalHq = Headquarters.initialize();
const campaignCommands = createCampaignCommands(() => Memory, () => Game.time, () => {
  const world = createWorldSnapshot();
  return { world, bases: globalHq.campaignBases(world) };
});

// Console commands, e.g. cmd.claim('W2N3') or cmd.visuals('W1N1'). See cmd.help().
(global as unknown as { cmd: unknown }).cmd = {
  ...createCommands(
    () => Memory,
    () => Game.time,
    room => Game.rooms[room] ? builtStructureKeys(Game.rooms[room]) : undefined,
    () => globalHq.planInput(createWorldSnapshot()),
    () => readJournal(Memory, RawMemory)),
  visuals: createVisualsCommand(() => Memory, () => Game.time),
  campaign: campaignCommands,
  // Attacks are campaigns now: an assault, checked and started in one go.
  attack: campaignCommands.attack,
};

export const loop = ErrorMapper.wrapLoop(() => {
  if (MemoryUtil.shouldInitializeMemory()) {
    MemoryUtil.initializeMemory();
  }

  if (maybeGeneratePixel(Game.cpu)) {
    Logger.info("Generated pixel");
  }

  removeDeadCreepMemory(Memory, new Set(Object.keys(Game.creeps)));

  globalHq.setUpBases();
  globalHq.run(createWorldSnapshot());

  // Last, so this tick's events are saved (see journal/).
  flushJournal(Memory, RawMemory, Game.time);
});
