---
name: chat-widgets
description: "Draw a card, table, chart or simple interactive widget directly in a Clowdy answer. Use when asked for a visual summary, a live comparison or a control that changes displayed values."
---

# Chat widgets

Write an ordinary Markdown answer and put each widget in a `clowdy-ui` fence on its own lines. The fence contains Dynamic Interface Language (DIL), rendered with OpenDIL 0.5.1. Close it before continuing the answer. Use an ordinary `dil` fence for a code example the reader should see as source.

Use widgets where seeing the data or interacting with it helps the reader. For a plain list or table, ordinary Markdown is often sufficient. Keep widgets narrow enough for a phone, label the controls and axes, and use data from the conversation or your tools. Label invented values as examples. If a key conclusion matters on its own, state it in the surrounding Markdown.

- Use `<box border radius="lg" padding={4} gap={3}>` for a summary card, `<title>` for its heading, and `<text>` or `<caption>` for values and labels.
- Use `<table>` with `<table-row>` and `<table-cell>` for details. Use short column labels and as few columns as the task allows.
- Use `<Chart>` with `content` containing `chartType`, `data`, `xKey` and `series` for a line or bar chart. Label the series and put units in the label where useful.
- Put a state declaration on its own `{@body ...}` line. Use a named control such as `<segmented-control>` to change the view and derive the displayed data from that state. Actions stay within the widget. Use ordinary Markdown for links and the chat for follow-up actions.
- Prefer the stock layout and theme. Use only the components and data you need. Avoid arbitrary HTML or JavaScript apps, external assets, and long documents made of many widgets.

This example uses sample data to show the same metric for two periods. The control, total, chart and table share one selection.

```clowdy-ui
{@body const [period,setPeriod] = DIL.useState("week")}
{@body const week = [{label:"Mon",tokens:2500},{label:"Tue",tokens:4400},{label:"Wed",tokens:5600}]}
{@body const month = [{label:"Week 1",tokens:12500},{label:"Week 2",tokens:19600},{label:"Week 3",tokens:23900}]}
{@body const rows = period === "week" ? week : month}
{@body const total = rows.reduce((sum,row) => sum + row.tokens, 0)}

<box border radius="lg" padding={4} gap={3}>
  <title>Token usage</title>
  <segmented-control aria-label="Period" value={period} onChange={setPeriod} options={[{value:"week",label:"Week"},{value:"month",label:"Month"}]}/>
  <text weight="semibold">{total} tokens</text>
  <Chart content={{chartType:"bar",data:rows,xKey:"label",series:[{dataKey:"tokens",label:"Tokens"}]}}/>
  <table>
    <table-row><table-cell>Period</table-cell><table-cell>Tokens</table-cell></table-row>
    {#each rows as row}<table-row><table-cell>{row.label}</table-cell><table-cell>{row.tokens}</table-cell></table-row>{/each}
  </table>
</box>
```
