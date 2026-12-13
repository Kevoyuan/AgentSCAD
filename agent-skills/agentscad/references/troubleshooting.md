# Troubleshooting

## Error codes

| Code | Meaning | What to do |
|---|---|---|
| `INVALID_ARGUMENTS` | Unknown operation or CLI usage error | Run `--help` or `tools list`. |
| `INVALID_INPUT` | Input failed the operation schema, or the file is not what the operation expects | Read `details.issues`; `drawing.extrude` needs DXF or SVG. |
| `PATH_OUTSIDE_WORKSPACE` | The path leaves the workspace | Use a path inside it, or widen `--workspace`. |
| `PARAMETER_INVALID` | The value cannot be written, or `strict` found no such parameter | Drop `strict` to append it, or declare it in the source. |
| `MISSING_DEPENDENCY` | OpenSCAD could not be started | Install OpenSCAD or set `OPENSCAD_BIN`. |
| `COMPILE_FAILED` | OpenSCAD rejected the source | Read `details.diagnostics`; fix the source. |
| `RENDER_FAILED` | Rendering failed for a non-source reason | Read the message; check geometry size and includes. |
| `RENDER_TIMEOUT` / `TIMEOUT` | The budget was exceeded | Simplify the geometry or raise `--timeout`. |
| `PREVIEW_FAILED` | The projection could not run | Over 100k triangles; render a preview from the source instead. |
| `EXPORT_FAILED` | A format failed, or the STEP read-back disagreed with the mesh | Read `details`; the other formats still exist. |
| `CONFLICT` | The target exists and overwrite was not authorised | Pass `overwrite: true` or choose another path. |
| `CAPABILITY_UNAVAILABLE` | The operation is implemented but a declared requirement is not satisfied now | Read `unavailableReason`. For knowledge, the corpus was not found. |
| `NOT_IMPLEMENTED` | The operation has no handler yet | Check `capabilities`; do not plan around it. |
| `CANCELLED` | The caller aborted | Nothing was delivered. |

## Common situations

**OpenSCAD exits 0 but the model is missing parts.** An unresolved `include` or library
makes OpenSCAD warn, drop the modules and render what is left. The compile evidence row
`C001` turns this into a `FAIL`; `warnings` lists the OpenSCAD lines.

**`validate` reports `R001`-`R003` as `NOT_RUN`.** The Python mesh validator is not
installed. Direct operations never install dependencies. The TypeScript checks still run.

**`B002` is `SKIP`.** Rotation-independent extents come from the Python validator. The
check is not failed and not passed; it was not measured.

**Preview fails on a dense mesh.** The projection is capped at 100k triangles. Use
`render` (which previews from the source) or `export --format png`.

**An ASCII STL was supplied.** `inspect`, `validate` and `preview` read both layouts;
`preview` re-encodes ASCII input to binary for the projection.

**STEP import fails in a downstream CAD tool.** The file is a faceted B-rep from a
tessellated mesh. Closed shells are written as `FACETED_BREP`; open or non-manifold
shells are written as a surface model and are not claimed to be a solid.

**A relative `include <...>` does not resolve for inline source.** Inline source is
written next to its artifacts, so relative includes resolve against the output
directory. Pass `sourcePath` (or a file argument) to compile the file in place.

**The operation is slow.** `compile` and `render` are separate OpenSCAD runs. Skip
`compile` when you are going to render anyway.

**`skills` or `cases` exits 2.** `cases apply` and `cases to-skill` are not exposed and
fail as an unknown subcommand. Only `skills list`, `skills show`, `cases search` and
`cases show` exist.

**Knowledge operations are unavailable.** The corpus is read from the engine
installation root, not the workspace. A missing corpus is `CAPABILITY_UNAVAILABLE`
(stage `knowledge`, exit code 3); point `AGENTSCAD_KNOWLEDGE_ROOT` at the corpus or check
the `knowledge-corpus` row of `doctor`.

**`verify-bundle` returns `INVALID_INPUT`.** Read `details.bundleCode`; for example
`INVALID_ZIP` means the archive is truncated or corrupt (exit code 2). The command checks
internal consistency only and does not authenticate who produced the archive.

**An assembly check reports `NOT_RUN`.** That row was not measured and is never promoted.
Sampled poses and sampled stations are samples, not continuous or physical evidence.
Without a confirmed requirement contract the requirements layer stays `NOT_RUN`; a
`PASS` row is a measurement against the declared specification, not user approval.

## Limits

- No managed jobs, versions, outcome or evidence records, and no watch mode.
- No remote MCP and no HTTP routes; the MCP server is stdio-only and unauthenticated.
- No published npm package, so `npx agentscad` does not run.
- No raster drawing interpretation; `drawing inspect` reads DXF or SVG outlines.
