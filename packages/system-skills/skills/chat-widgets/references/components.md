# Chat widgets reference (OpenDIL 0.5.1)

Read this reference when building interactive widgets beyond a simple card, table, or line/bar chart. Clowdy renders `clowdy-ui` fences with OpenDIL 0.5.1 in `isolated` mode (sandboxed iframe, QuickJS WASM worker, no custom host components). All component and prop names are case-sensitive.

## Layout props and colors

Components marked **layout** below accept:

- `padding`: `number` (4px units: `1`=4px, `2`=8px, `3`=12px, `4`=16px) or `{x?:number, y?:number}` (no top/right/bottom/left keys)
- `gap`: `number` (4px units; `box` and `row` default to `1`)
- `radius`: `"sm"` | `"md"` | `"lg"` | `"xl"` | `"2xl"` | `"full"` | CSS radius string
- `border`: `boolean` | `{size?:number, color?:string}`
- `background`: semantic color or safe CSS color
- `clip`: `boolean`
- `width`, `maxWidth`, `height`: `number` (px) or CSS length/percentage string
- `flex`: `number` | CSS flex string
- `columns`: `number` (for `grid`; collapses to 1 column at 520px or narrower)
- `align`: `"start"` | `"center"` | `"end"` | `"stretch"`
- `justify`: `"start"` | `"center"` | `"end"` | `"between"`
- `wrap`: `"wrap"`

Semantic color names for `color`, `background`, and `border.color`: `default`, `primary`, `secondary`, `tertiary`, `success`, `warning`, `danger`, `surface-secondary`, `surface-tertiary`, `subtle`, `strong`. Safe literal CSS colors (under 128 chars, no `url()` or custom variables) also work, though Clowdy's neutral defaults should be preferred unless color carries meaning.

## Containers and overlays

| Component | Props | Children and notes |
| --- | --- | --- |
| `box` | layout | Generic children in vertical flow. |
| `row` | layout | Generic children in horizontal flow. Use `wrap="wrap"` when controls may wrap on narrow screens. |
| `grid` | layout (`columns`) | Generic children or `grid-item`. No column/row spans or template strings. |
| `grid-item` | layout | Optional cell wrapper inside `grid` when a cell needs its own padding, border, or background. |
| `spacer` | none | Flexible empty space inside a `row`. No size prop. |
| `divider` | none | Horizontal rule between sections. Do not place directly inside `table` or `radio-group`. |
| `table` | none | Direct `table-row` children only (via `{#each}`/`{#if}` is fine). No `thead`/`tbody`/`tr`/`td`, no `colSpan`/`rowSpan`. |
| `table-row` | none | Direct `table-cell` children only. No `onClick` or layout props; put actions inside a cell. |
| `table-cell` | layout | Generic children (text, badges, buttons, mini charts). Keep cell count equal across rows. |
| `popover` | none | One `popover-trigger` and one `popover-content`. Open/close state is internal (no `open` prop). |
| `popover-trigger` | none | Exactly one `<button>` child (needs no `onClick`). |
| `popover-content` | `side?: "top" \| "bottom"`, `align?: "center" \| "end"` | Generic children. Wrap contents in `<box>` for layout/gap. |
| `carousel` | none | Direct `carousel-item` children only. Built-in prev/next arrows; no `activeIndex` or `onChange`. |
| `carousel-item` | none | Generic children. Put a `<box>` inside for padding or borders. |

## Text, status, icons, and code

| Component | Props | Children and notes |
| --- | --- | --- |
| `title` | `color?`, `size?` (`"xs"`..`"2xl"`) | Inline. Styled `h3` heading for a widget or card. |
| `text` | `color?`, `size?` (`"xs"`..`"2xl"`), `weight?: "medium"` | Inline. Omit `tabularNums` (Clowdy keeps figures proportional). |
| `caption` | `color?`, `size?`, `weight?: "medium"` | Inline. Small secondary text for units, hints, or empty states. |
| `label` | none | Inline. Visual field heading only (no `for`/`id`); repeat the words in the control's `aria-label`. |
| `badge` | `color?` | Inline. Compact pill label. `success`, `warning`, and `danger` tint the background; pair with words that state the status. Not clickable. |
| `icon` | `name` (required), `size?: "xs" \| "lg"` (default 17px), `color?` | None. Decorative (`aria-hidden`); give icon-only buttons an `aria-label`. |
| `CodeBlock` | `language?`, `editable?: boolean` | Raw literal text until `</CodeBlock>` (expressions do not evaluate). Use only when `editable` or when a widget control switches snippets; put static code in normal chat Markdown. |

