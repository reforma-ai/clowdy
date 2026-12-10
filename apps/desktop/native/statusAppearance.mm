// The appearance the menu bar gives this app's status item. Since Big Sur the menu bar picks light or dark from the
// wallpaper under it, independently of the system and app themes, and only the status button's own effective
// appearance knows which. `watch(listener)` calls `listener('dark' | 'light')` now and on every change, and returns a
// stop function; it returns undefined while the app has no status item. Public AppKit only: NSApp's windows, the
// NSStatusBarButton in one of them, and key-value observing of `effectiveAppearance`.
#import <AppKit/AppKit.h>
#include <node_api.h>

@interface ClowdyAppearanceObserver : NSObject
@property(nonatomic) napi_env env;
@property(nonatomic) napi_ref callback;
// Strong on purpose: AppKit throws when an observed object deallocates with observers still registered, so the button
// outlives the observation, which `stop` (or the function's finalizer) ends.
@property(nonatomic, strong) NSStatusBarButton *button;
@property(nonatomic, copy) NSString *last;
@end

static NSStatusBarButton *statusButton(NSView *view) {
    if ([view isKindOfClass:NSStatusBarButton.class]) return (NSStatusBarButton *)view;
    for (NSView *child in view.subviews) {
        NSStatusBarButton *button = statusButton(child);
        if (button) return button;
    }
    return nil;
}

@implementation ClowdyAppearanceObserver
- (void)report {
    NSStatusBarButton *button = self.button;
    if (!button || !self.callback) return;
    NSAppearanceName match = [button.effectiveAppearance
        bestMatchFromAppearancesWithNames:@[ NSAppearanceNameAqua, NSAppearanceNameDarkAqua ]];
    NSString *name = [match isEqualToString:NSAppearanceNameDarkAqua] ? @"dark" : @"light";
    if ([name isEqualToString:self.last]) return;
    self.last = name;
    napi_env env = self.env;
    napi_handle_scope scope;
    napi_open_handle_scope(env, &scope);
    napi_value fn, global, value, result;
    napi_create_string_utf8(env, name.UTF8String, NAPI_AUTO_LENGTH, &value);
    napi_get_reference_value(env, self.callback, &fn);
    napi_get_global(env, &global);
    // A callback scope, since this may run from a bare main-queue block: it drains microtasks and sends a throw from
    // the listener to the uncaught exception handler instead of leaving it pending.
    napi_make_callback(env, nullptr, global, fn, 1, &value, &result);
    napi_close_handle_scope(env, scope);
}
- (void)observeValueForKeyPath:(NSString *)keyPath
                      ofObject:(id)object
                        change:(NSDictionary *)change
                       context:(void *)context {
    // AppKit may report from inside drawing; tell JavaScript on the next turn of the main loop.
    dispatch_async(dispatch_get_main_queue(), ^{
      [self report];
    });
}
// Safe to call twice and after the env is gone: the second call finds nothing left to release.
- (void)stop {
    NSStatusBarButton *button = self.button;
    if (button) [button removeObserver:self forKeyPath:@"effectiveAppearance"];
    self.button = nil;
    if (self.callback) napi_delete_reference(self.env, self.callback);
    self.callback = nullptr;
}
@end

static napi_value stop(napi_env env, napi_callback_info info) {
    void *data;
    napi_get_cb_info(env, info, nullptr, nullptr, nullptr, &data);
    [(__bridge ClowdyAppearanceObserver *)data stop];
    return nullptr;
}

// The stop function owns the observer: released when the function is collected or the env is torn down, which also
// stops observing if JavaScript never called `stop`.
static void release(napi_env env, void *data, void *hint) {
    ClowdyAppearanceObserver *observer = (__bridge_transfer ClowdyAppearanceObserver *)data;
    [observer stop];
}

static napi_value watch(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    napi_valuetype type;
    if (argc != 1 || napi_typeof(env, args[0], &type) != napi_ok || type != napi_function) {
        napi_throw_type_error(env, nullptr, "Expected a callback");
        return nullptr;
    }
    NSStatusBarButton *button = nil;
    for (NSWindow *window in NSApp.windows) {
        button = statusButton(window.contentView);
        if (button) break;
    }
    napi_value undefined;
    napi_get_undefined(env, &undefined);
    if (!button) return undefined;

    ClowdyAppearanceObserver *observer = [ClowdyAppearanceObserver new];
    observer.env = env;
    observer.button = button;
    napi_ref callback;
    napi_create_reference(env, args[0], 1, &callback);
    observer.callback = callback;
    [button addObserver:observer forKeyPath:@"effectiveAppearance" options:0 context:nullptr];
    [observer report];

    napi_value result;
    void *owned = (__bridge_retained void *)observer;
    napi_create_function(env, "stop", NAPI_AUTO_LENGTH, stop, owned, &result);
    napi_add_finalizer(env, result, owned, release, nullptr, nullptr);
    return result;
}

NAPI_MODULE_INIT() {
    napi_value fn;
    napi_create_function(env, "watch", NAPI_AUTO_LENGTH, watch, nullptr, &fn);
    napi_set_named_property(env, exports, "watch", fn);
    return exports;
}
