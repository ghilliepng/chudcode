/*
 * heavyGate.c — Zero-dependency Node-API helper for Gaming Mode (electron/heavyGate.ts).
 *
 * Every process a chat starts lives in a Windows job object, which its children join whatever script,
 * detachment or dead parent lies between. The job reports each new process to a completion port. A
 * thread here reads that port, and stops a process at its start if it could be a build or an in-game
 * test (judged by its name, and for shells by a word in the command line, before anything is stopped).
 * What it really is, and when it may run, is decided in TypeScript.
 *
 * The stop is a "process state change": Windows undoes it by itself when its handle closes, so a crash
 * of the process this runs in can't leave anything frozen. Where Windows doesn't have it (before 11),
 * a plain suspend does the job.
 *
 * Handles cross into JavaScript as numbers. Resolves napi_* from the running exe, like
 * win32RestoreCloak.c, so no node-gyp is needed.
 */

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#pragma comment(lib, "user32.lib")

/** Checked by heavyGate.ts: goes up with every change of what these functions take or give. */
#define GATE_VERSION 1

/* ── Node-API ─────────────────────────────────────────────────────────────── */

typedef struct napi_env__* napi_env;
typedef struct napi_value__* napi_value;
typedef struct napi_callback_info__* napi_callback_info;
typedef struct napi_tsfn__* napi_tsfn;
typedef int napi_status;
typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);
typedef void (*napi_tsfn_call)(napi_env env, napi_value fn, void* context, void* data);

#define NAPI_LIST(X) \
    X(napi_get_cb_info, (napi_env, napi_callback_info, size_t*, napi_value*, napi_value*, void**)) \
    X(napi_get_value_double, (napi_env, napi_value, double*)) \
    X(napi_get_value_bool, (napi_env, napi_value, uint8_t*)) \
    X(napi_get_value_string_utf16, (napi_env, napi_value, wchar_t*, size_t, size_t*)) \
    X(napi_get_array_length, (napi_env, napi_value, uint32_t*)) \
    X(napi_get_element, (napi_env, napi_value, uint32_t, napi_value*)) \
    X(napi_create_double, (napi_env, double, napi_value*)) \
    X(napi_create_string_utf16, (napi_env, const wchar_t*, size_t, napi_value*)) \
    X(napi_create_object, (napi_env, napi_value*)) \
    X(napi_create_array, (napi_env, napi_value*)) \
    X(napi_set_element, (napi_env, napi_value, uint32_t, napi_value)) \
    X(napi_set_named_property, (napi_env, napi_value, const char*, napi_value)) \
    X(napi_create_function, (napi_env, const char*, size_t, napi_callback, void*, napi_value*)) \
    X(napi_get_null, (napi_env, napi_value*)) \
    X(napi_get_undefined, (napi_env, napi_value*)) \
    X(napi_call_function, (napi_env, napi_value, napi_value, size_t, const napi_value*, napi_value*)) \
    X(napi_create_threadsafe_function, (napi_env, napi_value, napi_value, napi_value, size_t, size_t, void*, void*, void*, napi_tsfn_call, napi_tsfn*)) \
    X(napi_call_threadsafe_function, (napi_tsfn, void*, int))

#define DECLARE(name, args) typedef napi_status (*fn_##name) args; static fn_##name p_##name;
NAPI_LIST(DECLARE)

#define MAX_ARGS 6
static size_t args_of(napi_env env, napi_callback_info info, napi_value* argv) {
    size_t argc = MAX_ARGS;
    p_napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    return argc < MAX_ARGS ? argc : MAX_ARGS;
}
static double num_arg(napi_env env, napi_value v) {
    double d = 0;
    p_napi_get_value_double(env, v, &d);
    return d;
}
static HANDLE handle_arg(napi_env env, napi_value v) { return (HANDLE)(uintptr_t)(uint64_t)num_arg(env, v); }
static BOOL bool_arg(napi_env env, napi_value v) {
    uint8_t b = 0;
    p_napi_get_value_bool(env, v, &b);
    return b != 0;
}
static napi_value num(napi_env env, double d) {
    napi_value v;
    p_napi_create_double(env, d, &v);
    return v;
}
static napi_value handle_num(napi_env env, HANDLE h) { return num(env, (double)(uintptr_t)h); }
static napi_value text(napi_env env, const wchar_t* s) {
    napi_value v;
    p_napi_create_string_utf16(env, s ? s : L"", s ? wcslen(s) : 0, &v);
    return v;
}
static void put(napi_env env, napi_value o, const char* key, napi_value v) { p_napi_set_named_property(env, o, key, v); }

