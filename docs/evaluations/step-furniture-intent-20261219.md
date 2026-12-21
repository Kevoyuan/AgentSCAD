# Furniture spacer trim: preservation-clause order (2026-12-19)

Scope: three synthetic household cabinet spacer plates with one screw clearance
hole, on the X, Y and Z native axes. Each has a specified moving face, measured
original/target coordinate, a fixed opposite face and retained through-opening.
Five semantically equivalent phrasings per shape are tested, including separate
sentences, semicolon-separated facts and reversed preservation/fixed-fact order.
These are correlated regression variants, not independent benchmark tasks.

| Check | Before | After |
|---|---:|---:|
| Exact valid edit, 3 shapes × 5 wording variants | 3/15 | 15/15 |
| New malformed/duplicate/conflicting intent cases rejected | 7/7 | 7/7 |
| New reordered stale source-coordinate cases rejected | not run | 2/2 |

Root cause: the existing deterministic parser required a single trailing clause
and the fixed datum first. Splitting the preservation fact into a separate
sentence, or reversing the order, caused preflight to require clarification
even though the same geometry and edit were already supported. The parser
now consumes each whole fact and requires exactly one valid fixed datum and at
most one preservation fact. Unknown or duplicate constraints still fail closed.
No target coordinates, fixture IDs, geometry operators, material tolerances or
acceptance criteria changed. Parser evidence version is now 2.

Each positive test executes the ordinary STEP preflight and edit path, imports
the resulting STEP, checks validity, checks both directed material differences
against a separately constructed reference (< 1e-7 mm³ each) and verifies
unchanged source bytes and matching compiled plans. This is a local deterministic
regression, not an official CADGenBench run or evidence of a leaderboard increase.

Verification: targeted unittest modules test_furniture_trim_clauses,
test_source_bound_intent, test_bore_intent_binding, test_step_edit_preflight,
test_step_preflight_workspace; 28 tests passed (including parameterized subcases).
