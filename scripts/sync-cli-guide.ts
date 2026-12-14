import { readFileSync, writeFileSync } from "node:fs";
import { commands, tasks } from "../src/cli/guide";

for (const file of ["README.md", "docs/zh-CN/README.md", "docs/integrations/CLI.md", "agent-skills/agentscad/SKILL.md"]) {
  const zh = file.includes("zh-CN");
  const table = [
    "<!-- task-guide -->",
    zh ? "| 任务 | 查看示例和用法 |" : "| Task | Examples and usage |",
    "|---|---|",
    ...tasks.map(([key, title, translation]) => {
      if (!commands[key]) throw new Error("Missing command " + key);
      return "| " + (zh ? translation : title) + " | `agentscad " + key + " --help` |";
    }),
    "<!-- /task-guide -->",
  ].join("\n");
  const source = readFileSync(file, "utf8");
  const marker = /<!-- task-guide -->[\s\S]*?<!-- \/task-guide -->/;
  if (!marker.test(source)) throw new Error("Missing task guide in " + file);
  const updated = source.replace(marker, table);
  if (updated === source) continue;
  if (process.argv.includes("--check")) throw new Error("Run bun scripts/sync-cli-guide.ts to update " + file);
  writeFileSync(file, updated);
}
