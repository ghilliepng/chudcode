import { useCallback, useEffect, useState } from "react";

export type PmRef = {
  environmentId: string;
  projectId: string;
  threadId: string;
};
export type PmMap = Record<string, PmRef>;

const PM_THREADS_KEY = "chudcode:roadmap-pm-threads:v1";
const SHOW_PM_KEY = "chudcode:show-pm-chats:v1";
const PM_VISIBILITY_EVENT = "chudcode:pm-visibility";

export function readPmThreads(): PmMap {
  try {
    const raw = globalThis.localStorage?.getItem(PM_THREADS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const result: PmMap = {};
    for (const [scope, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== "object" || value === null) continue;
      const v = value as Partial<PmRef>;
      if (
        typeof v.environmentId === "string" &&
        typeof v.projectId === "string" &&
        typeof v.threadId === "string"
      ) {
        result[scope] = {
          environmentId: v.environmentId,
          projectId: v.projectId,
          threadId: v.threadId,
        };
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function readShowPmChats(): boolean {
  try {
    return globalThis.localStorage?.getItem(SHOW_PM_KEY) === "true";
  } catch {
    return false;
  }
}

function notify(): void {
  try {
    globalThis.window?.dispatchEvent(new Event(PM_VISIBILITY_EVENT));
  } catch {
    // Ignore environments without a window.
  }
}

function useSyncedStorage<T>(
  read: () => T,
  write: (value: T) => void,
  storageKey: string,
): readonly [T, (next: T) => void] {
  const [value, setValue] = useState<T>(read);
  useEffect(() => {
    const target = globalThis.window;
    if (!target) return;
    const sync = () => setValue(read());
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === storageKey) sync();
    };
    target.addEventListener(PM_VISIBILITY_EVENT, sync);
    target.addEventListener("storage", onStorage);
    sync();
    return () => {
      target.removeEventListener(PM_VISIBILITY_EVENT, sync);
      target.removeEventListener("storage", onStorage);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const set = useCallback((next: T) => {
    write(next);
    setValue(next);
    notify();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return [value, set] as const;
}

export function usePmThreads(): readonly [PmMap, (next: PmMap) => void] {
  return useSyncedStorage<PmMap>(
    readPmThreads,
    (next) => {
      try {
        globalThis.localStorage?.setItem(PM_THREADS_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage errors.
      }
    },
    PM_THREADS_KEY,
  );
}

export function useShowPmChats(): readonly [boolean, (next: boolean) => void] {
  return useSyncedStorage<boolean>(
    readShowPmChats,
    (next) => {
      try {
        globalThis.localStorage?.setItem(SHOW_PM_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage errors.
      }
    },
    SHOW_PM_KEY,
  );
}

export function visibleChats<T extends { environmentId: string; id: string }>(
  threads: readonly T[],
  refs: PmMap,
  show: boolean,
) {
  if (show) return threads;
  const hidden = new Set(
    Object.values(refs).map((r) => JSON.stringify([r.environmentId, r.threadId])),
  );
  return hidden.size
    ? threads.filter((t) => !hidden.has(JSON.stringify([t.environmentId, t.id])))
    : threads;
}

/** PM chats to leave out of the sidebar: all of them, except those with sub-sessions to show under them. */
export function hiddenPmChats(
  refs: PmMap,
  sessions: readonly { parentId?: string; archived?: boolean; originToolUseId?: string }[],
): Set<string> {
  const hidden = new Set(Object.values(refs).map((r) => r.threadId));
  if (hidden.size > 0)
    for (const s of sessions)
      if (s.parentId && !s.archived && !s.originToolUseId) hidden.delete(s.parentId);
  return hidden;
}

export function replacePm(
  refs: PmMap,
  scope: string,
  next?: { environmentId: string; projectId: string; threadId: string },
) {
  const result = { ...refs };
  const previous = result[scope];
  if (previous) result[JSON.stringify([previous.environmentId, previous.threadId])] = previous;
  if (next) result[scope] = next;
  else delete result[scope];
  return result;
}
