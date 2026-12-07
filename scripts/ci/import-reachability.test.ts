import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyse, formatReport } from "./import-reachability";

const scriptPath = path.join(import.meta.dir, "import-reachability.ts");

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content, "utf8");
  }
}

async function fixture(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "reachability-"));
  await writeTree(root, {
    "package.json": JSON.stringify({ scripts: { fixture: "bun scripts/entry.ts" } }),
    "vercel.json": JSON.stringify({ buildCommand: "node scripts/helper.mjs && bun run build" }),
    "src/app/page.tsx": 'import { a } from "../lib/a";\nexport default function Page() { return a; }\n',
    "src/lib/a.ts": 'import { b } from "./b";\nexport const a = b;\n',
    "src/lib/b.ts": "export const b = 1;\n",
    "src/lib/orphan.ts": "export const orphan = 1;\n",
    "src/lib/d.ts": "export const d = 1;\n",
    "src/lib/a.test.ts": 'import { d } from "./d";\nimport { expect, test } from "bun:test";\ntest("x", () => expect(d).toBe(1));\n',
    "scripts/entry.ts": 'import { e } from "./e";\nconsole.log(e);\n',
    "scripts/e.ts": "export const e = 1;\n",
    "scripts/helper.mjs": "export const helper = 1;\n",
    "scripts/probe.ts": "console.log('probe');\n",
    "docs/probe.md": "Run `scripts/probe.ts` by hand.\n",
  });
  return root;
}

describe("analyse", () => {
  test("separates product, script, test-only and unwired modules", async () => {
    const root = await fixture();
    try {
      const result = analyse(root);
      const classes = new Map(result.modules.map((module) => [module.file, module.reachability]));

      expect(classes.get("src/app/page.tsx")).toBe("PROD");
      expect(classes.get("src/lib/a.ts")).toBe("PROD");
      expect(classes.get("src/lib/b.ts")).toBe("PROD");
      expect(classes.get("src/lib/a.test.ts")).toBe("TEST_FILE");
      expect(classes.get("src/lib/d.ts")).toBe("TEST_ONLY");
      expect(classes.get("scripts/entry.ts")).toBe("SCRIPT_ONLY");
      expect(classes.get("scripts/e.ts")).toBe("SCRIPT_ONLY");
      expect(classes.get("src/lib/orphan.ts")).toBe("UNWIRED");
      expect(classes.get("scripts/probe.ts")).toBe("UNWIRED");
      expect(classes.get("scripts/helper.mjs")).toBe("UNWIRED");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("splits unwired modules by the channel that still references them", async () => {
    const root = await fixture();
    try {
      const result = analyse(root);
      expect(result.totals.UNWIRED).toEqual({ files: 3, lines: 3 });
      expect(result.unwiredBreakdown.unreferenced).toEqual({ files: 1, lines: 1 });
      expect(result.unwiredBreakdown.configReferenced.map((module) => module.file)).toEqual([
        "scripts/helper.mjs",
      ]);
      expect(result.unwiredBreakdown.documentedOnly.map((module) => module.file)).toEqual([
        "scripts/probe.ts",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reports totals that add up to the module count", async () => {
    const root = await fixture();
    try {
      const result = analyse(root);
      const counted = Object.values(result.totals).reduce((sum, bucket) => sum + bucket.files, 0);
      expect(counted).toBe(result.modules.length);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("formats a report that names the do-not-delete case", async () => {
    const root = await fixture();
    try {
      const report = formatReport(analyse(root));
      expect(report).toContain("not dead, do not delete");
      expect(report).toContain("scripts/helper.mjs");
      expect(report).toContain("src/lib/orphan.ts");
      expect(report).not.toContain("src/lib/b.ts");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("import-reachability cli", () => {
  test("exits 1 with --fail-on-unwired and 0 without it", async () => {
    const root = await fixture();
    try {
      const run = async (extra: string[]) => {
        const proc = Bun.spawn([process.execPath, scriptPath, "--root", root, ...extra], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        const stdout = await new Response(proc.stdout).text();
        return { code: await proc.exited, stdout };
      };
      expect((await run([])).code).toBe(0);
      const failing = await run(["--fail-on-unwired"]);
      expect(failing.code).toBe(1);
      expect(failing.stdout).toContain("UNWIRED");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
});
