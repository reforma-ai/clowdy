# Shapes

Use the sections that serve the job. Cut the rest.

## Tutorial

The author owns the reader's success. One path, no choices, no theory.

- The start state and what "done" looks like
- Numbered steps, each with something the reader can see
- A known-good end state, within five minutes when the page promises a quick start

## How-to

A recipe for a reader who already knows the product.

- When to use this, or the problem it solves
- Prerequisites and access
- Steps to the outcome
- What to do if it fails; for a runbook, how to roll back and who to escalate to

## Reference

Describes the machine. Its structure follows the product, not a task.

- Accurate and complete, with the same shape for every entry
- Requests and responses, options, errors and limits, with examples of the shape
- No "first install X" lesson: link a tutorial or how-to

## Explanation

A discussion: context, design, trade-offs, how the pieces connect. Not steps, not an API list.

- The problem and the constraints that shaped the design
- How the parts work together
- Decisions: what, why and when to revisit

## Map

One page per domain someone will change, at `.clowdy/docs/map/<domain>.md`. It compresses finished work into the shape that is true now: not a history, not a spec. Cite the code that owns each fact. When the page and the code disagree, the code wins: fix the page, or mark it stale until you can.

- **Status line first:** `verified <date> @ <commit>`, `unverified` or `stale`. Write `verified` only after checking the claims against the code at that commit.
- **What it is:** the product name, and the code name when they differ.
- **Why this shape:** the decisions that still bind, each with why and when to revisit.
- **Owners:** the key path and symbol for each part.
- **Connected to:** what it uses, what uses it, and look-alikes it must not be confused with.
- **If you change this:** **Hits** (what breaks or must change with it, first order) and **Does not hit** (the obvious neighbor that is the wrong one). Add consumers outside the repository when known; they leave no trace in it.
- **State of parts:** **live**, **leftover** (still present, no longer the main path) or **ghost** (named or documented but not wired: do not build on it).

A cold reader should get the domain from one page. Split a page that outgrows that by sub-domain.

```markdown
# Invoices

verified 2027-01-15 @ 4f2a91c

Called "Billing" in the app, `invoices` in the code.

## Why this shape

- Exports stream row by row, because large accounts ran out of memory. Revisit if exports move to a background job.

## Owners

- Export: `apps/api/src/invoices/export.ts`, `streamInvoices`

## Connected to

- Uses the customers store. Used by the billing page. Not the same as `receipts`, which belongs to payments.

## If you change this

- **Hits:** the billing page's download button, the accounting team's nightly import (outside this repository)
- **Does not hit:** `receipts`, which has its own export

## State of parts

- **live:** streaming export
- **leftover:** `exportAll`, used only by an old script
- **ghost:** PDF export, named in the README and never built
```

The index, `.clowdy/docs/map/index.md`, has one line per page: a link, what the domain covers and its status.

## README

- What this is and why it exists
- Quick start: a fragment of the tutorial
- Links to the how-to, reference and contributing pages, without their content

## Split, then link

| Failure | Do |
| --- | --- |
| A how-to opens with "what is X" | Link an explanation |
| A tutorial offers three install paths | Pick one |
| A reference walks through a use case | Move it to a how-to and link it |
| An architecture page has deployment steps | Move them to a runbook |
| A map retells how the work went | Keep what is true now and cut the rest |
