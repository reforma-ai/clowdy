# Android notification Space icons and status dots

Android chat notifications use `NotificationCompat.MessagingStyle` paired with a
hidden long-lived per-chat `ShortcutInfoCompat` (`SURFACE_LAUNCHER` excluded) so
Android 11–16 replaces the left app launcher icon with the Space's circular
avatar and badges it with the small Clowdy monochrome icon (`ic_stat_clowdy`).

Both remote FCM data pushes and foreground local notifications share
`StatusNotifications` and read Space avatars from `SpaceNotificationIcons`:

- When the mobile app connects, `spaceIconCache.ts` eagerly rasterizes each
  Space's 128×128 circular PNG (uploaded image, project favicon, backend Space
  icon, Personal Home glyph, or colored initial) and caches it in
  `filesDir/space-icons/<sha256>.png` keyed by `(machineId, projectId)` and
  fallback `("", projectId)`.
- If a background push arrives for a Space that has not synced yet,
  `SpaceNotificationIcons.loadOrFallback` renders a deterministic circular
  initial matching `ProjectIcon.tsx` (`hsl(hash(spaceName) % 360, 52%, 78%)`
  with `#26212A` text).

The status line (`● Finished`, `● Replied`, `● Needs your answer`, `● Failed`)
prepends a colored dot using `ForegroundColorSpan` with the `DESIGN.md` palette:

- `completion` and `reply` use `status_warning` (`#D9A441`)
- `attention` uses `status_accent` (`#6D6AF8` in light mode, `#8C8AFA` in night mode)
- `failure` uses `status_danger` (`#D96C5F`)

Non-chat notifications (`ssh-approval`) stay on
`NotificationCompat.DecoratedCustomViewStyle` with Clowdy's launcher icon and
the 8 dp oval drawable (`ic_status_dot_accent`), since they belong to no Space.

`StatusNotifications` still sets `contentTitle`, `contentText`, and `subText` on
the builder so system surfaces (Wear OS, Android Auto, collapsed notification
groups, and lock-screen summaries) receive plain notification text. Permissions
and channels still use LocalNotifications, and the native tap carries its public
intent keys to preserve `localNotificationActionPerformed`.