/* ── ntdll ────────────────────────────────────────────────────────────────── */

typedef LONG NTSTATUS;
typedef struct { USHORT Length, MaximumLength; PWSTR Buffer; } USTR;
typedef struct { NTSTATUS ExitStatus; PVOID Peb; ULONG_PTR Affinity; LONG Priority; ULONG_PTR Pid, ParentPid; } BASIC_INFO;

static NTSTATUS (NTAPI* p_NtQueryInformationProcess)(HANDLE, int, PVOID, ULONG, PULONG);
static NTSTATUS (NTAPI* p_NtSuspendProcess)(HANDLE);
static NTSTATUS (NTAPI* p_NtResumeProcess)(HANDLE);
static NTSTATUS (NTAPI* p_NtCreateProcessStateChange)(PHANDLE, ACCESS_MASK, PVOID, HANDLE, ULONG64);
static NTSTATUS (NTAPI* p_NtChangeProcessState)(HANDLE, HANDLE, int, PVOID, SIZE_T, ULONG64);

/* ── Looking at a process ─────────────────────────────────────────────────── */

#define MAX_PATH_LONG 2048
#define MAX_COMMAND 32768
#define MAX_ENV_BYTES (512 * 1024)

typedef struct {
    double key;
    DWORD pid, ppid;
    double created;
    HANDLE proc;   /* open for as long as TypeScript wants it */
    HANDLE freeze; /* closing it lets the process run */
    BOOL game;
    wchar_t image[MAX_PATH_LONG];
    wchar_t parentImage[MAX_PATH_LONG];
    wchar_t desktop[256];
    wchar_t leases[1024];
    wchar_t* command;
} Seen;

static double ms_of(FILETIME f) {
    ULARGE_INTEGER u;
    u.LowPart = f.dwLowDateTime;
    u.HighPart = f.dwHighDateTime;
    return (double)(u.QuadPart / 10000ULL) - 11644473600000.0;
}
static double created_of(HANDLE h) {
    FILETIME c, e, k, u;
    return GetProcessTimes(h, &c, &e, &k, &u) ? ms_of(c) : 0;
}
static BOOL image_of(HANDLE h, wchar_t* out, DWORD size) {
    out[0] = 0;
    return QueryFullProcessImageNameW(h, 0, out, &size);
}
static const wchar_t* base_of(const wchar_t* path) {
    const wchar_t* a = wcsrchr(path, L'\\');
    return a ? a + 1 : path;
}
static void lower(wchar_t* s) { CharLowerBuffW(s, (DWORD)wcslen(s)); }

/** The process's parameters block, or NULL while Windows is still making the process. */
static BYTE* params_of(HANDLE h) {
    BASIC_INFO b;
    BYTE* params = NULL;
    SIZE_T n;
    if (p_NtQueryInformationProcess(h, 0, &b, sizeof(b), NULL) < 0 || !b.Peb) return NULL;
    if (!ReadProcessMemory(h, (BYTE*)b.Peb + 0x20, &params, sizeof(params), &n)) return NULL;
    return params;
}
/** One UNICODE_STRING of that block (x64 offsets), as a new string. */
static wchar_t* param_text(HANDLE h, BYTE* params, size_t offset) {
    USTR u;
    SIZE_T n;
    wchar_t* s;
    if (!params || !ReadProcessMemory(h, params + offset, &u, sizeof(u), &n)) return NULL;
    s = (wchar_t*)calloc((size_t)u.Length / 2 + 1, sizeof(wchar_t));
    if (s && u.Length && !ReadProcessMemory(h, u.Buffer, s, u.Length, &n)) {
        free(s);
        return NULL;
    }
    return s;
}
#define PARAM_COMMAND 0x70
#define PARAM_ENV 0x80
#define PARAM_DESKTOP 0xC0
#define PARAM_ENV_SIZE 0x3F0

