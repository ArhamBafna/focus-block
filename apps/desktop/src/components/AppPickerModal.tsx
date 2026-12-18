import { useState, useEffect, useRef, useMemo } from "react";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { X } from "@phosphor-icons/react/X";
import { motion, AnimatePresence } from "framer-motion";
import { getAppIcon, listInstalledApps, type DiscoveredApp } from "../lib/app-picker";
import type { AppBlockEntry, AppBlockTarget } from "../lib/ipc";
import { setupModalDialog } from "@shared";

export type { DiscoveredApp };

// Icon answers, kept at module scope because AnimatePresence unmounts the modal
// on close and a keystroke aborts the effect that was filling the list. Without
// this, an aborted batch would throw away icons it had already extracted and the
// apps would be stuck on a letter placeholder.
//
//   iconCache       – a real icon, reused on reopen with no IPC at all (bounded LRU)
//   noIconFailures  – extraction returned nothing; retried only after TTL expires
//   inFlight        – keys a running batch is already working on
const MAX_ICON_CACHE = 200;
const MAX_FAILURES_CACHE = 200;
const NO_ICON_TTL_MS = 5 * 60 * 1000;
const iconCache = new Map<string, string>();
const noIconFailures = new Map<string, number>();
const inFlight = new Set<string>();

function getCachedIcon(key: string): string | undefined {
  const uri = iconCache.get(key);
  if (uri !== undefined) {
    iconCache.delete(key);
    iconCache.set(key, uri);
  }
  return uri;
}

function cacheIcon(key: string, iconUri: string) {
  if (iconCache.has(key)) {
    iconCache.delete(key);
  } else if (iconCache.size >= MAX_ICON_CACHE) {
    const oldestKey = iconCache.keys().next().value;
    if (oldestKey) iconCache.delete(oldestKey);
  }
  iconCache.set(key, iconUri);
}

function recordNoIconFailure(key: string) {
  if (noIconFailures.has(key)) {
    noIconFailures.delete(key);
  } else if (noIconFailures.size >= MAX_FAILURES_CACHE) {
    const oldestKey = noIconFailures.keys().next().value;
    if (oldestKey) noIconFailures.delete(oldestKey);
  }
  noIconFailures.set(key, Date.now());
}

function hasFreshNoIcon(key: string): boolean {
  const failedAt = noIconFailures.get(key);
  if (!failedAt) return false;
  if (Date.now() - failedAt > NO_ICON_TTL_MS) {
    noIconFailures.delete(key);
    return false;
  }
  return true;
}

const iconKey = (app: DiscoveredApp) =>
  app.target.kind === "executable"
    ? app.target.path.toLowerCase()
    : app.target.package_family_name.toLowerCase();

interface Props {
  isOpen: boolean;
  onClose: () => void;
  onToggleApp: (app: DiscoveredApp) => void;
  blockedApps: Array<DiscoveredApp | AppBlockEntry | AppBlockTarget>;
}

