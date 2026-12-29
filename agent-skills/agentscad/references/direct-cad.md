# Direct drawing and STEP edits

- Use your own vision and reasoning first. Read the trusted drawing, write self-contained OpenSCAD, then call `agentscad drawing build plate.png --source plate.scad --constraints checks.json --out build --json`. A minimal checks file is `{"size":[50,30,5]}` in mm. Omit unknown checks. Do not invent dimensions.
- For observations alone, validate your reading with `drawing interpret plate.png --spec observations.json`. Inspect the spec schema with `agentscad help drawing.interpret --json`. Omitting the spec or building without source delegates to another provider. Use that mode only when requested.
- For STEP, inspect locally first and bind a typed plan to the returned `sourceSha256`. For one complete straight through-bore fill or absolute resize, prefer `selectStraightThroughBore`: express the source axis, measured coordinates/diameter and optional min/max rank instead of guessing a feature ID. Inspect with `--plan` first; eligible preflight returns the exact compiled native plan, not a verification claim. Execute with `step edit --plan`. Confirm measured candidates when selection is ambiguous; never select a tie arbitrarily. Other operations can use measured exact plans. Only `--vision` enables external matching.
- For two to eight distinct straight through-bores, use `composeStraightThroughBoreEdits` with an exact `expectedCount` per action. All targets are locked on the original source before mutation; rank is never re-evaluated after another edit. The engine executes validated fill/resize actions only in disjoint affected regions and publishes no intermediate artifact. Preflight first, confirm any count/region conflict, then execute the one source-bound compound plan.
- For single-wire axis-aligned planar caps, `selectPlanarFace` binds a signed normal and optional measured center coordinates/area/min-max rank to the native outward extension operator. `composeStepEdits` accepts family-tagged plane and bore actions with exact counts (2–8 total). All original targets are locked once and swept regions must be disjoint; original bore geometry and shifted cap readbacks are checked at the end. Use inspect preflight first; do not treat eligibility as successful geometry verification.
- For isolated straight capsule through-slots on ordinary flat plates, inspect `throughSlotCandidates` and use `selectThroughSlot` to change absolute overall length or width at fixed center. Filter by native axis, measured transverse coordinates, width/length or rank. Only execution proves the original unobstructed passage, surrounding material, and readback. For disjoint mixed edits, use a family=slot action (expectedCount=1); the engine certifies both original slot end walls and surrounding material before circular-bore ranking, then checks the final bore and slot inventories.
- Choose a fresh output directory. Read `summary.json`, check `reviewRequired` and inspect the resulting STEP. Report uncertain dimensions and stop for clarification when targets are ambiguous.

### Standalone STEP comparison and verification (native or external candidates)

