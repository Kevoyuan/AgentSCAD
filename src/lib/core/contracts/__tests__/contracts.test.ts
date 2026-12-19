import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  AGENTSCAD_SCHEMA_VERSION,
  AgentScadError,
  EXIT_CODE,
  OPERATION_NAMES,
  OPERATIONS,
  compactResponse,
  createResponse,
  exitCodeForErrorCode,
  exitCodeForResponse,
  failureResponse,
  getOperation,
  isEvidenceStatus,
  isOperationName,
  jsonSchemaForOperation,
  parseOperationInput,
  summarizeEvidence,
  toAgentScadError,
  type EvidenceEntry,
} from "../index";
import { OpenScadTimeoutError } from "@/lib/tools/scad-timeout";
import { VerifyInputError, VerifyRuntimeError } from "@/lib/verify/verify-errors";

describe("operation registry", () => {
  test("every operation produces a JSON Schema", () => {
    for (const name of OPERATION_NAMES) {
      const schema = jsonSchemaForOperation(name);
      expect(schema).toBeObject();
      expect(typeof schema.$schema).toBe("string");
    }
  });

  test("every operation declares a group, summary and interfaces", () => {
    for (const name of OPERATION_NAMES) {
      const definition = OPERATIONS[name];
      expect(definition.name).toBe(name);
      expect(definition.summary.length).toBeGreaterThan(0);
      expect(definition.interfaces.sdk).toBe(true);
      expect(definition.interfaces.cli).toBe(true);
    }
  });

  test("direct operations never require a model, a database or the network", () => {
    for (const name of OPERATION_NAMES) {
      if (OPERATIONS[name].group !== "direct") continue;
      expect(OPERATIONS[name].requiresLLM).toBe(false);
      expect(OPERATIONS[name].requiresDatabase).toBe(false);
      expect(OPERATIONS[name].requiresNetwork).toBe(false);
    }
  });

  test("unknown operations are rejected with the available list", () => {
    expect(isOperationName("render")).toBe(true);
    expect(isOperationName("nope")).toBe(false);
    expect(() => getOperation("nope")).toThrow(AgentScadError);
  });
});

