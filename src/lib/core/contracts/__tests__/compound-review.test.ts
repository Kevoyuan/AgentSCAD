import {expect, test} from "bun:test";
import {parseOperationInput} from "../operations";

const binding={sourceSha256:"a".repeat(64),requestSha256:"b".repeat(64)};
const unknown={...binding,unresolved:"Which dowel hole?"};
const review={request:"  Which hole?\n",reader:unknown,proposal:unknown};

test("optional read-only compound agreement preserves the exact original and forbids mixed modes",()=>{
  const input={path:"shelf.step",compoundReview:review};
  expect(parseOperationInput("step.inspect",input).compoundReview?.request).toBe(review.request);
  for(const other of [{instruction:"move"}, {planPath:"a.json"},{materialSelfCheck:true},{circularTransitions:true},
      {outputDirectory:"artifacts"},{vision:true},{model:"m"}]){
    expect(()=>parseOperationInput("step.inspect",{...input,...other})).toThrow();
  }
  expect(()=>parseOperationInput("step.inspect",{path:"a.step",timeoutMs:1000})).toThrow();
  expect(()=>parseOperationInput("step.edit",{...input,instruction:"move"})).toThrow();
});

test("both independent roles are bounded and the unchanged strict native plan schema is used",()=>{
  const check=(r:unknown)=>parseOperationInput("step.inspect",{path:"part.step",compoundReview:r});
  for(const bad of [{...review,request:"a".repeat(8193)},{...review,reader:{...unknown,requestSha256:"x"}},
    {...review,reader:{...unknown,clauses:[]}}, {...review,proposal:{...binding,plan:{version:2}}},
    {...review,reader:{...binding,clauses:[{kind:"generate",text:"x",roles:[],axis:"Z",direction:null}]}}]){
    expect(()=>check(bad)).toThrow();
  }
});