Both native `step edit` outputs and externally authored STEP candidates (for example from a local `build123d` or OCP script run in the host agent's own sandbox) can be checked by the same deterministic read-only verifier. AgentSCAD never executes arbitrary Python from CLI, MCP, SDK, or web.

- Observe differences without semantic acceptance:
  `agentscad step compare input.step candidate.step --json`
- Verify against immutable confirmed requirements:
  `agentscad step verify input.step candidate.step --spec requirements.json --json [--strict]`
- Freeze confirmed constraints and atomically promote only on required PASS:
  `agentscad step verify-accept source.step --spec requirements.json --candidate c1.step [--candidate c2.step] --promote-to accepted.step --json`
- Bind every revision to the exact original `sourceSha256` and the same confirmed requirements hash. Never silently relax, drop, or invent acceptance criteria during repair retries.
- Missing permitted-change envelopes, unsupported obligations, ambiguity, FAIL, or ERROR block promotion (`promoted: false`, `reviewRequired: true`) and preserve the accepted original. Nominal geometry checks never certify manufacturing tolerances or physical function.
- Unsupported obligations stay `NOT_RUN` (never `PASS`); pass `--strict` to exit `6` when any required row is `NOT_RUN`.
- On failure, inspect `evidence[].details` (`failureStage`, `expected`, `observed`, `unit`, `tolerance`, `witness`, `guidance`, `retryAllowed`). Stop and ask for clarification on `CLARIFICATION_REQUIRED` (`exit 10`), and avoid re-submitting identical failing candidate hashes.

### Offline engineering drawing generation (`drawing generate` / `cad_drawing_generate`)

- One-command auto mode:
  `agentscad drawing generate part.step --auto --formats svg,png,pdf,dxf --out plate-drawing --json`
- Also accepts `--convention first-angle|third-angle`, `--sheet A4|A3|auto`, `--sheet-orientation landscape|portrait|auto`, `--auto-orientation`, `--auto-views`, `--auto-section`, `--no-branding`, `--preview-png`, or an explicit `--spec <drawing.json>` (never combine `--spec` and `--auto`; `--overwrite` is always refused).
- When `--auto` is used, a canonical `drawing-spec/2` is written to `spec.json` alongside `sheet.svg`, `sheet.json`, `evidence.json`, and any requested PNG/PDF/DXF.
- DXF scope: AC1015 mm editable entities including true `DIMENSION` entities (linear/aligned/diameter/radius) with scale `DIMSTYLE` (`DIMLFAC`), anonymous `*D` blocks, zero duplicate fallback text/lines, and `ezdxf` audit 0. `angle` remains explicit fallback annotation (`unsupportedDimensions`). `associativeDimensions: false`, `autocadValidated: false`, and native `DWG` is out of scope. Standards compliance remains `NOT_RUN`.
- Versioned revision comparison:
  `agentscad drawing compare-revisions old/sheet.json new/sheet.json --out revision.json --json`
  Tracks old/new `sourceSha256`, stable geometric feature correspondence (`unchanged`/`modified`/`added`/`deleted`/`ambiguous`), matched nominal dimensions, and preserved explicitly supplied manufacturing intent without fabricating missing tolerances/material/finish/GD&T.
- Branding is text-only (`Generated by AgentSCAD`), disableable with `--no-branding` / `brandingEnabled: false`.

### Optional local MCP discovery

The default setup is unchanged. For smaller initial tool descriptions use the local stdio server with `--profile cad-import-thin` instead of `cad-import`. Inspect the part first. When you select an operation kind, call `agentscad_step_plan_schema({kind})` once for its full plan shape; cache by server version/session. Use `planPath` if you share the workspace, otherwise pass that same plan inline. The server validates both strictly. This profile does not expose STEP editing over remote HTTP, and does not require the optional semantic review or a second model. If your client needs every variant up front, use `cad-import`.

## Drawing profiles

New `drawing generate --auto` drawings accept `--standard din-iso|third-angle|custom` (MCP and SDK `autoOptions.standard`). The default `din-iso` uses first-angle projection and mm. The `third-angle` profile uses third-angle and mm. The `custom` profile defaults to first-angle and permits either convention. Explicit `--convention` wins. A conflicting prescription produces `REVIEW_REQUIRED` and records both values. Choose `custom` for an intentional override. Saved specs without a profile retain their explicit convention. Only v2 accepts a `standard` field and emits `standardsProfile` and `standardsReport` in sheet and evidence JSON.

The report checks selected drafting conventions. Formal ISO/DIN compliance and tolerance-zone interpretation remain `NOT_RUN`. No certification, ASME conformity, native DWG support or AutoCAD validation is claimed. Manufacturing intent must come from the user.

Official references for the drafting checks

- [ISO 128-1](https://www.iso.org/standard/65296.html)
- [ISO 128-2](https://www.iso.org/standard/83355.html)
- [ISO 128-3](https://www.iso.org/standard/83356.html)
- [ISO 129-1](https://www.iso.org/standard/64007.html)
- [DIN EN ISO 129-1](https://www.dinmedia.de/de/norm/din-en-iso-129-1/333197796)
- [ISO 5455](https://www.iso.org/standard/11500.html)
- [ISO 5456-2](https://www.iso.org/obp/ui?_escaped_fragment_=iso%3Astd%3Aiso%3A5456%3A-2%3Aed-1%3Av1%3Aen)
- [ISO 5457](https://www.iso.org/standard/29017.html)
- [ISO 7200](https://www.iso.org/standard/35446.html)
- [DIN EN ISO 1101](https://www.dinmedia.de/de/norm/din-en-iso-1101/258479779)