describe("input validation", () => {
  test("source input requires exactly one of source or sourcePath", () => {
    expect(() => parseOperationInput("compile", {})).toThrow(AgentScadError);
    expect(() => parseOperationInput("compile", { source: "cube(1);", sourcePath: "a.scad" })).toThrow(AgentScadError);
    const parsed = parseOperationInput("compile", { source: "cube(1);" });
    expect(parsed.source).toBe("cube(1);");
  });

  test("unknown keys are rejected", () => {
    expect(() => parseOperationInput("inspect", { stlPath: "a.stl", bogus: 1 })).toThrow(AgentScadError);
  });

  test("export requires at least one known format", () => {
    expect(() => parseOperationInput("export", { source: "cube(1);", outputDirectory: "out", formats: [] })).toThrow(AgentScadError);
    expect(() => parseOperationInput("export", { source: "cube(1);", outputDirectory: "out", formats: ["iges"] })).toThrow(AgentScadError);
    const parsed = parseOperationInput("export", { source: "cube(1);", outputDirectory: "out", formats: ["stl", "step"] });
    expect(parsed.formats).toEqual(["stl", "step"]);
  });

  test("compound STEP plans accept exact counts and reject unbounded or axial selection", () => {
    const action = {selector:{axis:"Z",diameterMm:4},mutation:{kind:"fill"},expectedCount:2} as const;
    const plan = {version:1,sourceSha256:"a".repeat(64),operation:{
      kind:"composeStraightThroughBoreEdits",actions:[action]}} as const;
    for (const command of ["step.inspect","step.edit"] as const) {
      expect(parseOperationInput(command,{path:"part.step",plan}).plan?.operation.kind).toBe("composeStraightThroughBoreEdits");
      for (const actions of [[],[{...action,expectedCount:1}],[{...action,expectedCount:9}],
        [{...action,expectedCount:5},{...action,expectedCount:4}],
        [{...action,selector:{axis:"Z",rank:{by:"Z",order:"min"}}}]]) {
        expect(()=>parseOperationInput(command,{path:"part.step",plan:{...plan,operation:{...plan.operation,actions}}})).toThrow();
      }
    }
    expect(()=>parseOperationInput("step.edit",{path:"part.step",plan,vision:true})).toThrow();
  });

  test("slot selector accepts measured transverse predicates and absolute dimensions",()=>{
    const operation={kind:"selectThroughSlot",selector:{axis:"Z",lengthAxis:"X",coordinateMm:{Y:10},rank:{by:"width",order:"min"}},
      mutation:{kind:"resize",targetLengthMm:24,targetWidthMm:6}};
    const plan={version:1,sourceSha256:"a".repeat(64),operation};
    for(const command of ["step.inspect","step.edit"] as const){
      expect<unknown>(parseOperationInput(command,{path:"plate.step",plan}).plan).toEqual(plan);
      for(const op of [
        {...operation,selector:{axis:"Z",lengthAxis:"Z"}},
        {...operation,selector:{axis:"X",coordinateMm:{X:1}}},
        {...operation,selector:{axis:"Z",rank:{by:"Z",order:"max"}}},
        {...operation,mutation:{kind:"resize"}},
        {...operation,mutation:{kind:"resize",targetLengthMm:6,targetWidthMm:7}},
        {...operation,mutation:{kind:"resize",targetWidthMm:-1}},
      ])expect(()=>parseOperationInput(command,{path:"plate.step",plan:{...plan,operation:op}})).toThrow();
    }
  });

  test("mixed slot and bore transaction validates exact one-slot actions",()=>{
    const slot={family:"slot",selector:{axis:"Z",coordinateMm:{X:-18}},mutation:{kind:"resize",targetLengthMm:24},expectedCount:1};
    const bore={family:"bore",selector:{axis:"Z",diameterMm:8},mutation:{kind:"fill"},expectedCount:1};
    const plan={version:1,sourceSha256:"a".repeat(64),operation:{kind:"composeStepEdits",actions:[slot,bore]}};
    for(const command of ["step.inspect","step.edit"] as const){
      expect<unknown>(parseOperationInput(command,{path:"plate.step",plan}).plan).toEqual(plan);
      for(const bad of [{...slot,expectedCount:2},{...slot,selector:{axis:"Z",rank:{by:"Z",order:"max"}}},
        {...slot,selector:{axis:"Z",lengthAxis:"Z"}},{...slot,selector:{axis:"Z",coordinateMm:{Z:0}}}]) {
        expect(()=>parseOperationInput(command,{path:"plate.step",
          plan:{...plan,operation:{...plan.operation,actions:[bad,bore]}}})).toThrow();
      }
    }
  });

  test("mixed and planar selectors share a bounded source-bound contract", () => {
    const plane={family:"plane",selector:{axis:"Z",direction:1,areaMm2:120,rank:{by:"Z",order:"max"}},
      mutation:{kind:"extend",distanceMm:3},expectedCount:1};
    const bore={family:"bore",selector:{axis:"Z",diameterMm:4},mutation:{kind:"fill"},expectedCount:1};
    const envelope={version:1,sourceSha256:"a".repeat(64)};
    for(const command of ["step.inspect","step.edit"] as const){
      const mixed={...envelope,operation:{kind:"composeStepEdits",actions:[plane,bore]}};
      expect<unknown>(parseOperationInput(command,{path:"part.step",plan:mixed}).plan).toEqual(mixed);
      const single={...envelope,operation:{kind:"selectPlanarFace",selector:plane.selector,mutation:plane.mutation}};
      expect<unknown>(parseOperationInput(command,{path:"part.step",plan:single}).plan).toEqual(single);
      for(const actions of [[plane],[{...plane,expectedCount:8},bore],
        [{...plane,selector:{axis:"Z",direction:0}},bore],
        [plane,{...bore,selector:{axis:"Z",coordinateMm:{Z:0}}}],
        [{...plane,mutation:{kind:"extend",distanceMm:0}},bore]]) {
        expect(()=>parseOperationInput(command,{path:"part.step",plan:{...mixed,operation:{...mixed.operation,actions}}})).toThrow();
      }
    }
  });

  test("declarative STEP bore selectors validate in inspect and edit without IDs", () => {
    const plan = {version:1,sourceSha256:"a".repeat(64),operation:{
      kind:"selectStraightThroughBore",selector:{axis:"Z",coordinateMm:{Y:9},rank:{by:"diameter",order:"max"}},
      mutation:{kind:"resize",targetDiameterMm:8.4},
    }} as const;
    for (const command of ["step.inspect","step.edit"] as const) {
      expect(parseOperationInput(command,{path:"part.step",plan}).plan).toEqual(plan);
      for (const selector of [{},{guess:true},{axis:"Z",coordinateMm:{Z:0}},
        {axis:"X",rank:{by:"X",order:"max"}},{diameterMm:-1},{coordinateMm:{}}]) {
        expect(()=>parseOperationInput(command,{path:"part.step",plan:{
          ...plan,operation:{...plan.operation,selector}}})).toThrow();
      }
    }
    expect(()=>parseOperationInput("step.edit",{path:"part.step",plan,instruction:"another command"})).toThrow();
    expect(()=>parseOperationInput("step.edit",{path:"part.step",plan,vision:true})).toThrow();
  });

  test("STEP local face plans require measured selectors and allow a bounded batch", () => {
    const face = { axis: "Y", direction: 1, expectedCenterMm: [0, 0, 2],
      expectedAreaMm2: 12, distanceMm: 5 };
    const plan = { version: 1, sourceSha256: "a".repeat(64) };
    expect(parseOperationInput("step.edit", { path: "part.step",
      plan: { ...plan, operation: { kind: "extendPlanarFaces", faces: [face, face] } },
    }).plan?.operation.kind).toBe("extendPlanarFaces");
    expect(() => parseOperationInput("step.edit", { path: "part.step",
      plan: { ...plan, operation: { kind: "extendPlanarFace", ...face, expectedCenterMm: [0, 0] } },
    })).toThrow(AgentScadError);
  });

  test("STEP rounded rectangular growth requires two measured faces and a positive height increase", () => {
    const operation = { kind: "extendRoundedRectTerminal", axis: "X", direction: -1,
      expectedCenterMm: [-14, 0, 0], expectedAreaMm2: 96,
      expectedFixedCenterMm: [-2, 0, 0], expectedFixedAreaMm2: 241,
      expectedHeightMm: 12, targetHeightMm: 17 };
    const plan = { version: 1, sourceSha256: "a".repeat(64), operation };
    expect(parseOperationInput("step.edit", { path: "part.step", plan }).plan?.operation.kind)
      .toBe("extendRoundedRectTerminal");
    const { expectedFixedCenterMm, ...missingFixed } = operation;
    for (const bad of [missingFixed, { ...operation, expectedFixedCenterMm: [2, 0, 0] },
      { ...operation, direction: 1 }, { ...operation, expectedHeightMm: 13 },
      { ...operation, targetHeightMm: 12 }, { ...operation, expectedFixedAreaMm2: 0 }]) {
      expect(() => parseOperationInput("step.edit", { path: "part.step",
        plan: { ...plan, operation: bad } })).toThrow(AgentScadError);
    }
    expect(expectedFixedCenterMm).toEqual([-2, 0, 0]);
  });

  test("STEP rounded terminal lowering requires a signed measured cap selector", () => {
    const operation = { kind: "shortenRoundedHexTerminal", axis: "X", direction: -1,
      expectedCenterMm: [-12, 0, 3] as [number, number, number], expectedAreaMm2: 40, distanceMm: 1 } as const;
    const plan = { version: 1, sourceSha256: "a".repeat(64), operation } as const;
    expect(parseOperationInput("step.edit", { path: "part.step", plan }).plan).toEqual(plan);
    expect(() => parseOperationInput("step.edit", {
      path: "part.step", plan: { ...plan, operation: { ...operation, expectedAreaMm2: undefined } },
    })).toThrow(AgentScadError);
  });

  test("STEP axial trim requires four explicit signed bounds in its plan", () => {
    const operation = { kind: "trimToAxialBounds", axis: "Z", expectedMinMm: -6,
      expectedMaxMm: 6, targetMinMm: -6, targetMaxMm: 3 } as const;
    const plan = { version: 1, sourceSha256: "a".repeat(64), operation } as const;
    expect(parseOperationInput("step.edit", { path: "part.step", plan }).plan).toEqual(plan);
    expect(() => parseOperationInput("step.edit", {
      path: "part.step", plan: { ...plan, operation: { ...operation, targetMinMm: undefined } },
    })).toThrow(AgentScadError);
  });

  test("the structured error carries the failing paths", () => {
    try {
      parseOperationInput("validate", { stlPath: "a.stl", expectedBbox: [1, 2] });
      throw new Error("expected a failure");
    } catch (error) {
      expect(error).toBeInstanceOf(AgentScadError);
      const shape = (error as AgentScadError).toShape();
      expect(shape.code).toBe("INVALID_INPUT");
      expect(shape.recoverable).toBe(true);
      expect(Array.isArray(shape.details?.issues)).toBe(true);
    }
  });
});

