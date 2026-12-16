import type { StepPreflight } from "./step-preflight";

/** Input the writer cannot read. */
export class StepInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StepInputError";
  }
}

/** The writer refused to produce a file from this mesh. */
export class StepWriteError extends Error {
  constructor(message: string, readonly preflight?: StepPreflight) {
    super(message);
    this.name = "StepWriteError";
  }
}