/** The turns this process was started inside (CHUD_HEAVY_LEASE), as chud-heavy hands them on. */
static void leases_of(HANDLE h, BYTE* params, wchar_t* out, size_t size) {
    static const wchar_t NAME[] = L"CHUD_HEAVY_LEASE=";
    const size_t len = sizeof(NAME) / sizeof(wchar_t) - 1;
    PVOID at = NULL;
    SIZE_T bytes = 0, n;
    wchar_t *env, *p, *end;
    out[0] = 0;
    if (!params || !ReadProcessMemory(h, params + PARAM_ENV, &at, sizeof(at), &n) || !at) return;
    if (!ReadProcessMemory(h, params + PARAM_ENV_SIZE, &bytes, sizeof(bytes), &n) || !bytes) return;
    if (bytes > MAX_ENV_BYTES) bytes = MAX_ENV_BYTES;
    env = (wchar_t*)calloc(bytes / 2 + 2, sizeof(wchar_t));
    if (!env) return;
    if (ReadProcessMemory(h, at, env, bytes, &n)) {
        end = env + n / 2;
        for (p = env; p < end && *p; p += wcslen(p) + 1) {
            if (_wcsnicmp(p, NAME, len) == 0) {
                wcsncpy_s(out, size, p + len, _TRUNCATE);
                break;
            }
        }
    }
    free(env);
}

/* What is worth stopping, set from TypeScript. Words are lower case, each list ends with an empty one. */
#define LIST_CHARS 16384
static SRWLOCK listLock = SRWLOCK_INIT;
static wchar_t hosts[LIST_CHARS], always[LIST_CHARS], words[LIST_CHARS];
static wchar_t windowsDir[MAX_PATH];

/** `*` at the end of an entry: any name that begins so. */
static BOOL in_list(const wchar_t* list, const wchar_t* s) {
    size_t n;
    for (; *list; list += n + 1) {
        n = wcslen(list);
        if (list[n - 1] == L'*' ? wcsncmp(list, s, n - 1) == 0 : wcscmp(list, s) == 0) return TRUE;
    }
    return FALSE;
}
static BOOL has_word(const wchar_t* s) {
    const wchar_t* w;
    for (w = words; *w; w += wcslen(w) + 1) if (wcsstr(s, w)) return TRUE;
    return FALSE;
}
static BOOL file_there(const wchar_t* dir, size_t dirLen, const wchar_t* name) {
    wchar_t p[MAX_PATH_LONG + 64];
    if (dirLen + wcslen(name) + 1 > sizeof(p) / sizeof(p[0])) return FALSE;
    wmemcpy(p, dir, dirLen);
    wcscpy_s(p + dirLen, sizeof(p) / sizeof(p[0]) - dirLen, name);
    return GetFileAttributesW(p) != INVALID_FILE_ATTRIBUTES;
}
/**
 * A built game, by what lies beside it: Unity's player library, Godot's .pck, or the folder layout of a
 * packaged Unreal game. `image` is in lower case.
 */
static BOOL looks_like_game(const wchar_t* image) {
    const wchar_t* base = base_of(image);
    size_t dir = (size_t)(base - image);
    static const wchar_t WIN64[] = L"\\binaries\\win64\\";
    const size_t w = sizeof(WIN64) / sizeof(wchar_t) - 1;
    wchar_t pck[MAX_PATH];
    size_t stem = wcslen(base);
    if (!dir || image[0] == L'\\') return FALSE; /* a network path could take seconds */
    if (wcsncmp(image, windowsDir, wcslen(windowsDir)) == 0) return FALSE;
    if (file_there(image, dir, L"unityplayer.dll")) return TRUE;
    if (dir > w && wcsncmp(image + dir - w, WIN64, w) == 0 && file_there(image, dir - w + 1, L"content\\paks")) return TRUE;
    if (stem > 4 && stem < MAX_PATH - 1) {
        wcscpy_s(pck, MAX_PATH, base);
        wcscpy_s(pck + stem - 4, MAX_PATH - stem + 4, L".pck");
        return file_there(image, dir, pck);
    }
    return FALSE;
}

