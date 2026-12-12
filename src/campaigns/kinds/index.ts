import { StepKind } from "../types";
import { attackStep } from "./attack";
import { dismantleStep } from "./dismantle";
import { groupStep } from "./group";
import { StepRuntime } from "./runtime";
import { scoutStep } from "./scout";
import { starveStep } from "./starve";
import { waitStep } from "./wait";

/** How each step kind runs. */
export const RUNTIMES: Partial<Record<StepKind, StepRuntime>> = {
    scout: scoutStep,
    group: groupStep,
    attack: attackStep,
    dismantle: dismantleStep,
    starve: starveStep,
    wait: waitStep,
};
