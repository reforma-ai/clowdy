# Working on Clowdy's own repository

Load this when working on Clowdy itself. Before editing or running a check that could affect the running app, confirm which sources, build output, and data it uses. A Clowdy checkout can be separate from the installed app. The daemon also copies bundled skills at startup, so editing the source Markdown does not change a loaded copy.

The user uses the app while you change its source. Replacing the running build can kill it; a broken build leaves the user with nothing.

## Rules

1. **Never replace files of the running build.** Do not edit, rebuild in place or delete the daemon and app sources the running instance uses, its build output or its data directory. Do not stop, restart or kill the running app or daemon.
2. **Isolate changes that would affect the running instance.** Use a separate checkout if the running instance consumes the files you need to change. Run checks in scratch paths when their output would otherwise overwrite live files. Give delegated workers the isolated path.
3. **Build a candidate when the check needs one.** Use the project's build command and write the output outside the running build. Identify the candidate by its path and short commit.
4. **Verify the candidate**, not the running app. If you start it, give it its own scratch data directory and port: two daemons must never share one database, and a candidate must never touch the user's live data.
5. **Follow Delivery** when the target checkout is safe to update. If merging would change files the running instance consumes, leave the candidate separate and explain what needs to happen before delivery.
6. **Say when stored data changes.** Migration or changed schema: back up first; the old version may not read the new data.

Keep delegated writers on disjoint paths and name the actual checkout in each brief.

## Handing over

If you built a candidate for the user to try, tell them what changed, what you checked, where it is, and how to start it. Call out any stored data changes or irreversible steps that apply.

## Example

User: "Make the Agents screen show how long each run has been going.".

1. The running app uses this checkout in development. Create a separate worktree at `/work/clowdy-run-timer` and install dependencies there.
2. Plan: CLW-41 renderer change (Owns `apps/desktop/src/renderer/agents/**`), CLW-42 daemon field if needed (Owns `apps/daemon/src/runs/**`).
3. Make both changes by absolute paths under `/work/clowdy-run-timer`; the checkout the app runs from stays untouched.
4. Build the candidate in the copy; exercise the screen against a scratch daemon; record what you saw.
5. Report: candidate at `/work/clowdy-run-timer`, no data changes; the user closes the app and starts the candidate to try it.
