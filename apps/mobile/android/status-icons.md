# Notification status dots

Android chat notifications render a small 8 dp status dot before the status line
(`Finished`, `Replied`, `Needs your answer`, `Failed`) inside a
`NotificationCompat.DecoratedCustomViewStyle` layout, instead of using Android's
large icon slot. Both remote FCM pushes and local activity notifications use
`StatusNotifications` to render the same collapsed and expanded views.

The three oval drawables in `app/src/main/res/drawable/ic_status_dot_*.xml`
match the desktop `StatusDot` palette from `DESIGN.md` and `theme.css`:

- `completion` and `reply` use `status_warning` (`#D9A441`)
- `attention` uses `status_accent` (`#6D6AF8` in light mode, `#8C8AFA` in night mode)
- `failure` uses `status_danger` (`#D96C5F`)

`StatusNotifications` still sets `contentTitle`, `contentText`, and `subText` on
the builder so system surfaces (Wear OS, Android Auto, collapsed notification
groups, and lock-screen summaries) receive plain notification text while the
shade shows the decorated inline dot layout. Permissions and channels still use
LocalNotifications, and the native tap carries its public intent keys to
preserve `localNotificationActionPerformed`. iPhone keeps LocalNotifications
delivery.
