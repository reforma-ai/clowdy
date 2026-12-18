// Thin N-API bridge into `ActivityBridge.swift` (`ActivityKit` Live Activities on macOS 27.3+).
#include <node_api.h>
#include <stdbool.h>
#include <stdint.h>
#include <string>

extern "C" {
bool clowdy_live_activity_available(void);
void clowdy_live_activity_update(
    bool visible,
    int32_t working,
    int32_t unread,
    int32_t attention,
    int32_t drafts,
    const char *headline,
    const char *entriesJson);
void clowdy_live_activity_end(bool blocking);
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
    std::string entriesJson = getStringProp(env, argv[0], "entriesJson");

    clowdy_live_activity_update(
        visible, working, unread, attention, drafts, headline.c_str(), entriesJson.c_str());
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
    napi_value isAvailableFn, updateFn, endFn;
    napi_create_function(env, "isAvailable", NAPI_AUTO_LENGTH, IsAvailable, nullptr, &isAvailableFn);
    napi_create_function(env, "update", NAPI_AUTO_LENGTH, Update, nullptr, &updateFn);
    napi_create_function(env, "end", NAPI_AUTO_LENGTH, End, nullptr, &endFn);
    napi_set_named_property(env, exports, "isAvailable", isAvailableFn);
    napi_set_named_property(env, exports, "update", updateFn);
    napi_set_named_property(env, exports, "end", endFn);
    return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
