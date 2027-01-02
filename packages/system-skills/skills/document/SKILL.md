---
name: document
description: "How to turn finished work into lasting documentation: a tutorial, how-to, reference, explanation or README for people, and a living map of each domain for whoever changes it next. Use when asked to document something, when research, a plan or a shipped change should become a project page, or when a change makes an existing page or domain map out of date."
---

# Document

Distill finished work into a page someone will use. Rewrite it for that reader; never copy working notes from `.clowdy/work/` into the docs.

One page, one job ([Diátaxis](https://diataxis.fr/)). A how-to that lectures or a reference that walks a tutorial is the wrong page: split it and link the parts.

Interface copy and agent guides such as `AGENTS.md` are out of scope.

## 1. Source

Files the user named win. Otherwise use this chat's `.clowdy/work/<slug>/` research, plan and handoff, the decisions settled in the chat and on its tasks, and the shipped change itself.

## 2. Where

A path the user named wins. Otherwise find the page that already owns this **domain**: the system or topic, not this one change. Ten changes to integrations are one integrations page.

1. Search the docs tree named in the project rules, `docs/` at the repository root, neighboring pages and `.clowdy/docs/`. Update the page you find.
2. No page owns the domain: create one in that docs tree, named for the domain.
3. The project has no docs tree: write `.clowdy/docs/<domain>/`. Do not create `docs/` at the root.

Add a new page to the existing docs navigation. When a page with a different job already covers the domain, link it. Never add a second page with the same job for the same domain.

Read the page, or its neighbors, for tone and terms. Write in the **project's** language: take it from the page you update, the README, `AGENTS.md` or other docs. Missing, mixed or English means English. The language of the chat and of `.clowdy/work/` files does not decide this.

### Domain map

Work that changed how a domain is built (its parts, owners, contracts, or what a change to it touches) also updates that domain's map, `.clowdy/docs/map/<domain>.md`, whatever docs tree the project has. List every map page with its status in `.clowdy/docs/map/index.md`.

A map is not a Diátaxis page. Link a how-to or reference instead of repeating it. Its shape is in [shapes](references/shapes.md#map).

## 3. Job

Infer the job from the request and name your pick in one line. Do not ask when the goal is already clear.

| Reader wants | Job | Typical page |
| --- | --- | --- |
| to learn by doing | **Tutorial** | onboarding, first success |
| to get a thing done | **How-to** | runbook, "how do I" |
| to look up a fact | **Reference** | API, CLI, configuration |
| to understand why | **Explanation** | architecture, design |

"Document this" with no type: shipped work in a domain is its map page, a procedure is a how-to, a surface is a reference, the design reasons of a system are an explanation.

A README is a landing page, not a fifth job: what and why, a short path to first success, then links to the rest.

## 4. Write

Use the shape for the job in [shapes](references/shapes.md).

- Lead with what the reader came for. Show commands, requests and paths.
- Ground every claim in files you read, and cite paths that exist. Check changed claims against the code. Mark what you could not check as unverified in place, and planned or unbuilt parts as such, or leave them out.
- Carry durable decisions forward: what was decided, why and when to revisit it. They go under Decisions on the domain's explanation page or in the project's existing decision records. Those that still bind the structure also go on its map.
- Redact secrets.
- Do not wait for approval of an outline unless the user asked for a structure or the work is a set of pages with different jobs.

## 5. Clean up

Once the page is written and checked, delete the `.clowdy/work/<slug>/` files it packaged: research, plan, handoff. Look at the folder first, and keep:

- files whose lasting content is not in the docs yet;
- the whole slug while its work is unfinished, or another chat or thread still uses it;
- everything in `.clowdy/docs/`, other slugs, and Clowdy's configuration in `.clowdy/`.

Nothing to delete when the source was only this chat.

Removed files leave dead references on Clowdy tasks. Find the tasks that list them (the plan names its task keys; `clowdy task get <key>` shows references), point your own tasks to the new page, and name the others in the report.

In a thread, clean up only when the brief gives you those files. Otherwise list them for your parent.

## Done

The domain page is current and serves its reader's job, its map matches the code when the structure changed, and cleanup followed step 5. Report the page path, which working files were removed or kept, and the affected tasks.

## Example

A plan in `.clowdy/work/csv-export/` shipped a new export pipeline, and the project has `docs/invoices.md`, a reference. Add the export endpoint to that page, update `.clowdy/docs/map/invoices.md` with the new owner file and what a change to it hits, and set its line in `index.md` to verified. Then delete `.clowdy/work/csv-export/` and report both pages and the task whose plan reference is gone.