export function AppPickerModal({ isOpen, onClose, onToggleApp, blockedApps }: Props) {
  const isComponentMounted = useRef(true);
  useEffect(() => {
    isComponentMounted.current = true;
    return () => {
      isComponentMounted.current = false;
    };
  }, []);

  const [search, setSearch] = useState("");
  const [apps, setApps] = useState<DiscoveredApp[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!isOpen) return;
    return setupModalDialog({
      container: dialogRef.current,
      getOnEscape: () => () => onCloseRef.current(),
      initialFocus: searchInputRef.current,
    });
  }, [isOpen]);

  useEffect(() => {
    if (isOpen && apps.length === 0) {
      setLoading(true);
      setError(null);
      listInstalledApps()
        .then((res) => {
          if (!isComponentMounted.current) return;
          setApps(res);
          setLoading(false);
        })
        .catch((err) => {
          if (!isComponentMounted.current) return;
          console.error("Failed to load apps:", err);
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        });
    }
  }, [isOpen, apps.length]);

  const filteredApps = useMemo(
    () => apps.filter((app) => app.displayName.toLowerCase().includes(search.toLowerCase())),
    [apps, search]
  );

  useEffect(() => {
    if (!isOpen || apps.length === 0) return;

    // Icons extracted by a batch that a keystroke aborted are already in
    // `iconCache`; apply them before deciding what still needs work.
    if (apps.some((a) => !a.iconDataUri && iconCache.has(iconKey(a)))) {
      setApps((prev) =>
        prev.map((item) => {
          const cached = getCachedIcon(iconKey(item));
          return !item.iconDataUri && cached ? { ...item, iconDataUri: cached } : item;
        })
      );
    }

    // Every visible app gets an icon: a hard cap would leave everything past the
    // first batch with a letter placeholder forever, because this effect only
    // re-runs when the app list or the search term changes. Batching keeps the
    // UI responsive instead of capping the work.
    const missing = filteredApps.filter(
      (a) =>
        !a.iconDataUri &&
        !iconCache.has(iconKey(a)) &&
        !hasFreshNoIcon(iconKey(a)) &&
        !inFlight.has(iconKey(a))
    );
    if (missing.length === 0) return;

    let isMounted = true;
    (async () => {
      const chunkSize = 4;
      for (let i = 0; i < missing.length; i += chunkSize) {
        if (!isMounted) break;
        const chunk = missing.slice(i, i + chunkSize);
        chunk.forEach((app) => inFlight.add(iconKey(app)));
        const results = await Promise.all(
          chunk.map(async (app) => {
            try {
              return { app, iconUri: await getAppIcon(app.target) };
            } catch {
              return { app, iconUri: null };
            }
          })
        );
        // The answers belong to the app, not to this render, so they are kept and
        // applied even when the run was aborted by a keystroke: dropping them
        // would leave a visible app on a letter placeholder until something else
        // happened to re-render. Only starting the next chunk is skipped.
        for (const { app, iconUri } of results) {
          const key = iconKey(app);
          inFlight.delete(key);
          if (iconUri) {
            cacheIcon(key, iconUri);
            noIconFailures.delete(key);
          } else {
            recordNoIconFailure(key);
          }
        }
        const updates = results.filter(
          (r): r is { app: DiscoveredApp; iconUri: string } => !!r.iconUri
        );
        if (isComponentMounted.current && updates.length > 0) {
          setApps((prev) =>
            prev.map((item) => {
              const found = updates.find(
                (u) =>
                  (item.target.kind === "executable" &&
                    u.app.target.kind === "executable" &&
                    item.target.path === u.app.target.path) ||
                  (item.target.kind === "package" &&
                    u.app.target.kind === "package" &&
                    item.target.package_family_name === u.app.target.package_family_name)
              );
              return found ? { ...item, iconDataUri: found.iconUri } : item;
            })
          );
        }
      }
    })();

    return () => {
      isMounted = false;
    };
  }, [isOpen, apps, filteredApps]);

  const categories = Array.from(new Set(filteredApps.map((a) => a.category))).sort();

  const isBlocked = (app: DiscoveredApp) => {
    return blockedApps.some((entry) => {
      const bTarget = "target" in entry ? entry.target : entry;
      if (app.target.kind === "executable" && bTarget.kind === "executable") {
        return (
          app.target.path.toLowerCase() === bTarget.path.toLowerCase()
        );
      }
      if (app.target.kind === "package" && bTarget.kind === "package") {
        return (
          app.target.package_family_name.toLowerCase() ===
          bTarget.package_family_name.toLowerCase()
        );
      }
      return false;
    });
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="app-picker-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 backdrop-blur-sm"
          style={{
            background: "rgba(26, 26, 26, 0.48)",
            fontFamily: "var(--font-sans)",
          }}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 8 }}
            transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
            className="w-full max-w-3xl max-h-[85vh] rounded-[var(--radius-card)] flex flex-col overflow-hidden"
            style={{
              backgroundColor: "var(--color-lumen)",
              border: "1px solid var(--color-border)",
              boxShadow: "0 20px 50px rgba(26, 26, 26, 0.2)",
            }}
          >
            {/* Header & Sticky Search */}
            <div
              className="sticky top-0 z-10 p-6 pt-8"
              style={{
                backgroundColor: "var(--color-lumen)",
                borderBottom: "1px solid var(--color-border)",
              }}
            >
              <div className="flex justify-between items-center mb-6">
                <div>
                  <h2
                    id="app-picker-title"
                    className="text-3xl font-bold tracking-tight"
                    style={{ color: "var(--color-vast)", fontFamily: "var(--font-serif)" }}
                  >
                    Block Applications
                  </h2>
                  <p
                    className="mt-1 text-sm"
                    style={{ color: "var(--color-neutral-500)" }}
                  >
                    Select apps to block during your focus sessions.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="Close application picker"
                  className="btn-icon p-2 rounded-[var(--radius-pill)] cursor-pointer transition-colors bg-[var(--color-neutral-50)] hover:bg-[var(--color-lumen-dark)] text-[var(--color-neutral-600)] hover:text-[var(--color-vast)] border border-[var(--color-border)]"
                >
                  <X size={20} weight="bold" />
                </button>
              </div>

              <div className="relative">
                <MagnifyingGlass
                  size={20}
                  weight="bold"
                  className="absolute left-4 top-1/2 -translate-y-1/2 text-[var(--color-neutral-500)]"
                />
                <input
                  ref={searchInputRef}
                  type="text"
                  placeholder="Search apps..."
                  aria-label="Search apps"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="w-full bg-[var(--color-surface)] border border-[var(--color-border)] text-[var(--color-vast)] rounded-[var(--radius-control)] py-3 pl-12 pr-4 focus:border-[var(--color-fathom)] focus:ring-1 focus:ring-[var(--color-fathom)] transition-colors placeholder:text-[var(--color-neutral-500)]"
                />
              </div>
            </div>

            {/* App List */}
            <div className="flex-1 overflow-y-auto p-6 space-y-8">
              {loading ? (
                <div className="flex justify-center items-center py-20">
                  <div className="animate-spin w-8 h-8 border-2 border-[var(--color-fathom)] border-t-transparent rounded-full" />
                </div>
              ) : error ? (
                <div
                  className="text-center py-10 rounded-[var(--radius-control)] border"
                  style={{
                    color: "var(--color-error-text)",
                    backgroundColor: "var(--color-error-bg)",
                    borderColor: "var(--color-error-border)",
                  }}
                >
                  Failed to load applications: {error}
                </div>
              ) : filteredApps.length === 0 ? (
                <div
                  className="text-center py-20"
                  style={{ color: "var(--color-neutral-500)" }}
                >
                  No applications found matching "{search}"
                </div>
              ) : (
                categories.map((category) => (
                  <div key={category}>
                    <h3
                      className="text-xs font-semibold uppercase tracking-wider mb-4 px-1"
                      style={{ color: "var(--color-neutral-500)" }}
                    >
                      {category}
                    </h3>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      {filteredApps
                        .filter((a) => a.category === category)
                        .map((app, idx) => {
                          const active = isBlocked(app);
                          const targetKey =
                            app.target.kind === "executable"
                              ? app.target.path
                              : app.target.package_family_name;
                          return (
                            <button
                              type="button"
                              key={`${app.target.kind}-${targetKey}-${idx}`}
                              aria-pressed={active}
                              className={`w-full text-left flex items-center justify-between p-4 rounded-[var(--radius-card)] border transition-colors duration-150 cursor-pointer ${
                                active
                                  ? "bg-[var(--color-accent-50)] border-[var(--color-fathom)]"
                                  : "bg-[var(--color-surface)] border-[var(--color-border)] hover:border-[var(--color-neutral-400)]"
                              }`}
                              onClick={() => onToggleApp(app)}
                            >
                              <div className="flex items-center gap-4 overflow-hidden">
                                <div
                                  aria-hidden="true"
                                  className="w-10 h-10 rounded-[var(--radius-control)] bg-[var(--color-neutral-50)] border border-[var(--color-border)] flex items-center justify-center shrink-0"
                                >
                                  {app.iconDataUri ? (
                                    <img src={app.iconDataUri} alt="" className="w-6 h-6" />
                                  ) : (
                                    <span className="text-lg font-medium text-[var(--color-neutral-500)]">
                                      {app.displayName.charAt(0).toUpperCase()}
                                    </span>
                                  )}
                                </div>
                                <span className="font-medium truncate text-[var(--color-vast)]">
                                  {app.displayName}
                                </span>
                              </div>

                              <div
                                aria-hidden="true"
                                className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                                  active ? "bg-[var(--color-fathom)]" : "bg-[var(--color-neutral-200)]"
                                }`}
                              >
                                <span
                                  className={`inline-block h-4 w-4 transform rounded-full bg-[var(--color-lumen)] transition-transform ${
                                    active ? "translate-x-6" : "translate-x-1"
                                  }`}
                                  style={{
                                    boxShadow: "0 1px 2px rgba(26, 26, 26, 0.18)",
                                  }}
                                />
                              </div>
                            </button>
                          );
                        })}
                    </div>
                  </div>
                ))
              )}
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
