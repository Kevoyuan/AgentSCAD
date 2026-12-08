import { isEphemeralRuntime } from "@/lib/runtime-environment";

export function usesOpenScadWasm(): boolean {
  if (process.env.AGENTSCAD_OPENSCAD_BACKEND === "native") return false;
  return (
    process.env.AGENTSCAD_OPENSCAD_BACKEND === "wasm" ||
    isEphemeralRuntime()
  );
}

/**
 * CSG backend selection. Unset defaults to `auto` (probes native `--help` once
 * and uses Manifold when supported; always passes `--backend=Manifold` on the
 * pinned 2026 WASM runtime).
 */
export type OpenScadCsgBackend = "default" | "auto" | "cgal" | "manifold";

export function resolveCsgBackend(
  env: Record<string, string | undefined> = process.env,
): OpenScadCsgBackend {
  const raw = env.AGENTSCAD_OPENSCAD_CSG_BACKEND?.trim().toLowerCase();
  if (!raw) return "auto";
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
