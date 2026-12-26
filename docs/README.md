# AgentSCAD documentation

[English quick start](../README.md) · [中文快速开始](./zh-CN/README.md) · [Troubleshooting](./TROUBLESHOOTING.md)

## Working with AgentSCAD

- [Verify supplied meshes](./VERIFY_CLI.md) and [verify an assembly ZIP](./DEVELOPMENT.md#assembly-zip-integrity-verification)
- [How the workspace routes requests](./ARCHITECTURE.md#runtime-workflow), [skills](./SKILLS.md) and [saved references](./MEMORY.md)
- [OpenSCAD libraries](./OPENSCAD_LIBRARIES.md) and [third-party notices](./legal/THIRD_PARTY_NOTICES.md)
- [CLI](./integrations/CLI.md), [TypeScript SDK](./integrations/SDK.md), [MCP server](./integrations/MCP.md) and [worked examples](./integrations/EXAMPLES.md) for coding agents
- [External agent skill](./integrations/AGENT_SKILL.md), [watch mode](./integrations/WATCH.md), [core HTTP route](./integrations/HTTP.md), [remote MCP](./integrations/REMOTE_MCP.md) and the [local distributable](./integrations/PACKAGING.md)
- [Headless security boundaries](./integrations/SECURITY.md) and the [agent integration verification record](./AGENT_INTEGRATION.md)

## Development

- [Contributor setup](../.github/CONTRIBUTING.md), [configuration and CI](./DEVELOPMENT.md), [development rules](./DEVELOPMENT_RULES.md) and [merge checklist](./PHASE_MERGE_CHECKLIST.md)
- [Design system](./design/DESIGN.md) and [changelog](./CHANGELOG.md)
- [CAD as code roadmap](./CAD_AS_CODE_MIGRATION_GOAL.md), [functional assembly plan](./FUNCTIONAL_ASSEMBLY_PLAN.md) and [execution backlog](./ASSEMBLY_EXECUTION_BACKLOG.md)

## Evaluation

- [CADGenBench scores, STEP holdout and assembly results](./evaluations/cad-results.md) · [中文评测结果](./evaluations/cad-results.zh-CN.md)

- [Evidence model](./EVIDENCE_MODEL.md), [invariants](./PROPERTY_TESTS_AND_INVARIANTS.md) and [assembly evidence log](./ASSEMBLY_EVIDENCE_LOG.md)
- [Benchmark families](../bench/README.md), [evaluation commands](./BENCHMARK.md), [report](./BENCHMARK_REPORT.md), [failure atlas](./FAILURE_ATLAS.md) and [case study](./CASE_STUDY.md)

The [bench](../bench/) directory contains runners and challenge suites. The [benchmarks](../benchmarks/) directory holds fixtures and frozen evaluation data. Check the revision and measurement scope of each report before applying its conclusions to another build.

## Historical material

The [original design review](./design/archive/direction-approved.md), [portfolio brief](./archive/PORTFOLIO.md) and [staged generation decision](./architecture/ADR-001-staged-cad-generation.md) capture earlier versions. Use the architecture and design system above for current behavior.
