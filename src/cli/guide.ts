import { skillInstallHelp } from "./install-skill";
import { OPERATIONS, type OperationName } from "@/lib/core/contracts/operations";

// Operation, arguments, example arguments, expected result and follow-up command.
export const commands = {
  "doctor": ["doctor", "", "", "Runtime checks and fixes", "capabilities"],
  "capabilities": ["capabilities", "", "", "Available backends and operations", "tools list"],
  "tools list": ["tools.list", "[--implemented-only] [--group <group>]", "--implemented-only", "Operation names and requirements", "schema"],
  "schema": ["tools.schema", "<operation>", "step.edit", "JSON input schema", "step edit"],
  "help": ["tools.schema", "<command> | <operation> [--json]", "step edit", "Human guide or operation schema", "tools list"],
  "compile": ["compile", "<file|->", "plate.scad", "Compiler diagnostics", "render"],
  "render": ["render", "<file|-> [--out <dir>] [--name <base>] [--define k=v]... [--no-preview] [--overwrite]", "plate.scad --out build", "STL and optional PNG", "inspect"],
  "inspect": ["inspect", "<stl> [--include bounds,topology,components,triangles]", "build/plate.stl", "Bounds, topology and components", "validate"],
  "validate": ["validate", "<stl> [--bbox x,y,z] [--holes <n>] [--components <n>] [--allow-multiple] [--profile standard|cadam-visual]", "build/plate.stl --bbox 50,30,5", "Measured checks and failures", "preview"],
  "preview": ["preview", "<stl> [--out <png>] [--width <n>] [--height <n>] [--overwrite]", "build/plate.stl --out view.png", "PNG projection", "validate"],
  "parameters": ["parameters.extract", "<file|->", "plate.scad", "Editable names and values", "edit"],
  "edit": ["parameters.update", "<file|-> --set k=v... [--out <file>] [--strict] [--overwrite]", "plate.scad --set width=50 --out wide.scad", "Updated OpenSCAD source", "rebuild"],
  "rebuild": ["rebuild", "<file|-> [--set k=v]... [--out <dir>] [--name <base>] [--no-preview] [--overwrite]", "plate.scad --set width=50 --out build", "Rebuilt geometry and preview by default", "validate"],
  "model eval": ["model.eval", "<file|-> [--units mm] [--set k=v]... [--bbox x,y,z] [--bbox-tol <mm>] [--holes <n>] [--components <n>] [--volume <mm3> --volume-tol <mm3>] [--out-format stl,png,step] [--no-commit] [--no-cache] [--expected-parent <rev|null>] [--detail compact|full]", "plate.scad --units mm --set width=80 --bbox 80,40,5 --json", "Compact delta-first verdict, measured geometry, artifacts, and commit status", "model evidence"],
  "model evidence": ["model.evidence", "[<revisionId>] [--include-source]", "--include-source --json", "Full stored evidence manifest for head or a revision", "model rollback"],
  "model rollback": ["model.rollback", "<revisionId> [--expected-current <rev|null>]", "REV_ID --json", "Atomically restored metadata and geometry snapshot", "model evidence"],
  "export": ["export", "<file|-> --format stl,step[,png,off,3mf,wrl] [--out <dir>] [--name <base>] [--step-schema AP214|AP203] [--step-closed-solids any|N] [--product-name <name>] [--overwrite]", "plate.scad --format step,stl --out exports", "Requested artifacts, including faceted STEP when selected", "inspect"],
  "drawing build": ["drawing.build", "<image> [--source <scad>] [--spec <json>] [--constraints <json>] [--hint <text>] [--no-repair] [--out <new-dir>] [--provider <id>] [--model <id>]", "plate.png --source plate.scad --out plate-build", "model.scad, model.step and summary.json; model.stl unless --no-preview is set", "step inspect"],
  "step inspect": ["step.inspect", "<file.step|file.stp> [--instruction <text>|--plan <json>|--material-self-check|--circular-transitions]", "part.step", "Solid count, analytic features, offline edit preflight, or native circular-transition evidence", "step edit"],
  "step compare": ["step.compare", "<input.step> <candidate.step>", "input.step candidate.step", "Read-only structural, feature, and two-way material observations", "step verify"],
  "step verify": ["step.verify", "<input.step> <candidate.step> --spec <requirements.json>", "input.step candidate.step --spec requirements.json", "Verification evidence rows against explicit confirmed requirements", "step inspect"],
  "step verify-accept": ["step.verifyAccept", "<source.step> --spec <requirements.json> --candidate <c.step>... --promote-to <accepted.step> [--overwrite-target] [--backup <file>] [--max-attempts <n>] [--no-compare]", "source.step --spec requirements.json --candidate cand1.step --promote-to accepted.step", "Bounded verify-before-accept report with atomic promotion only on required PASS", "step inspect"],
  "step edit": ["step.edit", "<file.step|file.stp> (\"<instruction>\" | --plan <json>) [--features <id[,id]>] [--vision|--no-vision] [--no-preview] [--keep-review] [--out <new-dir>] [--provider <id>] [--model <id>]", "part.step --plan edit.json --out modified", "model.step, model.stl and summary.json in a new directory", "step inspect"],
  "drawing diff": ["drawing.diff", "<drawing> <model> [--view-box x0,y0,x1,y1] [--views <json>] [--section axis=pos[:+1|-1]] [--orientation vx,vy,vz:ux,uy,uz] [--no-hidden] [--out <dir>]", "plate.png plate.step --view-box 0,0,800,600 --out comparison", "Advisory hlr_diff_report.json and per-view diff PNGs", "drawing inspect"],
  "drawing inspect": ["drawing.inspect", "<file>", "plate.png", "File type and supported operations", "drawing interpret"],
  "drawing generate": ["drawing.generate", "<file.step|file.stp> (--spec <drawing.json> | --auto) --out <new-dir> [--formats svg,png,pdf,dxf] [--standard din-iso|third-angle|custom] [--convention first-angle|third-angle] [--sheet A4|A3|auto] [--sheet-orientation landscape|portrait|auto] [--auto-orientation] [--auto-views] [--auto-section] [--no-branding] [--preview-png]", "plate.step --auto --formats svg,png,pdf,dxf --out draft", "sheet.svg, sheet.json, evidence.json, optional sheet.png/pdf/dxf and spec.json (when --auto)", "step inspect"],
  "drawing compare-revisions": ["drawing.compareRevisions", "<old-sheet.json> <new-sheet.json> [--out <report.json>]", "old/sheet.json new/sheet.json", "Versioned feature/dimension correspondence and preserved manufacturing intent report", "drawing generate"],
  "drawing interpret": ["drawing.interpret", "<image> [--spec <json>] [--draft] [--provider <id>] [--model <id>] [--hint <text>]", "plate.png --spec observations.json", "Structured reading with uncertainties", "drawing build"],
  "drawing extrude": ["drawing.extrude", "<file.dxf|file.svg> --height <mm> [--out <dir>] [--name <base>] [--center] [--scale <n>] [--no-preview] [--overwrite]", "outline.svg --height 5 --out solid", "Extruded geometry and preview by default", "inspect"],
  "verify": ["assembly.verify", "--spec <bundle.json> [--parts-dir <dir>] [--part id=path]... [--source <file>] [--assembly-mesh <stl>] [--out <report.json>] [--overwrite] [--detail summary|full]", "--spec assembly.json --parts-dir parts --out report.json", "Assembly report with per-check evidence", "assembly clearance"],
  "verify-bundle": ["assembly.verifyBundle", "<archive.zip> [--remeasure-gear]", "assembly.zip", "Archive consistency checks", "verify"],
  "assembly inspect": ["assembly.inspect", "<spec.json> [--parts-dir <dir>] [--part id=path]...", "assembly.json", "Parts, instances and requirements", "verify"],
  "assembly collision": ["assembly.collision", "<spec.json> [--epsilon <mm>] [--max-pair-tests <n>]", "assembly.json --parts-dir parts", "Pairwise interference results", "assembly clearance"],
  "assembly clearance": ["assembly.clearance", "<spec.json> [--connection <id>] [--bore-instance <id>] [--min <mm>] [--max <mm>] [--stations <mm,...>] [--detail summary|full]", "assembly.json --connection hinge --min 0.1", "Sampled clearances and limits", "assembly motion"],
  "assembly motion": ["assembly.motion", "<spec.json> --connection <id> [--motion-steps <n>] [--slider-crank]", "assembly.json --connection hinge --motion-steps 5", "Sampled poses and interference results", "assembly removal"],
  "assembly removal": ["assembly.removal", "<spec.json> [--connection <id>] [--path-steps <n>] [--detail summary|full]", "assembly.json --connection hinge --path-steps 5", "Sampled removal evidence", "assembly tool-access"],
  "assembly tool-access": ["assembly.toolAccess", "<spec.json>", "assembly.json", "Tool access evidence", "verify"],
  "create": ["job.create", "\"<request>\" [--model <id>] [--provider <id>] [--reasoning-effort <level>] [--max-repairs <n>] [--no-web]", "\"Make a 50 x 30 x 5 mm plate\" --no-web", "New job ID. Use job run to start generation.", "job run"],
  "job list": ["job.list", "[--state <state>] [--limit <n>]", "--limit 5", "Recent job IDs and states", "job status"],
  "job status": ["job.get", "<id>", "JOB_ID", "Job state and details", "job logs"],
  "job run": ["job.process", "<id> [--source <scad>]", "JOB_ID --source plate.scad", "Pipeline result and job state", "job artifacts"],
  "job logs": ["job.logs", "<id> [--limit <n>]", "JOB_ID --limit 20", "Recent log entries", "job status"],
  "job cancel": ["job.cancel", "<id>", "JOB_ID", "Cancellation result", "job status"],
  "job artifacts": ["job.artifacts", "<id> [--type scad|stl|png]", "JOB_ID --type stl", "Artifact records", "evidence"],
  "job events": ["job.events", "<id>", "JOB_ID", "Progress events", "job status"],
  "job edit": ["job.edit", "<id> (--set k=v... | --recheck)", "JOB_ID --set width=50", "Updated job and rebuild result", "job artifacts"],
  "job clarify": ["job.clarify", "<id> <interpretation-id-or-label>", "JOB_ID INTERPRETATION_ID", "Recorded interpretation", "job status"],
  "job repair": ["job.repair", "<id> [--source <scad>] [--max-repairs <n>]", "JOB_ID --source fixed.scad", "Repair result within the job budget", "job logs"],
  "job visual-repair": ["job.visualRepair", "<id> [--source <scad>]", "JOB_ID --source plate.scad", "Visual review and repair result", "job artifacts"],
  "history": ["version.list", "<id> [--limit <n>]", "JOB_ID", "Version IDs", "version show"],
  "version show": ["version.get", "<id> <version-id>", "JOB_ID VERSION_ID", "Stored version", "diff"],
  "diff": ["version.compare", "<id> <version-a> <version-b>", "JOB_ID VERSION_A VERSION_B", "Version differences", "history"],
  "restore": ["version.restore", "<id> <version-id>", "JOB_ID VERSION_ID", "Restored job state", "job status"],
  "accept": ["outcome.accept", "<id> [--detail <text>]", "JOB_ID --detail \"User approved\"", "Recorded user decision", "evidence"],
  "reject": ["outcome.reject", "<id> [--detail <text>]", "JOB_ID --detail \"User rejected the fit\"", "Recorded user decision", "evidence"],
  "evidence": ["evidence.get", "<id>", "JOB_ID", "Stored job evidence", "evidence export"],
  "evidence export": ["evidence.export", "<id> [--out <file>] [--overwrite]", "JOB_ID --out evidence.json", "Evidence bundle", "evidence"],
  "watch": ["watch.start", "<file> [--job <id>] [--debounce <ms>] [--once] [--open] [--port <n>] [--no-bridge] [--no-preview] [--max-builds <n>] [--verbose --json]", "plate.scad --open", "Live preview until Ctrl-C or a configured limit", "watch sync"],
  "watch sync": ["watch.sync", "<file> --base <sha256> (--from <file> | --set k=v...) [--resolve abort|keep-file|apply-incoming]", "plate.scad --base BASE_SHA256 --set width=50", "Updated source or hash conflict", "watch"],
  "skills list": ["skill.list", "", "", "Engine skill names", "skills show"],
  "skills show": ["skill.get", "<name>", "scad-coding", "Skill instructions", "skills list"],
  "cases search": ["case.search", "<query> [--limit <n>]", "hinge --limit 5", "Matching case IDs", "cases show"],
  "cases show": ["case.get", "<id>", "CASE_ID", "Reference material", "cases apply"],
  "cases apply": ["case.apply", "<id> [--request <text>] [--out <file>] [--record] [--overwrite]", "CASE_ID --out brief.md", "Design brief", "cases to-skill"],
  "cases to-skill": ["case.toSkill", "<id> [--name <name>] [--out <dir>] [--no-record] [--overwrite]", "CASE_ID", "Workspace skill", "memory list"],
  "memory list": ["memory.list", "", "", "Workspace records and skills", "memory export"],
  "memory export": ["memory.export", "[--out <file>] [--overwrite]", "--out memory.json", "Portable memory bundle", "memory import"],
  "memory import": ["memory.import", "<file> [--mode merge|replace] [--overwrite]", "memory.json --mode merge", "Import results", "memory list"],
} as const satisfies Record<string, readonly [OperationName, string, string, string, string]>;

