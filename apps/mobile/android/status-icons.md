# Notification status icons

The four 192 px transparent PNGs in `app/src/main/res/drawable-nodpi/ic_status_*.png`
use the `DESIGN.md` success, warning, danger and accent colors. Android scales them
for the notification's large icon slot. Both remote pushes and local activity
notifications use `StatusNotifications` to select the same resource.

White glyph paths come from `packages/icons/src/14/check.svg`, `help-circle.svg`,
`close.svg` and `reply.svg`. The question mark omits the help icon's outer circle
and is enlarged to match the other glyphs optically. Each glyph is centered on a
64-unit circular background and rasterized at 3× resolution.

Capacitor LocalNotifications 9.0.1 loads a large icon with `BitmapFactory`, which
does not decode vector drawables. Its `summaryText` becomes Android subtext only
for group summaries. Android activity notifications therefore use the shared
native renderer directly. Permissions and channels still use LocalNotifications,
and the native tap carries its public intent keys to preserve
`localNotificationActionPerformed`. iPhone keeps LocalNotifications delivery.
