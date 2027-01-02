One page instead of four steps. The order stays in view, and the total changes as you pick the delivery. Try it:

```clowdy-preview
<div class="grid gap-5 p-1 sm:grid-cols-[1fr_220px]">
  <div class="space-y-5">
    <h2 class="text-lg font-semibold text-text">Checkout</h2>
    <section class="space-y-2">
      <h3 class="text-sm font-medium text-text">Delivery</h3>
      <div id="ways" class="grid gap-2 sm:grid-cols-2"></div>
    </section>
    <section class="space-y-2">
      <h3 class="text-sm font-medium text-text">Payment</h3>
      <div class="rounded-xl border border-border bg-surface">
        <div class="border-b border-border px-3 py-2.5 text-sm text-muted">4242 4242 4242 4242</div>
        <div class="grid grid-cols-2 text-sm text-muted">
          <div class="border-r border-border px-3 py-2.5">12 / 29</div>
          <div class="px-3 py-2.5">123</div>
        </div>
      </div>
    </section>
    <button id="pay" class="w-full rounded-xl bg-accent px-4 py-2.5 text-sm font-medium text-accent-text transition-opacity hover:opacity-90"></button>
  </div>
  <aside class="space-y-3 rounded-xl bg-fill p-4 text-sm">
    <h3 class="font-medium text-text">Your order</h3>
    <div class="flex items-center gap-3">
      <span class="grid size-10 place-items-center rounded-lg bg-amber-200 dark:bg-amber-800"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M5 9h11v6a4 4 0 0 1-4 4H9a4 4 0 0 1-4-4zM16 10h2a2 2 0 0 1 0 5h-2M8 3v3M12 3v3"/></svg></span>
      <span class="flex-1 text-text">Clay mug<br><span class="text-muted">2 pieces</span></span><span class="text-text">$48</span>
    </div>
    <div class="flex items-center gap-3">
      <span class="grid size-10 place-items-center rounded-lg bg-emerald-200 dark:bg-emerald-800"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M12 20v-9M12 11C12 7 9 5 5 5c0 4 3 6 7 6zM12 14c0-3 2-5 6-5 0 3-2 5-6 5zM8 20h8"/></svg></span>
      <span class="flex-1 text-text">Olive tree<br><span class="text-muted">1 piece</span></span><span class="text-text">$36</span>
    </div>
    <div class="space-y-1 border-t border-border pt-3">
      <div class="flex justify-between text-muted"><span>Delivery</span><span id="delivery"></span></div>
      <div class="flex justify-between font-medium text-text"><span>Total</span><span id="total"></span></div>
    </div>
  </aside>
</div>
<script>
const ways = [
  { name: 'Standard', when: 'In 3 to 5 days', price: 0 },
  { name: 'Express', when: 'Tomorrow before noon', price: 12 },
];
let picked = 0;
const list = document.getElementById('ways');
function draw() {
  list.replaceChildren(...ways.map((way, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'rounded-xl border px-3 py-2.5 text-left text-sm transition-colors ' + (index === picked ? 'border-accent bg-surface' : 'border-border hover:bg-fill');
    button.innerHTML = '<span class="flex justify-between font-medium text-text"><span>' + way.name + '</span><span>' + (way.price ? '$' + way.price : 'Free') + '</span></span><span class="text-muted">' + way.when + '</span>';
    button.onclick = () => { picked = index; draw(); };
    return button;
  }));
  const price = ways[picked].price;
  document.getElementById('delivery').textContent = price ? '$' + price : 'Free';
  document.getElementById('total').textContent = '$' + (84 + price);
  document.getElementById('pay').textContent = 'Pay $' + (84 + price);
}
draw();
</script>
```

The current checkout loses **34%** of people between the address and the payment. With one page there is no step to leave at.
