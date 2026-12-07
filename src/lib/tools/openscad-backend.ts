import { isEphemeralRuntime } from "@/lib/runtime-environment";

export function usesOpenScadWasm(): boolean {
  if (process.env.AGENTSCAD_OPENSCAD_BACKEND === "native") return false;
  return (
    process.env.AGENTSCAD_OPENSCAD_BACKEND === "wasm" ||
    isEphemeralRuntime()
  );
}

/**
 * CSG backend selection. Unset keeps the historical invocation (no flag).
 * `auto` prefers Manifold when the executable/runtime advertises `--backend`;
 * the native probe lives in the renderer so the backend module stays synchronous.
 */
export type OpenScadCsgBackend = "default" | "auto" | "cgal" | "manifold";

export function resolveCsgBackend(
  env: Record<string, string | undefined> = process.env,
): OpenScadCsgBackend {
  const raw = env.AGENTSCAD_OPENSCAD_CSG_BACKEND?.trim().toLowerCase();
  if (!raw) return "default";
  if (raw === "auto" || raw === "cgal" || raw === "manifold") return raw;
  throw new Error(
    'AGENTSCAD_OPENSCAD_CSG_BACKEND must be "auto", "cgal" or "manifold"',
  );
}

/**
 * CLI arguments for a backend the caller established is supported. `auto` is
 * only passed here after the renderer has resolved it to Manifold.
 */
export function csgBackendArgs(backend: OpenScadCsgBackend): string[] {
  if (backend === "cgal") return ["--backend=CGAL"];
  if (backend === "manifold" || backend === "auto") return ["--backend=Manifold"];
  return [];
}
