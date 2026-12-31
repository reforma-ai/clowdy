# Capacitor discovers plugin annotations and method names through reflection.
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * extends com.getcapacitor.Plugin {
    @com.getcapacitor.PluginMethod <methods>;
}
-keep class app.clowdy.mobile.ClowdyNativePlugin { *; }
-keep class app.clowdy.mobile.ClowdyUpdatesPlugin { *; }

# ClowdyNativePlugin checks FirebaseApp.getApps(Context) via reflection before calling PushNotifications.register().
-keep class com.google.firebase.FirebaseApp {
    public static java.util.List getApps(android.content.Context);
}
