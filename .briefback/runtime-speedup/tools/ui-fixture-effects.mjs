// Mount the real bundled Spinner without changing either frozen build or the product's fixture source.
// Both snapshots are unminified Vite builds, so their symbol/export mapping can be read from the served chunks.
export const mountSpinner = `(async () => {
    if (document.querySelector('[data-bench-spinner]')) return;
    const buttonUrl = performance.getEntriesByType('resource').map(r => r.name).find(n => /\\/Button-[^/]+\\.js$/.test(n));
    if (!buttonUrl) throw new Error('Button chunk missing');
    const source = await (await fetch(buttonUrl)).text();
    const exported = (text, name) => {
        const match = text.match(new RegExp('\\\\b' + name + ' as ([A-Za-z_$][\\\\w$]*)'));
        if (!match) throw new Error('Missing bundle export: ' + name);
        return match[1];
    };
    const shared = source.match(/from [\"'](\\.\\/src-[^\"']+\\.js)[\"']/)?.[1];
    if (!shared) throw new Error('React chunk missing');
    const sharedUrl = new URL(shared, buttonUrl).href;
    const sharedSource = await (await fetch(sharedUrl)).text();
    const React = (await import(sharedUrl))[exported(sharedSource, 'require_react')]();
    const button = await import(buttonUrl);
    const host = document.createElement('div');
    host.dataset.benchSpinner = '';
    host.style.cssText = 'position:fixed;left:620px;top:48px;z-index:10000;pointer-events:none;color:var(--color-accent)';
    document.body.append(host);
    const root = button[exported(source, 'require_client')]().createRoot(host);
    root.render(React.createElement(button[exported(source, 'Spinner')], {size:'sm'}));
    window.__benchSpinnerRoot = root;
})()`;
