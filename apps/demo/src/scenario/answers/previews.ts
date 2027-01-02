/** The mockups of the pricing question: HTML that the app shows in each option's card. */

const tick =
    '<svg class="mx-auto" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 8.5 6.5 12 13 4.5"/></svg>';
const line = (text: string) =>
    `<li class="flex items-center gap-2 text-text"><span class="text-accent">${tick}</span>${text}</li>`;

const card = (name: string, price: string, lines: string[], isMain = false) => `
<div class="flex flex-col gap-3 rounded-2xl border p-4 ${isMain ? 'border-accent bg-surface' : 'border-border'}">
  <div class="flex items-center justify-between text-sm font-medium text-text">${name}${isMain ? '<span class="rounded-full bg-accent px-2 py-0.5 text-xs text-accent-text">Popular</span>' : ''}</div>
  <div class="text-2xl font-semibold text-text">${price}<span class="text-sm font-normal text-muted"> / seat</span></div>
  <ul class="space-y-1.5 text-sm">${lines.map(line).join('')}</ul>
  <div class="mt-auto rounded-xl py-2 text-center text-sm font-medium ${isMain ? 'bg-accent text-accent-text' : 'bg-fill text-text'}">Choose</div>
</div>`;

export const CARDS = `<div class="grid grid-cols-3 gap-3 p-4">${card('Free', '$0', ['3 seats', '30 days'])}${card('Team', '$18', ['Any seats', '1 year', 'Alerts'], true)}${card('Scale', '$32', ['SSO', 'Audit log'])}</div>`;

const row = (name: string, ...values: string[]) =>
    `<tr class="border-t border-border">${[name, ...values].map((value, index) => `<td class="px-3 py-2.5 ${index === 0 ? 'text-muted' : 'text-center text-text'}">${value}</td>`).join('')}</tr>`;

export const TABLE = `<div class="p-4"><table class="w-full overflow-hidden rounded-xl bg-surface text-sm">
<tr class="font-medium text-text"><td class="px-3 py-3">Compare plans</td><td class="text-center">Free<br><span class="font-normal text-muted">$0</span></td><td class="text-center">Team<br><span class="font-normal text-muted">$18</span></td><td class="text-center">Scale<br><span class="font-normal text-muted">$32</span></td></tr>
${row('Seats', '3', 'Any', 'Any')}${row('History', '30 days', '1 year', 'Forever')}${row('Alerts', '–', tick, tick)}${row('SSO', '–', '–', tick)}</table></div>`;

export const SLIDER = `<div class="flex flex-col gap-5 p-6">
<div class="text-center"><div class="text-4xl font-semibold text-text">$<span id="price">432</span></div><div class="text-sm text-muted">a month for <span id="seats">24</span> seats</div></div>
<input id="range" type="range" min="1" max="100" value="24" class="w-full accent-[var(--accent)]">
<ul class="grid grid-cols-2 gap-2 text-sm">${['Any number of seats', 'One year of history', 'Alerts', 'Support by email'].map(line).join('')}</ul>
<div class="rounded-xl bg-accent py-2.5 text-center text-sm font-medium text-accent-text">Start a trial</div></div>
<script>const range=document.getElementById('range');range.oninput=()=>{document.getElementById('seats').textContent=range.value;document.getElementById('price').textContent=range.value*18}</script>`;
