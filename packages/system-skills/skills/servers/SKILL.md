---
name: servers
description: "How to read and write a project's launch files, .clowdy/launch.json and .claude/launch.json, which list the dev servers Clowdy shows and runs and the links it keeps. Use before adding, editing or explaining a server or a link in them, and when a server does not show, does not start or reads as unable to run."
---

# Servers and links

Clowdy lists a project's dev servers, and the addresses it wants at hand, from two files at the root of the project folder. The app shows them on the empty tab of the Browser panel, in the Servers menu of the Browser toolbar and in a Servers group of the Info tab. The user starts, stops and opens them there; you write the files.

## Rules first

1. Two files, JSON with comments (`//`, `/* */`, trailing commas are fine): `.clowdy/launch.json` and `.claude/launch.json` (the file Claude Desktop reads). The app reads both and merges them by `name`; an entry of `.clowdy/launch.json` replaces the same-named entry of the other.
2. Write `.clowdy/launch.json` for anything that uses a Clowdy field (`envFile`, `${env:NAME}`). Write `.claude/launch.json` only for a plain entry the user also wants in Claude Desktop. Edit the file that already holds the entry; make a new file only when neither exists.
3. Nothing runs by itself. Reading, opening a project, making a worktree and editing a file start no command: the user presses Play. Never start a launch entry yourself to show it works; run the command in your own shell if you need to test it.
4. A worktree reads its own copy of each file, and for a file it does not have, the folder's checkout copy. A server always runs in the worktree. Servers work on this computer only; on a remote host the app says so and lists nothing.
5. The files are committed and shared: no passwords or tokens in `env`. Put them in an `envFile` that is not committed.
6. Keep every `name` unique across both files. A name is what the app tells servers apart by.

## A server

A server has a command, and Clowdy runs it in a terminal of its own (its output is in the Terminal tab, `Show output` opens it).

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
        { "name": "api", "program": "server.js", "args": ["--watch"], "cwd": "${workspaceFolder}/apps/api", "port": 3000 }
    ]
}
```

| Field | Meaning |
| --- | --- |
| `name` | Required. Shown in the app. At most 100 characters. |
| `runtimeExecutable`, `runtimeArgs` | The program and its arguments. Texts and numbers only; no shell, so no pipes, `&&` or quoting tricks. Wrap a shell line as `"runtimeExecutable": "sh", "runtimeArgs": ["-c", "..."]`. |
| `program`, `args` | A script that `node` runs. Use this or `runtimeExecutable`, never both. |
| `port` | The port the server listens on. It is given to the program as `PORT`, and the app looks at it to tell `running` from `starting`. Leave it out for a server with nothing to open. |
| `cwd` | The folder it runs in, inside the project (`apps/web`, or `${workspaceFolder}/apps/web`). One that leads out of the project is refused. |
| `env` | Extra variables. Names that start with `CLOWDY_` are refused. |
| `url` | The address to open, when it is not `http://localhost:<port>`. For a server it must be on this machine, with the same `port`. |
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

The app reads the files again every couple of seconds while a server list is on screen, so a fix shows by itself. Tell the user where to look (the Browser tab or Info) and to press Play; do not claim a server runs until the app says `Running`.

## Example

The user asks for the API and a link to the staging board. Read both files; if only `.claude/launch.json` exists, add the server there. Write the link and anything that needs `${env:...}` to `.clowdy/launch.json`. Tell the user: "Added `api` and a link to the board. Open the Browser tab, press Play on `api`."
