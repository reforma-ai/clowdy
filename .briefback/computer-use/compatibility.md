# CUA API compatibility

Source: the user-provided `cua_repl` TypeScript API and examples in parent chat item sequence 599, with `getTab({url}, {browser: "iab"})` at sequence 623 and persistent-session behavior at sequences 621–627. Baseline: `639449913a463fee3001e200639ca7a931d4ff76`. “Partial” means different signature, output, semantics or lifecycle; it is not parity.

| Contract | Baseline | Required outcome and qualification |
| --- | --- | --- |
| `cua.getState({emit?})` | Missing | Inventory apps and available browser targets independently, reporting backend failures |
| `cua.getApp(name/path/bundleId)` | Partial: returns object, no initial observation | Bind selected app, emit initial state where available; screenshot and coordinates must remain available when AX fails |
| `cua.listApps({emit?})` | Partial: text, not `AppInfo[]` | Return structured app info; honor observation output behavior |
| `cua.getBrowser({id?,url?})`, `listBrowsers`, `listTabs`, `getTab(reference,{browser?})`, `createBrowserTab(browserId,url?,options?)` | Missing except parameterless `getTab` returning current facade | Select and create actual embedded tabs with supported options; explicit error for unavailable providers, unresolved or ambiguous selection, or unsupported options |
| `App/Tab.getAXState({emit?,disableDiffing?})` | Browser partial, native only `getState` | Numbered current refs, compatible options, state output/diff semantics; explicit limitations where native diff not implemented |
| `getScreenshot({emit?})`, `getAXStateAndScreenshot` | Non-compatible `screenshot` path; native AX prerequisite | Return bytes/regions as documented and emit image via supported CLI delivery; selected native window screenshot independent of AX |
| `click(number|[x,y], {mouseButton?,clickCount?,key?,durationMs?})` | Browser partially compatible; native element-only string IDs | Both numeric AX indices and window-relative coordinates; target bound and options honored or explicitly refused |
| `drag(from,to)` | Browser present, native absent | Target-bound coordinate drag and mouse release on failure; unsupported options reported |
| `scroll(target,direction,distance?)` | Browser partial; native different argument order | Match signatures and direction aliases; target-bound native scroll, pages/pixels differentiated |
| `selectText(index,text,options?)`, `setValue(index,value)`, `performSecondaryAction(index,action)` | Browser setValue partial, others absent; native absent | Exact semantics where supported; explicit errors otherwise |
| `App.pressKey(key,options?)`, `typeText(text,index?)`, `paste(text,options?)` | Incompatible element-first type/key; no paste | Focused or index-specific target only where safely identified; supported duration/format or explicit refusal |
| `Tab.pressKey(index|null,key,options?)`, `typeText(index|null,text)`, `paste(index|null,text,options?)` | Two methods partial; no paste | Correct argument order and documented result/unsupported behavior |
| Tab `goto/back/forward/reload/close/markDeliverable/markHandoff` and `id` | Navigation partial; id and close/marks absent | Real tab lifecycle, no implicit closure of existing user pages; explicit unimplemented methods |
| `cua.computer.target`, launch_app, optional Windows/Linux | Missing | macOS target; unsupported optional backends reported without emulation |
| Persistent bindings, title/code/history, 30-minute idle | Implemented with session cap and error reset; emission differs | Preserve tested state isolation and existing browser authorization; validate actual output including `emit:false` and image bytes |

The API returns image bytes or screenshot regions rather than only a file path; a CLI text response and history thumbnail are separate from actual model image delivery. Automatic initial observation and `nodeRepl.write/emitImage` behavior are also part of the supplied experience and need separate verification. No blanket compatibility claim is made until each row passes its real backend and output tests.
