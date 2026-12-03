# Thread axis: analytic and feature-identity experiments

These original offline experiments test an exploratory estimator. They do not establish a production coaxiality verdict. The JSON protocols were written and hashed before their respective runs; their finite case selections are visible and are not an independent hidden test set.

Run from the repository root:

```sh
bun scripts/eval/check-thread-axis-analytic.ts
bun scripts/eval/check-thread-axis-decoy.ts
```

Each run writes the protocol, exact experiment and estimator sources, generated STL files and SHA-256 hashes to a fresh directory under `.agentscad/experiments/`. A later rerun can be compared by hashes and measurements. Runtime and library environment are not frozen; the artifacts are evidence for the recorded execution, not a fully hermetic environment.

## Analytic comparison

Protocol SHA-256: `67cd808ab155054380a1f21517345b56451d0a85383e5aebacf766cb5d589180`. The original polygonal cylinder generator and closed-form axis truth are independent of the estimator. In `.agentscad/experiments/thread-axis-analytic-iRyjUB/report.json`, the three measurable examples had maximum absolute position error 0.00319 mm and angle error 0.185 degrees. The out-of-range radius produced no estimate. The thresholds recorded in the protocol were fixed before running, and apply to these examples only. These shapes are polygonal prisms, not threads; results establish neither generalization nor an uncertainty bound.

## Feature identity counterexample

Protocol SHA-256: `ad434d47c1bf33cbecb91b15529ce79670f2608d5bbd392b79e4cce46db92a98`. The constructed annular part has a polygonal bore centered at (0.5, 0) mm and an outer silhouette centered at (0, 0). The intended feature is the bore. In `.agentscad/experiments/thread-axis-decoy-yphCRx/report.json`, the fitted axis was 0.49974 mm from the bore center and 0.00029 mm from the outer center. This occurred despite approximately 357 degrees of fit coverage and small radial residuals. A separate edge-incidence calculation on the STL found 768 triangles, no edge with incidence other than two, no directed-edge mismatches, and no degenerate triangles; self-intersection was not independently tested. `trimesh` was unavailable in the system Python, so that independent tool was not run.

This counterexample demonstrates that well-fitted circular geometry need not be the intended feature. A future production verifier needs both reliable feature binding and a calibrated measurement uncertainty for its stated geometric domain. Even those would not alone prove thread engagement, assembly, or physical functionality. Both experiment verdicts remain `NOT_RUN` for actual assembly coaxiality.

## Tilted threaded bore against a vertical body

Run `bun scripts/eval/check-generated-thread-axis.ts scripts/eval/assembly-fixtures/thread-axis-generated-tilted-bore-protocol.json`.
The frozen protocol (`e7c1ca401a2ed68913444a606bb84684dc233be5c6862cb82381e9ca632781f9`)
defines a helical bore with an independent construction centerline and a
vertical outer wall. The same eight meshes are each evaluated on two
station sets with and without the declared bore seed.

| Fit | Estimates | Closer to intended bore axis | Maximum lateral error at fit reference Z | Maximum angle error |
| --- | ---: | ---: | ---: | ---: |
| Bound enclosing contour | 16/16 | 16/16 | 0.050782 mm | 0.541521° |
| Unbound control | 16/16 | 0/16 | 0.267276 mm | 2.918054° |

Raw meshes and exact inputs are recorded in
`.agentscad/experiments/generated-thread-axis-rijla4/report.json`. Feature
binding recovered the intended bore in this fixture. The residual errors
reach the scale of the current demonstrator tolerances. This is a finite
digital construction study with a known seed, and calibrated coaxiality
remains `NOT_RUN`.

## Opposing thread phases

The phase-paired variant samples the bore at Z minus and plus one quarter
pitch. The fit uses the midpoint of the two measured section centers at
each requested Z. The two measurements are retained. A linear construction
axis has the same midpoint at the requested Z. Bias from a rotating crest
or root can cancel when the phases oppose, and tessellation and contour-fit
errors can persist.

Run either protocol with `bun scripts/eval/check-generated-thread-axis.ts <protocol>`.
Each protocol generated eight meshes, used two station schedules per mesh,
and compared the ordinary and paired fit at matching reference heights.

| Protocol | Maximum lateral error, ordinary → paired | Maximum direction error, ordinary → paired | Lower paired error, lateral / direction |
| --- | ---: | ---: | ---: |
| `thread-axis-generated-phase-paired-1.50.json` | 0.050782 → 0.009851 mm | 0.541521 → 0.175500° | 16/16 / 11/16 |
| `thread-axis-generated-phase-paired-1.37.json` | 0.037674 → 0.011501 mm | 0.503331 → 0.293711° | 14/16 / 14/16 |

The 1.50 mm protocol repeats the prior geometry. The 1.37 mm protocol
changes the pitch, phase, tilt and station schedule. Both are public
construction studies. All 64 estimates retain `NOT_RUN` for calibrated
coaxiality.

- `7e7bb7beb29cf09708eaaa504b086ee81b16ed9e0e8d5d31f4cca4d82f3681e3` → `.agentscad/experiments/generated-thread-axis-aqrODY/report.json`
- `6367fa3a2a92fd5577fbdb70ae83d32b94cc4194b218edda0ca90348ffaca1aa` → `.agentscad/experiments/generated-thread-axis-AWnY7X/report.json`
