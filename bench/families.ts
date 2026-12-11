export const FAMILIES = [
  { family: "assembly", script: "bench/assembly/run.ts", report: "bench/assembly/report.json" },
  { family: "gear", script: "bench/gear/run.ts", report: "bench/gear/report.json" },
  { family: "slider", script: "bench/slider/run.ts", report: "bench/slider/report.json" },
  { family: "l4", script: "bench/l4/run.ts", report: "bench/l4/report.json" },
  { family: "twin", script: "bench/twin/run.ts", report: "bench/twin/report.json" },
  { family: "vtwin", script: "bench/vtwin/run.ts", report: "bench/vtwin/report.json" },
  { family: "declaration", script: "bench/declaration/run.ts", report: "bench/declaration/report.json" },
  { family: "v8", script: "bench/v8/run.ts", report: "bench/v8/report.json" },
  { family: "planetary", script: "bench/planetary/run.ts", report: "bench/planetary/report.json" },
  { family: "planetary3", script: "bench/planetary3/run.ts", report: "bench/planetary3/report.json" },
  { family: "product", script: "bench/product/run.ts", report: "bench/product/report.json" },
  { family: "thread", script: "bench/thread/run.ts", report: "bench/thread/report.json" },
  { family: "cam", script: "bench/cam/run.ts", report: "bench/cam/report.json" },
] as const;


type Family = (typeof FAMILIES)[number]["family"];

export const BENCHMARK_TIERS = {
  core: ["assembly", "slider", "v8", "product"],
  extended: ["gear", "l4", "planetary", "thread", "cam"],
} as const satisfies Record<string, readonly Family[]>;
