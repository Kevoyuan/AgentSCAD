import { expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nContext } from "@/components/i18n-provider";
import { createTranslator } from "@/lib/i18n";
import { TOOL_ACCESS_CHECKER_VERSION, type ToolAccessDeclaration } from "@/lib/assembly/tool-access";
import { fetchToolAccessCheck, ToolAccessPanel } from "./ToolAccessPanel";

const sourceSha = "a".repeat(64);
const specSha = "b".repeat(64);
const declaration: ToolAccessDeclaration = {
  toolRadiusMm: 0.5,
  toolLengthMm: 8,
  segments: 16,
  fromMm: 12,
  contactMm: 0.3,
  contactToleranceMm: 0.5,
  samples: 12,
  approaches: [{ id: "guide_top", instanceId: "guide_front", direction: [0, 0, 1] }],
};

test("tool-access panel renders declaration bounds without requesting on load", () => {
  const html = renderToStaticMarkup(
    <I18nContext.Provider value={{ locale: "en", setLocale() {}, t: createTranslator("en") }}>
      <ToolAccessPanel jobId="job" sourceSha256={sourceSha} specSha256={specSha} declaration={declaration} />
    </I18nContext.Provider>,
  );
  expect(html).toContain("Sampled tool access");
  expect(html).toContain("radius 0.500 mm");
  expect(html).toContain("from direction [0.000, 0.000, 1.000]");
  expect(html).toContain("Run sampled tool-access check");
  expect(html).toContain("Load saved tool-access evidence");
  expect(html).toContain("disabled=\"\"");
  expect(html).not.toContain("Tool access: PASS");
});

test("tool-access POST sends only versioned declaration confirmation and validates evidence", async () => {
  let sent: Record<string, unknown> = {};
  const response = {
    schemaVersion: 1,
    checkerVersion: TOOL_ACCESS_CHECKER_VERSION,
    status: "PASS",
    reason: "Every sampled tool position is separated.",
    method: "sampled",
    toolRadiusMm: 0.5,
    toolLengthMm: 8,
    segments: 16,
    fromMm: 12,
    contactMm: 0.3,
    contactToleranceMm: 0.5,
    samples: 12,
    sampled: 13,
    testedPairs: 120,
    pairBudget: 2_000_000,
    approaches: [{
      id: "guide_top", instanceId: "guide_front", status: "PASS",
      direction: [0, 0, 1], sampled: 13, testedPairs: 120, gapMm: 0.3, firstFailure: null,
    }],
    coverage: "Finite samples only.",
    sourceSha256: sourceSha,
    specSha256: specSha,
    contractSha256: "c".repeat(64),
    confirmedRequirementCurrent: true,
    productMotionApproval: "NOT_RUN",
    physicalFunctionApproval: "NOT_RUN",
    limitations: "No force or physical function.",
  };
  const result = await fetchToolAccessCheck(
    { jobId: "job id", sourceSha256: sourceSha, specSha256: specSha },
    async (url, init) => {
      expect(String(url)).toBe("/api/jobs/job%20id/assembly/tool-access");
      expect(init?.method).toBe("POST");
      expect(init?.credentials).toBe("include");
      sent = JSON.parse(String(init?.body));
      return Response.json(response);
    },
  );
  expect(sent).toEqual({ sourceSha256: sourceSha, specSha256: specSha, confirmedDeclaration: true });
  expect(result.error).toBeUndefined();
  expect(result.data?.approaches[0].status).toBe("PASS");
  const forged = await fetchToolAccessCheck(
    { jobId: "job", sourceSha256: sourceSha, specSha256: specSha },
    async () => Response.json({ ...response, physicalFunctionApproval: "PASS" }),
  );
  expect(forged.error).toContain("not bound");
  const stale = await fetchToolAccessCheck(
    { jobId: "job", sourceSha256: sourceSha, specSha256: specSha },
    async () => Response.json({ ...response, specSha256: "f".repeat(64) }),
  );
  expect(stale.error).toContain("not bound");
});
