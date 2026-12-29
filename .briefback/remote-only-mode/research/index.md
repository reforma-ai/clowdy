# Remote-only mode: research

## What exists

- `cloudOnly` (`packages/app/src/stores/RootStore.ts`) runs the app with no local daemon. Only `createWebRoot` sets it, so it means two things at once: "no device here" (no primary session, no local choice) and "this is a web page" (web account pages, client confirmation, no native browser, no SSH).
- "Connect to remote devices" is the opposite switch: a file in the desktop main process (`remote-devices-paused`), IPC in `BACKEND_CHANNELS`, applied by `applyRemoteDevicesPaused`.
- The window still needs this computer's daemon without local work: it says which machine of the account this computer is (`backends.worker`, else it would list itself as another device), keeps the built-in browser settings, and answers the update offer whether it is idle.
- Remote access off (`controllerRequired = false`) gives every client access `none` (`backend/machines/workspaceGrants.ts`), so nobody can start work here through the account.
- Two services start agents with nobody asking: `CiRuns.sweep` and `PrTriageService.pollOnce`. A run at work, a workflow and a pending autopilot step are what `claimServerUpdate` already counts as busy (`runs/service.ts`).
- Dev servers run as terminals, so `TerminalService` holds both. `TerminalInfo.busy` tells a shell at its prompt from one with a command.
- Personal Space: the web runs it on any device (`58ddbcd254`). The desktop refuses it in one place, `disableRemoteReason` in `features/agents/Screen.tsx`.

## Constraints

- The desktop main process and preload ship with the shell, the renderer and the daemon with the OTA bundle. A new bundle can meet an old shell, so the option shows only when the bridge has the new call.
- A new command needs an entry in `BACKEND_WORKSPACE_COMMAND_POLICY`.
- `deviceBranches.test.ts` limits code that asks whether a device is this computer.
