export { assemblyInspectHandler } from "./inspect";
export { assemblyVerifyHandler, assemblyVerifyBundleHandler } from "./verify";
export {
  assemblyCollisionHandler,
  assemblyClearanceHandler,
  assemblyMotionHandler,
  assemblyRemovalHandler,
  assemblyToolAccessHandler,
} from "./checks";

// Result types, for callers that name what an operation returns.
export type { AssemblyInspectResult, AssemblyMeshInfo } from "./inspect";
export type { AssemblyVerifyFitSummary, AssemblyVerifyResult } from "./verify";
export type {
  AssemblyClearanceFit,
  AssemblyClearanceResult,
  AssemblyCollisionResult,
  AssemblyMotionEvidence,
  AssemblyMotionResult,
  AssemblyRemovalResult,
  AssemblyToolAccessResult,
} from "./checks";
export type { VerifiedAssemblyBundle } from "@/lib/assembly/verify-assembly-bundle";