const globalOptions = `Global options:
  --json                    one JSON document on stdout
  --quiet                   no human summary
  --verbose                 stream progress events to stderr
  --workspace <dir>         workspace root (default: current directory)
  --timeout <ms>            operation budget
  --strict                  exit 6 when an evidence row is NOT_RUN
  --dry-run                 validate input and report the plan without executing
  --backend <native|wasm>   OpenSCAD backend for this process
  --overwrite               replace artifacts that already exist (render, rebuild,
                            drawing extrude, preview, export, verify report)

Exit codes: 0 ok, 1 execution failure, 2 invalid input, 3 missing dependency,
4 compile or render failure, 5 validation failure, 6 missing evidence in strict
mode, 7 timeout, 8 authentication, 9 cancelled, 10 clarification required.
`;

type Command = keyof typeof commands;
const names = Object.keys(commands) as Command[];
export const tasks: [Command, string, string][] = [
  ["doctor", "Check the installation", "检查运行环境"],
  ["drawing diff", "Compare drawing views with a STEP or STL model", "对比图纸视图与 STEP 或 STL 模型"],
  ["drawing generate", "Project a STEP solid with optional nominal dimensions and section", "将 STEP 实体投影为图纸草稿，可选标注名义尺寸和剖视图"],
  ["drawing inspect", "Identify a drawing format offline", "离线识别图纸格式"],
  ["drawing interpret", "Validate or generate drawing observations", "校验或生成读图结果"],
  ["drawing build", "Build from a drawing and optional source", "用图纸和可选源码建模"],
  ["drawing extrude", "Extrude a DXF or SVG outline", "拉伸 DXF 或 SVG 轮廓"],
  ["step inspect", "Measure a STEP solid offline", "离线测量 STEP 实体"],
  ["step compare", "Compare two STEP files read-only", "以只读方式比较两个 STEP 文件"],
  ["step verify", "Verify a candidate STEP against confirmed requirements", "按已确认的要求验证候选 STEP 文件"],
  ["step edit", "Edit a STEP solid in English", "用英文指令编辑 STEP 实体"],
  ["edit", "Change an OpenSCAD parameter", "修改 OpenSCAD 参数"],
  ["render", "Render OpenSCAD to STL and PNG", "从 OpenSCAD 生成 STL 和 PNG"],
  ["validate", "Check an STL against dimensions", "核对 STL 尺寸"],
  ["verify", "Check supplied assembly meshes", "检查已有装配网格"],
  ["create", "Start a managed job from text", "从文字请求创建任务"],
];

