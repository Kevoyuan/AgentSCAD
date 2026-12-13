import { runRequestResearch } from "@/lib/research/request-research";
import { runModelCadIntake } from "@/lib/intake/model-intake";
import { runScadGenerationSkill } from "@/lib/harness/skill-runner";
import { renderScadArtifacts, validateGeneratedScadSource } from "@/lib/tools/scad-renderer";
import { validateRenderedArtifacts } from "@/lib/tools/validation-tool";
import { runVisualProbe } from "@/lib/repair/visual-repair-controller";
import { runRepair } from "@/lib/repair/repair-controller";

export const cadTools = {
  research: runRequestResearch,
  intake: runModelCadIntake,
  generate: runScadGenerationSkill,
  compile: validateGeneratedScadSource,
  render: renderScadArtifacts,
  validate: validateRenderedArtifacts,
  visual: runVisualProbe,
  repair: runRepair,
};
