# Open new chats smoothly after the first send

Parent task CLO-1261. The chat opens when the daemon accepts the first message. Its history can still be loading. The center composer moves into the conversation dock on that transition.

## CLO-1263 · Send and open

- [x] Keep the draft as the sidebar row until the send succeeds. Match the creation event and command response to the draft on the selected device.
- [x] Start history loading without blocking navigation. Retain first-message animation, draft recovery, and the current selection if the user leaves during the send.
- [x] Exercise a delayed create response, a delayed send response, and an unresolved history request.

Implementation `b40d6c9c3`. Older daemons omit the creation request ID, so the list can only associate their chat with the draft once the create response arrives.

## CLO-1262 · Composer transition

- [x] Animate the composer surface into its dock at handoff. Open directly when the browser cannot animate or reduced motion is enabled.
- [x] Inspect the rendered transition at wide and narrow widths and check the reduced-motion path.

The fixture render passed at 1440 and 820 px. The composer stayed on its horizontal grid while moving down in 280 ms. The 820 px reduced-motion run opened without a transition.