function find(name: string) {
  return names.find(key => key === name || commands[key][0] === name);
}

export function commandFor(words: string[]) {
  const name = find(words.join(" "));
  return name && commands[name][0];
}

function syntax(name: Command) {
  return ("agentscad " + name + " " + commands[name][1]).trim();
}

function list(keys: Command[]) {
  return keys.map(key => "  " + syntax(key)).join("\n");
}

const sections = new Map<string, Command[]>();
for (const name of names) {
  const group = OPERATIONS[commands[name][0]].group;
  if (!sections.has(group)) sections.set(group, []);
  sections.get(group)!.push(name);
}

export const USAGE = [
  "agentscad - headless CAD engine",
  "Usage:\n  agentscad <command> [arguments] [options]\n  agentscad <command> --help | agentscad --version",
  "Choose a task:\n" + tasks.map(([key, title]) => "  " + title.padEnd(44) + "agentscad " + key).join("\n"),
  "Try agentscad step edit --help for examples. STEP edits stay offline unless you pass --vision.",
  ...Array.from(sections, ([key, keys]) => key.toUpperCase() + "\n" + list(keys)),
  skillInstallHelp,
  globalOptions,
].join("\n\n");

const tips: Partial<Record<Command, string>> = {
  "step edit": "Use --plan for a typed, source-bound edit from step inspect. English remains available. Check reviewRequired and the measured result.",
  "step inspect": "Use .step or .stp. For an STL mesh use agentscad inspect. If Python is missing, set AGENTSCAD_CAD_PYTHON to the configured interpreter.",
  "step compare": "Pass the source STEP first and the candidate second. Use step verify to check the observed changes against confirmed requirements.",
  "step verify": "Supply confirmed requirements with --spec. Unsupported checks remain NOT_RUN.",
  "drawing build": "Use a trusted PNG, JPEG or WebP. Generated OpenSCAD runs locally. Check summary.json for dimensions and reviewRequired. With --source, use --constraints for dimensions in mm and expectedSolidCount for a known body count. Check errors[].details.stepPreflight before revising the source. Without source, --no-repair only skips repair.",
  "drawing interpret": "Check uncertain dimensions before building. Use --spec for host observations or --draft to request model-generated source.",
  "drawing extrude": "Check the outline and units before setting --height in mm.",
  "drawing generate": "Use --auto (default --standard din-iso, first-angle) for a canonical drawing-spec/2 (with spec.json emitted for reproducibility) or --spec with drawing-spec/1 or drawing-spec/2. Add --auto-orientation, --auto-views, --auto-section, or --sheet-orientation auto for geometry-aware layout. Supply mm STEP units and a new directory. DXF exports AC1015 mm editable entities including native DIMENSION entities (linear/aligned/diameter/radius, ezdxf audit 0); associativeDimensions: false, autocadValidated: false, and native DWG is out of scope. Standards compliance remains NOT_RUN, so --strict exits 6. Set AGENTSCAD_PROBE_DRAWING=1 for a native capabilities probe.",
  "watch sync": "On conflict, reread the source and recompute its SHA-256 before editing.",
  "help": "Use agentscad help step.edit --json for the input schema.",
  "create": "Use the returned ID in agentscad job run JOB_ID. --no-web disables web research, not model calls.",
  "edit": "Run agentscad parameters plate.scad first. Use step edit for a STEP solid.",
};

