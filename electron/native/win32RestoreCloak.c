/*
 * win32RestoreCloak.c — Zero-dependency Node-API (N-API) Win32 helper for Chud Code.
 *
 * Eliminates Chromium/Electron's ~12-20ms pure-white (#FFFFFF) frame flash when restoring a
 * minimized window on Windows 11. Even with backgroundColor set dark and backgroundThrottling
 * disabled, Chromium's DesktopWindowTreeHostWin suspends DirectComposition on SIZE_MINIMIZED
 * and briefly exposes an un-composited white surface while re-binding the DComp swapchain on
 * restore. Synchronously cloaking the HWND via DWMWA_CLOAK right as Windows restores it (and
 * uncloaking 60ms later via a native WM_TIMER once DirectComposition has presented) keeps the
 * transition 100% flash-free without touching WS_EX_LAYERED or breaking taskbar previews.
 *
 * Resolves napi_* from GetModuleHandleA(NULL) so the .node works identically in electron.exe,
 * renamed Chud Code.exe, and node.exe with no node-gyp or external libraries required.
 */

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <dwmapi.h>
#include <commctrl.h>
#include <stdint.h>
#include <stdlib.h>

#pragma comment(lib, "user32.lib")
#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "comctl32.lib")

typedef struct napi_env__* napi_env;
typedef struct napi_value__* napi_value;
typedef struct napi_callback_info__* napi_callback_info;
typedef int napi_status;
typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);

typedef napi_status (*fn_get_cb_info)(napi_env, napi_callback_info, size_t*, napi_value*, napi_value*, void**);
typedef napi_status (*fn_get_buffer_info)(napi_env, napi_value, void**, size_t*);
typedef napi_status (*fn_get_value_int32)(napi_env, napi_value, int32_t*);
typedef napi_status (*fn_create_int32)(napi_env, int32_t, napi_value*);
typedef napi_status (*fn_create_function)(napi_env, const char*, size_t, napi_callback, void*, napi_value*);
typedef napi_status (*fn_set_named_property)(napi_env, napi_value, const char*, napi_value);

static fn_get_cb_info p_get_cb_info;
static fn_get_buffer_info p_get_buffer_info;
static fn_get_value_int32 p_get_value_int32;
static fn_create_int32 p_create_int32;
static fn_create_function p_create_function;
static fn_set_named_property p_set_named_property;

static const UINT_PTR SUBCLASS_ID = 0x43485544; /* 'CHUD' */
static const UINT_PTR TIMER_UNCLOAK = 0x43480001;
static const UINT_PTR TIMER_FAILSAFE = 0x43480002;
static const DWORD DWMWA_CLOAK_ATTR = 13;
static const DWORD DWMWA_DARK_MODE_ATTR = 20;

typedef struct {
    BOOL cloaked;
    BOOL wasIconic;
    UINT uncloakMs;
    UINT failsafeMs;
    int32_t cloakCount;
} CloakState;

static HWND hwnd_from_arg(napi_env env, napi_value val) {
    void* data = NULL;
    size_t len = 0;
    if (p_get_buffer_info(env, val, &data, &len) != 0 || !data) return NULL;
    if (len >= 8) return (HWND)(uintptr_t)(*(uint64_t*)data);
    if (len >= 4) return (HWND)(uintptr_t)(*(uint32_t*)data);
    return NULL;
}

static void apply_cloak(HWND hWnd, CloakState* st, BOOL cloak) {
    if (!st || st->cloaked == cloak) return;
    BOOL attrVal = cloak ? TRUE : FALSE;
    DwmSetWindowAttribute(hWnd, DWMWA_CLOAK_ATTR, &attrVal, sizeof(attrVal));
    st->cloaked = cloak;
    if (cloak) {
        st->cloakCount++;
        SetTimer(hWnd, TIMER_UNCLOAK, st->uncloakMs, NULL);
        SetTimer(hWnd, TIMER_FAILSAFE, st->failsafeMs, NULL);
    } else {
        KillTimer(hWnd, TIMER_UNCLOAK);
        KillTimer(hWnd, TIMER_FAILSAFE);
    }
}

