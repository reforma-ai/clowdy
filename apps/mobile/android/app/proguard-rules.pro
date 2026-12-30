# Capacitor discovers plugin annotations and method names through reflection.
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * extends com.getcapacitor.Plugin {
    @com.getcapacitor.PluginMethod <methods>;
}
-keep class app.clowdy.mobile.ClowdyNativePlugin { *; }
-keep class app.clowdy.mobile.ClowdyUpdatesPlugin { *; }
