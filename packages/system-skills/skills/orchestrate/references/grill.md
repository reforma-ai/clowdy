# Grill

Grill applies when enabled in a chat that allows questions, including Autopilot Off. Check current behavior and constraints first. Ask about significant open decisions. Skip routine choices and questions the user already answered.

## Ask in rounds

Use Clowdy's `ask_user` MCP tool even when the project workflow provides a chat template. Find the tool through tool search when it is deferred. Use plain chat only if discovery cannot find it, its call fails, or the user requests plain text. Never use a native CLI question tool.

Batch independent questions in one call and wait for the answers before dependent rounds. Put facts in the description and choices and consequences in the options. Mark your pick with `recommended: true` without adding `(Recommended)` to its label. Use `multiSelect: true` when several options can apply. Most questions need words only. Use a `preview` for each option when the user needs to compare by eye.<!-- skill:chat-widgets --> Follow clowdy:chat-widgets for supported visual blocks and the rules for HTML option previews.<!-- /skill --> Use HTML fragments for UI, Mermaid for diagrams, and fenced code for code.

If Clowdy reports an automatic answer, use it for decisions within the authorized scope and tell the user about consequential choices made that way. Wait for a real reply when the user explicitly asked to approve the choice themselves or the action requires their authorization.

## Explore UI designs

Show a polished mockup before editing the production UI if the user wants to explore a layout, visual direction, or interaction and a significant design choice is open. Use the project's visual language and representative content and states. Make the mockup interactive when switching states or trying a flow helps the user decide.

- For one proposed direction, show the mockup in chat or in the `ask_user` description. Ask whether to proceed or revise.
- For several viable directions, put a prototype in each `ask_user` option's `preview` so the user can compare them.

Wait for the design decision before implementing it. Proceed directly for routine fixes and settled designs. With Grill disabled, make design decisions within the request and proceed without a mockup or approval round unless the user asks for one.

## Example

```js
ask_user({
  questions: [
    {
      id: "platform",
      prompt: "Where should the app run?",
      description: "The brief leaves the platform open.",
      options: [
        { id: "browser", label: "Browser", description: "No install needed.", recommended: true },
        { id: "desktop", label: "Desktop", description: "Requires installing the app." }
      ]
    }
  ]
})
```
