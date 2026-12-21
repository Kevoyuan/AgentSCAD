import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const cli = path.resolve(import.meta.dir, "../agentscad.ts");
const bundle = path.resolve(import.meta.dir, "../../../agent-skills/agentscad");
let root: string;
beforeAll(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentscad-skill-test-"))); });
afterAll(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); });
function work() { return fs.mkdtempSync(path.join(root, "wd-")); }
function run(wd: string, host: string, ...args: string[]) {
  const cmd = spawnSync(process.execPath, [cli, "skills", "install", host, "--workspace", wd, "--json", ...args], {encoding:"utf8", env:{...process.env,HOME:root}});
  return { code: cmd.status, r: JSON.parse(cmd.stdout) };
}
test.each([["codex",".agents"],["claude",".claude"]])("%s: preview, install, identical retry; all references, no global config", (host, dir) => {
  const w = work(), target = path.join(w, dir, "skills/agentscad");
  expect(run(w,host,"--dry-run").r.result.state).toBe("would-install");
  expect(fs.readdirSync(w)).toEqual([]);
  expect(run(w,host).r.result.state).toBe("installed");
  function inspect(sub: string) {
    for (const e of fs.readdirSync(path.join(bundle,sub), {withFileTypes:true})) {
      const file = path.join(sub,e.name);
      if(e.isDirectory()) inspect(file);
      else expect(fs.readFileSync(path.join(target,file))).toEqual(fs.readFileSync(path.join(bundle,file)));
    }
  }
  inspect("");
  expect(run(w,host).r.result.state).toBe("unchanged");
  expect(fs.readdirSync(w)).toEqual([dir]); expect(fs.existsSync(path.join(root,dir))).toBe(false);
  fs.appendFileSync(path.join(target,"SKILL.md"),"personal");
  expect(run(w,host).r.errors[0].code).toBe("CONFLICT");
  expect(fs.readFileSync(path.join(target,"SKILL.md"),"utf8")).toEndWith("personal");
});
test("rejects links, including linked parents and a dangling target, without writing through them", () => {
  const outside=work();
  for(const name of ["",".agents",".agents/skills",".agents/skills/agentscad"]) {
    const w=work(), location=name ? path.join(w,name) : path.join(w,"project");
    fs.mkdirSync(path.dirname(location),{recursive:true});fs.symlinkSync(outside,location,"dir");
    expect(run(name?w:location,"codex").code).not.toBe(0);
  }
  expect(fs.readdirSync(outside)).toEqual([]);
  const w=work(),d=path.join(w,".claude/skills");fs.mkdirSync(d,{recursive:true});
  fs.symlinkSync(path.join(outside,"missing"),path.join(d,"agentscad"),"dir");
  expect(run(w,"claude").code).not.toBe(0);
});
test("fails before writing on bad host, unsafe workspace, extra flags, incomplete or foreign target",() => {
  const w=work();
  for(const h of ["global","../codex"]) expect(run(w,h).code).not.toBe(0);
  expect(run(root,"codex").code).not.toBe(0);
  expect(run(path.join(w,"nonexistent"),"codex").code).not.toBe(0);
  expect(run(w,"codex","--workspace",work()).code).not.toBe(0);
  expect(run(w,"codex","--overwrite").code).not.toBe(0);
  expect(fs.readdirSync(w)).toEqual([]);
  const dest=path.join(w,".agents/skills/agentscad");fs.mkdirSync(dest,{recursive:true});
  fs.writeFileSync(path.join(dest,"notes.txt"),"custom");
  expect(run(w,"codex").code).not.toBe(0);expect(fs.readdirSync(dest)).toEqual(["notes.txt"]);
});
