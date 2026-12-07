@AGENTS.md

## Git Workflow

When committing changes, follow this workflow without skipping any step:

1. Categorize all changed files into logical groups (e.g., deps, refactoring, bug fixes, feature work, docs).
2. Present the commit plan to the user for approval.
3. Run `bun run lint && bun run test` on the changed files.
4. Only after the user approves the plan and tests pass, execute the commits one by one with descriptive messages.
