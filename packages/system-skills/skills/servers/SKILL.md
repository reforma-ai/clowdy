---
name: servers
description: "How to read and write a project's launch files, .clowdy/launch.json and .claude/launch.json, which list the dev servers and commands Clowdy shows and runs and the links it keeps. Use before adding, editing or explaining a server, a command or a link in them, and when an entry does not show, does not start or reads as unable to run."
---

# Servers, commands and links

Clowdy lists a project's dev servers, the commands it runs and the addresses it wants at hand, from two files at the root of the project folder. The app shows them as "commands and links" in a group of the Info tab; the empty tab of the Browser panel lists the servers and links (a command with no address is not there, it opens a terminal, not a page); the Commands button of the Terminal tab lists the commands and servers. The user starts, stops and opens them there; you write the files.

An entry is one of three things, told apart by what it names:

| The entry has | It is | Play does |
| --- | --- | --- |
| a command and a `port` or a `url` | a **server** | Runs the command, waits until the address answers, then opens it in the Browser panel. |
| a command and neither | a **command** (`bun install`, `bun run build`, `./reforma start`) | Runs the command and shows its terminal. Nothing is waited for and nothing opens in the browser. |
| a `url` and no command | a **link** | Nothing to run: Open loads it in the Browser panel. |

So give a `port` (or a `url`) to what serves a page, and leave both out for what only does work and prints.

## Rules first

1. Two files, JSON with comments (`//`, `/* */`, trailing commas are fine): `.clowdy/launch.json` and `.claude/launch.json` (the file Claude Desktop reads). The app reads both and merges them by `name`; an entry of `.clowdy/launch.json` replaces the same-named entry of the other.
2. Respect an explicit file choice. Use `.clowdy/launch.json` for entries that need Clowdy fields (`inputs`, `envFile`, `${env:NAME}`), and `.claude/launch.json` for plain entries explicitly intended for Claude Desktop. Create the appropriate file if needed. For other plain entries, edit the file that holds the entry or add it to the existing launch file. If both exist or neither exists, prefer `.clowdy/launch.json` for new entries.
3. Nothing runs by itself. Reading, opening a project, making a worktree and editing a file start no command: the user presses Play. Never start a launch entry yourself to show it works; run the command in your own shell if you need to test it.
4. A worktree reads its own copy of each file, and for a file it does not have, the folder's checkout copy. Commands run in the selected checkout on its daemon. Opening a server depends on whether the browser can reach its address. A remote server's loopback address belongs to the remote device.
5. The files are committed and shared: no passwords or tokens in `env`. Put them in an `envFile` that is not committed.
6. Keep every `name` unique across both files. A name is what the app tells servers apart by.

## A server or a command

Both have a command, and Clowdy runs it in a terminal of its own (its output is in the Terminal tab, `Show output` opens it). The only difference is the address: add a `port` and the entry is a server, leave it out and the entry is a command.

```jsonc
{
    "version": "0.0.1",
    "configurations": [
        {
            "name": "web",
            "runtimeExecutable": "bun",
            "runtimeArgs": ["run", "dev"],
            "cwd": "apps/web",
            "port": 5173,
            "env": { "NODE_ENV": "development" }
        },
        { "name": "api", "program": "server.js", "args": ["--watch"], "cwd": "${workspaceFolder}/apps/api", "port": 3000 },
        { "name": "install", "runtimeExecutable": "bun", "runtimeArgs": ["install"] }
    ]
}
```

`web` and `api` are servers; `install` names no address, so it is a command: Play opens its terminal.

### Ask for arguments before starting

Add `inputs` to a command or server and put each `${input:id}` in its own slot in `runtimeArgs` or `args`. Play opens the fields with their configured defaults. The user can change the values and then press Run. Cancel leaves the command idle.

```jsonc
{
    "configurations": [
        {
            "name": "Deploy",
            "runtimeExecutable": "bash",
            "runtimeArgs": ["dev/remote.sh", "deploy", "${input:branch}"],
            "inputs": [{ "id": "branch", "label": "Branch", "default": "${env:CLOWDY_BRANCH}" }]
        }
    ]
}
```

Each field has a unique `id`, a `label`, and an optional text `default`. The special default `${env:CLOWDY_BRANCH}` uses the Git branch of the active checkout or worktree. With a detached HEAD or no Git repository, the field starts empty. Every field needs a value to run the command. The entered values apply to that run and appear as arguments in the terminal. The process can also read `CLOWDY_BRANCH` directly from its environment.

A command's status: it is `running` as soon as its process is alive, and when the process ends the row reads `Finished` (a grey dot) after exit code 0 or after the user stopped it with Ctrl+C, and `Failed` (red) after any other exit code. The terminal keeps the output until the entry is started again or stopped. A server whose process ends the same way reads the same; one that ends before its address answers is told so, and its output is shown.

