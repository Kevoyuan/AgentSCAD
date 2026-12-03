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
  test("a visual proposal deleting the assembly is measured after bounded view escalation",async()=>{
    const {runVisualRepair}=await import("../visual-repair-controller");
    const reviewPacket={
      png:Buffer.from("contact-sheet"),
      views:[
        {id:"isometric" as const,png:Buffer.from("isometric")},
        {id:"front" as const,png:Buffer.from("front")},
        {id:"right" as const,png:Buffer.from("right")},
        {id:"top" as const,png:Buffer.from("top")},
      ],
      evidence:{
        schemaVersion:1 as const,
        packetVersion:"visual-review-contact-sheet/v1" as const,
        rendererVersion:"stl-review-views/v1",
        inputMode:"tiled" as const,
        sourceSha256:"a".repeat(64),
        stlSha256:"b".repeat(64),
        viewSha256:{isometric:"c".repeat(64),front:"d".repeat(64),right:"e".repeat(64),top:"f".repeat(64)},
        sheetSha256:"1".repeat(64),
        sheetWidth:768,
        sheetHeight:768,
        quadrants:["isometric","front","right","top"] as const,
        triangleCount:12,
        evidenceSha256:"2".repeat(64),
      },
    };
    const input={originalRequest:"两件式铰链，可组装可拆，能转±45°",confirmedRequirementsContext:"Confirmed retention: 10 N",partFamily:null,scadSource:source,reviewPacket};
    responses=[
      JSON.stringify({confidence:0.8,visual_issues:[{
        requirement:"leaf",observed:"missing leaf",severity:"high",repair_hint:"restore leaf",
      }]}),
      JSON.stringify({confidence:0.9,visual_issues:[{
        requirement:"leaf",observed:"missing leaf",severity:"high",repair_hint:"restore leaf",
        view:"front",location:"left side",confidence:0.9,ambiguous_location:false,
      }]}),
      "```scad\nmodule generated_part(){cube(2);}\ngenerated_part();\n```",
      JSON.stringify({confidence:0.9,visual_issues:[]}),
    ];
    await expect(runVisualRepair(input)).rejects.toThrow("Assembly repair rejected");
    expect(requests.length).toBe(3);
    expect(JSON.stringify(requests[0])).toContain("labelled 2x2 contact sheet");
    expect(JSON.stringify(requests[1]).match(/"type":"image_url"/g)).toHaveLength(4);
    expect(JSON.stringify(requests[2])).toContain("Confirmed retention: 10 N");
    expect(JSON.stringify(requests[2])).toContain("Contact sheet SHA-256");
    expect(input.scadSource).toBe(source);
    const result=await runVisualRepair(input);
    expect(result.repairedScad).toBe(source);
    expect(result.visualReport.review_packet?.sheetSha256).toBe("1".repeat(64));
    expect(result.visualReport.review_transport).toBe("contact_sheet");
    expect(requests.length).toBe(4);

    responses=[
      JSON.stringify({confidence:0.9,visual_issues:[{
        requirement:"leaf",observed:"appears misplaced",severity:"warning",
      }]}),
      JSON.stringify({confidence:0.9,visual_issues:[{
        requirement:"leaf",observed:"side remains ambiguous",severity:"warning",
        ambiguous_location:true,
      }]}),
    ];
    const unresolved=await runVisualRepair(input);
    expect(unresolved.repairedScad).toBe(source);
    expect(unresolved.repairSummary).toContain("did not localize");
    expect(unresolved.visualReport.review_transport).toBe("independent_views");
    expect(unresolved.visualReport.repair_eligible).toBe(false);
    expect(requests.length).toBe(6);
  });
}