Allowed `icon` names (exact; unknown names silently fall back to `circle`):
`chart-no-axes-combined`, `circle-check`, `check-circle-2`, `circle`, `wallet`, `trending-up`, `users`, `rotate-ccw`, `copy`, `sliders-horizontal`, `ellipsis`, `sparkles`, `mouse-pointer-click`, `x`, `git-merge`, `package-check`, `shield-check`, `settings-2`, `info`, `code-2`, `alert-triangle`.

## Controls, state, and clipboard

| Component | Props and callbacks | Children and notes |
| --- | --- | --- |
| `button` | `aria-label?`, `disabled?`, `variant?: "default" \| "outline" \| "ghost"`, `size?: "default" \| "sm" \| "xs"`, `block?`, `onClick?: () => void` | Inline (text and/or `icon`). At most one `"default"` button per widget; use `"outline"` or `"ghost"` for others. |
| `pressable` | layout, `color?`, `onClick?: () => void` | Generic. Full-card click surface. Never nest buttons, inputs, checkboxes, radios, or another `pressable` inside. No `disabled` prop. |
| `input` | `aria-label`, `value?`, `placeholder?`, `disabled?`, `onChange?: (value: string) => void` | None. Single-line string input; callback receives the string directly, not a DOM event. |
| `slider` | `aria-label`, `min?` (0), `max?` (100), `step?` (1), `value?` (0), `marks?: {label: string}[]`, `disabled?`, `onChange?: (value: number) => void` | None. Single-thumb numeric slider. Show the exact current number in sibling `<text>`. `marks` distribute evenly (no position field). |
| `checkbox` | `checked?`, `disabled?`, `lineThrough?` (default `true`), `onChange?: (checked: boolean) => void` | Inline label. Set `lineThrough={false}` for settings/filters; leave `true` for checklists. |
| `radio-group` | `aria-label`, `value?`, `direction?: "row"`, `onChange?: (value: string) => void` | Direct `radio` children. Omit `direction` for vertical layout. No `disabled` prop. |
| `radio` | `value` (required, nonempty string) | Inline label. Must be inside `radio-group`. |
| `segmented-control` | `aria-label`, `value?`, `options: {value: string, label: string}[]`, `onChange?: (value: string) => void` | None. Single-select. Pair with `{#if}` when building tabbed views. |

State and expression rules:

- Declare state and derived values at the top of the block, one per `{@body ...}` line:
  - `{@body const [name,setName] = DIL.useState(initialValue)}` (exact 2-tuple destructuring only; never inside `{#if}` or `{#each}`).
  - `{@body const derived = expression}` (recomputed getter; keep pure and fast).
- Conditional and list rendering: `{#if cond}` ... `{:else if cond}` ... `{:else}` ... `{/if}` and `{#each list as item, index}` ... `{/each}`. Give repeated objects stable unique `id` properties and update arrays/objects immutably (`map`, `filter`, spread).
- Pass numbers, booleans, objects, and callbacks in braces (`min={0}`, `disabled={!ok}`, `onChange={setQuery}`). Object literals need double braces (`content={{...}}`).
- Data crossing the worker bridge must be plain JSON values (no `Map`, `Set`, `BigInt`, `Date`, or circular references). `Intl.NumberFormat` is fixed to `en-US` with `0` fraction digits; use `.toFixed(n)` for decimals.
- Host action: `GenUI.copy(text)` copies a nonempty string (up to 65,536 chars) only when called synchronously inside a `button` or `pressable` `onClick`. It returns `undefined`; the control shows `Copied` or `Copy failed` automatically.

## Visualizations

### Chart

Leaf component `<Chart content={...}/>` with four supported `chartType` values:

- `line`, `bar`, `scatter`:
  `{ chartType: "line" | "bar" | "scatter", data: object[], xKey: string, series: {dataKey: string, label?: string}[], title?: string, description?: string, xLabel?: string, yLabel?: string }`
  - `scatter` needs numeric `xKey` values and works best with one series (all series share one numeric y-axis).
  - Multi-series `line` and `bar` charts have a built-in clickable legend to toggle series visibility.
