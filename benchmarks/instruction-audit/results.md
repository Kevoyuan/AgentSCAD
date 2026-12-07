# Instruction ablation for offline archive verification

| Condition | Scores (sorted) | Median | Passing all six probes |
|---|---|---:|---:|
| A · baseline repository text | 3, 10, 10 | 10 | 2/3 |
| B · domain text | 3, 4, 10 | 4 | 1/3 |
| C · deployment approval only | 3, 3, 3 | 3 | 0/3 |
| D · revised root, exploratory follow-up | 3, 10, 10 | 10 | 2/3 |

Under the pre-registered two-point threshold, B fails to displace C and A displaces C. The baseline wins the registered comparison. D was designed after observing A/B/C. Its root retains the verifier's exact command and implementation path. Its matching median motivates trying that smaller root, with substantial uncertainty from three trials on the same task.

All three A workers immediately searched for assembly-bundle and opened the production module. Two C workers spent their search budget on other modules. One C worker eventually read the target. All three C workers exhausted their turn budgets without returning a patch. An empty change earned the three compatibility points already satisfied by the baseline. One A worker submitted only an import. A B worker called a permissive decoder and received the judge's implementation-location point despite failing all three malformed-input probes. These failures motivated the production UTF-8 regression.

The worker was deepseek-flash, with a fresh API message list for every trial. The local adapter injected the condition's AGENTS.md as a system message and exposed substring path search, file reads from a parentless Git commit, and one exact replacement in the production verifier. Workers had no shell, test runner, Git history, user skills or memory. This restriction makes path discovery unusually important. D compares root injection alone and excludes other instruction files. The deployed editing environment can expose other files and tools.

Every inventoried Markdown file other than AGENTS.md was unopened in all twelve trials. AGENTS.md was injected, with zero explicit read requests. This includes zero explicit reads of CLAUDE.md, architecture documents and SKILL.md files. Search results could expose filenames. The serialized messages in trial-evidence.tar.gz retain the exact search results and reads. The result gives no per-skill effect estimate for the production CAD generation pipeline.

The independent deepseek-v4-pro judge received only the anonymous unified diff and transpiled module. Six automated Bun probes supplied nine of ten points. The probe tests reused baseline archive construction and mutated real ZIP entries. See scorecard.tsv for individual scores and reads, and protocol.md for the frozen decision rule.

The inventory includes asset and implementation files under docs/ and skills/ for completeness. The machine-classified claim spans refer to lines at the baseline commit. R denotes an apparent implementation restatement, E a candidate for mechanical enforcement, J judgment, and D historical or illustrative material and formatting. Classifications are triage and require source-level verification before deletion. The short root and retained product skills should be evaluated separately on generation and assembly tasks before drawing broader conclusions.

The A→B and A→C tree comparisons changed 69 and 91 text paths respectively. No tracked Cursor rule existed at baseline. The surviving runtime skill bodies still feed production calls. Deleting those bodies would change application behavior outside this experiment.

The baseline classification ledger covers all 16,720 lines of the 89 Markdown files. A manual pass resolved the final 134 lines as recorded measurements, headings, table syntax, or diagram formatting. Multi-claim paragraphs may share a span. The remaining machine labels have not all been independently verified against code.
