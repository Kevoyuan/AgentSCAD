import { createHash } from "node:crypto";
import { extractEmbeddedAssemblySpec } from "../assembly/embedded-spec";
import { prepareContractAssembly } from "../assembly/prepare-contract-assembly";
import { automaticHingeKinematics } from "../assembly/automatic-hinge-kinematics";
import { collectAssemblyFindings } from "../assembly/repair-findings";
import { deriveRequirementContract } from "../requirements/extract-requirements";
import { toFitRequirements } from "../requirements/contract-bridge";
import { readRequirementContract } from "../requirements/requirement-contract-record";
import { requirementsInScope, unknownsInScope, withDerivedUnknowns, type RequirementContract } from "../requirements/requirement-contract";
import type { ValidationResult } from "../mesh-validator";
import { assessAssemblyRequirements, hasAssemblyRequirementAssertion, type AssemblyRequirementAssertion } from "./assembly-requirement-assertions";
import {diagnoseAssemblySource,summarizeAssemblySourceDiagnostics,type AssemblySourceDiagnostics} from "../assembly/source-diagnostics";
import { isCadamVisualProfile } from "./validation-profile";
import { composeAssemblyStatus } from "./assembly-status";

export interface AssemblyValidationResult extends ValidationResult {
  assemblyDiagnostics?:AssemblySourceDiagnostics;
  assemblyEvidence?: {
    sourceSha256: string;
    manifest: Awaited<ReturnType<typeof prepareContractAssembly>>["manifest"];
    requirements: AssemblyRequirementAssertion[];
  };
}

/** Confirmed assertions without an implementation remain unmeasured. */
export function unverifiedAssemblyRequirements(contract: RequirementContract) {
  const supported = (requirement: RequirementContract["requirements"][number]) =>
    requirement.expected.kind === "equals" && requirement.expected.value === true
    && ((requirement.layer === "assembly" && ["assembly-path", "disassembly-path"].includes(requirement.id))
      || (requirement.layer === "motion" && requirement.id === "sampled-motion"));
  return requirementsInScope(contract).filter(requirement => requirement.layer !== "intent"
    && requirement.required && requirement.applicable && !supported(requirement) && !hasAssemblyRequirementAssertion(requirement.id));
}

