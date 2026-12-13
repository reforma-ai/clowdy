# Worktree setup

Add `.clowdy/config.json` at the root of a Git repository to share setup for new Clowdy worktrees. Commit the config so anyone working in the repository can use it.

```json
{
    "worktree": {
        "files": [".env"],
        "init": "bun install"
    }
}
```

Replace `bun install` with your project's setup command. To run several commands in order, set `init` to an array such as `["bun install", "bun run build"]`. Both `files` and `init` are optional. The config also accepts JSON with comments and trailing commas.

## Files to copy

Clowdy copies these files from the folder's usual checkout to the same paths in the new worktree. Use relative paths such as `config/local.json`, or put a `*` in the last part of a path, as in `.env*`. Missing files are skipped and existing files in the worktree are kept.

Commit the list of paths and keep the local files themselves out of Git when they contain credentials or other private values.

## How the file and Worktree settings work together

Clowdy looks for the config in the new worktree first. If the file is absent there, it looks in the folder's usual checkout.

1. It copies the files listed in **Worktree settings** and `worktree.files`, skipping duplicate paths.
2. It runs the **Command** from **Worktree settings**, if set.
3. It runs `worktree.init` in the order listed.

Commands run from the new worktree's root. If you move a command from **Worktree settings** to the config, clear the original field to keep it from running twice. Set the base branch in **Worktree settings**.

Clowdy runs setup when it prepares a worktree it created. Saving setup options does not rerun them in an already prepared worktree.
