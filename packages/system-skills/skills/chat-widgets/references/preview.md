# HTML previews (`clowdy-preview`)

Read this reference before writing a `clowdy-preview` fence. Use `clowdy-preview` only when `clowdy-ui` (DIL) cannot express the visual: screen mockups, layout prototypes, calendar heatmaps, custom gauges, or bespoke interactive demos. For standard cards, tables, charts, filters, or node graphs, prefer `clowdy-ui`.

## Runtime and sandbox

- Write an HTML fragment (no `<!doctype>`, `<html>`, `<head>`, or `<body>`), optionally with `<style>` and inline `<script>`.
- For an `ask_user` option's `preview`, send the raw fragment or one closed `clowdy-preview` fence with no surrounding text. Chat replies and question descriptions can include the fence alongside Markdown prose.
- The preview waits until the closing fence arrives, then runs live inline inside a sandboxed opaque-origin iframe (up to 560px tall inline; an Expand button opens the full 1120px modal).
- **No network, storage, or external libraries**: `default-src 'none'`, `<link>`, `<iframe>`, `<object>`, `<embed>`, external images, and external links are stripped or blocked. Put all styles, SVG, and plain JavaScript inline.
- Put a concise `<h1>` or `<h2>` inside the markup when a title helps: Clowdy uses it as the title of the expanded modal.

## Styling with Tailwind v4 and Clowdy tokens

- Tailwind v4 utility classes work automatically, including `dark:` variants (which follow Clowdy's active theme) and classes set dynamically by JavaScript.
- Use Clowdy's preview color tokens so light and dark themes look native, either as Tailwind classes or CSS `var(...)`:
  - `text-text` / `var(--text)`: primary text
  - `text-muted` / `var(--muted)`: secondary text
  - `border-border` / `var(--border)`: borders and dividers
  - `bg-surface` / `var(--surface)`: elevated card surface
  - `bg-fill` / `var(--fill)`: subtle tinted tile or control fill
  - `bg-accent` / `text-accent` / `var(--accent)` and `text-accent-text` / `var(--accent-text)`: primary emphasis
- Keep layouts responsive from phone width (~340px) up to desktop width. Avoid fixed large pixel widths (`w-[900px]`) or `100vh` traps when a compact natural height works better.
- Inline `<script>` runs immediately with plain DOM APIs, `<svg>`, or `<canvas>`. Guard interactive handlers locally; forms are prevented from submitting.

## Compact example

```html
<div class="space-y-3 p-1">
  <div class="flex items-baseline justify-between gap-2">
    <h2 class="text-base font-semibold text-text">Activity heatmap (sample)</h2>
    <span id="summary" class="text-xs text-muted">Click any day</span>
  </div>
  <div id="grid" class="grid grid-cols-14 gap-1"></div>
</div>
<script>
const grid = document.getElementById('grid');
const summary = document.getElementById('summary');
const levels = [0.08, 0.25, 0.5, 0.78, 1];
const counts = [2, 6, 1, 9, 14, 4, 0, 8, 12, 3, 7, 15, 5, 2, 11, 4, 0, 6, 9, 13, 3, 5, 8, 2, 10, 14, 6, 1];
counts.forEach((n, i) => {
  const level = n === 0 ? 0 : Math.min(4, Math.ceil(n / 4));
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'h-5 rounded border border-border transition-opacity hover:opacity-80';
  btn.style.background = level === 0 ? 'var(--fill)' : `color-mix(in oklab, var(--accent) ${Math.round(levels[level] * 100)}%, var(--fill))`;
  btn.title = `Day ${i + 1}: ${n} runs`;
  btn.onclick = () => { summary.textContent = `Day ${i + 1}: ${n} runs`; };
  grid.appendChild(btn);
});
</script>
```
