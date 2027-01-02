# Dismiss completed CI cards

CLO-1340. The Source Control panel in the reported chat showed open PR #167, merged PR #163 whose CI had passed, and a successful Release Stable run. The daemon retains completed results until the user next writes in that chat. The Source Control list initially keeps a merged PR outside its archive whenever the daemon returns its CI.

The close control acknowledges a finished CI result. It preserves PR links, GitHub history and updates for a new CI attempt. An open PR stays visible. A merged PR that is only visible because of its completed CI returns to Archived PR. A standalone completed workflow leaves the list. Pending or still-settling results remain visible.

- [x] CLO-1341. Dismiss a single completed CI card through the daemon and expose the device capability. Cover grouped source runs, scope, and repeated requests.
- [x] CLO-1342. Add the close control to eligible Source Control cards and verify that the reported combination leaves only the open PR at the top. Check desktop keyboard, hover, and phone layout.

Delivered on next as 6057010ad and 141f75aba. The targeted daemon and app checks, both typechecks, and Chromium desktop and phone fixture checks passed. The source chat was inspected without dismissing its cards. See PR #167.
