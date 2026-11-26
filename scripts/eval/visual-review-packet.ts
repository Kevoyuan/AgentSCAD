import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { canonicalJson, sha256Hex } from "@/lib/canonical-json";
import { buildBvh, classifyClosedSolidPoint, placeBvh } from "@/lib/geometry/mesh-collision";
import { readBinaryStl, type Vec3 } from "@/lib/geometry/stl-mesh";
import { STL_REVIEW_RENDERER_VERSION } from "@/lib/tools/stl-review-views";

export const VIEW_IDS = ["isometric", "front", "right", "top"] as const;
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const field = z.enum(["present", "absent"]);
type Expected = z.infer<typeof field>;

const cup = {
  source: "handled-cup.scad",
  request: "A round open drinking cup with a loop handle attached on one side.",
  features: { cavity: "Open cavity", handle: "Loop handle" },
};
const enclosure = {
  source: "open-enclosure.scad",
  request: "An open-top rectangular enclosure with one rectangular connector opening on the front wall.",
  features: { cavity: "Open top", front_port: "Rectangular opening on the front wall", right_port: "Rectangular opening on the right wall" },
};
type Fixture = { id: string; source: string; variant: string; request: string; features: Record<string, string>; expected: Record<string, Expected> };
export const VISUAL_FIXTURES: readonly Fixture[] = [
  { ...cup, id: "handled-cup-reference", variant: "reference", expected: { cavity: "present", handle: "present" } },
  { ...cup, id: "handled-cup-missing-handle", variant: "missing-handle", expected: { cavity: "present", handle: "absent" } },
  { ...cup, id: "handled-cup-solid-cavity", variant: "solid-cavity", expected: { cavity: "absent", handle: "present" } },
  { ...enclosure, id: "open-enclosure-reference", variant: "reference", expected: { cavity: "present", front_port: "present", right_port: "absent" } },
  { ...enclosure, id: "open-enclosure-missing-port", variant: "missing-port", expected: { cavity: "present", front_port: "absent", right_port: "absent" } },
  { ...enclosure, id: "open-enclosure-wrong-side", variant: "wrong-side", expected: { cavity: "present", front_port: "absent", right_port: "present" } },
];

const membership = z.enum(["INSIDE", "OUTSIDE"]);
type Membership = z.infer<typeof membership>;

export function measureVisualFixtureProbes(fixture: Fixture, stl: Buffer) {
  const probes: Array<{ id: string; point: Vec3; expected: Membership }> = fixture.source === cup.source
    ? [
      { id: "cup_wall", point: [29, 0, 20], expected: "INSIDE" },
      { id: "cavity", point: [0, 0, 62], expected: fixture.expected.cavity === "present" ? "OUTSIDE" : "INSIDE" },
      { id: "handle", point: [45, 0, 33], expected: fixture.expected.handle === "present" ? "INSIDE" : "OUTSIDE" },
      { id: "handle_opening", point: [38, 0, 33], expected: "OUTSIDE" },
    ] : [
      { id: "base", point: [20, 15, 1], expected: "INSIDE" },
      { id: "cavity", point: [20, 15, 19.75], expected: "OUTSIDE" },
      { id: "front_port", point: [29, 1, 9], expected: fixture.expected.front_port === "present" ? "OUTSIDE" : "INSIDE" },
      { id: "right_port", point: [39, 16, 9], expected: fixture.expected.right_port === "present" ? "OUTSIDE" : "INSIDE" },
    ];
  const placed = placeBvh(buildBvh(readBinaryStl(stl)));
  return probes.map(probe => {
    const observed = classifyClosedSolidPoint(probe.point, placed);
    if (observed !== probe.expected) {
      throw new Error(`Fixture ${fixture.id} failed its ${probe.id} material probe (expected ${probe.expected}, measured ${observed}).`);
    }
    return { ...probe, observed };
  });
}

const packetSchema = z.strictObject({
  schemaVersion: z.literal(2),
  rendererVersion: z.literal(STL_REVIEW_RENDERER_VERSION),
  openScadBackend: z.enum(["native", "wasm"]),
  cases: z.array(z.strictObject({
    id: z.string(),
    variant: z.string(),
    sourceSha256: sha256,
    stlSha256: sha256,
    probes: z.array(z.strictObject({
      id: z.string(), point: z.tuple([z.number(), z.number(), z.number()]), expected: membership, observed: membership,
    })).length(4),
    views: z.array(z.strictObject({ id: z.enum(VIEW_IDS), sha256 })).length(VIEW_IDS.length),
  })).length(VISUAL_FIXTURES.length),
});
export type VisualPacket = z.infer<typeof packetSchema>;

async function boundedFile(file: string, maxBytes: number) {
  const info = await stat(file);
  if (!info.isFile() || info.size > maxBytes) throw new Error(`Invalid visual trial input size at ${file}.`);
  const bytes = await readFile(file);
  if (bytes.length > maxBytes) throw new Error(`Visual trial input grew while reading ${file}.`);
  return bytes;
}

async function verifyFile(file: string, expected: string, maxBytes: number) {
  const bytes = await boundedFile(file, maxBytes);
  if (sha256Hex(bytes) !== expected) throw new Error(`Visual trial input digest changed at ${file}.`);
  return bytes;
}

export async function loadVisualPacket(directory: string) {
  const bytes = await boundedFile(path.join(directory, "packet.json"), 32_768);
  const packet = packetSchema.parse(JSON.parse(bytes.toString("utf8")));
  const cases = await Promise.all(VISUAL_FIXTURES.map(async (fixture, index) => {
    const binding = packet.cases[index];
    if (binding.id !== fixture.id || binding.variant !== fixture.variant ||
        binding.views.some((view, index) => view.id !== VIEW_IDS[index])) {
      throw new Error(`Visual trial metadata disagrees with frozen fixture ${fixture.id}.`);
    }
    const base = path.join(directory, fixture.id);
    const source = await verifyFile(path.join(base, "model.scad"), binding.sourceSha256, 65_536);
    const frozenSource = await boundedFile(path.join(import.meta.dir, "visual-fixtures", fixture.source), 65_536);
    if (!source.equals(frozenSource)) throw new Error(`Visual trial source changed for ${fixture.id}.`);
    const stl = await verifyFile(path.join(base, "model.stl"), binding.stlSha256, 84 + 50 * 100_000);
    if (canonicalJson(measureVisualFixtureProbes(fixture, stl)) !== canonicalJson(binding.probes)) {
      throw new Error(`Visual trial probe record changed for ${fixture.id}.`);
    }
    const images = await Promise.all(binding.views.map(async view => ({
      id: view.id,
      png: await verifyFile(path.join(base, `${view.id}.png`), view.sha256, 1_048_576),
      sha256: view.sha256,
    })));
    return { fixture, binding, images };
  }));
  return { packet, packetSha256: sha256Hex(bytes), cases };
}

export type VisualPacketInput = Awaited<ReturnType<typeof loadVisualPacket>>;
