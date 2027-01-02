Here is a small calculator. It uses the prices from `server/billing/plans.ts`.

```clowdy-ui
{@body const plans = [{id:"team",name:"Team",perSeat:18},{id:"scale",name:"Scale",perSeat:32}]}
{@body const [planId,setPlanId] = DIL.useState("scale")}
{@body const [seats,setSeats] = DIL.useState(24)}
{@body const [annual,setAnnual] = DIL.useState(true)}
{@body const plan = plans.find(p => p.id === planId) ?? plans[0]}
{@body const monthly = seats * plan.perSeat * (annual ? 0.8 : 1)}
{@body const summary = `${plan.name}, ${seats} seats: $${monthly.toFixed(0)} a month`}

<box border radius="lg" padding={3} gap={3}>
  <row justify="between" align="center" wrap="wrap" gap={2}>
    <title>What a team would pay</title>
    {#if annual}<badge color="success">20% off</badge>{/if}
  </row>
  <radio-group aria-label="Plan" value={planId} onChange={setPlanId} direction="row">
    {#each plans as item}<radio value={item.id}>{item.name}</radio>{/each}
  </radio-group>
  <box gap={1}>
    <row justify="between"><label>Seats</label><text weight="medium">{seats}</text></row>
    <slider aria-label="Seats" min={1} max={100} step={1} value={seats} onChange={setSeats} marks={[{label:"1"},{label:"100"}]}/>
  </box>
  <checkbox checked={annual} lineThrough={false} onChange={setAnnual}>Yearly billing</checkbox>
  <row justify="between" align="center" wrap="wrap" gap={2}>
    <text size="xl" weight="medium">${monthly.toFixed(0)} a month</text>
    <button variant="outline" size="sm" onClick={() => GenUI.copy(summary)}><icon name="copy" size="xs"/> Copy</button>
  </row>
</box>
```
