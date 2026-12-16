import type { WeldedMesh } from "./weld";

export type ShellKind = "closed" | "open";
export type ShellOrientation = "outward" | "inward" | "not_applicable";

export interface ShellInfo {
  /** Triangle indices in the welded mesh, ascending. */
  triangles: number[];
  kind: ShellKind;
  /** Edges used by exactly one triangle. */
  boundaryEdges: number;
  /** Edges used by more than two triangles, or by two triangles in the same direction. */
  nonManifoldEdges: number;
  /** Six times the signed volume divided by six; null for open shells. */
  signedVolumeMm3: number | null;
  orientation: ShellOrientation;
}

export interface EdgeSample {
  shell: number;
  kind: "boundary" | "winding" | "nonManifold";
  uses: number;
  endpointsMm: number[][];
}

export interface ShellTopology {
  shells: ShellInfo[];
  closedShellCount: number;
  openShellCount: number;
  edgeCount: number;
  boundaryEdgeCount: number;
  nonManifoldEdgeCount: number;
}

interface EdgeUse {
  forward: number;
  reverse: number;
  triangles: number[];
}

function edgeKey(a: number, b: number): string {
  return a < b ? `${a}_${b}` : `${b}_${a}`;
}

function signedVolume(vertices: Float64Array, triangles: Int32Array, shell: readonly number[]): number {
  let sum = 0;
  let correction = 0;
  const origin = triangles[3 * shell[0]] * 3;
  const ox = vertices[origin], oy = vertices[origin + 1], oz = vertices[origin + 2];
  for (const triangle of shell) {
    const a = triangles[triangle * 3] * 3;
    const b = triangles[triangle * 3 + 1] * 3;
    const c = triangles[triangle * 3 + 2] * 3;
    const ax = vertices[a] - ox, ay = vertices[a + 1] - oy, az = vertices[a + 2] - oz;
    const bx = vertices[b] - ox, by = vertices[b + 1] - oy, bz = vertices[b + 2] - oz;
    const cx = vertices[c] - ox, cy = vertices[c + 1] - oy, cz = vertices[c + 2] - oz;
    const term = ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
    const y = term - correction;
    const next = sum + y;
    correction = (next - sum) - y;
    sum = next;
  }
  return sum / 6;
}

/**
 * Split the welded mesh into edge-connected shells and classify each one.
 *
 * A shell is closed only when every edge is used by exactly two triangles in
 * opposite directions. Anything else is reported as open; a STEP solid cannot
 * be claimed for it.
 */
export function analyzeShells(welded: WeldedMesh, samples?: EdgeSample[]): ShellTopology {
  const { triangles, triangleCount } = welded;
  const parents = Int32Array.from({ length: triangleCount }, (_, index) => index);
  const find = (initial: number): number => {
    let node = initial;
    while (parents[node] !== node) {
      parents[node] = parents[parents[node]];
      node = parents[node];
    }
    return node;
  };
  const union = (a: number, b: number): void => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parents[Math.max(rootA, rootB)] = Math.min(rootA, rootB);
  };

  const edges = new Map<string, EdgeUse>();
  for (let triangle = 0; triangle < triangleCount; triangle += 1) {
    for (let corner = 0; corner < 3; corner += 1) {
      const from = triangles[triangle * 3 + corner];
      const to = triangles[triangle * 3 + ((corner + 1) % 3)];
      const key = edgeKey(from, to);
      const use = edges.get(key);
      if (use) {
        if (from < to) use.forward += 1;
        else use.reverse += 1;
        use.triangles.push(triangle);
      } else {
        edges.set(key, {
          forward: from < to ? 1 : 0,
          reverse: from < to ? 0 : 1,
          triangles: [triangle],
        });
      }
    }
  }

  for (const use of edges.values()) {
    for (let index = 1; index < use.triangles.length; index += 1) {
      union(use.triangles[0], use.triangles[index]);
    }
  }

  const shellsByRoot = new Map<number, number[]>();
  for (let triangle = 0; triangle < triangleCount; triangle += 1) {
    const root = find(triangle);
    const shell = shellsByRoot.get(root);
    if (shell) shell.push(triangle);
    else shellsByRoot.set(root, [triangle]);
  }

  const shellOfTriangle = new Int32Array(triangleCount);
  const shells = [...shellsByRoot.values()].sort((a, b) => a[0] - b[0]);
  shells.forEach((shell, index) => {
    for (const triangle of shell) shellOfTriangle[triangle] = index;
  });

  const perShell = shells.map((shell) => ({
    triangles: shell,
    boundaryEdges: 0,
    nonManifoldEdges: 0,
  }));

  let boundaryEdgeCount = 0;
  let nonManifoldEdgeCount = 0;
  for (const [key, use] of edges) {
    const index = shellOfTriangle[use.triangles[0]];
    const shell = perShell[index];
    const total = use.forward + use.reverse;
    if (total === 1) {
      shell.boundaryEdges += 1;
      boundaryEdgeCount += 1;
    } else if (total !== 2 || use.forward !== 1 || use.reverse !== 1) {
      shell.nonManifoldEdges += 1;
      nonManifoldEdgeCount += 1;
    } else {
      continue;
    }
    // Sample the very edges used for classification; never rebuild a second
    // adjacency graph or infer gaps from shell bounds.
    if (samples && samples.length < 6) {
      samples.push({
        shell: index + 1,
        kind: total === 1 ? "boundary" : total === 2 ? "winding" : "nonManifold",
        uses: total,
        endpointsMm: key.split("_").map(id => Array.from(welded.vertices.subarray(3 * +id, 3 * +id + 3))),
      });
    }
  }

  const infos: ShellInfo[] = perShell.map((shell) => {
    const closed = shell.boundaryEdges === 0 && shell.nonManifoldEdges === 0;
    const volume = closed ? signedVolume(welded.vertices, triangles, shell.triangles) : null;
    return {
      triangles: shell.triangles,
      kind: closed ? "closed" : "open",
      boundaryEdges: shell.boundaryEdges,
      nonManifoldEdges: shell.nonManifoldEdges,
      signedVolumeMm3: volume,
      orientation: closed ? (volume !== null && volume < 0 ? "inward" : "outward") : "not_applicable",
    };
  });

  return {
    shells: infos,
    closedShellCount: infos.filter((shell) => shell.kind === "closed").length,
    openShellCount: infos.filter((shell) => shell.kind === "open").length,
    edgeCount: edges.size,
    boundaryEdgeCount,
    nonManifoldEdgeCount,
  };
}
