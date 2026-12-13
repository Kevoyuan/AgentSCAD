# Watch mode and live workspace integration

Status: implemented for the CLI and SDK, with a read-only local bridge for the browser.
Last updated: 2026-12-13

## What it does

```bash
bun run agentscad watch model.scad --open
```

The watch session watches one `.scad` file inside the workspace, rebuilds when its
content changes, republishes the geometry and serves a local read-only bridge the
AgentSCAD browser workspace can subscribe to.

## Behaviour that is implemented

- **Change detection**: directory watchers plus a stat poll, so an atomic
  replacement (write a temporary file, rename over the target) is detected even
  when the watcher drops the event.
- **Debounce**: filesystem events are coalesced for `--debounce` milliseconds
  (default 200 ms).
- **Includes**: `include <...>` and `use <...>` targets that resolve inside the
  workspace are watched too, transitively, to a depth of 8 and 64 files. A target
  outside the workspace or unresolved is reported and skipped, never watched.
- **No rebuild loops**: a rebuild starts only when the SHA-256 fingerprint of the
  watched set differs from the last planned fingerprint. Rewriting a file with
  identical content does not rebuild.
- **Supersede and stale results**: every build gets a monotonic generation.
  Starting a build aborts the one in flight, and a result whose generation is no
  longer current is discarded instead of published.
- **Last valid preview**: a failed build keeps `current.stl`, `current.png` and
  `lastValid` in place and reports the structured error and diagnostics.
- **Published state**: artifacts are published through a temporary file and a
  rename, so a reader sees a complete file or the previous one.
- **Clean shutdown**: `close()` stops the watchers and the poll, aborts the build
  in flight and closes the bridge. Ctrl-C in the CLI aborts the operation.

## Output layout

```
<workspace>/.agentscad/watch/<basename>/
  current.stl            published geometry (last valid)
  current.png            published preview (last valid)
  state.json             full state, written atomically
  generations/<n>/       artifacts of generation n (pruned to the last 5)
  history/<n>-<sha8>.scad  the source that produced generation n (pruned to 5)
  conflicts/             preserved incoming versions (see below)
```

## Bridge

The bridge binds to `127.0.0.1` only and is read-only.

| Path | Purpose |
|---|---|
| `GET /state` | the full watch state as JSON |
| `GET /events` | Server-Sent Events; one `event: <type>` per watch event, `data` is the event with the state |
| `GET /artifacts/current.stl` | the published mesh |
| `GET /artifacts/current.png` | the published preview |
| `GET /health` | liveness |

Cross-origin access is granted only to loopback origins (`localhost`,
`127.0.0.1`, `[::1]` on any port), which is what a locally running workspace
uses. Any other method than `GET`/`OPTIONS` is `405`.

## Browser workspace

The existing React workspace subscribes to the bridge. `agentscad watch
model.scad --open` opens `$AGENTSCAD_WORKSPACE_URL/?watch=<bridgeUrl>&source=<path>`,
and the viewport then does this:

- **Real viewport**: `WatchViewportPanel` mounts the same `ThreeDViewer` the job
  viewport uses, with the published `current.stl` / `current.png` of the current
  generation. No second viewer and no replacement application. The ViewCube keeps
  commanding the same camera, because the panel is handed the workspace's own
  `viewCommand` / `onViewChange`.
- **Camera preservation**: `preserveCamera` carries the direction the user is
  watching from and their zoom relative to the fitted framing across the scene
  rebuild that a new generation causes (`camera-preserve.ts`). A part that grows is
  re-framed so it still fits the safe rectangle, but it is not seen from a new angle.
- **Parameter refresh**: the parameter definitions of the published generation are
  listed in the viewport plate and refresh on every `build-success`.
- **Last valid preview**: a failed build keeps the last valid geometry on screen and
  prints the structured error with its diagnostics.
- **Refusal**: a `?watch=` URL that is not loopback (`127.0.0.1`, `localhost`,
  `[::1]`) or not `http(s)` is refused, and the viewport says why. Nothing outside
  the loopback interface is ever streamed into the page.
- **Reconnect**: the subscriber reads `/state` once, listens to every event name the
  bridge emits, and closes the stream on unmount or when the session reports
  `closed`. A dropped stream reconnects; a `Reconnect` control forces a new attempt.

The subscriber is `src/components/cad/workspace/watch/`:
`watch-bridge-client.ts` (pure bridge client), `camera-preserve.ts` (pure camera
maths), `useWatchBridge.ts` (EventSource subscription) and `WatchViewportPanel.tsx`.

## Bidirectional editing and conflict handling

The file on disk is the source of truth. An edit from the browser side or from
another agent is applied through `watch.sync` with the hash it was based on:

```bash
bun run agentscad watch sync model.scad --base <sha256> --set width=20
bun run agentscad watch sync model.scad --base <sha256> --from edited.scad --resolve keep-file
```

| Situation | Result |
|---|---|
| base hash equals the current file hash | the edit is written atomically; the watcher rebuilds |
| base hash differs, no resolution | `CONFLICT` (exit 1); the file is untouched and the incoming version is written to `conflicts/` |
| base hash differs, `resolve: keep-file` | the file is kept; the incoming version is preserved in `conflicts/` |
| base hash differs, `resolve: apply-incoming` | the file is replaced; the replaced version is preserved in `conflicts/` |

Nothing is overwritten silently, and both versions always survive.

## Limitations

- A local Chrome smoke test with native OpenSCAD confirmed the viewport fetched generations 1 and 2 and updated the displayed width from 12 to 22 after a file edit. Camera preservation has unit coverage only.
- Watch copy in the viewport plates is English only; it does not go through a
  translated catalogue entry.
- Parameter refresh is read-only: the plate lists the definitions of the published
  generation. Editing a parameter from the browser still goes through `watch.sync`
  on the CLI or SDK side, not through the viewport.
- The `jobId` is recorded on every event for workspace synchronisation, but
  watch mode does not write to the job database or create versions there.
- `--open` opens `$AGENTSCAD_WORKSPACE_URL` (default `http://localhost:3000`)
  with `?watch=<bridgeUrl>&source=<path>`. It does not start Next.js.
- Includes are resolved from the including file's directory and
  `<workspace>/openscad_lib`; an `OPENSCADPATH` entry is not watched.
- Watch mode is local only: it is not exposed through MCP or HTTP routes.
- The preview PNG is a mesh projection unless the source calls `color()`.