/** Tools like git start hundreds of times a minute: "not a game" is remembered for a moment. */
#define PLAIN_SLOTS 64
#define PLAIN_MS 10000
static struct { uint64_t hash; ULONGLONG until; } plain[PLAIN_SLOTS];
static SRWLOCK plainLock = SRWLOCK_INIT;

static BOOL is_game(const wchar_t* image) {
    uint64_t hash = 14695981039346656037ULL;
    ULONGLONG now = GetTickCount64();
    const wchar_t* c;
    BOOL known;
    int slot;
    for (c = image; *c; c++) hash = (hash ^ *c) * 1099511628211ULL;
    slot = (int)(hash % PLAIN_SLOTS);
    AcquireSRWLockShared(&plainLock);
    known = plain[slot].hash == hash && now < plain[slot].until;
    ReleaseSRWLockShared(&plainLock);
    if (known) return FALSE;
    if (looks_like_game(image)) return TRUE;
    AcquireSRWLockExclusive(&plainLock);
    plain[slot].hash = hash;
    plain[slot].until = now + PLAIN_MS;
    ReleaseSRWLockExclusive(&plainLock);
    return FALSE;
}

#define WANTED (PROCESS_QUERY_INFORMATION | PROCESS_VM_READ | PROCESS_SUSPEND_RESUME | PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_SET_INFORMATION | SYNCHRONIZE)

static void drop(Seen* s) {
    if (!s) return;
    if (s->freeze) CloseHandle(s->freeze);
    if (s->proc) CloseHandle(s->proc);
    free(s->command);
    free(s);
}

/** What `pid` is, or NULL when it can't be anything heavy (or is gone). `fresh`: it starts right now, stop it. */
static Seen* look(double key, DWORD pid, BOOL fresh) {
    Seen* s = (Seen*)calloc(1, sizeof(Seen));
    wchar_t image[MAX_PATH_LONG], name[MAX_PATH];
    BYTE* params = NULL;
    BASIC_INFO b;
    BOOL host, sure;
    int i;
    if (!s) return NULL;
    s->key = key;
    s->pid = pid;
    s->proc = OpenProcess(WANTED, FALSE, pid);
    if (!s->proc || !image_of(s->proc, s->image, MAX_PATH_LONG)) goto no;
    wcscpy_s(image, MAX_PATH_LONG, s->image);
    lower(image);
    wcsncpy_s(name, MAX_PATH, base_of(image), _TRUNCATE);
    i = (int)wcslen(name);
    if (i > 4 && wcscmp(name + i - 4, L".exe") == 0) name[i - 4] = 0;

    AcquireSRWLockShared(&listLock);
    host = in_list(hosts, name);
    sure = in_list(always, name);
    ReleaseSRWLockShared(&listLock);
    if (!host && !sure) {
        if (!is_game(image)) goto no;
        s->game = TRUE;
    }

    /* The job reports a process a moment before its parameters are in place. */
    for (i = 0; i < 400; i++) {
        params = params_of(s->proc);
        s->command = param_text(s->proc, params, PARAM_COMMAND);
        if (s->command && s->command[0]) break;
        free(s->command);
        s->command = NULL;
        if (!fresh || WaitForSingleObject(s->proc, 0) == WAIT_OBJECT_0) break;
        if (i < 100) SwitchToThread();
        else Sleep(1);
    }
    if (host) {
        wchar_t* low;
        BOOL hit;
        if (!s->command) goto no;
        low = _wcsdup(s->command);
        if (!low) goto no;
        lower(low);
        AcquireSRWLockShared(&listLock);
        hit = has_word(low);
        ReleaseSRWLockShared(&listLock);
        free(low);
        if (!hit) goto no;
    }

    if (fresh) {
        HANDLE sc = NULL;
        if (p_NtCreateProcessStateChange && p_NtChangeProcessState &&
            p_NtCreateProcessStateChange(&sc, MAXIMUM_ALLOWED, NULL, s->proc, 0) >= 0) {
            if (p_NtChangeProcessState(sc, s->proc, 0, NULL, 0, 0) >= 0) s->freeze = sc;
            else CloseHandle(sc);
        }
    }

    s->created = created_of(s->proc);
    if (p_NtQueryInformationProcess(s->proc, 0, &b, sizeof(b), NULL) >= 0) {
        HANDLE parent = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD)b.ParentPid);
        s->ppid = (DWORD)b.ParentPid;
        if (parent) {
            double at = created_of(parent);
            if (at && at <= s->created) image_of(parent, s->parentImage, MAX_PATH_LONG);
            CloseHandle(parent);
        }
    }
    if (params) {
        wchar_t* d = param_text(s->proc, params, PARAM_DESKTOP);
        if (d) wcsncpy_s(s->desktop, 256, d, _TRUNCATE);
        free(d);
        leases_of(s->proc, params, s->leases, 1024);
    }
    return s;
