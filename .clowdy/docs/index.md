# Clowdy project documents

## Decisions

- [Workflows use the format of Claude Code and BB, run in a sandbox the daemon owns](decisions/2026-11-30-workflows-use-the-claude-and-bb-format.md) records the shared JavaScript format, the QuickJS sandbox, calls identified by content plus occurrence, a restart that continues the run, and workers that are ordinary threads of the origin chat. Status: accepted.

- [A window that has a close button has no Cancel or Done button](decisions/2026-11-26-no-cancel-or-done-with-a-close-button.md) records the rule for the git windows and any new window with a cross; confirmations and a Cancel that stops something keep theirs. Status: accepted.

- [The Changes tab icon follows the pull request, and one dot marks work that is nowhere else](decisions/2026-11-26-changes-tab-dot-for-unlanded-work.md) records the merge or commit icon, the single primary-colour dot on the closed tab and the tooltip lines. Status: accepted.

- [File chips find files named without their folder](decisions/2026-11-26-file-chip-finds-bare-names.md) records that a chip looks the file up in the project when it is not at the written path: one match opens, several are listed, and a path outside the project gets Open in…. Status: accepted.

## Checks

- [Durable multi-agent workflows with a real agent](checks/2026-12-01-durable-workflows.md) covers a real run, a hard kill of the daemon in the middle, a stop, structured results and a worktree writer on Claude Code, and the gates. Status: passed with limits.

- [The merge and worktree windows without Cancel and Done](checks/2026-11-26-no-cancel-or-done.md) covers the tests and a screenshot of the merge window. Status: passed with limits.

- [The icon and the single dot of the Changes tab](checks/2026-11-26-changes-tab-dot.md) covers the rules in tests, mutations and screenshots of both themes. Status: passed with limits.
