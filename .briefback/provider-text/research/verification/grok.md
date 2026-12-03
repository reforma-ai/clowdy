# Grok

Verdict: unchecked. This candidate is not a passing recipe; other configurations remain untested.

On 2026-12-03, Grok 1.0.98 ran in an empty `/tmp` directory with the existing login and ordinary inherited environment. Standard input contained `Write a title of 3 to 6 words for this message: fix the login redirect on the settings page`:

```sh
/opt/homebrew/bin/grok -p --output-format json --system-prompt 'Reply with one short title only' --no-memory --no-subagents --disable-web-search --permission-mode plan
```

It exited 0 and returned JSON `result: "Fix Settings Login Redirect"`, with `is_error: false` and `duration_ms: 30131`. Contrary to the earlier account of a purchase message, this call succeeded. One model call was reported. The output is parseable, but a 30-second timeout would have interrupted it. An earlier invocation also specified `--no-plan`; it exited 2 immediately because that conflicts with `--permission-mode plan` and made no model call.

The run created a session and prompt history under `~/.grok/sessions` for the temporary directory, including `tool_definitions.json`; this does not show that tools were unusable. It also created a memtrace file and updated the session search database, experiments, bundled files and logs. `grok sessions delete 01a239f6-1ec5-7a53-8e5f-8d737544e5c2` reported deletion; prompt history and other run artifacts may remain. Home's top-level listing also showed changes to `.claude.json`, `.codegraph` and `.zcompdump`; concurrent activity prevents attribution. No new top-level entry was observed.

Not checked: a tool-denial probe, empty tool allow-list, isolation from personal configuration, instruction delivery on the model request, title events, or whether an isolated home can preserve authentication. No compliant command is established.