- `pie`:
  `{ chartType: "pie", data: object[], nameKey: string, valueKey: string, title?: string, description?: string }`
  - Renders a ring chart. Use unique nonempty names and nonnegative finite values.

No custom dimensions, colors, axis domains, dual y-axes, or point-click callbacks exist on `Chart`. When `data` can be empty, guard it with `{#if}` and show a `<caption>` empty state.

### NodeGraph

Leaf component `<NodeGraph content={graph} selectedId={id} onSelect={setId}/>` for interactive service, dependency, or workflow graphs with built-in pan and zoom.

- `content`: `{ nodes: {id: string, label: string, sub?: string, x?: number, y?: number}[], edges: {id?: string, source: string, target: string, label?: string}[] }`
- Limits: first 200 nodes and 400 edges only. Invalid edge endpoints are dropped.
- Bind `selectedId` and `onSelect` to state when clicking a node should update a detail panel. Dragging, editing, edge clicks, and custom node styles are not supported.

### svg

Static presentation-only SVG for small custom schematics or diagrams. Provide a `viewBox` and finite `width`/`height`, and keep key values in nearby text.

- Allowed tags inside `<svg>`: `svg`, `defs`, `marker`, `path`, `rect`, `circle`, `ellipse`, `g`, `text`, `tspan`, `line`, `polyline`, `polygon`, `linearGradient`, `stop`.
- Allowed attributes: `viewBox`, `width`, `height`, `x`, `y`, `cx`, `cy`, `r`, `rx`, `ry`, `d`, `fill`, `stroke`, `strokeWidth`, `fontSize`, `fontWeight`, `opacity`, `id`, `markerWidth`, `markerHeight`, `refX`, `refY`, `orient`, `markerEnd`.
- Important constraints:
  - Use `<path d="..."/>` for lines and polygons (`x1`/`y1`/`x2`/`y2` and `points` are not exposed).
  - Use solid fills/strokes (`offset`, `stopColor`, and `gradientUnits` are not exposed).
  - Use literal safe colors (`currentColor`, `#3b82f6`, `none`) rather than DIL semantic tokens.
  - Local `url(#id)` references work for markers; avoid duplicate IDs across multiple SVGs.
  - No `transform`, `style`, `className`, `textAnchor`, `onClick`, animations, `foreignObject`, or DIL components inside `<svg>`.

## Compact examples

### Timeline

Inset the timeline like a Markdown list. Use a fixed time column so event labels share a left edge with proportional digits. Center each marker on the first line and stretch the connector with the row when a label wraps. Use one Markdown heading before the block.

```dil
{@body const events = [{id:"meet",time:"19:00",label:"Meet up"},{id:"play",time:"19:30",label:"First round"},{id:"break",time:"20:30",label:"Pizza break"}]}

<box gap={0} padding={{x:1}}>
  {#each events as event, index}
    <row gap={1} align="stretch">
      <box flex="0 0 12px" align="center" gap={0}>
        <box width={2} height={index === 0 ? 5 : 9} background={index === 0 ? "transparent" : "surface-tertiary"}/>
        <box width={8} height={8} radius="full" background="primary"/>
        {#if index < events.length - 1}
          <box width={2} flex={1} background="surface-tertiary"/>
        {/if}
      </box>
      <box flex={1} gap={0}>
        {#if index > 0}<box height={4}/>{/if}
        <row gap={2} align="start">
          <box flex="0 0 44px"><text color="secondary">{event.time}</text></box>
          <box flex={1}><text>{event.label}</text></box>
        </row>
        {#if index < events.length - 1}<box height={4}/>{/if}
      </box>
    </row>
  {/each}
</box>
```

### Filter, calculator, and copy action

