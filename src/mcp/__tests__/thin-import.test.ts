import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAgentScadMcpServer, profileOperations, stdioOperations } from "../tools";

test("opt-in discovery describes the original strict variants without an edit privilege", async () => {
  expect(() => profileOperations("cad-import-thin")).toThrow();
  expect(stdioOperations("cad-import-thin")).toEqual(stdioOperations("cad-import"));
  const catalog=async (profile:string, ops?:readonly ("version"|"step.inspect"|"step.edit")[]) => {
    const calls: string[]=[];
    const server=await createAgentScadMcpServer({profile, operations:ops, workspace:process.cwd(),
      run: async(op) => { calls.push(op); throw new Error("reached dispatch"); }});
    const client=new Client({name:"furniture-test",version:"1"});
    const [a,b]=InMemoryTransport.createLinkedPair(); await server.connect(a); await client.connect(b);
    const list=(await client.listTools()).tools;
    return {client, list, calls};
  };
  const full=await catalog("cad-import"), thin=await catalog("cad-import-thin");
  const denied=await catalog("cad-import-thin",["version"]);
  try{
    expect(denied.list.map(t=>t.name)).not.toContain("agentscad_step_plan_schema");
    expect(thin.list.map(t=>t.name).filter(n=>n!=="agentscad_step_plan_schema")).toEqual(full.list.map(t=>t.name));
    for (const t of full.list.filter(t=>!["cad_step_inspect","cad_step_edit"].includes(t.name))) {
      expect(thin.list.find(v=>v.name===t.name)).toEqual(t);
    }
    const original:any=full.list.find(v=>v.name==="cad_step_edit")!.inputSchema.properties!.plan;
    const compact:any=thin.list.find(v=>v.name==="cad_step_edit")!.inputSchema.properties!.plan;
    const variants=original.properties.operation.oneOf ?? original.properties.operation.anyOf;
    const kinds=variants.map((v:any)=>v.properties.kind.const);
    expect(compact.properties.operation.properties.kind.enum).toEqual(kinds);
    const read=async (kind:string)=>thin.client.callTool({name:"agentscad_step_plan_schema",arguments:{kind}});
    for(const kind of kinds){
      const res=await read(kind);
      const schema=JSON.parse((res.content as {text:string}[])[0].text);
      expect(schema.properties.operation).toEqual(variants.find((s:any)=>s.properties.kind.const===kind));
      expect(schema.required).toEqual(original.required);
      expect(schema.properties.sourceSha256).toEqual(original.properties.sourceSha256);
    }
    expect((await read("unknown")).isError).toBe(true);
    for(const plan of [
      {version:1,sourceSha256:"ab",operation:{kind:"trimToAxialBounds"}},
      {version:1,sourceSha256:"1".repeat(64),operation:{kind:"unknown"}},
      {version:1,sourceSha256:"1".repeat(64),operation:{kind:"trimToAxialBounds",axis:"Z",expectedMinMm:0,expectedMaxMm:11,targetMinMm:0,targetMaxMm:9,surprise:1}},
    ]) for(const name of ["cad_step_inspect","cad_step_edit"]) {
      expect((await thin.client.callTool({name,arguments:{path:"drawer.step",plan}})).isError).toBe(true);
    }
    expect((await thin.client.callTool({name:"cad_step_edit",arguments:{path:"drawer.step",instruction:"a",planPath:"also.json"}})).isError).toBe(true);
    expect(thin.calls).toEqual([]); // malformed/ambiguous inputs never reached even the injected runner
  }finally{ await Promise.all([thin.client.close(),full.client.close(),denied.client.close()]); }
});