describe("error mapping", () => {
  test("OpenSCAD timeouts keep their stage and become RENDER_TIMEOUT", () => {
    const error = toAgentScadError(
      new OpenScadTimeoutError({ stage: "validation", timeoutMs: 1000, elapsedMs: 1000 }),
      "render",
    );
    expect(error.code).toBe("RENDER_TIMEOUT");
    expect(error.stage).toBe("compile");
    expect(error.exitCode).toBe(EXIT_CODE.TIMEOUT);
  });

  test("existing verifier errors map without importing the pipeline", () => {
    expect(toAgentScadError(new VerifyInputError("bad spec"), "verify").code).toBe("INVALID_INPUT");
    expect(toAgentScadError(new VerifyRuntimeError("checker crashed"), "verify").code).toBe("CHECKER_FAILED");
  });

  test("database-backed error classes are recognised by constructor name", () => {
    class JobExecutionConflict extends Error {}
    class ParameterValidationError extends Error {}
    expect(toAgentScadError(new JobExecutionConflict("busy"), "job").code).toBe("CONFLICT");
    expect(toAgentScadError(new ParameterValidationError("bad"), "parameters").code).toBe("PARAMETER_INVALID");
  });

  test("zod failures become INVALID_INPUT and aborts become CANCELLED", () => {
    const zodError = z.object({ a: z.number() }).safeParse({ a: "x" }).error;
    expect(toAgentScadError(zodError, "input").code).toBe("INVALID_INPUT");
    const abort = new Error("The operation was aborted.");
    abort.name = "AbortError";
    expect(toAgentScadError(abort, "render").code).toBe("CANCELLED");
  });

  test("an AgentScadError passes through unchanged", () => {
    const original = new AgentScadError({ code: "PATH_OUTSIDE_WORKSPACE", stage: "input", message: "outside" });
    expect(toAgentScadError(original, "render")).toBe(original);
  });

  test("unknown values fall back to INTERNAL with the error name", () => {
    const error = toAgentScadError(new TypeError("boom"), "render");
    expect(error.code).toBe("INTERNAL");
    expect(error.details?.errorName).toBe("TypeError");
  });

  test("every error code has an exit code", () => {
    const codes = [
      "INVALID_ARGUMENTS", "INVALID_INPUT", "PATH_OUTSIDE_WORKSPACE", "PARAMETER_INVALID", "MISSING_DEPENDENCY",
      "CAPABILITY_UNAVAILABLE", "NOT_IMPLEMENTED", "COMPILE_FAILED", "RENDER_FAILED", "RENDER_TIMEOUT", "PREVIEW_FAILED",
      "EXPORT_FAILED", "GEOMETRY_VALIDATION_FAILED", "PLAN_FAILED", "VERIFICATION_FAILED", "CHECKER_FAILED", "EVIDENCE_MISSING",
      "CLARIFICATION_REQUIRED", "CANCELLED", "TIMEOUT", "AUTH_FAILED", "CONFLICT", "MODEL_REQUEST_FAILED", "IO_ERROR",
      "INTERNAL",
    ] as const;
    for (const code of codes) {
      expect(typeof exitCodeForErrorCode(code)).toBe("number");
    }
    expect(exitCodeForErrorCode("COMPILE_FAILED")).toBe(EXIT_CODE.RENDER_FAILED);
    expect(exitCodeForErrorCode("MISSING_DEPENDENCY")).toBe(EXIT_CODE.MISSING_DEPENDENCY);
    expect(exitCodeForErrorCode("CLARIFICATION_REQUIRED")).toBe(EXIT_CODE.CLARIFICATION_REQUIRED);
  });
});

