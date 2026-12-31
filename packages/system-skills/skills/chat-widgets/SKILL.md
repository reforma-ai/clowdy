---
name: chat-widgets
description: "Draw an interactive widget, card, table, chart, node graph, schematic or HTML UI mockup directly in a Clowdy answer. Use when a visual breakdown, live comparison, calculator, filter, selectable diagram or screen prototype helps the reader."
---

# Chat widgets

Write an ordinary Markdown answer and put each visual block in an explicit fence on its own lines. Close the fence before continuing the answer. Use an ordinary `dil` or `html` fence when the reader should see source code. The same `clowdy-ui` and `clowdy-preview` fences also work in `ask_user` descriptions and option previews (scaled down in side-by-side option cards and interactive when expanded).

## Pick the right surface

- **Ordinary chat Markdown**: prose, clickable links, static code blocks, Mermaid diagrams, plain lists or tables, and inline local images (`![alt](./docs/diagram.png)` or `![alt](/tmp/shot.png)` for PNG, JPEG, GIF, WebP or SVG inside the workspace or system temp; external `https://` images are blocked).
- **`clowdy-ui` (DIL)**: structured data widgets that match Clowdy's native UI and stream live — metric tiles, tables with badges or controls, `line`/`bar`/`scatter`/`pie` charts, filters, calculators, `NodeGraph`, and simple `svg` schematics.
- **`clowdy-preview` (HTML)**: free-form UI mockups, screen prototypes, activity heatmaps, or custom interactive visuals that DIL cannot express. Runs live inline inside an isolated frame with Tailwind v4, Clowdy theme colors, and an Expand button for wide views.

Read [references/components.md](references/components.md) before writing a `clowdy-ui` widget that needs controls or visuals beyond the basics below (`slider`, `input`, `radio-group`, `pressable`, `popover`, `carousel`, `badge`, `icon`, `CodeBlock`, `GenUI.copy`, `scatter`/`pie`, `NodeGraph`, or `svg`). Read [references/preview.md](references/preview.md) before writing a `clowdy-preview` HTML block.

## Core rules

- Keep widgets narrow enough for a phone, label controls and axes, and use data from the conversation or your tools. Label invented values as examples. State key conclusions in the surrounding Markdown.
- In `clowdy-ui`, group content with `<box gap={3}>`, `<row>` and `<grid columns={2}>`. A widget stands without an outer frame by default; add `<box border radius="lg" padding={3} gap={3}>` when grouping a control with the chart or table it changes, or metric tiles side by side. Never nest a frame inside a frame.
- Use `<title>` for headings, `<text>` for values and `<caption>` for labels and notes. Metric tile: `<caption>` over `<text size="2xl" weight="medium">` inside `<box background="surface-secondary" radius="lg" padding={3} gap={1}>`. Do not set `tabularNums`: Clowdy keeps figures proportional.
- Use `<table>` with `<table-row>` and `<table-cell>` for structured details or cells with controls, with bold column labels in the first row.
- Use `<Chart>` with `content` (`chartType`, `data`, `xKey`, `series`, optional `title`, `description`, `xLabel`, `yLabel`).
- Clowdy styles every `clowdy-ui` component to match the app. Leave colors out by default (charts and buttons are neutral). Use `success`, `warning` and `danger` only for status beside words that explain it. Use at most one default `<button>` and `variant="outline"` for others. Setting checkboxes take `lineThrough={false}`.
- Put each state or derived declaration on its own top-level `{@body ...}` line. Actions stay inside the widget (`GenUI.copy` is the only host action). Keep links in Markdown and follow-up actions in chat.
- Avoid `<Markdown>`, `<Mermaid>`, `<AsyncImage>`, external assets, and long documents made of many widgets.

This `clowdy-ui` example uses sample data to show one metric across two periods.

```clowdy-ui
{@body const [period,setPeriod] = DIL.useState("week")}
{@body const week = [{label:"Mon",tokens:2500},{label:"Tue",tokens:4400},{label:"Wed",tokens:5600}]}
{@body const month = [{label:"Week 1",tokens:12500},{label:"Week 2",tokens:19600},{label:"Week 3",tokens:23900}]}
{@body const rows = period === "week" ? week : month}
{@body const total = rows.reduce((sum,row) => sum + row.tokens, 0)}

<box gap={3}>
  <row justify="between" align="center" wrap="wrap" gap={3}>
    <box gap={0}>
      <title>Token usage</title>
      <caption>{total} tokens</caption>
    </box>
    <segmented-control aria-label="Period" value={period} onChange={setPeriod} options={[{value:"week",label:"Week"},{value:"month",label:"Month"}]}/>
  </row>
  <Chart content={{chartType:"bar",data:rows,xKey:"label",series:[{dataKey:"tokens",label:"Tokens"}]}}/>
  <table>
    <table-row><table-cell>**Period**</table-cell><table-cell>**Tokens**</table-cell></table-row>
    {#each rows as row}<table-row><table-cell>{row.label}</table-cell><table-cell>{row.tokens}</table-cell></table-row>{/each}
  </table>
</box>
```
