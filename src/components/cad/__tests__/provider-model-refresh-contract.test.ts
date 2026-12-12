import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const readSource = (relativePath: string) =>
  fs.readFileSync(path.join(process.cwd(), relativePath), "utf8");

describe("provider model refresh contract", () => {
  test("shares one engine list across the workspace and composer and reloads after provider changes", () => {
    const composer = readSource(
      "src/components/cad/workspace/JobComposer.tsx",
    );
    const workspace = readSource(
      "src/components/cad/workspace/MainWorkspace.tsx",
    );
    const settings = readSource(
      "src/components/cad/provider-settings-panel.tsx",
    );

    expect(composer).not.toContain("<Textarea");
    expect(workspace).toContain("models={generationModels}");
    expect(workspace).toContain("[providerRevision, modelRefreshRevision, autoRefresh, state.setNewJobModelId]");
    expect(workspace).toContain("providerRevision={providerRevision}");
    /*
     * 2026-10-27: settings has one surface now (the sheet); the duplicate Dialog
     * that used to hold the other copy of this callback is gone, so the assertion
     * follows the surviving call site. The contract is unchanged - saving a
     * provider bumps the revision, and the composer re-reads the engine list.
     */
    expect(workspace).toContain(
      "onProvidersChanged={() => setProviderRevision(r => r + 1)}",
    );
    expect(settings.match(/onProvidersChanged\?\.\(\)/g)).toHaveLength(4);
  });
});