static LRESULT CALLBACK cloak_subclass_proc(
    HWND hWnd, UINT uMsg, WPARAM wParam, LPARAM lParam,
    UINT_PTR uIdSubclass, DWORD_PTR dwRefData)
{
    CloakState* st = (CloakState*)(uintptr_t)dwRefData;
    if (st) {
        switch (uMsg) {
            case WM_SYSCOMMAND: {
                WPARAM cmd = wParam & 0xFFF0;
                if ((cmd == SC_RESTORE || cmd == SC_MAXIMIZE) && (IsIconic(hWnd) || st->wasIconic)) {
                    apply_cloak(hWnd, st, TRUE);
                }
                break;
            }
            case WM_WINDOWPOSCHANGING: {
                /* Catches ShowWindow(SW_RESTORE/SW_SHOWMAXIMIZED), Alt-Tab restore, Win+D, BrowserWindow.restore(). */
                WINDOWPOS* wp = (WINDOWPOS*)lParam;
                if (wp && (IsIconic(hWnd) || st->wasIconic) && !st->cloaked) {
                    BOOL isHiding = (wp->flags & SWP_HIDEWINDOW) != 0;
                    BOOL hasRestoredSize = ((wp->flags & SWP_NOSIZE) == 0 && wp->cx > 200 && wp->cy > 200);
                    BOOL isShowing = (wp->flags & SWP_SHOWWINDOW) != 0;
                    if (!isHiding && (hasRestoredSize || isShowing)) {
                        apply_cloak(hWnd, st, TRUE);
                    }
                }
                break;
            }
            case WM_SIZE: {
                if (wParam == SIZE_MINIMIZED) {
                    st->wasIconic = TRUE;
                    /* Ensure no stale cloak/timer lingers while minimized so taskbar thumbnails work normally. */
                    if (st->cloaked) apply_cloak(hWnd, st, FALSE);
                } else if (wParam == SIZE_RESTORED || wParam == SIZE_MAXIMIZED) {
                    if (st->wasIconic && !st->cloaked) {
                        apply_cloak(hWnd, st, TRUE);
                    }
                    st->wasIconic = FALSE;
                }
                break;
            }
            case WM_TIMER: {
                if (wParam == TIMER_UNCLOAK || wParam == TIMER_FAILSAFE) {
                    if (st->cloaked) {
                        apply_cloak(hWnd, st, FALSE);
                    } else {
                        KillTimer(hWnd, wParam);
                    }
                    return 0;
                }
                break;
            }
            case WM_NCDESTROY: {
                KillTimer(hWnd, TIMER_UNCLOAK);
                KillTimer(hWnd, TIMER_FAILSAFE);
                RemoveWindowSubclass(hWnd, cloak_subclass_proc, uIdSubclass);
                free(st);
                return DefSubclassProc(hWnd, uMsg, wParam, lParam);
            }
        }
    }
    return DefSubclassProc(hWnd, uMsg, wParam, lParam);
}

