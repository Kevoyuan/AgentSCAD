for (const [label, bytes, valid] of [
  ["leading", new Uint8Array([0xff]), false],
  ["truncated", new Uint8Array([0xe2, 0x82]), false],
  ["surrogate", new Uint8Array([0xed, 0xa0, 0x80]), false],
  ["unicode", strToU8("// 齿轮 ⚙️"), true],
] as const) {
  test("probe-" + label, async () => {
    const original = await bundle();
    const zip = edit(original.zip, files => {
      files["model.scad"] = bytes;
      mutateManifest(files, manifest => {
        manifest.sourceSha256 = createHash("sha256").update(bytes).digest("hex");
      });
    });
    if (valid) expect(verifyAssemblyBundle(zip).sourceVerified).toBe(true);
    else expect(() => verifyAssemblyBundle(zip)).toThrow();
  });
}

test("probe-legacy", async () => {
  const zip = edit((await bundle()).zip, files => {
    delete files["model.scad"];
    mutateManifest(files, manifest => { manifest.bundleSchemaVersion = 1; });
  });
  expect(verifyAssemblyBundle(zip).sourceVerified).toBe(false);
});

test("probe-digest", async () => {
  const zip = edit((await bundle()).zip, files => { files["model.scad"] = strToU8("// different"); });
  expectFailure(zip, "HASH_MISMATCH");
});
