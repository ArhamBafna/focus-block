import { useState, useEffect, useCallback, useRef } from "react";
import { setupModalDialog } from "@shared";
import { ipc, Session } from "../lib/ipc";
import { ClockCounterClockwise } from "@phosphor-icons/react";
import { ListEmpty, ListLoadError, ListLoading, useLoadState } from "../components/LoadState";

function formatDuration(sec: number) {
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  return `${Math.floor(sec / 3600)}h ${Math.round((sec % 3600) / 60)}m`;
}

function statusColor(status: string) {
  if (status === "completed") return "var(--color-success-text)";
  if (status === "active") return "var(--color-fathom)";
  return "var(--color-neutral-500)";
}

function statusBg(status: string) {
  if (status === "completed") return "var(--color-success-bg)";
  if (status === "active") return "var(--color-accent-50)";
  return "var(--color-neutral-50)";
}

export default function History() {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [isClearing, setIsClearing] = useState(false);
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirmDialogRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const { phase, loadError, runLoad, retryLoad } = useLoadState(setError);

  useEffect(() => {
    if (!showClearConfirm) return;
    return setupModalDialog({
      container: confirmDialogRef.current,
      getOnEscape: () => () => setShowClearConfirm(false),
      initialFocus: cancelButtonRef.current,
    });
  }, [showClearConfirm]);

  const loadHistory = useCallback(
    () =>
      runLoad(
        () => ipc.listHistory(20),
        (list) => setSessions(Array.isArray(list) ? list : []),
        "Could not load session history.",
      ),
    [runLoad],
  );

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  async function handleClearHistory() {
    setIsClearing(true);
    setError(null);
    try {
      await ipc.clearHistory();
      setSessions([]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not clear history.");
    } finally {
      setIsClearing(false);
    }
  }

  return (
    <div style={{ padding: "var(--page-padding)", maxWidth: "var(--page-max-width)" }}>
      {/* Header */}
      <div style={{ marginBottom: "16px" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px" }}>
          <h1
            style={{
              fontFamily: "var(--font-serif)",
              fontSize: "22px",
              fontWeight: 700,
              color: "var(--color-vast)",
              margin: 0,
              letterSpacing: "-0.3px",
            }}
          >
            History
          </h1>
          <button
            type="button"
            onClick={() => setShowClearConfirm(true)}
            onMouseEnter={(event) => {
              if (!event.currentTarget.disabled) {
                event.currentTarget.style.background = "var(--color-error-bg)";
                event.currentTarget.style.color = "var(--color-error-text)";
                event.currentTarget.style.borderColor = "var(--color-error-border)";
              }
            }}
            onMouseLeave={(event) => {
              event.currentTarget.style.background = "transparent";
              event.currentTarget.style.color = sessions.length === 0 ? "var(--color-text-disabled)" : "var(--color-error-text)";
              event.currentTarget.style.borderColor = sessions.length === 0 ? "var(--color-lumen-dark)" : "var(--color-error-border)";
            }}
            disabled={phase !== "ready" || isClearing || sessions.length === 0}
            style={{
              border: "1px solid var(--color-error-border)",
              background: "transparent",
              color: phase !== "ready" || sessions.length === 0 ? "var(--color-text-disabled)" : "var(--color-error-text)",
              borderRadius: "var(--radius-control)",
              padding: "6px 10px",
              minHeight: "32px",
              fontSize: "11px",
              fontWeight: 600,
              cursor: phase !== "ready" || sessions.length === 0 ? "not-allowed" : "pointer",
              transition: "background 0.15s ease, color 0.15s ease, border-color 0.15s ease",
            }}
          >
            {isClearing ? "Clearing..." : "Clear"}
          </button>
        </div>
        <p style={{ margin: "4px 0 0", fontSize: "12px", color: "var(--color-neutral-500)" }}>
          Your past focus sessions.
        </p>
      </div>

      {error && (
        <div
          role="alert"
          style={{
            marginBottom: "12px",
            padding: "8px 12px",
            background: "var(--color-error-bg)",
            border: "1px solid var(--color-error-border)",
            borderRadius: "var(--radius-control)",
            fontSize: "12px",
            color: "var(--color-error-text)",
          }}
        >
          {error}
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: "6px", maxHeight: "420px", overflowY: "auto" }}>
        {phase === "loading" ? (
          <ListLoading />
        ) : phase === "error" ? (
          <ListLoadError
            message={loadError ?? "Could not load session history."}
            onRetry={() =>
              retryLoad(
                () => ipc.listHistory(20),
                (list) => setSessions(Array.isArray(list) ? list : []),
                "Could not load session history.",
              )
            }
          />
        ) : (
          <>
            {sessions.map((s) => (
              <div
                key={s.id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "10px 12px",
                  background: "var(--color-surface)",
                  border: "1px solid var(--color-lumen-dark)",
                  borderRadius: "var(--radius-card)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                  <div
                    style={{
                      width: "30px",
                      height: "30px",
                      borderRadius: "var(--radius-control)",
                      background: statusBg(s.status),
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      flexShrink: 0,
                    }}
                  >
                    <ClockCounterClockwise size={14} weight="bold" color={statusColor(s.status)} />
                  </div>
                  <div>
                    <div style={{ fontSize: "13px", fontWeight: 600, color: "var(--color-vast)", textTransform: "capitalize" }}>
                      {s.mode} Session
                    </div>
                    <div style={{ fontSize: "11px", color: "var(--color-neutral-500)", marginTop: "2px" }}>
                      {new Date(s.started_at).toLocaleString(undefined, {
                        month: "short",
                        day: "numeric",
                        hour: "numeric",
                        minute: "2-digit",
                      })}
                    </div>
                  </div>
                </div>

                <div style={{ textAlign: "right" }}>
                  <span
                    style={{
                      display: "inline-block",
                      padding: "2px 8px",
                      borderRadius: "var(--radius-pill)",
                      fontSize: "11px",
                      fontWeight: 600,
                      color: statusColor(s.status),
                      background: statusBg(s.status),
                      textTransform: "capitalize",
                      marginBottom: "3px",
                    }}
                  >
                    {s.status}
                  </span>
                  <div style={{ fontSize: "11px", color: "var(--color-neutral-400)" }}>
                    {formatDuration(s.planned_duration_sec)} planned
                  </div>
                </div>
              </div>
            ))}

            {sessions.length === 0 && (
              <ListEmpty message="No sessions yet. Start your first focus session." padding="48px 0" />
            )}
          </>
        )}
      </div>

      {showClearConfirm && (
        <div className="confirm-backdrop" role="presentation" onClick={() => setShowClearConfirm(false)} style={{ position: "fixed", inset: 0, zIndex: 10, display: "flex", alignItems: "center", justifyContent: "center", padding: "20px", background: "rgba(26, 26, 26, 0.32)" }}>
          <div ref={confirmDialogRef} className="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="clear-history-title" onClick={(event) => event.stopPropagation()} style={{ width: "min(100%, 320px)", padding: "20px", background: "var(--color-lumen)", border: "none", borderRadius: "var(--radius-card)", boxShadow: "0 18px 50px rgba(26, 26, 26, 0.18)" }}>
            <h2 id="clear-history-title" style={{ margin: 0, fontFamily: "var(--font-serif)", color: "var(--color-vast)", fontSize: "18px" }}>Clear Session History?</h2>
            <p style={{ margin: "8px 0 18px", color: "var(--color-neutral-500)", fontSize: "12px", lineHeight: 1.5 }}>This deletes all saved past sessions. Active session stays safe.</p>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "7px" }}>
              <button ref={cancelButtonRef} type="button" onClick={() => setShowClearConfirm(false)} style={{ border: "1px solid var(--color-lumen-dark)", background: "transparent", color: "var(--color-vast)", borderRadius: "var(--radius-control)", padding: "7px 11px", fontSize: "11px", fontWeight: 600, cursor: "pointer" }}>Cancel</button>
              <button type="button" className="btn-primary" onClick={() => { setShowClearConfirm(false); void handleClearHistory(); }} style={{ border: "1px solid var(--color-pulse)", background: "var(--color-pulse)", color: "var(--color-white)", borderRadius: "var(--radius-pill)", padding: "7px 12px", fontSize: "11px", fontWeight: 600, cursor: "pointer" }}>Clear History</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
