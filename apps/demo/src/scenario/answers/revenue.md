Revenue is up **18%** on the last quarter, and most of it comes from teams that moved to a yearly plan. Switch the plan or the period to see each part.

```clowdy-ui
{@body const [plan,setPlan] = DIL.useState("all")}
{@body const months = [{month:"Jul",team:31,scale:18},{month:"Aug",team:33,scale:21},{month:"Sep",team:36,scale:22},{month:"Oct",team:38,scale:27},{month:"Nov",team:41,scale:31},{month:"Dec",team:43,scale:38}]}
{@body const rows = months.map(m => ({month:m.month, revenue: plan === "team" ? m.team : plan === "scale" ? m.scale : m.team + m.scale}))}
{@body const last = rows[5].revenue}
{@body const total = rows.slice(3).reduce((sum,row) => sum + row.revenue, 0)}
{@body const before = rows.slice(0,3).reduce((sum,row) => sum + row.revenue, 0)}
{@body const growth = Math.round((total / before - 1) * 100)}

<box gap={3}>
  <row justify="between" align="center" wrap="wrap" gap={3}>
    <title>Revenue, thousands of dollars</title>
    <segmented-control aria-label="Plan" value={plan} onChange={setPlan} options={[{value:"all",label:"All plans"},{value:"team",label:"Team"},{value:"scale",label:"Scale"}]}/>
  </row>
  <grid columns={3} gap={2}>
    <box background="surface-secondary" radius="lg" padding={3} gap={1}><caption>December</caption><text size="2xl" weight="medium">${last}k</text></box>
    <box background="surface-secondary" radius="lg" padding={3} gap={1}><caption>This quarter</caption><text size="2xl" weight="medium">${total}k</text></box>
    <box background="surface-secondary" radius="lg" padding={3} gap={1}><caption>Against the last one</caption><text size="2xl" weight="medium" color="success">+{growth}%</text></box>
  </grid>
  <Chart content={{chartType:"bar",data:rows,xKey:"month",series:[{dataKey:"revenue",label:"Revenue"}]}}/>
</box>
```

Three accounts explain half of the growth:

```clowdy-ui
<table>
  <table-row><table-cell>**Account**</table-cell><table-cell>**Plan**</table-cell><table-cell>**Change**</table-cell><table-cell>**Renewal**</table-cell></table-row>
  <table-row><table-cell>Harbor Labs</table-cell><table-cell>Scale</table-cell><table-cell>+$6.2k</table-cell><table-cell><badge color="success">Signed</badge></table-cell></table-row>
  <table-row><table-cell>Pine and Co</table-cell><table-cell>Scale</table-cell><table-cell>+$3.8k</table-cell><table-cell><badge color="warning">In February</badge></table-cell></table-row>
  <table-row><table-cell>Bluebird Health</table-cell><table-cell>Team</table-cell><table-cell>+$2.1k</table-cell><table-cell><badge color="success">Signed</badge></table-cell></table-row>
</table>
```