describe("envelope", () => {
  test("a completed operation is successful and carries its evidence", () => {
    const response = createResponse({
      operation: "validate",
      result: { ok: true },
      evidence: [{ id: "bbox", status: "FAIL", reason: "measured 9 mm" }],
    });
    expect(response.schemaVersion).toBe(AGENTSCAD_SCHEMA_VERSION);
    expect(response.success).toBe(true);
    expect(response.status).toBe("COMPLETED");
    expect(response.evidence).toHaveLength(1);
  });

  test("failure responses carry one structured error and the right status", () => {
    const cancelled = failureResponse("render", new AgentScadError({ code: "CANCELLED", stage: "render", message: "stopped" }), "render");
    expect(cancelled.status).toBe("CANCELLED");
    expect(cancelled.success).toBe(false);
    expect(cancelled.errors[0].code).toBe("CANCELLED");

    const clarify = failureResponse("job.process", new AgentScadError({ code: "CLARIFICATION_REQUIRED", stage: "job", message: "which size?" }), "job");
    expect(clarify.status).toBe("CLARIFICATION_REQUIRED");
  });

  test("compaction removes empty collections only", () => {
    const compacted = compactResponse(createResponse({ operation: "doctor", result: {} }));
    expect("artifacts" in compacted).toBe(false);
    expect("evidence" in compacted).toBe(false);
    expect("warnings" in compacted).toBe(false);
    expect("errors" in compacted).toBe(false);
    expect(compacted.result).toEqual({});
  });

  test("exit codes follow errors, then measured failures, then checker errors, then strict gaps", () => {
    const withError = createResponse({ operation: "render", errors: [{ code: "COMPILE_FAILED", stage: "compile", message: "x", recoverable: true }] });
    expect(exitCodeForResponse(withError)).toBe(EXIT_CODE.RENDER_FAILED);

    const measuredFail = createResponse({ operation: "validate", evidence: [{ id: "bbox", status: "FAIL" }] });
    expect(exitCodeForResponse(measuredFail)).toBe(EXIT_CODE.VALIDATION_FAILED);

    const checkerError = createResponse({ operation: "validate", evidence: [{ id: "mesh", status: "ERROR" }] });
    expect(exitCodeForResponse(checkerError)).toBe(EXIT_CODE.EXECUTION_FAILED);

    const gap: EvidenceEntry[] = [{ id: "motion", status: "NOT_RUN" }];
    expect(exitCodeForResponse(createResponse({ operation: "assembly.verify", evidence: gap }))).toBe(EXIT_CODE.OK);
    expect(exitCodeForResponse(createResponse({ operation: "assembly.verify", evidence: gap }), { strict: true })).toBe(EXIT_CODE.EVIDENCE_MISSING);

    expect(exitCodeForResponse(createResponse({ operation: "inspect", result: {} }))).toBe(EXIT_CODE.OK);
  });
});

describe("evidence", () => {
  test("statuses are preserved and counted", () => {
    const entries: EvidenceEntry[] = [
      { id: "a", status: "PASS" },
      { id: "b", status: "FAIL" },
      { id: "c", status: "ERROR" },
      { id: "d", status: "SKIP" },
      { id: "e", status: "NOT_RUN" },
      { id: "f", status: "WARN" },
    ];
    expect(summarizeEvidence(entries)).toEqual({ pass: 1, fail: 1, error: 1, skip: 1, notRun: 1, warn: 1 });
    for (const entry of entries) expect(isEvidenceStatus(entry.status)).toBe(true);
    expect(isEvidenceStatus("UNKNOWN")).toBe(false);
  });
});
