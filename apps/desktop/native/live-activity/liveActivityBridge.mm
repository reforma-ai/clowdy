// Thin N-API bridge into `ActivityBridge.swift` (`ActivityKit` Live Activities on macOS 27.3+).
#include <node_api.h>
#include <stdbool.h>
#include <stdint.h>
#include <string>

typedef void (*ClowdyAvailabilityCallback)(bool available, void *context);

extern "C" {
bool clowdy_live_activity_available(void);
void clowdy_live_activity_watch_availability(ClowdyAvailabilityCallback callback, void *context);
void clowdy_live_activity_update(
    bool visible,
    int32_t working,
    int32_t unread,
    int32_t attention,
    int32_t drafts,
    const char *headline,
    const char *groupsJson,
    double countdownFrom, double countdownAt,
    bool refreshAlertCountdown, double alertCountdownFrom, double alertCountdownAt);
bool clowdy_live_activity_notify(
    const char *kind,
    const char *title,
    const char *body,
    const char *projectName,
    int32_t projectHue,
    bool projectPersonal,
    const char *projectIconPath,
    const char *projectId,
    const char *chatId,
    double countdownFrom, double countdownAt);
void clowdy_live_activity_dismiss(const char *source);
void clowdy_live_activity_end(bool blocking);
}

static napi_threadsafe_function gAvailabilityTsfn = nullptr;

static void callAvailabilityJs(napi_env env, napi_value jsCallback, void *context, void *data) {
    bool *availablePtr = static_cast<bool *>(data);
    bool available = availablePtr ? *availablePtr : false;
    delete availablePtr;
    if (!env || !jsCallback) return;
    napi_value global, arg, result;
    napi_get_global(env, &global);
    napi_get_boolean(env, available, &arg);
    napi_call_function(env, global, jsCallback, 1, &arg, &result);
}

static void onNativeAvailability(bool available, void *context) {
    if (!gAvailabilityTsfn) return;
    bool *payload = new bool(available);
    if (napi_call_threadsafe_function(gAvailabilityTsfn, payload, napi_tsfn_nonblocking) != napi_ok) {
        delete payload;
    }
}

static void stopAvailabilityWatch() {
    clowdy_live_activity_watch_availability(nullptr, nullptr);
    if (gAvailabilityTsfn) {
        napi_release_threadsafe_function(gAvailabilityTsfn, napi_tsfn_release);
        gAvailabilityTsfn = nullptr;
    }
}

static bool getBoolProp(napi_env env, napi_value obj, const char *name, bool fallback) {
    napi_value val;
    if (napi_get_named_property(env, obj, name, &val) != napi_ok) return fallback;
    bool result = fallback;
    if (napi_get_value_bool(env, val, &result) != napi_ok) return fallback;
    return result;
}

static int32_t getIntProp(napi_env env, napi_value obj, const char *name) {
    napi_value val;
    if (napi_get_named_property(env, obj, name, &val) != napi_ok) return 0;
    int32_t result = 0;
    if (napi_get_value_int32(env, val, &result) != napi_ok) return 0;
    return result;
}

struct Countdown {
    double from;
    double at;
};

static Countdown getCountdown(napi_env env, napi_value obj, const char *name) {
    napi_value value, field;
    napi_valuetype kind;
    Countdown countdown{};
    if (napi_get_named_property(env, obj, name, &value) != napi_ok ||
        napi_typeof(env, value, &kind) != napi_ok || kind != napi_object ||
        napi_get_named_property(env, value, "from", &field) != napi_ok ||
        napi_get_value_double(env, field, &countdown.from) != napi_ok ||
        napi_get_named_property(env, value, "at", &field) != napi_ok ||
        napi_get_value_double(env, field, &countdown.at) != napi_ok) return {};
    return countdown;
}

static std::string getStringProp(napi_env env, napi_value obj, const char *name) {
    napi_value val;
    if (napi_get_named_property(env, obj, name, &val) != napi_ok) return "";
    napi_valuetype kind;
    if (napi_typeof(env, val, &kind) != napi_ok || kind != napi_string) return "";
    size_t len = 0;
    if (napi_get_value_string_utf8(env, val, nullptr, 0, &len) != napi_ok) return "";
    std::string out(len, '\0');
    size_t copied = 0;
    napi_get_value_string_utf8(env, val, out.data(), len + 1, &copied);
    out.resize(copied);
    return out;
}

static napi_value IsAvailable(napi_env env, napi_callback_info info) {
    napi_value result;
    napi_get_boolean(env, clowdy_live_activity_available(), &result);
    return result;
}

static napi_value Update(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    if (argc < 1) return nullptr;
    napi_valuetype kind;
    if (napi_typeof(env, argv[0], &kind) != napi_ok || kind != napi_object) return nullptr;

    bool visible = getBoolProp(env, argv[0], "visible", false);
    int32_t working = getIntProp(env, argv[0], "working");
    int32_t unread = getIntProp(env, argv[0], "unread");
    int32_t attention = getIntProp(env, argv[0], "attention");
    int32_t drafts = getIntProp(env, argv[0], "drafts");
    std::string headline = getStringProp(env, argv[0], "headline");
    std::string groupsJson = getStringProp(env, argv[0], "groupsJson");
    Countdown countdown = getCountdown(env, argv[0], "autoAnswer");
    Countdown alertCountdown = getCountdown(env, argv[0], "alertAutoAnswer");
    bool refreshAlert = false;
    napi_has_named_property(env, argv[0], "alertAutoAnswer", &refreshAlert);

    clowdy_live_activity_update(
        visible, working, unread, attention, drafts, headline.c_str(), groupsJson.c_str(),
        countdown.from, countdown.at, refreshAlert, alertCountdown.from, alertCountdown.at);
    return nullptr;
}