no:
    drop(s);
    return NULL;
}

/** Hands what was seen to JavaScript, handles included: from here on they are TypeScript's to close. */
static napi_value seen_object(napi_env env, Seen* s) {
    napi_value o;
    p_napi_create_object(env, &o);
    put(env, o, "key", num(env, s->key));
    put(env, o, "pid", num(env, s->pid));
    put(env, o, "ppid", num(env, s->ppid));
    put(env, o, "created", num(env, s->created));
    put(env, o, "image", text(env, s->image));
    put(env, o, "parentImage", text(env, s->parentImage));
    put(env, o, "command", text(env, s->command));
    put(env, o, "desktop", text(env, s->desktop));
    put(env, o, "leases", text(env, s->leases));
    put(env, o, "game", num(env, s->game));
    put(env, o, "proc", handle_num(env, s->proc));
    put(env, o, "freeze", handle_num(env, s->freeze));
    s->proc = s->freeze = NULL;
    drop(s);
    return o;
}

/* ── The thread ───────────────────────────────────────────────────────────── */

static HANDLE watched;
static napi_tsfn tell;

static void on_js(napi_env env, napi_value fn, void* context, void* data) {
    napi_value self, arg;
    (void)context;
    if (!env || !fn) { /* Node is closing: let it go */
        drop((Seen*)data);
        return;
    }
    p_napi_get_undefined(env, &self);
    arg = seen_object(env, (Seen*)data);
    p_napi_call_function(env, self, fn, 1, &arg, NULL);
}

static DWORD WINAPI watch_thread(LPVOID unused) {
    DWORD message;
    ULONG_PTR key;
    LPOVERLAPPED value;
    (void)unused;
    /* Ahead of the builds it holds back. */
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL);
    for (;;) {
        Seen* s;
        if (!GetQueuedCompletionStatus(watched, &message, &key, &value, INFINITE)) {
            if (!value && GetLastError() != WAIT_TIMEOUT) return 0; /* the port is gone */
            continue;
        }
        if (message != JOB_OBJECT_MSG_NEW_PROCESS) continue;
        s = look((double)key, (DWORD)(uintptr_t)value, TRUE);
        if (s && p_napi_call_threadsafe_function(tell, s, 0) != 0) drop(s);
    }
}

/* ── Exports ──────────────────────────────────────────────────────────────── */

static napi_value js_create_port(napi_env env, napi_callback_info info) {
    (void)info;
    return handle_num(env, CreateIoCompletionPort(INVALID_HANDLE_VALUE, NULL, 0, 1));
}

/** createJob(port, key): a job without any limit: nothing breaks away from it, nothing ends with it. */
static napi_value js_create_job(napi_env env, napi_callback_info info) {
    napi_value a[MAX_ARGS];
    JOBOBJECT_ASSOCIATE_COMPLETION_PORT p;
    HANDLE job;
    args_of(env, info, a);
    job = CreateJobObjectW(NULL, NULL);
    p.CompletionKey = (PVOID)(uintptr_t)num_arg(env, a[1]);
    p.CompletionPort = handle_arg(env, a[0]);
    if (job && !SetInformationJobObject(job, JobObjectAssociateCompletionPortInformation, &p, sizeof(p))) {
        CloseHandle(job);
        job = NULL;
    }
    return handle_num(env, job);
}

/** assign(job, pid): 0, or Windows' error number. */
static napi_value js_assign(napi_env env, napi_callback_info info) {
    napi_value a[MAX_ARGS];
    HANDLE h;
    DWORD err = 0;
    args_of(env, info, a);
    h = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, FALSE, (DWORD)num_arg(env, a[1]));
    if (!h) return num(env, GetLastError());
    if (!AssignProcessToJobObject(handle_arg(env, a[0]), h)) err = GetLastError();
    CloseHandle(h);
    return num(env, err);
}