| Field | Meaning |
| --- | --- |
| `name` | Required. Shown in the app. At most 100 characters. |
| `runtimeExecutable`, `runtimeArgs` | The program and its arguments. Texts and numbers only; no shell, so no pipes, `&&` or quoting tricks. Wrap a shell line as `"runtimeExecutable": "sh", "runtimeArgs": ["-c", "..."]`. |
| `program`, `args` | A script that `node` runs. Use this or `runtimeExecutable`, never both. |
| `port` | The port the server listens on. It is given to the program as `PORT`, and the app looks at it to tell `running` from `starting`. Leave it out for a command that has nothing to open. |
| `cwd` | The folder it runs in, inside the project (`apps/web`, or `${workspaceFolder}/apps/web`). One that leads out of the project is refused. |
| `env` | Extra variables. Names that start with `CLOWDY_` are refused. |
| `url` | The address to open, when it is not `http://localhost:<port>`. For a server it must be on this machine, with the same `port`. An entry with a command and a `url` is a server: Play opens that address. |
| `envFile` and `${env:NAME}` | A port or a url that comes from the environment: see below. |

## A link

An entry with a `url` and no command is a link: a bookmark the project keeps. It is listed with a Link icon and its address, and Open loads it in the Browser panel. It is never started or stopped.

```jsonc
{
    "configurations": [
        { "name": "Docs", "url": "https://docs.example.com/guide" },
        { "name": "Storybook", "url": "http://localhost:6006" }
    ]
}
```

A link may point anywhere (`http` or `https`, no user name or password, path and query kept). One on this machine takes its port from the address, one anywhere else has none. Open works whether or not anything answers there. A link with a `port` that differs from its address is refused.

## A port per worktree

A project that gives each worktree its own port keeps it in a file that is not committed (`.env`). Name it in `envFile` and use the variable in `port` and `url`:

```jsonc
{
    "configurations": [
        {
            "name": "web",
            "runtimeExecutable": "bun",
            "runtimeArgs": ["run", "dev"],
            "envFile": ".env",
            "port": "${env:PORT}",
            "url": "${env:APP_URL}"
        }
    ]
}
```

- A name is looked up in the entry's own `env`, then in `envFile`. The environment of the app is never looked in. A name with no value makes the entry unable to run, and the app says which: `PORT is not set in .env`.
- `envFile` is a dotenv file inside the project: `KEY=value` lines, `#` comments, an optional `export`, single or double quotes, no multiline values. It is read from the worktree itself and never from the folder's checkout: a worktree with no `.env` of its own reads `.env does not exist`, and the fix is to make that file (the project's worktree setup is the place for it).
- `${env:NAME}` works in `port` and `url` only; anywhere else it stays as written.

## A launcher: a command and a link

A command that starts something in the background and exits (`./reforma start` brings up docker, then `app.localtest.me` answers) has no port to look at and no process to keep, so it is a command, and the address it makes reachable is a link beside it. Write both:

```jsonc
{
    "configurations": [
        { "name": "start", "runtimeExecutable": "./reforma", "runtimeArgs": ["start"] },
        { "name": "App", "url": "https://app.localtest.me" }
    ]
}
```

Play on `start` shows its terminal and ends as `Finished`; Open on `App` loads the address. Do not give such a command a `url` of an address that is not on this machine, and do not invent a `port` for it: a `port` that nothing answers keeps it `Starting`.

## When the app says it cannot run

An entry that cannot run shows `This entry can’t run` or the reason; a file that cannot be read shows `Couldn’t read <file>` with its reason, and the other file is still listed. The reason is the fix:

| Reason | Fix |
| --- | --- |
| `Not valid JSON: ...` | A syntax error in the file. |
| `No command: set runtimeExecutable or program` | The entry has no `url` either; add a command, or a `url` for a link. |
| `Use runtimeExecutable or program, not both` | Keep one. |
| `runtimeArgs needs runtimeExecutable`, `args needs program` | The arguments name no program. |
| `port must be a whole number from 1 to 65535` | Write a number, or `${env:NAME}`. |
| `cwd leads out of the project folder`, `The folder apps/x does not exist` | Point `cwd` at a folder of the project that exists. |
| `url must be on this machine, at localhost`, `url needs port to be set too`, `The port of url is not port` | A server's `url` is `http://localhost:<its port>`; an address elsewhere is a link, with no command. |
| `PORT is not set in .env`, `.env does not exist`, `envFile leads out of the project folder` | The variable or the file is missing; fix the file or the name. |
| `Port 3000 is in use by ...` | Another program holds the port. The app can open it but not start or stop it; stop the other program or change the port. |
| `Not answering on port 3000 yet` | The program runs but nothing listens on `port`. Check that it reads `PORT`, or fix `port`. |

The app reads the files again every couple of seconds while a list is on screen, so a fix shows by itself. Tell the user where to look (the Browser tab, Info or the Commands button of the Terminal tab) and to press Play; do not claim a server runs until the app says `Running`, nor that a command worked until its terminal says so.

## Example

The user asks for the API, a build command and a link to the staging board. Read both files. If only `.claude/launch.json` exists, add the plain entries there. Write `api` to `.clowdy/launch.json` instead if it needs `${env:...}`. Give `api` its `port`, and give `build` none. Tell the user: "Added `api`, `build` and a link to the board. Open the Browser tab and press Play on `api` to open it in the browser, or Play on `build` to watch its output in the terminal."
