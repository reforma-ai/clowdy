# Live initial context baseline

All probes use explicit engine, provider-selected model, Default role, the current Clowdy project/worktree, unchanged settings, and the same brief: "Reply with exactly OK. Do not call tools or delegate work." Each is a fresh thread with no attachments or linked tasks. This measures current real configuration, not an isolated empty project or a controlled comparison between provider models. No disabled provider was enabled.

| Provider | Thread ID | Provider-reported input | Output | Last context | Context used |
|---|---|---:|---:|---:|---:|
| Codex (gpt-6.2-sol, medium) | cht_01M98N18TT14ZXA5R2HCR3X2XY | 32,647 | 5 | 32,652 / 475,000 | 6.87% |
| Claude Code (provider default) | cht_01M98N18VPTRBXZ19NX5B8BM50 | 44,684 | 4 | 44,688 / 1,000,000 | 4.47% |
| Copilot (provider default) | cht_01M98N18WR5A32P1CM1A2MRAM9 | 32,532 | 5 | 32,469 / 922,000 | 3.52% |
| Antigravity (provider default) | cht_01M98N18XP556D883HCBJS98FW | 26,054 | 70 | 26,124 / 1,048,576 | 2.49% |

All four runs succeeded and answered OK. Read-only SQLite query on live daemon's runs table, filtering the four chat IDs and root runs, returned exit 0. Usage is the run's reported cumulative token accounting, not independently attributable to a single provider request. The final context reading includes output and can differ from the usage counter (Copilot). Other provider models were not reported in the run records. No disabled or uninstalled provider was measured. Source skill files: 20,640 + 7,140 = 27,780 bytes. This is not a token count. The contribution of Clowdy versus native tools, MCP and other prompt parts is not independently measured.

Task: CLO-630.
