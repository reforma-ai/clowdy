# Live work progress

Task: CLO-920

## Current behavior

- The ACP v1 and v2 update mappers receive structured plan snapshots. The run driver can publish these through the same persisted run snapshots and event feed as background work. Provider replay and child session updates are handled before parent updates are mapped.
- The conversation already reserves a measured area above the composer for collapsible banners. The existing working line lives in the stream. Linked tasks come from the task board, while child-agent state comes from the project's run and thread data.

## Settled

- Show the latest structured checklist during work. The banner replaces the working line while the checklist is present. Queue, usage limit and question feedback retain their own presentation.
- Use the provider's step statuses. Display recent child-agent activity alongside the checklist using Clowdy's run status. The provider checklist carries no mapping from a step to a child run.
- Keep plan updates outside chat history. An empty update for the current checklist or a finished run removes the banner.

## Verification

Use the daemon's scripted engine and ACP mapper suites for provider updates and run state. Use the conversation suite for the fallback, disclosure, live status changes and removal. Visual checks in the live app are outside this pass.
