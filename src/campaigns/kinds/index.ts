import { StepKind } from "../types";
import { attackStep } from "./attack";
import { groupStep } from "./group";
import { StepRuntime } from "./runtime";
import { scoutStep } from "./scout";
import { waitStep } from "./wait";

/** The step kinds that can run. `dismantle` and `starve` come later (see `STEP_KINDS[kind].notYet`). */
export const RUNTIMES: Partial<Record<StepKind, StepRuntime>> = {
    scout: scoutStep,
    group: groupStep,
    attack: attackStep,
    wait: waitStep,
};
