import { expect, test } from "bun:test";
import config from "../../../vercel.json";

test("git pushes cannot trigger automatic Vercel deployments on any branch", () => {
  expect(config.git.deploymentEnabled).toBe(false);
});