/** share(handle, pid): the same object's handle in another process, or 0. */
static napi_value js_share(napi_env env, napi_callback_info info) {
    napi_value a[MAX_ARGS];
    HANDLE to, out = NULL;
    args_of(env, info, a);
    to = OpenProcess(PROCESS_DUP_HANDLE, FALSE, (DWORD)num_arg(env, a[1]));
    if (to) {
        if (!DuplicateHandle(GetCurrentProcess(), handle_arg(env, a[0]), to, &out, 0, FALSE, DUPLICATE_SAME_ACCESS)) out = NULL;
        CloseHandle(to);
    }
    return handle_num(env, out);
}

static napi_value js_close(napi_env env, napi_callback_info info) {
    napi_value a[MAX_ARGS];
    HANDLE h;
    args_of(env, info, a);
    h = handle_arg(env, a[0]);
    return num(env, h ? CloseHandle(h) : 0);
}

static void read_list(napi_env env, napi_value list, wchar_t* out) {
    uint32_t n = 0, i;
    size_t at = 0;
    p_napi_get_array_length(env, list, &n);
    for (i = 0; i < n; i++) {
        napi_value v;
        size_t len = 0;
        wchar_t w[512];
        if (p_napi_get_element(env, list, i, &v) != 0 || p_napi_get_value_string_utf16(env, v, w, 512, &len) != 0 || !len) continue;
        if (at + len + 2 > LIST_CHARS) break;
        wmemcpy(out + at, w, len);
        out[at + len] = 0;
        lower(out + at);
        at += len + 1;
    }
    out[at] = 0;
}

/** configure(hosts, always, words): programs judged by a word in their command line; always; the words. */
static napi_value js_configure(napi_env env, napi_callback_info info) {
    napi_value a[MAX_ARGS];
    args_of(env, info, a);
    AcquireSRWLockExclusive(&listLock);
    read_list(env, a[0], hosts);
    read_list(env, a[1], always);
    read_list(env, a[2], words);
    ReleaseSRWLockExclusive(&listLock);
    return num(env, 1);
}

/** watch(port, onSeen): 1 once the thread runs. */
static napi_value js_watch(napi_env env, napi_callback_info info) {
    napi_value a[MAX_ARGS], name;
    HANDLE t;
    args_of(env, info, a);
    if (watched) return num(env, 0);
    p_napi_create_string_utf16(env, L"heavyGate", 9, &name);
    if (p_napi_create_threadsafe_function(env, a[1], NULL, name, 0, 1, NULL, NULL, NULL, on_js, &tell) != 0) return num(env, 0);
    watched = handle_arg(env, a[0]);
    t = CreateThread(NULL, 0, watch_thread, NULL, 0, NULL);
    if (!t) {
        watched = NULL;
        return num(env, 0);
    }
    CloseHandle(t);
    return num(env, 1);
}

/** look(key, pid): the same view of a process that runs already; it isn't stopped. */
static napi_value js_look(napi_env env, napi_callback_info info) {
    napi_value a[MAX_ARGS], none;
    Seen* s;
    args_of(env, info, a);
    s = look(num_arg(env, a[0]), (DWORD)num_arg(env, a[1]), FALSE);
    if (s) return seen_object(env, s);
    p_napi_get_null(env, &none);
    return none;
}

/** pids(job): every process in it, those in jobs below it included. */
static napi_value js_pids(napi_env env, napi_callback_info info) {
    napi_value a[MAX_ARGS], out;
    HANDLE job;
    DWORD room = 256, i;
    JOBOBJECT_BASIC_PROCESS_ID_LIST* l = NULL;
    args_of(env, info, a);
    job = handle_arg(env, a[0]);
    p_napi_create_array(env, &out);
    for (;;) {
        DWORD size = sizeof(*l) + room * sizeof(ULONG_PTR);
        free(l);
        l = (JOBOBJECT_BASIC_PROCESS_ID_LIST*)calloc(1, size);
        if (!l) return out;
        if (QueryInformationJobObject(job, JobObjectBasicProcessIdList, l, size, NULL)) break;
        if (GetLastError() != ERROR_MORE_DATA || room > 1u << 20) {
            free(l);
            return out;
        }
        room *= 4;
    }
    for (i = 0; i < l->NumberOfProcessIdsInList; i++) p_napi_set_element(env, out, i, num(env, (double)l->ProcessIdList[i]));
    free(l);
    return out;
}

