export { StepInputError, StepWriteError } from "./errors";
export { parseStl, isBinaryStl } from "./stl";
export { weldMesh, defaultWeldToleranceMm, type WeldedMesh } from "./weld";
export { analyzeShells, type ShellInfo, type ShellTopology, type ShellKind, type ShellOrientation } from "./topology";
export {
  writeStepFromStl,
  writeStepFromMesh,
  writeStepFromWelded,
  STEP_WRITER_VERSION,
  DEFAULT_MAX_TRIANGLES,
  DEFAULT_MAX_BYTES,
  type StepSchema,
  type StepRepresentation,
  type StepWriteOptions,
  type StepWriteResult,
} from "./write-step";
export { parseStep, compareStepToMesh, type StepParseResult, type StepShellReport, type StepShellOrientation } from "./parse-step";