export function guide(words: string[]): string | undefined {
  if (!words.length) return USAGE;
  if (words[0] === "skills" && words[1] === "install") return skillInstallHelp;
  if (words[0] === "skills" && words.length === 1) return "Engine instructions: agentscad skills list | skills show <name>\nExternal project skill: " + skillInstallHelp;
  const [first, second] = words;
  const children = names.filter(key => key.startsWith(first + " "));
  const name = (second && find(first + " " + second)) || find(first);
  if (!name) {
    if (!children.length || second) return undefined;
    return children.map(key => syntax(key) + "\n  " + OPERATIONS[commands[key][0]].summary).join("\n\n") +
      "\n\nExample: agentscad " + children[0] + " --help\n";
  }
  const [id, , example, output, next] = commands[name];
  const op = OPERATIONS[id];
  const cost = id === "step.edit"
    ? "Offline by default. --vision allows sending projected views and dimensions to a provider."
    : id === "job.create" ? "Local database write. Use job run --source for local execution."
    : op.modelWhen ? "No model calls with " + (id === "drawing.interpret" ? "--spec" : "--source") +
      ". Otherwise a provider is required and token charges may apply." + (op.requiresDatabase ? " Requires the job database." : "")
    : (op.requiresLLM ? "Model provider required. Token charges may apply." : "Local, no model calls.") +
      (op.requiresDatabase ? " Requires the job database." : "");
  const recovery = op.requiresLLM ? "Check provider credentials and model availability."
    : op.requiresDatabase ? "Check the job ID with agentscad job list and verify the database."
    : "Check paths under --workspace and run agentscad doctor.";
  return [
    "WHEN TO USE\n  " + (name === "help" ? "Find a command example or inspect an operation schema." : op.summary),
    "USAGE\n  " + syntax(name),
    "EXAMPLE\n  agentscad " + name + (example ? " " + example : ""),
    "OUTPUT\n  " + output,
    "COST & ACCESS\n  " + cost,
    ...(id === "step.edit" || id === "job.create" ? [] : op.limitations ?? []).slice(0, 2).map(text => "  " + text),
    "TIPS\n  " + (tips[name] ?? recovery),
    ...(/JOB_ID|CASE_ID|BASE_SHA256/.test(example) ? ["  Replace uppercase placeholders with your own IDs or source hash."] : []),
    "NEXT\n  agentscad " + next + (id === "step.edit" ? " modified/model.step" : id === "drawing.build" ? " plate-build/model.step" : " --help"),
    ...(children.length && first === name ? ["RELATED\n" + list(children)] : []),
    "Use --json for structured output. See agentscad --help for global options.\n",
  ].join("\n\n");
}