/** Required digital checks remain visible even when unavailable or unconfirmed. */
export async function validateAssemblyArtifact(input: {
  jobId?: string;
  inputRequest: string;
  scadSource: string;
  signal?: AbortSignal;
}, prepare = prepareContractAssembly, diagnose = diagnoseAssemblySource): Promise<AssemblyValidationResult[]> {
  // A visual/concept benchmark does not claim functional assembly; A001 is a
  // different question and must not be turned into a legacy-gate failure here.
  // Keep an explicit SKIP row so the report shows that the question was not
  // asked, rather than letting the row disappear as if it had never existed.
  if (isCadamVisualProfile()) {
    return [{
      rule_id: "A001",
      rule_name: "Assembly contract evidence",
      level: "ENGINEERING",
      status: "SKIP",
      assemblyDeliveryAdvisory: true,
      passed: true,
      is_critical: false,
      message: "Not applicable to the CADAM visual profile; this profile does not claim functional assembly.",
    }];
  }
  const extracted = extractEmbeddedAssemblySpec(input.scadSource);
  const derived = deriveRequirementContract({ request: input.inputRequest });
  const row = (status: AssemblyValidationResult["status"], message: string): AssemblyValidationResult => ({
    rule_id: "A001", rule_name: "Assembly contract evidence", level: "ENGINEERING",
    status, passed: status === "PASS", is_critical: true, message,
  });
  if (extracted.status === "invalid") {
    try {
      const {report}=await diagnose({scadSource:input.scadSource,signal:input.signal});
      return [{...row("FAIL",`${extracted.reason}\n${summarizeAssemblySourceDiagnostics(report)}`),assemblyDiagnostics:report}];
    }catch(error){input.signal?.throwIfAborted();return [row("FAIL",`${extracted.reason}\nPartial diagnostics unavailable: ${String(error).slice(0,1000)}`)];}
  }
  try {
    const record = input.jobId ? await readRequirementContract(input.jobId, input.inputRequest) : null;
    // Benchmark mode measures the derived contract without pretending a human
    // confirmed it. The legacy confirmation/unimplemented-requirement gate is
    // reported separately instead of being counted as a model failure.
    const benchmarkGeometryOnly = process.env.AGENTSCAD_BENCHMARK_GEOMETRY_ONLY === "1";
    const contract = benchmarkGeometryOnly ? derived : (record?.contract ?? derived);
    const confirmed = benchmarkGeometryOnly ? true : record?.evidenceCurrent === true;
    const explicitRequirements = requirementsInScope(contract).filter(requirement =>
      requirement.layer !== "intent" && requirement.required && requirement.applicable && requirement.provenance !== "default");
    const unresolvedRequirements = benchmarkGeometryOnly ? [] : unknownsInScope(withDerivedUnknowns(contract, derived));
    // A stated clearance without a usable band is still a requested fit check.
    // Generic hinge-fit, retention and other inferred questions remain visible.
    const missingRequestedInput = unresolvedRequirements.some(unknown => unknown.id === "clearance-tolerance" || unknown.id === "units");
    if (extracted.status === "absent") {
      const requiresAssembly = (contract.intent.kind !== "single-part"
        && unresolvedRequirements.some(unknown => unknown.id === "clearance-tolerance"))
        || explicitRequirements.some(requirement =>
          ["assembly-path", "disassembly-path"].includes(requirement.id)
          || (!benchmarkGeometryOnly && (requirement.layer === "motion" || requirement.layer === "assembly")
            && (contract.intent.kind !== "single-part" || requirement.provenance === "confirmed"))
          || (requirement.id === "distinct-exported-parts" && requirement.expected.kind === "equals" && Number(requirement.expected.value) > 1));
      return requiresAssembly
        ? [row("FAIL", "The requested assembly has no embedded assembly declaration. Preserve all required parts and provide complete selectors, placements, connections and operations.")]
        : [];
    }
    const spec = extracted.spec;
    if (spec.instances.length > 8) return [{
      ...row("NOT_RUN", "Automatic assembly verification is bounded to eight instances. Use explicit verification for this assembly."),
      ...(!explicitRequirements.length && !missingRequestedInput ? { assemblyDeliveryAdvisory: true } : {}),
    }];
    const hinge = spec.connections.length === 1 && spec.connections[0].type === "revolute"
      && spec.connections[0].boreInstanceId && contract.intent.kind === "revolute-hinge";
    const clearance = contract.requirements.some(requirement => requirement.id === "diametral-clearance" && requirement.required && requirement.applicable);
    const prepared = await prepare({
      scadSource: input.scadSource, spec,
      contractSnapshot: { contract, request: input.inputRequest },
      contractGate: { evidenceCurrent: confirmed },
      fitRequirements: hinge && clearance ? toFitRequirements(contract, spec) : undefined,
      kinematics: hinge ? automaticHingeKinematics(spec) : undefined,
      options: { signal: input.signal },
    });
    const layers = new Set(["identity", "reconstruction", "assembly"]);
    const layerForRequirement = new Map<string, "assemblyPath" | "disassembly" | "motion">([
      ["assembly-path", "assemblyPath"],
      ["disassembly-path", "disassembly"],
      ["sampled-motion", "motion"],
    ] as const);
    for (const requirement of contract.requirements.filter(item => item.required && item.applicable)) {
      const layer = layerForRequirement.get(requirement.id);
      if (layer) layers.add(layer);
    }
    if (spec.connections.some(connection => connection.type === "revolute")) layers.add("jointFrames");
    const evidence = prepared.manifest.evidence;
    const selected = Object.entries(evidence).filter(([layer]) => layers.has(layer));
    const disconnected = prepared.manifest.partConnectivity.filter(part => part.status === "FAIL");
    const unresolvedParts = prepared.manifest.partConnectivity.filter(part => part.status !== "PASS");
    const uncheckedRequirements = benchmarkGeometryOnly ? [] : unverifiedAssemblyRequirements(contract);
    const benchmarkIgnored = benchmarkGeometryOnly
      ? [
          ...unknownsInScope(withDerivedUnknowns(contract, derived)).map(unknown => `requirement ${unknown.id} ignored for benchmark: ${unknown.question}`),
          ...unverifiedAssemblyRequirements(contract).map(requirement => `requirement ${requirement.id} ignored for benchmark: no automatic assertion is implemented.`),
        ]
      : [];
    const assertions = assessAssemblyRequirements(contract, spec, prepared, {
      useMeasuredIdentityForRequestedCount: !benchmarkGeometryOnly,
    });
    const assertionById = new Map(assertions.map(assertion => [assertion.id, assertion]));
    const unsupportedIds = new Set(uncheckedRequirements.map(requirement => requirement.id));
    const missingRequestedChecks = explicitRequirements.filter(requirement => {
      if (unsupportedIds.has(requirement.id)) return true;
      const layer = layerForRequirement.get(requirement.id);
      if (layer) return evidence[layer]?.status !== "PASS";
      if (assertionById.get(requirement.id)?.status !== "PASS") return true;
      if (requirement.id !== "diametral-clearance") return false;
      // The sampled clearance must be tied to the named bore on each declared
      // fit connection. Unrelated reconstruction or joint gaps stay advisory.
      return spec.connections.some(connection =>
        (connection.type === "revolute" || connection.type === "prismatic") && connection.boreInstanceId
        && !prepared.fits.some(fit => fit.connectionId === connection.id
          && fit.status === "PASS" && fit.boreIdentity.status === "BOUND"));
    });
    const status = composeAssemblyStatus({
      selectedStatuses: selected.map(([, item]) => item.status),
      expectedLayerCount: layers.size,
      disconnectedCount: disconnected.length,
      unresolvedPartCount: unresolvedParts.length,
      unresolvedRequirementCount: unresolvedRequirements.length,
      uncheckedRequirementCount: uncheckedRequirements.length,
      assertionStatuses: [
        ...assertions.map(item => item.status),
        ...unresolvedParts.filter(part => part.status === "ERROR").map(part => part.status),
      ],
    });
    const findings = collectAssemblyFindings({ manifest: prepared.manifest, kinematics: prepared.kinematics });
    const details = selected.map(([layer, item]) => `${layer} ${item.status}: ${item.reason}`);
    details.push(...unresolvedParts.map(part => `${part.partId} connectivity ${part.status}: ${part.reason}`));
    details.push(...unresolvedRequirements.map(unknown => `requirement ${unknown.id} NOT_RUN: ${unknown.question}`));
    details.push(...uncheckedRequirements.map(requirement => `requirement ${requirement.id} NOT_RUN: No automatic assertion is implemented for this requirement.`));
    details.push(...benchmarkIgnored);
    details.push(...assertions.map(assertion => `requirement ${assertion.id} ${assertion.status}: ${assertion.reason}`));
    if (benchmarkGeometryOnly) details.push("Benchmark geometry-only: contract confirmation and unimplemented requirements are ignored for this verdict.");
    details.push("Digital evidence only: this verdict does not establish physical function, manufacturing tolerance or user acceptance.");
    if (!benchmarkGeometryOnly && missingRequestedChecks.length) {
      details.push(`Delivery needs evidence for: ${missingRequestedChecks.map(requirement => requirement.id).join(", ")}.`);
    }
    const advisory = status === "NOT_RUN" && !missingRequestedInput && missingRequestedChecks.length === 0;
    return [{ ...row(status, [...details, ...findings.map(finding => finding.message)].join("\n")),
      ...(advisory ? { assemblyDeliveryAdvisory: true } : {}),
      assemblyEvidence: { sourceSha256: createHash("sha256").update(input.scadSource).digest("hex"), manifest: prepared.manifest, requirements: assertions } }];
  } catch (error) {
    input.signal?.throwIfAborted();
    return [row("ERROR", `Assembly verification unavailable: ${error instanceof Error ? error.message : String(error)}`)];
  }
}