static BOOL set_kill(HANDLE job, BOOL on) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION l;
    if (!QueryInformationJobObject(job, JobObjectExtendedLimitInformation, &l, sizeof(l), NULL)) return FALSE;
    if (on) l.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    else l.BasicLimitInformation.LimitFlags &= ~JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    return SetInformationJobObject(job, JobObjectExtendedLimitInformation, &l, sizeof(l));
}

/**
 * nodeJob(pid): this process's own handle of the job Node puts every child in (libuv; it ends them with
 * the app), found through one of those children. A job nested in it would make that hold for everything
 * a chat ever started, running builds included, so heavyGate.ts takes that limit off. Not ours to close.
 */
static napi_value js_node_job(napi_env env, napi_callback_info info) {
    typedef struct { HANDLE Handle; ULONG_PTR Handles, Pointers; ULONG Access, Type, Attributes, Reserved; } ENTRY;
    typedef struct { ULONG_PTR Count, Reserved; ENTRY At[1]; } SNAPSHOT;
    const DWORD want = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
    napi_value a[MAX_ARGS];
    HANDLE child, mine, found = NULL;
    SNAPSHOT* all = NULL;
    ULONG size = 1 << 18, type = 0;
    ULONG_PTR i;
    args_of(env, info, a);
    child = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD)num_arg(env, a[0]));
    mine = CreateJobObjectW(NULL, NULL); /* shows which type number jobs have */
    if (child && mine) {
        for (;;) {
            NTSTATUS st;
            free(all);
            all = (SNAPSHOT*)malloc(size);
            st = all ? p_NtQueryInformationProcess(GetCurrentProcess(), 51, all, size, NULL) : -1;
            if (st >= 0) break;
            if (st != (NTSTATUS)0xC0000004 || size > (1u << 26)) {
                free(all);
                all = NULL;
                break;
            }
            size *= 2;
        }
        for (i = 0; all && i < all->Count; i++) if (all->At[i].Handle == mine) type = all->At[i].Type;
        for (i = 0; all && type && !found && i < all->Count; i++) {
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION l;
            BOOL in = FALSE;
            HANDLE h = all->At[i].Handle;
            if (all->At[i].Type != type || h == mine || !IsProcessInJob(child, h, &in) || !in) continue;
            if (!QueryInformationJobObject(h, JobObjectExtendedLimitInformation, &l, sizeof(l), NULL)) continue;
            if ((l.BasicLimitInformation.LimitFlags & want) == want) found = h;
        }
    }
    free(all);
    if (child) CloseHandle(child);
    if (mine) CloseHandle(mine);
    return handle_num(env, found);
}

/** enclose(proc, endWithUs): puts a process in a job of its own inside the ones it is in; 0 if refused. */
static napi_value js_enclose(napi_env env, napi_callback_info info) {
    napi_value a[MAX_ARGS];
    HANDLE job;
    args_of(env, info, a);
    job = CreateJobObjectW(NULL, NULL);
    if (job && ((bool_arg(env, a[1]) && !set_kill(job, TRUE)) || !AssignProcessToJobObject(job, handle_arg(env, a[0])))) {
        CloseHandle(job);
        job = NULL;
    }
    return handle_num(env, job);
}

/** endWithUs(job, on): whether what is in the job ends when its last handle closes. */
static napi_value js_end_with_us(napi_env env, napi_callback_info info) {
    napi_value a[MAX_ARGS];
    args_of(env, info, a);
    return num(env, set_kill(handle_arg(env, a[0]), bool_arg(env, a[1])));
}

static napi_value js_suspend(napi_env env, napi_callback_info info) {
    napi_value a[MAX_ARGS];
    args_of(env, info, a);
    return num(env, p_NtSuspendProcess(handle_arg(env, a[0])) >= 0);
}
static napi_value js_resume(napi_env env, napi_callback_info info) {
    napi_value a[MAX_ARGS];
    args_of(env, info, a);
    return num(env, p_NtResumeProcess(handle_arg(env, a[0])) >= 0);
}

