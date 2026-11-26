import { canonicalJson, sha256Hex } from "@/lib/canonical-json";
import {
  composeStlReviewSheet,
  renderStlReviewViews,
  STL_REVIEW_SHEET_LAYOUT,
} from "@/lib/tools/stl-review-views";

export const VISUAL_REVIEW_PACKET_VERSION = "visual-review-contact-sheet/v1";

export interface VisualReviewPacketEvidence {
  schemaVersion: 1;
  packetVersion: typeof VISUAL_REVIEW_PACKET_VERSION;
  rendererVersion: string;
  inputMode: "tiled";
  sourceSha256: string;
  stlSha256: string;
  viewSha256: Record<(typeof STL_REVIEW_SHEET_LAYOUT)[number], string>;
  sheetSha256: string;
  sheetWidth: number;
  sheetHeight: number;
  quadrants: readonly (typeof STL_REVIEW_SHEET_LAYOUT)[number][];
  triangleCount: number;
  evidenceSha256: string;
}

export interface VisualReviewPacket {
  png: Buffer;
  views?: Array<{
    id: (typeof STL_REVIEW_SHEET_LAYOUT)[number];
    png: Buffer;
  }>;
  evidence: VisualReviewPacketEvidence;
}

/**
 * Build one bounded visual-review image from the exact STL bytes.
 * This is deterministic and makes no model call.
 */
export async function buildVisualReviewPacket(input: {
  scadSource: string;
  stl: Buffer;
}): Promise<VisualReviewPacket> {
  const rendered = await renderStlReviewViews(input.stl);
  const sheet = await composeStlReviewSheet(rendered.views);
  const viewSha256 = Object.fromEntries(
    rendered.views.map((view) => [view.id, view.pngSha256]),
  ) as VisualReviewPacketEvidence["viewSha256"];
  const evidence: Omit<VisualReviewPacketEvidence, "evidenceSha256"> = {
    schemaVersion: 1 as const,
    packetVersion: VISUAL_REVIEW_PACKET_VERSION,
    rendererVersion: rendered.rendererVersion,
    inputMode: "tiled" as const,
    sourceSha256: sha256Hex(input.scadSource),
    stlSha256: rendered.inputStlSha256,
    viewSha256,
    sheetSha256: sheet.pngSha256,
    sheetWidth: sheet.width,
    sheetHeight: sheet.height,
    quadrants: sheet.quadrants,
    triangleCount: rendered.triangleCount,
  };
  return {
    png: sheet.png,
    views: rendered.views.map(({ id, png }) => ({ id, png })),
    evidence: {
      ...evidence,
      evidenceSha256: sha256Hex(canonicalJson(evidence)),
    },
  };
}
