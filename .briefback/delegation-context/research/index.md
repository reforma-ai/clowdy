# Delegated agent startup context

## Question

Why can a newly created Clowdy thread occupy tens of thousands of context tokens before doing useful work, and which parts can be reduced independently without changing permissions?

## Findings

- Each Clowdy thread is a separate agent session. It does not receive the parent's transcript, but it receives the full Clowdy orchestrator and thread skills, project facts, instructions, role catalog and role brief. The two source skill files alone occupy 27,780 UTF-8 bytes in revision `fa52415ef` (not a token measurement). Workflow workers already omit both large skill bodies.
- Most Clowdy command definitions are already outside the model's initial tool catalog: they are shell commands advertised through a short prompt, with MCP used only for the tools that need it. The bridge does not start a Clowdy MCP server if there are no registered MCP tools. Provider-native tools, provider MCP servers, skills and project instructions are independent additions to the context.
- A smaller Clowdy thread frame is the only uniform reduction available today. Provider-specific reductions vary. Codex and Claude have the strongest evidence from the exact adapter pins and vendor schema/SDK. Other providers usually discover their own tools, skills and MCP configuration; Clowdy presently has no uniform per-role mechanism for them.
- Removing a tool's schema from the model's request can save tokens. Hiding a UI entry, denying execution with a permission rule, or disabling a tool after the model has already received its initial context does not establish those savings. Deferred discovery can reduce initial context while retaining approved capabilities.
- Keep the user's existing permission mode, sandbox, managed policies, hooks, and required work instructions independent of context optimization. Avoid a "minimal home directory" that loses policy or credentials. Do not promise a fixed startup token count or announce a provider capability until the actual model-facing context is checked.

## Research pages

- [Clowdy runtime and measurement](clowdy-runtime.md): source of the prompt, bridge behavior, persistence, measurement protocol.
- [Provider capabilities](providers.md): exact adapter pins where applicable, source-derived capability matrix, current official references, and gaps.
- [Controlled baseline](controlled-baseline.md): live no-tool paired measurements on Codex, Claude, Copilot and Antigravity, selective provider controls and scratch project guide overhead.

## Practical reading

First establish the actual initial context baseline per provider. Separate the common Clowdy frame from provider MCP and optional skills, then test the latter in the providers that expose well-defined launch options. Native tool selection and permission enforcement are distinct controls; a role intended to be lightweight must not silently weaken the latter.

## Limits

Read-only inspection of revision `fa52415ef` (2026-12-07 local date), local cached adapter source and vendor pages on the same date. The initial source audit made no live model request, package installation, account inspection, provider setting change, or app restart, and did not measure the user's reported 50k initial context. The later scratch-only experiment linked above measured paired baseline savings without accessing live app data. Provider executable versions can differ from the adapter versions; documentation for installed binaries is a lead until checked against the actual runtime.
