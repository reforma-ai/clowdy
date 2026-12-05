# Visible browser handoff check

This check needs the user's explicit approval for a visible, focused Clowdy window and physical mouse input. It has not been run. Use a disposable profile and daemon, a new chat, and the local fixture below. Do not use a signed-in website or enter credentials.

1. From the project root, start the fixture in a separate terminal:

   ```sh
   bun -e 'Bun.serve({hostname:"127.0.0.1",port:43751,fetch:()=>new Response(Bun.file(".briefback/clo-281-browser-automation/checks/visible-handoff.html"),{headers:{"content-type":"text/html"}})}); console.log("Fixture: http://127.0.0.1:43751/")'
   ```

   If the port is occupied, stop and choose another port in both the command and prompt. Start a separate Clowdy instance with its own daemon data and Electron profile; do not restart or replace the running app. Open a new local chat with browser control available.
2. Ask the agent: `Open http://127.0.0.1:43751/, then call tab.requestUserTakeover("user_requested", "Click Confirm once, then choose Done") and stop.` The embedded page should appear and its control bar should say **Handed off to you** with a **Done** button. The agent cursor should be hidden.
3. While the handoff is pending, ask the agent to call `await tab.goto("http://127.0.0.1:43751/")` in a new browser call. The attempt should be refused as paused and must not navigate the tab. Then click **Confirm** once in the embedded page. The page should say **Confirm clicks: 1**. No later agent action should change the count while the handoff is pending.
4. Click **Done**, then ask the agent to call `await tab.goto("http://127.0.0.1:43751/")` using the exact same URL and read the page. It should regain control of the same tab without reloading and report **Confirm clicks: 1**. Stop the disposable app and fixture server after recording the outcome.

Record the app revision, operating system, provider, whether the user saw the stated controls and counts, and any error or unexpected input. Do not include screenshots of private pages. This check does not resolve the accepted navigation/input race, cross-origin frame authorization or the separate global-pointer attribution gap.
