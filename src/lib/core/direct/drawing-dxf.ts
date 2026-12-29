import type { Sheet } from "./drawing-sheet";
import { drawingVectors, pens } from "./drawing-vector";

const layers = ["0", "BORDER", "VISIBLE", "HIDDEN", "CENTER", "HATCH", "DIMS", "TEXT", "BRANDING"];
const linetypes: Record<string, number[]> = {
  CONTINUOUS: [], HIDDEN: [3,-1.5], CENTER: [6,-1,1,-1], CUT: [8,-1,1,-1],
};
const encode = (text: string) => text.replace(/[\\^\u0080-\uffff]/g,
  c => "\\U+" + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0"));

export function renderDrawingDxf(sheet: Sheet) {
  type Graphics = ReturnType<typeof drawingVectors>;
  const native = (sheet.dimensions ?? []).filter(d => d.kind !== "angle");
  const blocks = new Map<string, Graphics>();
  for (const d of native) blocks.set(d.id, { paths: [], texts: [] });
  const model = drawingVectors(sheet, blocks);
  const { numerator, denominator } = sheet.scale;
  const style = `AGENTSCAD_${numerator}_${denominator}`;
  const tags: (string | number)[] = [];
  function write(...pairs: (string | number)[]) {
    tags.push(...pairs);
  }
  let handle = 256;
  const next = () => (++handle).toString(16).toUpperCase();
  write(0,"SECTION",2,"HEADER",9,"$ACADVER",1,"AC1015",9,"$INSUNITS",70,4,9,"$MEASUREMENT",70,1,
    9,"$DWGCODEPAGE",3,"ANSI_1252",9,"$HANDSEED",5,"FFFFFF",0,"ENDSEC",0,"SECTION",2,"TABLES");
  function table(name: string, count: number) {
    const id = next();
    write(0,"TABLE",2,name,5,id,330,"0",100,"AcDbSymbolTable",70,count);
    return id;
  }
  const lines = table("LTYPE",Object.keys(linetypes).length);
  for (const [name, pattern] of Object.entries(linetypes)) {
    write(0,"LTYPE",5,next(),330,lines,100,"AcDbSymbolTableRecord",100,"AcDbLinetypeTableRecord",
      2,name,70,0,3,name,72,65,73,pattern.length,40,pattern.reduce((n,x) => n+Math.abs(x),0));
    for (const n of pattern) write(49,n,74,0);
  }
  write(0,"ENDTAB");
  const layerTable = table("LAYER",layers.length);
  for (const name of layers) {
    write(0,"LAYER",5,next(),330,layerTable,100,"AcDbSymbolTableRecord",100,"AcDbLayerTableRecord",
      2,name,70,0,62,7,6,name in linetypes ? name : "CONTINUOUS");
  }
  write(0,"ENDTAB");
  const apps = table("APPID",1);
  write(0,"APPID",5,next(),330,apps,100,"AcDbSymbolTableRecord",100,"AcDbRegAppTableRecord",
    2,"ACAD",70,0,0,"ENDTAB");
  const styles = table("STYLE",1), standard = next();
  write(0,"STYLE",5,standard,330,styles,100,"AcDbSymbolTableRecord",100,"AcDbTextStyleTableRecord",
    2,"Standard",70,0,40,0,41,1,50,0,71,0,42,3.2,3,"txt",4,"",0,"ENDTAB");
  const dimstyles = table("DIMSTYLE",1);
  write(100,"AcDbDimStyleTable",71,1,0,"DIMSTYLE",105,next(),330,dimstyles,
    100,"AcDbSymbolTableRecord",100,"AcDbDimStyleTableRecord",2,style,70,0,
    40,1,41,2.7,42,1,44,2,140,3.2,147,0.6,144,denominator/numerator,
    271,3,277,2,78,8,77,1,73,0,74,0,340,standard,0,"ENDTAB");
  const records = table("BLOCK_RECORD",2+native.length);
  const spaces = ["*Model_Space", "*Paper_Space", ...native.map((_,i) => "*D"+(i+1))];
  const owners = spaces.map(name => {
    const id = next();
    write(0,"BLOCK_RECORD",5,id,330,records,100,"AcDbSymbolTableRecord",100,"AcDbBlockTableRecord",2,name);
    return id;
  });
  write(0,"ENDTAB",0,"ENDSEC",0,"SECTION",2,"BLOCKS");
  spaces.forEach((name,i) => {
    write(0,"BLOCK",5,next(),330,owners[i],100,"AcDbEntity",8,"0",100,"AcDbBlockBegin",
      2,name,70,i >= 2 ? 1 : 0,10,0,20,0,30,0,3,name,1,"");
    if (i >= 2) graphics(blocks.get(native[i-2].id)!, owners[i]);
    write(0,"ENDBLK",5,next(),330,owners[i],100,"AcDbEntity",8,"0",
      100,"AcDbBlockEnd");
  });
  write(0,"ENDSEC",0,"SECTION",2,"ENTITIES");
  function entity(type: string, layer: string, owner: string) {
    write(0,type,5,next(),330,owner,100,"AcDbEntity",8,layer);
  }
  function graphics({ paths, texts }: Graphics, owner: string) {
    for (const p of paths) {
      const layer = p.style === "grid" ? "BORDER" : ["thin", "heavy", "cut"].includes(p.style) ? "DIMS" : p.style.toUpperCase();
      const type = p.kind === "polyline" ? p.points.length === 2 ? "LINE" : "LWPOLYLINE" : p.kind.toUpperCase();
      entity(type, layer, owner);
      // R2000 allows 0.60 and 0.70 mm, but no 0.65 mm lineweight.
      write(370, p.style === "heavy" ? 70 : Math.round(pens[p.style][0]*100));
      if (p.style === "cut") write(6,"CUT");
      if (p.kind === "polyline") {
        const [a,b] = p.points;
        if (type === "LINE") {
          write(100,"AcDbLine",10,a[0],20,a[1],30,0,11,b[0],21,b[1],31,0);
        } else {
          write(100,"AcDbPolyline",90,p.points.length,70,p.fill ? 1 : 0);
          for (const [x,y] of p.points) write(10,x,20,y);
        }
      } else {
        write(100,"AcDbCircle",10,p.x,20,p.y,30,0,40,p.r);
        if (p.kind === "arc") {
          // ARC is always counterclockwise about the positive Z axis.
          const deg = (angle: number) => ((angle*180/Math.PI)%360+360)%360;
          write(100,"AcDbArc",50,deg(Math.min(p.start,p.end)),51,deg(Math.max(p.start,p.end)));
        }
      }
    }
    for (const t of texts) {
      entity("TEXT", t.branding ? "BRANDING" : "TEXT", owner);
      write(100,"AcDbText",10,t.x,20,t.y,30,0,40,t.size*0.72,1,encode(t.text),50,t.vertical ? 90 : 0,
        72,t.centered ? 1 : 0,11,t.x,21,t.y,31,0,100,"AcDbText",73,t.centered ? 2 : 0);
    }
  }
  graphics(model, owners[0]);
  native.forEach((d,i) => {
    const view = [...sheet.views, sheet.section].find(v => v?.name === d.preferredView)!;
    const { originX, originY, scale } = view.sheetTransform;
    const project = (point: number[]) => [view.basis.xAxis, view.basis.yAxis].map((axis,j) =>
      (j ? originY : originX) + scale*axis.reduce((sum,n,k) => sum+n*point[k],0));
    const { paths, texts: [label] } = blocks.get(d.id)!;
    const line = paths[0];
    if (line?.kind !== "polyline" || !label) throw new Error("Missing dimension graphics: "+d.id);
    const [a,b] = d.anchor.pointsMm.map(project);
    const vertical = Math.abs(a[0]-b[0]) < 1e-8;
    const type = d.kind === "radius" ? 4 : ["bore","cylinder"].includes(d.kind) ? 3
      : vertical || Math.abs(a[1]-b[1]) < 1e-8 ? 0 : 1;
    const tip = line.points[0], center = project(d.anchor.centerMm);
    const def = type === 4 ? center : type === 3 ? center.map((v,k) => 2*v-tip[k]) : line.points[1];
    entity("DIMENSION","DIMS",owners[0]);
    write(100,"AcDbDimension",2,spaces[i+2],10,def[0],20,def[1],30,0,
      11,label.x,21,label.y,31,0,70,32+type,1,encode(d.label),3,style);
    if (type <= 1) {
      write(100,"AcDbAlignedDimension",13,a[0],23,a[1],33,0,14,b[0],24,b[1],34,0);
      if (!type) write(50,vertical ? 90 : 0,100,"AcDbRotatedDimension");
    } else {
      write(100,type === 3 ? "AcDbDiametricDimension" : "AcDbRadialDimension",
        15,tip[0],25,tip[1],35,0,40,0);
    }
  });
  write(0,"ENDSEC",0,"EOF");
  return Buffer.from(tags.join("\r\n") + "\r\n", "ascii");
}