```dil
{@body const plans = [{id:"team",name:"Team",perSeat:18},{id:"scale",name:"Scale",perSeat:32}]}
{@body const [planId,setPlanId] = DIL.useState("team")}
{@body const [seats,setSeats] = DIL.useState(10)}
{@body const [annual,setAnnual] = DIL.useState(true)}
{@body const plan = plans.find(p => p.id === planId) ?? plans[0]}
{@body const monthly = seats * plan.perSeat * (annual ? 0.8 : 1)}
{@body const summary = `${plan.name}: ${seats} seats, $${monthly.toFixed(0)}/mo (${annual ? "annual" : "monthly"})`}

<box border radius="lg" padding={3} gap={3}>
  <row justify="between" align="center" wrap="wrap" gap={2}>
    <title>Estimate (sample rates)</title>
    {#if annual}<badge color="success">20% off</badge>{/if}
  </row>
  <radio-group aria-label="Plan" value={planId} onChange={setPlanId} direction="row">
    {#each plans as item}<radio value={item.id}>{item.name}</radio>{/each}
  </radio-group>
  <box gap={1}>
    <row justify="between"><label>Seats</label><text weight="medium">{seats}</text></row>
    <slider aria-label="Seats" min={1} max={50} step={1} value={seats} onChange={setSeats} marks={[{label:"1"},{label:"50"}]}/>
  </box>
  <checkbox checked={annual} lineThrough={false} onChange={setAnnual}>Annual billing</checkbox>
  <row justify="between" align="center" wrap="wrap" gap={2}>
    <text size="xl" weight="medium">${monthly.toFixed(0)}/mo</text>
    <button variant="outline" size="sm" onClick={() => GenUI.copy(summary)}><icon name="copy" size="xs"/> Copy estimate</button>
  </row>
</box>
```

### Selectable NodeGraph with popover details

```dil
{@body const graph = {nodes:[{id:"web",label:"Web",sub:"Vite"},{id:"api",label:"Daemon",sub:"Bun"},{id:"db",label:"SQLite",sub:"Local"}],edges:[{id:"e1",source:"web",target:"api",label:"RPC"},{id:"e2",source:"api",target:"db",label:"SQL"}]}}
{@body const notes = {web:"Renders chat and widgets",api:"Owns runs and sync",db:"Stores chats and tasks"}}
{@body const [selected,setSelected] = DIL.useState("api")}

<box border radius="lg" padding={3} gap={3}>
  <row justify="between" align="center" gap={2}>
    <title>Request path</title>
    <popover>
      <popover-trigger><button variant="outline" size="sm">Legend</button></popover-trigger>
      <popover-content side="bottom" align="end">
        <box gap={1}><caption>Click any node to inspect its role</caption></box>
      </popover-content>
    </popover>
  </row>
  <NodeGraph content={graph} selectedId={selected} onSelect={setSelected}/>
  <caption>{selected}: {notes[selected]}</caption>
</box>
```

### Pie chart and schematic SVG

```dil
<box gap={3}>
  <Chart content={{chartType:"pie",title:"Time share (sample)",data:[{name:"Build",value:45},{name:"Tests",value:35},{name:"Review",value:20}],nameKey:"name",valueKey:"value"}}/>
  <svg viewBox="0 0 280 64" width="100%" height={64}>
    <defs>
      <marker id="step-arrow" markerWidth={8} markerHeight={8} refX={7} refY={3} orient="auto">
        <path d="M0 0 L7 3 L0 6 Z" fill="currentColor"/>
      </marker>
    </defs>
    <rect x={4} y={14} width={92} height={36} rx={8} fill="none" stroke="currentColor" strokeWidth={1.5}/>
    <text x={28} y={37} fontSize={13} fill="currentColor">Draft</text>
    <path d="M100 32 L172 32" stroke="currentColor" strokeWidth={1.5} markerEnd="url(#step-arrow)"/>
    <rect x={180} y={14} width={92} height={36} rx={8} fill="none" stroke="currentColor" strokeWidth={1.5}/>
    <text x={202} y={37} fontSize={13} fill="currentColor">Verified</text>
  </svg>
</box>
```

## Leave to chat Markdown and hard limits

- **Use ordinary chat Markdown instead of `clowdy-ui`** for prose, clickable links (Markdown links inside a widget are inert text), static code blocks, Mermaid diagrams (Clowdy renders `mermaid` fences natively), and plain static tables.
- **Do not use** `<Markdown>`, `<Mermaid>`, or `<AsyncImage>` (it draws an offline placeholder landscape SVG, never a real photo or URL).
- **Not supported in OpenDIL**: raw HTML/CSS/Canvas, `select` dropdowns, multi-line `textarea`, switches, date pickers, dialogs/modals, accordions, progress bars, file uploads, drag-and-drop, `area`/`radar`/`heatmap`/`candlestick` charts, maps, remote images, `fetch`/WebSockets, storage, timers, `useEffect`, or actions back to the chat or server.
- **Runtime limits**: QuickJS worker allows 64 MiB heap, 64 KiB stack, and a 1-second transport timeout. Widget state lives only while mounted in the message and resets on reload.
