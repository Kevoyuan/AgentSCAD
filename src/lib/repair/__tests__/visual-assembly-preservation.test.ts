import {expect,mock,test} from "bun:test";
import {spawnSync} from "node:child_process";
import fs from "node:fs";
if(process.env.AGENTSCAD_VISUAL_ASSEMBLY_CHILD!=="1") {
  test("visual analysis and repair preserve assembly under isolated model responses",()=>{
    const result=spawnSync(process.execPath,["test",import.meta.path],{encoding:"utf8",timeout:60000,env:{...process.env,AGENTSCAD_VISUAL_ASSEMBLY_CHILD:"1"}});
    expect(result.status,result.stdout+result.stderr).toBe(0);
  },60000);
} else {
  const spec=JSON.parse(fs.readFileSync("scripts/eval/assembly-fixtures/axial-hinge-operations-v2.spec.json","utf8"));
  const source=`/* AGENTSCAD_ASSEMBLY_V1\n${JSON.stringify(spec)}\nEND_AGENTSCAD_ASSEMBLY */\nmodule generated_part(){cube(1);}\ngenerated_part();`;
  let responses:string[]=[];
  const requests:unknown[]=[];
  mock.module("@/lib/tools/model-router",()=>({createChatCompletionWithFallback:mock(async(input:unknown)=>{
    requests.push(input);
    const response=responses.shift();
    if(response===undefined)throw new Error("Unexpected model call");
    return response;
  })}));
  test("a visual proposal deleting the assembly is rejected after exactly two calls",async()=>{
    const {runVisualRepair}=await import("../visual-repair-controller");
    const reviewPacket={png:Buffer.from("contact-sheet"),evidence:{schemaVersion:1 as const,packetVersion:"visual-review-contact-sheet/v1" as const,rendererVersion:"stl-review-views/v1",inputMode:"tiled" as const,sourceSha256:"a".repeat(64),stlSha256:"b".repeat(64),viewSha256:{isometric:"c".repeat(64),front:"d".repeat(64),right:"e".repeat(64),top:"f".repeat(64)},sheetSha256:"1".repeat(64),sheetWidth:768,sheetHeight:768,quadrants:["isometric","front","right","top"] as const,triangleCount:12,evidenceSha256:"2".repeat(64)}};
    const input={originalRequest:"两件式铰链，可组装可拆，能转±45°",confirmedRequirementsContext:"Confirmed retention: 10 N",partFamily:null,scadSource:source,reviewPacket};
    responses=[JSON.stringify({confidence:0.8,visual_issues:[{requirement:"leaf",observed:"missing leaf",severity:"high",repair_hint:"restore leaf"}]}),"```scad\nmodule generated_part(){cube(2);}\ngenerated_part();\n```"];
    await expect(runVisualRepair(input)).rejects.toThrow("Assembly repair rejected");
    expect(requests.length).toBe(2);
    expect(JSON.stringify(requests[0])).toContain("labelled 2x2 contact sheet");
    expect(JSON.stringify(requests[1])).toContain("Confirmed retention: 10 N");
    expect(JSON.stringify(requests[1])).toContain("Contact sheet SHA-256");
    expect(input.scadSource).toBe(source);
    responses=[JSON.stringify({confidence:0.8,visual_issues:[]})];
    const result=await runVisualRepair(input);
    expect(result.repairedScad).toBe(source);
    expect(result.visualReport.review_packet?.sheetSha256).toBe("1".repeat(64));
    expect(requests.length).toBe(3);
  });
}
