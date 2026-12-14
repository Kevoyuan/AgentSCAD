/**
 * Reconcile a straight seam only when the discarded zero-area facets witness
 * the same line and the surviving boundary is exactly one long edge against
 * one oppositely wound, consecutive chain. Retriangulation leaves the original
 * face surface unchanged. Genuine holes, branches and ambiguous overlaps stay
 * open for normal shell verification.
 */
type Triangle = readonly [number, number, number];
type EdgeUse = { count: number; a: number; b: number; opposite: number; triangle: number };
const edgeKey = (a: number, b: number) => a < b ? `${a}:${b}` : `${b}:${a}`;
const edgePairs = ([[0, 1, 2], [1, 2, 0], [2, 0, 1]] as const);

export function reconcileCollinearSeams(
  triangles: number[], seams: Triangle[], coordinate: (vertex: number, axis: number) => number,
): { triangles: number[]; repaired: number } {
  if (!seams.length || seams.length > 10_000) return { triangles, repaired: 0 };
  const parents = seams.map((_, i) => i);
  const root = (i: number): number => {
    while (parents[i] !== i) {
      parents[i] = parents[parents[i]];
      i = parents[i];
    }
    return i;
  };
  const seamEdges = new Map<string, number>();
  const marked = new Set<number>();
  for (const [i, seam] of seams.entries()) {
    for (const v of seam) marked.add(v);
    for (const [u, v] of edgePairs) {
      const key = edgeKey(seam[u], seam[v]);
      const previous = seamEdges.get(key);
      if (previous === undefined) seamEdges.set(key, i);
      else parents[root(previous)] = root(i);
    }
  }
  const groups = new Map<number, Set<number>>();
  for (const [i, seam] of seams.entries()) {
    const group = root(i);
    const vertices = groups.get(group) ?? new Set<number>();
    for (const v of seam) vertices.add(v);
    groups.set(group, vertices);
  }

  const uses = new Map<string, EdgeUse>();
  for (let i = 0; i < triangles.length; i += 3) {
    for (const [u, v, w] of edgePairs) {
      const a = triangles[i + u];
      const b = triangles[i + v];
      if (!marked.has(a) && !marked.has(b)) continue;
      const key = edgeKey(a, b);
      const existing = uses.get(key);
      if (existing) existing.count += 1;
      else uses.set(key, { count: 1, a, b, opposite: triangles[i + w], triangle: i });
    }
  }
  const outgoing = new Map<number, EdgeUse[]>();
  for (const use of uses.values()) {
    if (use.count !== 1 || !marked.has(use.a) || !marked.has(use.b)) continue;
    const edges = outgoing.get(use.a) ?? [];
    edges.push(use);
    outgoing.set(use.a, edges);
  }

  const repairs = new Map<number, number[]>();
  const reserved = new Set<string>();
  for (const group of groups.values()) {
    const boundary = [...group].flatMap(a => (outgoing.get(a) ?? []).filter(use => group.has(use.b)));
    if (boundary.length < 3) continue;
    const endpoints = [...new Set(boundary.flatMap(edge => [edge.a, edge.b]))];
    const range = (axis: number) => {
      let min = Infinity;
      let max = -Infinity;
      for (const v of endpoints) {
        const x = coordinate(v, axis);
        min = Math.min(min, x);
        max = Math.max(max, x);
      }
      return max - min;
    };
    const axis = [0, 1, 2].sort((a, b) => range(b) - range(a))[0];
    endpoints.sort((a, b) => coordinate(a, axis) - coordinate(b, axis));
    if (endpoints.some((v, i) => i && coordinate(v, axis) === coordinate(endpoints[i - 1], axis))) continue;

    const long = uses.get(edgeKey(endpoints[0], endpoints[endpoints.length - 1]));
    if (long?.count !== 1 || repairs.has(long.triangle) || boundary.length !== endpoints.length) continue;
    if (long.a !== endpoints[0]) endpoints.reverse();
    const chainMatches = endpoints.slice(1).every((v, i) => {
      const short = uses.get(edgeKey(v, endpoints[i]));
      return short?.count === 1 && short.a === v && short.b === endpoints[i];
    });
    if (!chainMatches) continue;
    const bridges = endpoints.slice(1, -1).map(v => edgeKey(v, long.opposite));
    if (bridges.some(key => uses.has(key) || reserved.has(key))) continue;
    for (const key of bridges) reserved.add(key);
    repairs.set(long.triangle, endpoints.slice(1).flatMap((v, i) => [endpoints[i], v, long.opposite]));
  }
  if (!repairs.size) return { triangles, repaired: 0 };
  const output: number[] = [];
  for (let i = 0; i < triangles.length; i += 3) {
    output.push(...(repairs.get(i) ?? triangles.slice(i, i + 3)));
  }
  return { triangles: output, repaired: repairs.size };
}
