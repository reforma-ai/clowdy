# Run Clowdy chats from the local CLI

The local CLI is a preview. It asks the daemon on this device to start a new chat and returns the reply to your terminal or script. The Clowdy window can stay closed, and you can open the chat in its Space later.

## Install the command on macOS or Windows

In a Clowdy build that includes the CLI installer, open **Settings → About → Install CLI**. Quit and reopen your terminal app, then run `clowdy spaces --json`. The installed command can start the local daemon on demand using the app's cached bundle and bundled Bun. Startup after a reboot still needs verification on packaged macOS and Windows builds.

Installation is per user. On macOS it adds the launcher directory to the configuration of your login shell (zsh, Bash or fish). On Windows it adds the directory to your user PATH. If you move Clowdy to another folder, install the command again from the new location.

## Run the launcher by path

The daemon writes the launcher at startup and refreshes it when its bundle changes. Use these paths if you prefer to call the launcher directly or your desktop release does not include the installer. Start Clowdy once after a reboot before calling the direct launcher on macOS or Windows.

On **macOS**, run this from Terminal.

```sh
"$HOME/Library/Application Support/Clowdy/daemon/bin/clowdy" spaces --json
```

On **Windows**, run this from PowerShell.

```powershell
& "$env:LOCALAPPDATA\Clowdy\daemon\bin\clowdy.cmd" spaces --json
```

On **Linux**, start the [Linux server daemon](../apps/daemon/server/README.md) if stopped. A server with its user service enabled can start with the system.

```sh
clowdy-server start
"$HOME/.local/share/clowdy/daemon/bin/clowdy" spaces --json
```

For a deployment with a custom daemon directory, set `CLOWDY_DATA_DIR` to that directory and call the launcher from its `bin` folder. To use a short command in your shell, alias just the launcher. The daemon's `bin` folder also provides the Git wrappers used by agents.

## Run a chat

Replace `PROJECT_ID` with an ID returned by `spaces --json` and select an agent installed and signed in on this device. Call `clowdy` from PATH or use your launcher path.

```sh
clowdy run --space PROJECT_ID --agent codex --prompt "Summarize this project" --json
```

The command waits for the run to finish, up to 600 seconds by default. Change the limit with `--timeout SECONDS`. The normal text output is the agent's reply. `--json` writes one JSON object with `result.chatId`, `result.runId`, `result.status` and `result.text` on success.

## Capture run events as JSON Lines

Use `--events` to write a stream of JSON objects to standard output, one per line. Save that output to a file or read it line by line from another program. `--prompt-file PATH` reads a prompt from a file, and `--prompt-file -` reads it from standard input.

```sh
clowdy run --space PROJECT_ID --agent codex \
  --prompt-file task.md --events > run.jsonl
```

Each record has a `type`. `started` identifies the chat and run, `status` reports the run state, `item` carries a transcript item, and `result` is the final record. Item updates share an `item.id`. Keep the last record for each ID to get the latest state of each item. The stream can include prompts, agent replies, and tool calls.

These example records use placeholder IDs and show only the reply text in the final result.

```jsonl
{"type":"started","chatId":"c1","runId":"r1"}
{"type":"status","status":"succeeded"}
{"type":"result","ok":true,"result":{"text":"Done"}}
```

For an evaluation, start with one representative task and check which fields your evaluator needs. If it reads an agent's native session log, map the fields it uses to the events Clowdy provides. If it only scores the final answer, `--json` provides a single result.

Exit codes are `0` for success, `1` if the daemon refuses the run, the run fails or waiting ends before completion, `2` for invalid arguments and `4` when the local daemon cannot be reached. If the chat needs input, open it in Clowdy to continue. Closing the client or reaching its timeout leaves the chat available in Clowdy. A failed command includes the chat ID if the chat was created.

## Start in the background and collect the reply later

Use `--detach` when another process will monitor the chat. The command prints the chat ID as soon as the daemon accepts the prompt. Add `--json` to receive both the chat and run IDs.

```sh
CHAT_ID=$(clowdy run --space PROJECT_ID --agent codex --prompt-file task.md --detach)
clowdy status --space PROJECT_ID --chat "$CHAT_ID" --json
clowdy wait --space PROJECT_ID --chat "$CHAT_ID" --json
```

`status` reports the current run state or `not_started` for a chat without a run. A successful status lookup exits with `0` even if the run failed. `wait` returns the stored reply once the run finishes. It keeps waiting while the run has background work and stops early if the agent needs your input. With `--events`, it reports new events from the time it connects and ends with the result. You can call `wait` again after it times out or the script disconnects.

## Continue a chat from a script

After the chat finishes, use `send` with the same Space and chat IDs to submit another prompt to the conversation. `send` waits for the new reply by default and supports the same output, timeout, and detach options as `run`.

```sh
clowdy send --space PROJECT_ID --chat "$CHAT_ID" --prompt-file follow-up.md --json
```

Send follow-ups in sequence. `send` refuses a chat whose run is active or whose message queue is non-empty, leaving the existing work alone. The chat keeps its run ID across turns. `status` and `wait` follow the latest turn, so collect the reply you need before sending the next prompt.

## JSON Lines, JSON-RPC and integrations

JSON Lines puts one JSON value on each line. JSON-RPC defines how a client calls a method and receives a result or error. The local CLI calls the daemon over loopback HTTP and reads run events over Server-Sent Events (SSE), then emits the JSON Lines shown above. The daemon uses JSON-RPC over standard input and output when it communicates with an ACP agent.

A local MCP server could expose these chat commands to other clients and add operations such as starting a child thread. Per-run isolation is also a separate proposal. Example profiles include a reviewer with read-only repository access and a developer with writes limited to a dedicated worktree.
