---
name: developer-workflow
description: Work safely on the AgentSCAD codebase, especially skill/docs changes around the CAD pipeline. Use when editing AgentSCAD skills, docs, resolver guidance, or orchestration-adjacent notes while preserving runtime contracts and avoiding unrelated code changes.
triggers:
  - work on codebase
  - edit skills
  - update resolver
  - developer workflow
---

# AgentSCAD Developer Workflow

Use this workflow for codebase work that touches AgentSCAD skills or documentation.

## First Read

1. Inspect `git status --short`.
2. Read the relevant skill or doc before editing.
3. If runtime behavior matters, read the route or helper that owns the contract, but do not edit it unless explicitly requested.

## Skill Writing

- Keep `SKILL.md` concise and task-oriented.
- Put trigger guidance in the description.
- Prefer imperative workflow instructions over broad background.
- Do not duplicate large source snippets when a short contract summary is enough.

## Editing Rules

- Do not revert other people's edits.
- Keep changes scoped to requested files.
- Avoid touching `src/`, package files, Prisma files, or existing CAD skills unless explicitly authorized.
- Use deterministic tests and wrapper tools instead of guessing about runtime behavior.
- After edits, verify with `git diff --stat` and inspect the changed files.
