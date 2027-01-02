# Android notification Space icons and status dots

Android chat notifications on API 28+ use `NotificationCompat.MessagingStyle`
paired with a published long-lived per-chat conversation `ShortcutInfoCompat`
(`LocusIdCompat` plus `android.shortcut.conversation`, without `SURFACE_LAUNCHER`
exclusion) so Android 11–16 promotes the notification to `ConversationLayout`,
replacing the top-left app launcher icon with the Space's circular avatar and
showing Android's small app corner badge. Dynamic conversation shortcuts are
removed when a chat notification is cancelled (`StatusNotifications.remove`) or
swiped away (`StatusNotificationDismissReceiver`), and all dynamic and cached
conversation shortcuts are cleared on sign-out (`clearStatusNotifications`) so
chat titles and stale status dots do not linger in the launcher.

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

Because Android's `MessagingStyle` strips or contrast-overrides `ForegroundColorSpan`
on message text, `SpaceNotificationIcons.withStatusDot` composites the colored
status dot (with a transparent cutout halo) onto the upper-right of the Space
avatar bitmap, clear of Android's bottom-right app badge, using the `DESIGN.md`
palette:

- `completion` and `reply` use `status_warning` (`#D9A441`)
- `attention` uses `status_accent` (`#6D6AF8` in light mode, `#8C8AFA` in night mode)
- `failure` uses `status_danger` (`#D96C5F`)

Non-chat notifications (`ssh-approval`) and Android 8.0–8.1 (API 26–27, where
platform `MessagingStyle` does not display `Person` avatars) stay on
`NotificationCompat.DecoratedCustomViewStyle` with Clowdy's launcher icon and
the 8 dp oval status dot drawables (`ic_status_dot_*`).

`StatusNotifications` still sets `contentTitle`, `contentText`, and `subText` on
the builder so system surfaces (Wear OS, Android Auto, collapsed notification
groups, and lock-screen summaries) receive plain notification text. Permissions
and channels still use LocalNotifications, and the native tap carries its public
intent keys to preserve `localNotificationActionPerformed`.
