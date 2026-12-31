I read the 23 issues that came in since the last release. Most of them are one problem in different words.

```clowdy-ui
{@body const issues = [{id:412,title:"Crash when a file is renamed twice",area:"Watcher",state:"Bug"},{id:408,title:"Watcher misses files on network drives",area:"Watcher",state:"Bug"},{id:405,title:"Add a quiet mode",area:"CLI",state:"Idea"},{id:399,title:"Docs show the old config",area:"Docs",state:"Bug"},{id:397,title:"Watch several folders at once",area:"Watcher",state:"Idea"}]}
{@body const [state,setState] = DIL.useState("All")}
{@body const shown = issues.filter(issue => state === "All" || issue.state === state)}

<box gap={3}>
  <row justify="between" align="center" wrap="wrap" gap={2}>
    <title>{shown.length} worth a look</title>
    <segmented-control aria-label="Kind" value={state} onChange={setState} options={[{value:"All",label:"All"},{value:"Bug",label:"Bugs"},{value:"Idea",label:"Ideas"}]}/>
  </row>
  <table>
    <table-row><table-cell>**Issue**</table-cell><table-cell>**Area**</table-cell><table-cell>**Kind**</table-cell></table-row>
    {#each shown as issue}<table-row><table-cell>{issue.title}</table-cell><table-cell>{issue.area}</table-cell><table-cell>{#if issue.state === "Bug"}<badge color="danger">Bug</badge>{:else}<badge>Idea</badge>{/if}</table-cell></table-row>{/each}
  </table>
</box>
```

The crash and the missed files have the same cause: the watcher trusts the first event it gets.

```mermaid
flowchart LR
    A[File changes] --> B[Watcher]
    B --> C{Seen before?}
    C -->|Yes| D[Skipped]
    C -->|No| E[Rebuild]
    D -.->|Renamed twice| F[Crash]
```

I would fix #412 first, since it closes #408 as well. Should I start?
