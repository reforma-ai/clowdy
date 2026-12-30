---
name: chat-widgets
description: "Draw a card, table, chart or simple interactive widget directly in a Clowdy answer. Use when asked for a visual summary, a live comparison or a control that changes displayed values."
---

# Chat widgets

Write an ordinary Markdown answer and put each widget in a `clowdy-ui` fence on its own lines. The fence contains Dynamic Interface Language (DIL), rendered with OpenDIL 0.5.1. Close it before continuing the answer. Use an ordinary `dil` fence for a code example the reader should see as source.

Use widgets where seeing the data or interacting with it helps the reader. For a plain list or table, ordinary Markdown is often sufficient. Keep widgets narrow enough for a phone, label the controls and axes, and use data from the conversation or your tools. Label invented values as examples. If a key conclusion matters on its own, state it in the surrounding Markdown.

- Group content with `<box gap={3}>`, `<row>` and `<grid columns={2}>`. A widget stands in the answer without a frame of its own by default. Add one (`<box border radius="lg" padding={3} gap={3}>`) when it helps to read several parts as one unit, such as a control with the chart and table it changes, or metric tiles side by side. A single chart or table needs no frame, and a frame inside a frame is too much.
- Use `<title>` for the heading, `<text>` for values and `<caption>` for labels and notes. For a metric tile, put a `<caption>` over a `<text size="2xl" weight="medium">` in `<box background="surface-secondary" radius="lg" padding={3} gap={1}>`.
- Use `<table>` with `<table-row>` and `<table-cell>` for details. Make the first row the column labels, in bold. Use short labels and as few columns as the task allows.
- Use `<Chart>` with `content` containing `chartType`, `data`, `xKey` and `series` for a line or bar chart. Label the series and put units in the label where useful.
- Clowdy styles every component to match the app. Leave colors out: charts and buttons are neutral by default. Use `success`, `warning` and `danger` only for a status, next to words that say it. Use one default `<button>` at most and `variant="outline"` for the others. A `<checkbox>` that is a setting takes `lineThrough={false}`.
- Put a state declaration on its own `{@body ...}` line. Use a named control such as `<segmented-control>` to change the view and derive the displayed data from that state. Actions stay within the widget. Use ordinary Markdown for links and the chat for follow-up actions.
- Prefer the stock layout and theme. Use only the components and data you need. Avoid arbitrary HTML or JavaScript apps, external assets, and long documents made of many widgets.

This example uses sample data to show the same metric for two periods. The control, total, chart and table share one selection. To frame it, give the outer box the props above.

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