static napi_value Notify(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    napi_value result;
    napi_valuetype kind;
    if (argc < 1 || napi_typeof(env, argv[0], &kind) != napi_ok || kind != napi_object) {
        napi_get_boolean(env, false, &result);
        return result;
    }

    std::string alertKind = getStringProp(env, argv[0], "kind");
    if (alertKind.empty()) alertKind = "completion";
    std::string title = getStringProp(env, argv[0], "title");
    std::string body = getStringProp(env, argv[0], "body");
    std::string projectName = getStringProp(env, argv[0], "projectName");
    napi_value vHue;
    int32_t projectHue = -1;
    if (napi_get_named_property(env, argv[0], "projectHue", &vHue) == napi_ok) {
        int32_t val = -1;
        if (napi_get_value_int32(env, vHue, &val) == napi_ok) projectHue = val;
    }
    bool projectPersonal = getBoolProp(env, argv[0], "projectPersonal", false);
    std::string projectIconPath = getStringProp(env, argv[0], "projectIconPath");
    std::string projectId = getStringProp(env, argv[0], "projectId");
    std::string chatId = getStringProp(env, argv[0], "chatId");
    Countdown countdown = getCountdown(env, argv[0], "autoAnswer");

    bool shown = clowdy_live_activity_notify(
        alertKind.c_str(),
        title.c_str(),
        body.c_str(),
        projectName.c_str(),
        projectHue,
        projectPersonal,
        projectIconPath.c_str(),
        projectId.c_str(),
        chatId.c_str(),
        countdown.from,
        countdown.at);
    napi_get_boolean(env, shown, &result);
    return result;
}

static napi_value StopWatchAvailability(napi_env env, napi_callback_info info) {
    stopAvailabilityWatch();
    return nullptr;
}

static napi_value WatchAvailability(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    napi_valuetype kind;
    if (argc < 1 || napi_typeof(env, argv[0], &kind) != napi_ok || kind != napi_function) {
        return nullptr;
    }

    stopAvailabilityWatch();
    napi_value name;
    napi_create_string_utf8(env, "live-activity-availability", NAPI_AUTO_LENGTH, &name);
    if (napi_create_threadsafe_function(
            env, argv[0], nullptr, name, 0, 1, nullptr, nullptr, nullptr, callAvailabilityJs, &gAvailabilityTsfn) !=
        napi_ok) {
        gAvailabilityTsfn = nullptr;
        return nullptr;
    }
    napi_unref_threadsafe_function(env, gAvailabilityTsfn);
    clowdy_live_activity_watch_availability(onNativeAvailability, nullptr);

    napi_value stopFn;
    napi_create_function(env, "stop", NAPI_AUTO_LENGTH, StopWatchAvailability, nullptr, &stopFn);
    return stopFn;
}

static napi_value Dismiss(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    std::string source = "island";
    if (argc >= 1) {
        napi_valuetype kind;
        if (napi_typeof(env, argv[0], &kind) == napi_ok && kind == napi_string) {
            size_t len = 0;
            napi_get_value_string_utf8(env, argv[0], nullptr, 0, &len);
            if (len > 0) {
                std::string buf(len + 1, '\0');
                size_t copied = 0;
                napi_get_value_string_utf8(env, argv[0], &buf[0], buf.size(), &copied);
                buf.resize(copied);
                source = std::move(buf);
            }
        }
    }
    clowdy_live_activity_dismiss(source.c_str());
    return nullptr;
}

static napi_value End(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    bool blocking = false;
    if (argc >= 1) napi_get_value_bool(env, argv[0], &blocking);
    clowdy_live_activity_end(blocking);
    return nullptr;
}

static napi_value Init(napi_env env, napi_value exports) {
    napi_value isAvailableFn, updateFn, notifyFn, watchFn, dismissFn, endFn;
    napi_create_function(env, "isAvailable", NAPI_AUTO_LENGTH, IsAvailable, nullptr, &isAvailableFn);
    napi_create_function(env, "update", NAPI_AUTO_LENGTH, Update, nullptr, &updateFn);
    napi_create_function(env, "notify", NAPI_AUTO_LENGTH, Notify, nullptr, &notifyFn);
    napi_create_function(env, "watchAvailability", NAPI_AUTO_LENGTH, WatchAvailability, nullptr, &watchFn);
    napi_create_function(env, "dismiss", NAPI_AUTO_LENGTH, Dismiss, nullptr, &dismissFn);
    napi_create_function(env, "end", NAPI_AUTO_LENGTH, End, nullptr, &endFn);
    napi_set_named_property(env, exports, "isAvailable", isAvailableFn);
    napi_set_named_property(env, exports, "update", updateFn);
    napi_set_named_property(env, exports, "notify", notifyFn);
    napi_set_named_property(env, exports, "watchAvailability", watchFn);
    napi_set_named_property(env, exports, "dismiss", dismissFn);
    napi_set_named_property(env, exports, "end", endFn);
    return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
