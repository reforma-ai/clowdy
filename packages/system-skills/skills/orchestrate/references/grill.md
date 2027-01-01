# Grill

Settle significant product, scope and architecture decisions before planning or building on them. Skip routine choices and questions the user already answered. A discussion-only request ends with the **Settled** summary.

- **Grill enabled** in a chat that allows questions, at any Autopilot level including Off: ask the user the significant open questions.
- **Grill disabled, or you are a thread:** decide within the request and record the result ([Decide without the user](#decide-without-the-user)).

## Separate facts from decisions

A fact has an answer in the code, docs or a quick experiment: look it up with [research](research.md) and never ask the user for it. A decision depends on preference, priorities or an accepted tradeoff. Wait for a fact before settling a decision that rests on it, and keep working on independent branches meanwhile. When people disagree about a technical fact, a cheap prototype or measurement settles it.

## Work the decision tree in rounds

1. List the open decisions, including those the request only implies, and which depend on others.
2. The **frontier** is every decision whose prerequisites are settled. Take the whole frontier in one round, with a reasoned recommendation for each decision.
3. Apply the answers, then recompute the frontier. Answers can add, remove or reshape later decisions. A question that depends on an open one belongs to a later round.
4. Stop when the frontier is empty.

Push back when a simpler approach fits, and name a blocker instead of designing around it. Recommend the project's existing default unless there is a reason to depart from it. Where the project is silent, prefer the smallest change that matches nearby code.

## Ask the user

Use Clowdy's `ask_user` MCP tool even when the project workflow provides a chat template. Find the tool through tool search when it is deferred. Use plain chat only if discovery cannot find it, its call fails, or the user requests plain text. Never use a native CLI question tool.

Batch the round's questions in one call and wait for the answers before acting on them or starting the next round. Put facts in the description and choices and consequences in the options. Mark your pick with `recommended: true` without adding `(Recommended)` to its label. Use `multiSelect: true` when several options can apply. Most questions need words only. Use a `preview` for each option when the user needs to compare by eye.<!-- skill:chat-widgets --> Follow clowdy:chat-widgets for supported visual blocks and the rules for HTML option previews.<!-- /skill --> Use HTML fragments for UI, Mermaid for diagrams, and fenced code for code.

If Clowdy reports an automatic answer, use it for decisions within the authorized scope and tell the user about consequential choices made that way. Wait for a real reply when the user explicitly asked to approve the choice themselves or the action requires their authorization.

## Decide without the user

Work through the same rounds yourself, within the authorized scope. For a consequential or uncertain choice, start a [thread](threads.md) with the `advisor` role: give it the question, constraints, evidence and options, and ask it to challenge the assumptions and find the strongest case against each option. It reports to you; you decide and record why. Skip the advisor for choices that are cheap to reverse.

Leave to the user only input or authorization that nobody else can give. A thread reports such a decision to its parent.

## Explore UI designs

Show a polished mockup before editing the production UI if the user wants to explore a layout, visual direction, or interaction and a significant design choice is open. Use the project's visual language and representative content and states. Make the mockup interactive when switching states or trying a flow helps the user decide.

- For one proposed direction, show the mockup in chat or in the `ask_user` description. Ask whether to proceed or revise.
- For several viable directions, put a prototype in each `ask_user` option's `preview` so the user can compare them.

Wait for the design decision before implementing it. Proceed directly for routine fixes and settled designs. With Grill disabled, make design decisions within the request and proceed without a mockup or approval round unless the user asks for one.

## Record what was settled

```markdown
**Settled**
- <choice>
- <durable decision>. Reason: <why>. Revisit if <condition>.
- Assumption: <material assumption>
```

A durable decision is one later work will build on, so its reason and revisit condition must outlive the chat. Move **Settled** into **Decisions** and **Assumptions** of the [plan](plan-and-sizing.md) for multi-stage work or a likely handoff. Otherwise keep it in the chat, or on the task when there is one, and continue within the authorized scope.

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
