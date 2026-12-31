# Interactive demo

The real app on made-up data, for the website. Nothing in it is a screenshot: it runs the same renderer (`packages/app`) as the desktop app, with
daemons and an account that live in memory. A visitor can switch Spaces and chats, answer questions, read diffs, open menus and Settings.
The demo makes no requests outside its own folder, and it keeps nothing between visits.

## Put it on a page

`bun run build` makes `dist/`, a static folder with relative addresses. Host it anywhere, on the site's own origin or another one, and add the element:

```html
<script type="module" src="/demo/clowdy-demo.js"></script>
<clowdy-demo></clowdy-demo>
```

It is a custom element, so React, Vue, Astro and plain HTML use it the same way. It loads the app when it comes near the screen and sets its own height.
A wide page shows the desktop window, scaled to fit. Below 760 px it shows the app as it is on a phone.

| Attribute | What it does |
| --- | --- |
| `theme` | `light` or `dark`. Without it the demo follows the system. Can change later |
| `chat` | The chat on show first. Can change later |
| `lang` | The language of the interface, such as `es`. English without it |
| `label` | The name of the frame for screen readers |
| `src` | The address of `app.html`, when it is not beside the script |

A page can lead the visitor with its own buttons:

```js
const demo = document.querySelector('clowdy-demo');

demo.addEventListener('ready', () => console.log(demo.chats)); // [{ id, title }]
demo.show('cht_pricing');
```

`dist/index.html` is a sample page with such buttons. The demo leaves the page's focus and scroll position alone until the visitor clicks inside.

Two things about the host:

- On another origin than the page, `clowdy-demo.js` needs the header `Access-Control-Allow-Origin`, as every module script does.
- When the folder is on the site's own origin, send `Content-Security-Policy: sandbox allow-scripts allow-forms; frame-ancestors 'self'` with `preview-frame.html`
  and `Content-Security-Policy: sandbox allow-scripts; frame-ancestors 'self'` with `opendil/frame.html`. The app's own servers do. Both pages run what they are given, so
  nobody else should be able to frame them. `preview-frame.html` also refuses to work outside a sandbox.

## What is in it

| Space | Chat | Shows |
| --- | --- | --- |
| Orbit | `cht_launch` | Claude at work with sub-agents, threads on Codex and Cursor, and work progress. It finishes in about 40 seconds |
| Orbit | `cht_pricing` | A question with live mockups |
| Orbit | `cht_import` | Three questions, one with several answers |
| Orbit | `cht_revenue` | A chart with a filter, a table and a calculator in the answers |
| Orbit | `cht_views` | A worktree with commits and changes that are not committed |
| Orbit | `cht_sso` | An open pull request whose checks finish in a minute |
| Orbit | `cht_timezone` | A merged pull request and its deploy |
| Orbit, Build server | `cht_postgres` | A command that waits for approval |
| Orbit, Build server | `cht_load` | Commands in the background |
| Orbit, Build server | `cht_cache` | A pull request with a failed test |
| Orbit, Mac mini | `cht_ios` | A finished build |
| Storefront | `cht_checkout` | A working HTML mockup in an answer |
| Storefront | `cht_art` | Generated images |
| Storefront | `cht_cart` | The browser before and after a fix, a GitLab merge request |
| Storefront | `cht_catalog` | A run that failed |
| Tidepool | `cht_release` | A release pipeline |
| Tidepool | `cht_triage` | A table with a filter and a diagram |
| Personal | `cht_lisbon`, `cht_wifi` | Everyday questions, a timeline |

The side panel has diffs, files, documents, tasks, a terminal with a few commands and a browser with the pages of the running servers. What needs a real
repository, such as opening a pull request, says that it is not in the demo.

## Work on it

```sh
bun run dev      # http://localhost:5277/ and /app.html?chat=cht_sso&theme=dark
bun run build
bun run check    # opens the build in Chrome and visits every chat
bun run test
```

The build compiles the message catalogs first, which takes minutes. Set `CLOWDY_DEMO_KEEP_MESSAGES=1` to keep the last ones while only the demo changes.

| Path | What |
| --- | --- |
| `src/scenario` | The people, code, chats and tasks. `live.ts` is what moves by itself |
| `src/runtime` | `DemoTransport` (a device: `FixtureTransport` with working trees of its own), the account, and what the frame does differently |
| `src/embed` | The `<clowdy-demo>` element |

The page is public. Every company, person, address and line of code in the scenario is invented, and has to stay so.
