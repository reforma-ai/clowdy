# Start a chat from the local CLI

The local CLI is a preview. It starts a new chat on the device where the command runs and returns the reply to your terminal or script. You can open the chat in its Space later.

## Find the command

Use a Clowdy release that includes this feature. The daemon writes the launcher at startup and updates it when its bundle changes. The launcher uses Clowdy's bundled Bun.

On **macOS**, start Clowdy, then run this from Terminal. You can quit the app before calling the command since its daemon keeps running. After a reboot, open Clowdy to start the daemon again.

```sh
"$HOME/Library/Application Support/Clowdy/daemon/bin/clowdy" spaces --json
```

On **Windows**, start Clowdy, then run this from PowerShell. The daemon keeps working after you quit Clowdy. After a reboot, open Clowdy to start it again.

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

Use an ID returned by `spaces` and an agent installed and signed in on this device. In the examples, `clowdy` stands for the launcher above or a shell alias for it.

```sh
clowdy run --space PROJECT_ID --agent codex --prompt "Summarize this project" --json
```

Use `--prompt-file PATH` to read a file or `--prompt-file -` to read standard input. The command waits for the run to finish, up to 600 seconds by default. Change the limit with `--timeout SECONDS`. The normal text output is the agent's reply. `--json` writes one JSON object with `result.chatId`, `result.runId`, `result.status` and `result.text` on success.

Use `--events` to receive JSON Lines while the command waits. Each line has a `type`. `started` identifies the chat and run, `status` reports the run state, `item` carries a transcript item, and `result` is the final record. An item can be sent more than once as it changes. Identify it by `item.id`. The stream can contain prompts and tool data from the chat.

Exit codes are `0` for success, `1` if the daemon refuses the run, the run fails or waiting ends before completion, `2` for invalid arguments and `4` when the local daemon cannot be reached. If the chat needs input, open it in Clowdy to continue. Closing the client or reaching its timeout leaves the chat available in Clowdy. A failed command includes the chat ID if the chat was created.
