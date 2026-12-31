# System chat notifications on mobile

Feature task `CLO-1216`.

Clowdy's native app currently rejects foreground notifications in the Capacitor bridge and shows an in-app notification over the chat instead. Local notifications already support both platforms. The app never requests permission through its current activity flow, so a native-only delivery path needs an explicit permission action.

- [x] `CLO-1218`: Deliver eligible activity events through system notifications on Android and iOS. Use existing chat scope and open-chat preferences. Check permission before scheduling and handle notification taps. Verify delivery and suppression with focused tests.
- [x] `CLO-1217`: Show permission in the existing Notifications page on native mobile. Request permission only from the user action. Verify rendered settings at phone widths.

Remote push while the app is suspended is tracked in `CLO-1154`. This change uses events delivered to the running app.

Verified the system notification route, permission checks, settings, and notification taps with 70 focused tests. Independent review caught Android's exact-alarm default and the need to wait for the project catalog on a cold-start tap. Checked the permission UI in a browser fixture at 360 and 414 CSS pixels. The Android release APK and unsigned iOS device archive both contain the same production web bundle. System presentation on a physical device remains unverified.
