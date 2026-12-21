import {test, expect} from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {runCadWorkspace} from "./cad-workspace-runtime";

test("warm dispatch reuses a process, kills on abort, and falls back only before dispatch", async () => {
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),"cad-warm-test-"));
  const old=process.env.AGENTSCAD_STEP_WARM;
  const oldBad=process.env.WARM_FIXTURE_BAD_START;
  process.env.AGENTSCAD_STEP_WARM="1";
  const python=path.join(temp,"fake-python");
  await fs.writeFile(python,`#!/usr/bin/env python3
import sys,os,json,time
from pathlib import Path
if sys.argv[1].endswith("warm_workspace.py"):
    if os.getenv("WARM_FIXTURE_BAD_START"): sys.exit(1)
    print(json.dumps({"ready":True,"version":1}),flush=True)
    for line in sys.stdin:
        job=json.loads(line); root=Path(job["root"])
        (root/"warm").write_text(str(os.getpid()))
        if root.name.startswith("cancel"): time.sleep(20)
        print(json.dumps({"id":job["id"],"ok":True}),flush=True)
else:
    (Path(sys.argv[2])/"cold").write_text("cold")
`,{mode:0o700});
  const mk=async(name:string)=>{
    const root=path.join(temp,name); await fs.mkdir(root);
    return {python,project:temp,workerDirectory:temp,root,callLog:path.join(root,"calls"),offlineStep:true};
  };
  try {
    const a=await mk("first"),b=await mk("second");
    await runCadWorkspace(a); await runCadWorkspace(b);
    expect(await fs.readFile(path.join(a.root,"warm"),"utf8")).toBe(await fs.readFile(path.join(b.root,"warm"),"utf8"));
    const other=await mk("different-owner");
    await runCadWorkspace({...other,isolationKey:"other"});
    expect(await fs.readFile(path.join(other.root,"cold"),"utf8")).toBe("cold");
    const cancel=await mk("cancel-after-dispatch"), controller=new AbortController();
    const pending=runCadWorkspace({...cancel,signal:controller.signal});
    for (let i=0;i<100 && !await fs.stat(path.join(cancel.root,"warm")).then(()=>true,()=>false);i++) await Bun.sleep(10);
    expect(await fs.stat(path.join(cancel.root,"warm")).then(()=>true,()=>false)).toBe(true);
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(await fs.stat(path.join(cancel.root,"cold")).then(()=>true,()=>false)).toBe(false);
    process.env.WARM_FIXTURE_BAD_START="1";
    const fallback=await mk("fallback");
    await runCadWorkspace(fallback);
    expect(await fs.readFile(path.join(fallback.root,"cold"),"utf8")).toBe("cold");
    expect(await fs.stat(path.join(fallback.root,"warm")).then(()=>true,()=>false)).toBe(false);
  } finally {
    if(old===undefined) delete process.env.AGENTSCAD_STEP_WARM;else process.env.AGENTSCAD_STEP_WARM=old;
    if(oldBad===undefined) delete process.env.WARM_FIXTURE_BAD_START;else process.env.WARM_FIXTURE_BAD_START=oldBad;
    await fs.rm(temp,{recursive:true,force:true});
  }
}, 15000);