static napi_value js_install(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2];
    p_get_cb_info(env, info, &argc, argv, NULL, NULL);
    HWND hwnd = argc >= 1 ? hwnd_from_arg(env, argv[0]) : NULL;
    int32_t uncloakMs = 60;
    if (argc >= 2) p_get_value_int32(env, argv[1], &uncloakMs);
    if (uncloakMs < 16) uncloakMs = 16;
    if (uncloakMs > 250) uncloakMs = 250;

    if (!hwnd || !IsWindow(hwnd)) {
        napi_value out;
        p_create_int32(env, 0, &out);
        return out;
    }

    /* Update existing state if already installed on this HWND. */
    DWORD_PTR existingRef = 0;
    if (GetWindowSubclass(hwnd, cloak_subclass_proc, SUBCLASS_ID, &existingRef) && existingRef) {
        CloakState* existing = (CloakState*)(uintptr_t)existingRef;
        existing->uncloakMs = (UINT)uncloakMs;
        napi_value out;
        p_create_int32(env, 1, &out);
        return out;
    }

    CloakState* st = (CloakState*)calloc(1, sizeof(CloakState));
    if (!st) {
        napi_value out;
        p_create_int32(env, 0, &out);
        return out;
    }
    st->cloaked = FALSE;
    st->wasIconic = IsIconic(hwnd);
    st->uncloakMs = (UINT)uncloakMs;
    st->failsafeMs = 300;
    st->cloakCount = 0;

    BOOL ok = SetWindowSubclass(hwnd, cloak_subclass_proc, SUBCLASS_ID, (DWORD_PTR)(uintptr_t)st);
    if (!ok) {
        free(st);
    } else {
        BOOL dark = TRUE;
        DwmSetWindowAttribute(hwnd, DWMWA_DARK_MODE_ATTR, &dark, sizeof(dark));
    }

    napi_value out;
    p_create_int32(env, ok ? 1 : 0, &out);
    return out;
}

static napi_value js_remove(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    p_get_cb_info(env, info, &argc, argv, NULL, NULL);
    HWND hwnd = argc >= 1 ? hwnd_from_arg(env, argv[0]) : NULL;
    int32_t removed = 0;
    if (hwnd && IsWindow(hwnd)) {
        DWORD_PTR ref = 0;
        if (GetWindowSubclass(hwnd, cloak_subclass_proc, SUBCLASS_ID, &ref)) {
            CloakState* st = (CloakState*)(uintptr_t)ref;
            if (st && st->cloaked) apply_cloak(hwnd, st, FALSE);
            KillTimer(hwnd, TIMER_UNCLOAK);
            KillTimer(hwnd, TIMER_FAILSAFE);
            if (RemoveWindowSubclass(hwnd, cloak_subclass_proc, SUBCLASS_ID)) {
                free(st);
                removed = 1;
            }
        }
    }
    napi_value out;
    p_create_int32(env, removed, &out);
    return out;
}

static napi_value js_get_cloak_count(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    p_get_cb_info(env, info, &argc, argv, NULL, NULL);
    HWND hwnd = argc >= 1 ? hwnd_from_arg(env, argv[0]) : NULL;
    int32_t count = 0;
    if (hwnd && IsWindow(hwnd)) {
        DWORD_PTR ref = 0;
        if (GetWindowSubclass(hwnd, cloak_subclass_proc, SUBCLASS_ID, &ref) && ref) {
            CloakState* st = (CloakState*)(uintptr_t)ref;
            count = st->cloakCount;
        }
    }
    napi_value out;
    p_create_int32(env, count, &out);
    return out;
}

__declspec(dllexport) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
    HMODULE host = GetModuleHandleA(NULL);
    p_get_cb_info = (fn_get_cb_info)GetProcAddress(host, "napi_get_cb_info");
    p_get_buffer_info = (fn_get_buffer_info)GetProcAddress(host, "napi_get_buffer_info");
    p_get_value_int32 = (fn_get_value_int32)GetProcAddress(host, "napi_get_value_int32");
    p_create_int32 = (fn_create_int32)GetProcAddress(host, "napi_create_int32");
    p_create_function = (fn_create_function)GetProcAddress(host, "napi_create_function");
    p_set_named_property = (fn_set_named_property)GetProcAddress(host, "napi_set_named_property");
    if (!p_get_cb_info || !p_get_buffer_info || !p_get_value_int32 ||
        !p_create_int32 || !p_create_function || !p_set_named_property) {
        return exports;
    }

    napi_value fn;
    p_create_function(env, "install", (size_t)-1, js_install, NULL, &fn);
    p_set_named_property(env, exports, "install", fn);

    p_create_function(env, "remove", (size_t)-1, js_remove, NULL, &fn);
    p_set_named_property(env, exports, "remove", fn);

    p_create_function(env, "getCloakCount", (size_t)-1, js_get_cloak_count, NULL, &fn);
    p_set_named_property(env, exports, "getCloakCount", fn);

    return exports;
}