static napi_value js_terminate(napi_env env, napi_callback_info info) {
    napi_value a[MAX_ARGS];
    args_of(env, info, a);
    return num(env, TerminateProcess(handle_arg(env, a[0]), (UINT)num_arg(env, a[1])));
}
static napi_value js_terminate_job(napi_env env, napi_callback_info info) {
    napi_value a[MAX_ARGS];
    args_of(env, info, a);
    return num(env, TerminateJobObject(handle_arg(env, a[0]), (UINT)num_arg(env, a[1])));
}

static napi_value js_exited(napi_env env, napi_callback_info info) {
    napi_value a[MAX_ARGS];
    args_of(env, info, a);
    return num(env, WaitForSingleObject(handle_arg(env, a[0]), 0) != WAIT_TIMEOUT);
}
static napi_value js_in_job(napi_env env, napi_callback_info info) {
    napi_value a[MAX_ARGS];
    BOOL in = FALSE;
    args_of(env, info, a);
    return num(env, IsProcessInJob(handle_arg(env, a[0]), handle_arg(env, a[1]), &in) && in);
}

/** times(pid): { created, cpu, image } (ms), or null when it is gone. */
static napi_value js_times(napi_env env, napi_callback_info info) {
    napi_value a[MAX_ARGS], o;
    HANDLE h;
    FILETIME c, e, k, u;
    wchar_t image[MAX_PATH_LONG];
    args_of(env, info, a);
    p_napi_get_null(env, &o);
    h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, (DWORD)num_arg(env, a[0]));
    if (!h) return o;
    if (WaitForSingleObject(h, 0) == WAIT_TIMEOUT && GetProcessTimes(h, &c, &e, &k, &u)) {
        image_of(h, image, MAX_PATH_LONG);
        p_napi_create_object(env, &o);
        put(env, o, "created", num(env, ms_of(c)));
        put(env, o, "cpu", num(env, ms_of(k) + ms_of(u) + 2 * 11644473600000.0));
        put(env, o, "image", text(env, image));
    }
    CloseHandle(h);
    return o;
}

#define EXPORTS(X) \
    X("createPort", js_create_port) X("createJob", js_create_job) X("assign", js_assign) X("share", js_share) \
    X("close", js_close) X("configure", js_configure) X("watch", js_watch) X("look", js_look) X("pids", js_pids) \
    X("enclose", js_enclose) X("endWithUs", js_end_with_us) X("suspend", js_suspend) X("resume", js_resume) \
    X("terminate", js_terminate) X("terminateJob", js_terminate_job) X("exited", js_exited) X("inJob", js_in_job) \
    X("times", js_times) X("nodeJob", js_node_job)

__declspec(dllexport) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
    HMODULE host = GetModuleHandleA(NULL);
    HMODULE nt = GetModuleHandleA("ntdll.dll");
#define RESOLVE(name, args) p_##name = (fn_##name)GetProcAddress(host, #name); if (!p_##name) return exports;
    NAPI_LIST(RESOLVE)
    *(FARPROC*)&p_NtQueryInformationProcess = GetProcAddress(nt, "NtQueryInformationProcess");
    *(FARPROC*)&p_NtSuspendProcess = GetProcAddress(nt, "NtSuspendProcess");
    *(FARPROC*)&p_NtResumeProcess = GetProcAddress(nt, "NtResumeProcess");
    *(FARPROC*)&p_NtCreateProcessStateChange = GetProcAddress(nt, "NtCreateProcessStateChange");
    *(FARPROC*)&p_NtChangeProcessState = GetProcAddress(nt, "NtChangeProcessState");
    if (!p_NtQueryInformationProcess || !p_NtSuspendProcess || !p_NtResumeProcess) return exports;
    GetWindowsDirectoryW(windowsDir, MAX_PATH);
    lower(windowsDir);
#define EXPORT(name, fn) { napi_value f; p_napi_create_function(env, name, (size_t)-1, fn, NULL, &f); put(env, exports, name, f); }
    EXPORTS(EXPORT)
    put(env, exports, "version", num(env, GATE_VERSION));
    return exports;
}
