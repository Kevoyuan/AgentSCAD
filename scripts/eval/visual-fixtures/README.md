# Fixtures for the visual review comparison

Both fixtures use authored, fixed geometry. Render each variation before
review. Keep the original text, reference findings, STL and PNG digests,
provider and model, call budget, actual usage and elapsed time. For each
variation, compare isometric alone with the four fixed views from the same
STL. Keep the request, critic prompt, model and budget identical within the
pair. Ask for view, location and reason for any observed mismatch, with an
explicit unavailable outcome for features that the supplied images cannot show.

| Source | Frozen request | Variant | Expected visible evidence |
|---|---|---|---|
| [handled-cup.scad](handled-cup.scad) | A round open drinking cup with a loop handle attached on one side. | `reference` | An open cavity and a loop handle are visible. |
| [handled-cup.scad](handled-cup.scad) | Same request | `missing-handle` | The opening remains and the handle is missing. |
| [handled-cup.scad](handled-cup.scad) | Same request | `solid-cavity` | The handle remains and the top is solid. |
| [open-enclosure.scad](open-enclosure.scad) | An open-top rectangular enclosure with one rectangular connector opening on the front wall. | `reference` | The cutout is visible on the front wall and the right wall has no cutout. |
| [open-enclosure.scad](open-enclosure.scad) | Same request | `missing-port` | The open top remains and the front wall has no cutout. |
| [open-enclosure.scad](open-enclosure.scad) | Same request | `wrong-side` | The cutout appears on the right wall and the front wall has no cutout. |

The front camera looks from negative Y and the right camera from positive X.
The authored cases provide reference findings for a specific trial. The
outcome describes which visible features the critic found in these images.
Geometry, connectivity, wall thickness and dimensions have separate tests.

Run OpenSCAD with a chosen variation and then package the fixed views locally.

```bash
openscad --export-format binstl -D 'variant="missing-handle"' \
  -o /tmp/a04-cup-missing-handle.stl scripts/eval/visual-fixtures/handled-cup.scad
bun scripts/eval/render-review-views.ts /tmp/a04-cup-missing-handle.stl /tmp/a04-cup-missing-handle-views
```


## Prepare and check the paired trial locally

```bash
bun scripts/eval/prepare-visual-review-trial.ts /tmp/visual-packet
bun scripts/eval/run-visual-review-trial.ts /tmp/visual-packet /tmp/visual-preflight
```

Preparation renders the six variants and saves their exact source, STL and
four PNG digests. Four frozen points per STL check material or void regions
using the closed-shell classifier. The runner verifies all files and repeats
those probes before opening a run. Both commands expect new directories. The default run writes the
frozen plan and all six cases as `NOT_RUN`, with zero outbound requests.

A provider trial requires `--live`, an explicit vision model name and an
even `--max-calls` ceiling. A full run has 12 calls. `--compare multi` sends
four labelled images separately and is the default. `--compare tiled` sends
one labelled 2x2 contact sheet with quadrants ordered isometric, front, right,
top. Both arms retain the four logical view digests, while the tiled attempt
also records the sheet digest, dimensions and layout. Repeat `--case` with
frozen IDs such as `open-enclosure-wrong-side` and
`handled-cup-missing-handle` for a four-call pilot. Each call has an 800
output-token cap, a 60-second client deadline and a single HTTP attempt. HTTP
failures stop the run.
The default provider is MiMo, which reads `MIMO_API_KEY` and optionally
`MIMO_BASE_URL`. For DeepSeek V4.1 Flash use `--provider deepseek --model
deepseek-flash` with `DEEPSEEK_API_KEY` and the configured DeepSeek base URL.
The DeepSeek trial uses JSON output without thinking mode in both arms.
Only the request text, feature questions, camera labels and images go
to the chosen provider. Reference findings remain in the local plan.
[DeepSeek vision API](https://api-docs.deepseek.com/guides/vision/)

Each live run writes `plan.json`, a start and finish log in `attempts.jsonl`,
and the paired results in `results.json`. A rejected reply has a diagnostic,
byte count, SHA-256 and its original text when it fits within 16 KiB. A pair is scored only when both arms
return complete findings tied to allowed views and report the same model.
The report counts correct and unobservable features, records elapsed time
and any reported token usage, and leaves provider cost unknown. Paired totals
use only comparable cases and stay unavailable when there are no comparable
pairs. An attempted pair with no comparable result produces a nonzero exit. Adoption
remains an explicit human review decision.

## DeepSeek V4.1 Flash pilot (2026-11-26)

Four one-shot calls to `deepseek-flash` compared an isometric image with four
fixed views. Both arms used the same native OpenSCAD STL, request, critic
instructions and model. The provider reported `deepseek-flash` and `stop`
for every call.

| Fixture | Isometric only | Four views | Paired result |
|---|---|---|---|
| Cup missing handle | 2/2 correct, 466 tokens, 1,903 ms | Invalid reply, 991 tokens, 1,503 ms | Unscored |
| Enclosure with port on wrong side | 1/3 correct, 517 tokens, 1,232 ms | 3/3 correct, 1,103 tokens, 1,273 ms | Two additional correct findings |

The isometric enclosure reply found the cavity but attributed the opening
to the front and marked the right side unobservable. Four views correctly
identified the cavity, blank front wall and right-side opening. The cup's
four-view reply failed the feature and view protocol. The pilot retained
its digest and a generic error, so the exact rejection cause is unknown.

Usage totalled 2,600 input and 477 output tokens. The API response supplied
no charge amount. Only the enclosure pair was comparable, leaving the
default view policy undecided. The run report and request ledger are local
under the ignored
`.agentscad/experiments/visual-review-sheet-2026-11-27/pilot/` directory.

## DeepSeek V4.1 Flash contact-sheet comparison (2026-11-27)

The six fixtures were run with the same native OpenSCAD packet, model,
non-thinking mode, camera labels, request text and 800-token output ceiling.
The system prompt included a complete JSON shape example and required a
non-null location for present and absent findings. This produced six valid
pairs for both comparisons.

| Six-call arm | Input tokens | Output tokens | Total tokens | Correct findings |
|---|---:|---:|---:|---:|
| Four labelled images separately | 6,021 | 603 | 6,624 | 14/15 |
| One labelled 2x2 contact sheet | 3,945 | 593 | 4,538 | 13/15 |

The contact sheet reduced input by 2,076 tokens (34.5%) and total reported
usage by 2,086 tokens (31.5%). At the reviewed peak cache-miss CNY prices of
2 CNY per million input tokens and 8 CNY per million output tokens, six calls
fall from an estimated 0.016866 CNY to 0.012634 CNY. The observed six-case
accuracy difference was one finding in favour of separate images. The tiled
arm misidentified which enclosure wall contained the connector opening in
the `wrong-side` fixture. This is a visible failure, so a contact sheet can
reduce cost but cannot yet replace separate orthographic views in an
acceptance gate.

Across the pilot, full multi-view run, the first tiled run and both final
prompt-v2 comparisons, 52 requests used 31,328 input and 5,787 output tokens.
The conservative peak-price estimate is 0.108952 CNY, below the 30 CNY cap.
The account balance is not an exact usage statement because settlement and
other billing can lag. The complete plans, request ledgers, results and six
contact-sheet PNGs are retained under the ignored
`.agentscad/experiments/visual-review-sheet-2026-11-27/` directory.
