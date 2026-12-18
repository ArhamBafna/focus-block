import { useCallback, useEffect, useRef, useState } from "react";
import { setupModalDialog } from "@shared";
import {
  ipc,
  DomainEntry,
  TemporaryAllowEntry,
  TemporaryAllowPrepareResult,
  TemporaryAllowUnit,
  errorMessage,
} from "../lib/ipc";
import { Clock, Plus, Trash } from "@phosphor-icons/react";
import { ListEmpty, ListLoadError, ListLoading, useLoadState } from "../components/LoadState";

export function hasExpiredTemporaryAllow(
  entries: Pick<TemporaryAllowEntry, "expires_at">[],
  now: number
): boolean {
  return entries.some((entry) => entry.expires_at <= now);
}

export function shouldRefreshWhitelistOnStorageChange(
  changes: Record<string, unknown>,
  area: chrome.storage.AreaName
): boolean {
  if (area !== "local") return false;
  return (
    "whitelist" in changes ||
    "temporary_allowlist" in changes ||
    "active_session" in changes
  );
}

function remainingTime(expiresAt: number, now: number): string {
  const remainingSeconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const hours = Math.floor(remainingSeconds / 3600);
  const minutes = Math.floor((remainingSeconds % 3600) / 60);
  const seconds = remainingSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m left`;
  if (minutes > 0) return `${minutes}m ${seconds}s left`;
  return `${seconds}s left`;
}

const inputStyle = (hasError: boolean) => ({
  flex: 1,
  minWidth: 0,
  padding: "8px 12px",
  fontSize: "13px",
  fontFamily: "var(--font-sans)",
  border: hasError ? "1.5px solid var(--color-error-border)" : "1.5px solid var(--color-lumen-dark)",
  borderRadius: "var(--radius-control)",
  background: "var(--color-surface)",
  color: "var(--color-vast)",
});

const addButtonStyle = {
  display: "flex",
  alignItems: "center",
  gap: "4px",
  padding: "8px 12px",
  fontSize: "12px",
  fontWeight: 600,
  fontFamily: "var(--font-sans)",
  background: "var(--color-vast)",
  color: "var(--color-lumen)",
  border: "none",
  borderRadius: "var(--radius-control)",
  cursor: "pointer",
  whiteSpace: "nowrap" as const,
};

const removeButtonStyle = {
  background: "none",
  border: "none",
  cursor: "pointer",
  minWidth: "32px",
  minHeight: "32px",
  padding: "4px",
  borderRadius: "var(--radius-control)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  flexShrink: 0,
};

export function TemporaryAllowModal({
  step,
  attempt,
  waitRemainingSec,
  domain,
  durationValue,
  durationUnit,
  reason,
  error,
  submitting,
  onDomainChange,
  onDurationValueChange,
  onDurationUnitChange,
  onReasonChange,
  onCancel,
  onSubmit,
}: {
  step: "wait" | "form";
  attempt: TemporaryAllowPrepareResult;
  waitRemainingSec: number;
  domain: string;
  durationValue: number;
  durationUnit: TemporaryAllowUnit;
  reason: string;
  error: string | null;
  submitting: boolean;
  onDomainChange: (value: string) => void;
  onDurationValueChange: (value: number) => void;
  onDurationUnitChange: (value: TemporaryAllowUnit) => void;
  onReasonChange: (value: string) => void;
  onCancel: () => void;
  onSubmit: (e: React.FormEvent) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const domainInputRef = useRef<HTMLInputElement>(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const submittingRef = useRef(submitting);
  submittingRef.current = submitting;
  // The dialog is wired once on mount; only its initial step matters for focus.
  const initialStepRef = useRef(step);

  useEffect(() => {
    return setupModalDialog({
      container: dialogRef.current,
      getOnEscape: () => () => {
        if (!submittingRef.current) {
          onCancelRef.current();
        }
      },
      initialFocus: initialStepRef.current === "wait" ? cancelButtonRef.current : undefined,
    });
  }, []);

  useEffect(() => {
    if (step === "form") {
      domainInputRef.current?.focus();
    }
  }, [step]);

  return (
    <div
      ref={dialogRef}
      className="confirm-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="temporary-allow-title"
      style={{ position: "fixed", inset: 0, zIndex: 10, display: "flex", alignItems: "center", justifyContent: "center", padding: "20px", background: "rgba(26, 26, 26, 0.32)" }}
    >
      {step === "wait" ? (
        <div className="confirm-dialog" style={{ width: "100%", maxWidth: "310px", padding: "18px", background: "var(--color-surface)", border: "1px solid var(--color-lumen-dark)", borderRadius: "var(--radius-card)", boxShadow: "0 12px 32px rgba(0, 0, 0, 0.2)", textAlign: "center" }}>
          <h2 id="temporary-allow-title" style={{ margin: 0, fontFamily: "var(--font-serif)", fontSize: "18px", color: "var(--color-vast)" }}>
            Temporary Allow ({attempt.used_count + 1} of {attempt.max_count})
          </h2>
          <p style={{ margin: "8px 0 14px", fontSize: "12px", color: "var(--color-neutral-500)", lineHeight: 1.45 }}>
            Wait before granting a temporary exception. Closing this popup resets the wait.
          </p>
          <div style={{ fontSize: "36px", fontWeight: 700, color: "var(--color-fathom)", fontVariantNumeric: "tabular-nums", margin: "8px 0 14px" }}>
            {waitRemainingSec}s
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
            <button ref={cancelButtonRef} type="button" onClick={onCancel} style={{ ...addButtonStyle, background: "var(--color-neutral-100)", color: "var(--color-vast)" }}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <form className="confirm-dialog" onSubmit={onSubmit} style={{ width: "100%", maxWidth: "310px", padding: "18px", background: "var(--color-surface)", border: "1px solid var(--color-lumen-dark)", borderRadius: "var(--radius-card)", boxShadow: "0 12px 32px rgba(0, 0, 0, 0.2)" }}>
          <h2 id="temporary-allow-title" style={{ margin: 0, fontFamily: "var(--font-serif)", fontSize: "18px", color: "var(--color-vast)" }}>
            Temporary Allow ({attempt.used_count + 1} of {attempt.max_count})
          </h2>
          <p style={{ margin: "6px 0 12px", fontSize: "12px", color: "var(--color-neutral-500)" }}>
            Choose the site, how long to allow it, and why you need it.
          </p>
          <input
            ref={domainInputRef}
            type="text"
            value={domain}
            onChange={(e) => onDomainChange(e.target.value)}
            placeholder="e.g. github.com or *game"
            aria-label="Temporary allow site"
            autoFocus
            style={{ ...inputStyle(false), width: "100%", boxSizing: "border-box", marginBottom: "10px" }}
          />
          <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "10px" }}>
            <input
              type="number"
              min={1}
              max={durationUnit === "hours" ? 24 : 60}
              step={1}
              value={durationValue}
              onChange={(e) => onDurationValueChange(Number(e.target.value))}
              aria-label="Temporary allow duration"
              style={{ width: "68px", padding: "7px 10px", borderRadius: "var(--radius-control)", border: "1px solid var(--color-neutral-200)", background: "var(--color-surface)", fontSize: "14px", fontWeight: 600, color: "var(--color-vast)", textAlign: "center", fontFamily: "var(--font-sans)" }}
            />
            <select
              value={durationUnit}
              onChange={(e) => onDurationUnitChange(e.target.value as TemporaryAllowUnit)}
              aria-label="Temporary allow duration unit"
              style={{ flex: 1, padding: "7px 10px", borderRadius: "var(--radius-control)", border: "1px solid var(--color-neutral-200)", background: "var(--color-surface)", fontSize: "13px", color: "var(--color-vast)", fontFamily: "var(--font-sans)" }}
            >
              <option value="seconds">seconds (1–60)</option>
              <option value="minutes">minutes (1–60)</option>
              <option value="hours">hours (1–24)</option>
            </select>
          </div>
          <textarea
            value={reason}
            onChange={(e) => onReasonChange(e.target.value)}
            placeholder="Written reason required..."
            aria-label="Reason for temporary allow"
            rows={3}
            style={{ width: "100%", padding: "8px 10px", borderRadius: "var(--radius-control)", border: "1px solid var(--color-neutral-200)", background: "var(--color-surface)", fontSize: "12px", color: "var(--color-vast)", fontFamily: "var(--font-sans)", resize: "none", boxSizing: "border-box" }}
          />
          {error && <div role="alert" style={{ marginTop: "8px", fontSize: "12px", color: "var(--color-error-text)" }}>{error}</div>}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "14px" }}>
            <button type="button" onClick={onCancel} style={{ ...addButtonStyle, background: "var(--color-neutral-100)", color: "var(--color-vast)" }}>Cancel</button>
            <button type="submit" className="btn-primary" disabled={submitting} style={{ ...addButtonStyle, borderRadius: "var(--radius-pill)", opacity: submitting ? 0.65 : 1 }}>Allow Temporarily</button>
          </div>
        </form>
      )}
    </div>
  );
}

export default function Whitelist() {
  const [domains, setDomains] = useState<DomainEntry[]>([]);
  const [temporaryAllows, setTemporaryAllows] = useState<TemporaryAllowEntry[]>([]);
  const [newDomain, setNewDomain] = useState("");
  const [tempAttempt, setTempAttempt] = useState<TemporaryAllowPrepareResult | null>(null);
  const [tempStep, setTempStep] = useState<"wait" | "form" | null>(null);
  const [tempDomain, setTempDomain] = useState("");
  const [tempDurationValue, setTempDurationValue] = useState(15);
  const [tempDurationUnit, setTempDurationUnit] = useState<TemporaryAllowUnit>("minutes");
  const [tempReason, setTempReason] = useState("");
  const [tempModalError, setTempModalError] = useState<string | null>(null);
  const [submittingTemp, setSubmittingTemp] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const refreshingExpiryRef = useRef(false);
  const { phase, loadError, runLoad, retryLoad } = useLoadState(setError);

  const fetchWhitelistData = useCallback(
    () => Promise.all([ipc.listWhitelist(), ipc.listTemporaryAllows()] as const),
    [],
  );

  const fetchDomains = useCallback(
    () =>
      runLoad(
        fetchWhitelistData,
        ([permanent, temporary]) => {
          setDomains(Array.isArray(permanent) ? permanent : []);
          setTemporaryAllows(Array.isArray(temporary) ? temporary : []);
        },
        "Could not load allowlist.",
      ),
    [fetchWhitelistData, runLoad],
  );

  useEffect(() => {
    void fetchDomains();
    ipc.takeSyncError().then((message) => {
      if (message) setError(message);
    }).catch(() => undefined);

    // Event-driven refresh: the worker owns expiry pruning and writes the
    // updated temporary_allowlist when entries expire on its alarm tick.
    const onStorageChanged = (
      changes: Record<string, chrome.storage.StorageChange>,
      area: chrome.storage.AreaName
    ) => {
      if (shouldRefreshWhitelistOnStorageChange(changes, area)) {
        void fetchDomains();
      }
    };
    chrome.storage?.onChanged?.addListener?.(onStorageChanged);

    const interval = window.setInterval(() => setNow(Date.now()), 250);
    return () => {
      window.clearInterval(interval);
      chrome.storage?.onChanged?.removeListener?.(onStorageChanged);
    };
  }, [fetchDomains]);

  useEffect(() => {
    if (tempStep === "wait" && tempAttempt && now >= tempAttempt.ready_at) {
      setTempStep("form");
    }
  }, [now, tempAttempt, tempStep]);

  useEffect(() => {
    if (!hasExpiredTemporaryAllow(temporaryAllows, now)) {
      refreshingExpiryRef.current = false;
      return;
    }
    if (refreshingExpiryRef.current) return;
    refreshingExpiryRef.current = true;
    void fetchDomains();
  }, [fetchDomains, now, temporaryAllows]);

  const closeTempModal = () => {
    setTempStep(null);
    setTempAttempt(null);
    setTempModalError(null);
    setTempReason("");
  };

  const handleStartTempAllow = async () => {
    setError(null);
    setTempModalError(null);
    try {
      const attempt = await ipc.prepareTemporaryAllow();
      setTempAttempt(attempt);
      setTempDomain(newDomain.trim());
      setTempDurationValue(15);
      setTempDurationUnit("minutes");
      setTempReason("");
      setTempStep(attempt.wait_sec <= 0 ? "form" : "wait");
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newDomain.trim()) return;
    setError(null);
    try {
      await ipc.addWhitelist(newDomain);
      setNewDomain("");
      await fetchDomains();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleTempAllow = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tempAttempt) return;
    if (!tempDomain.trim()) {
      setTempModalError("Enter a site or wildcard such as *game.");
      return;
    }
    const maxForUnit = tempDurationUnit === "hours" ? 24 : 60;
    if (!Number.isInteger(tempDurationValue) || tempDurationValue < 1 || tempDurationValue > maxForUnit) {
      setTempModalError(`Enter a whole number between 1 and ${maxForUnit} ${tempDurationUnit}.`);
      return;
    }
    if (!tempReason.trim()) {
      setTempModalError("Enter a written reason for this temporary allow.");
      return;
    }

    setTempModalError(null);
    setSubmittingTemp(true);
    try {
      await ipc.addTemporaryAllow(
        tempDomain,
        tempDurationValue,
        tempDurationUnit,
        tempReason,
        tempAttempt.attempt_id
      );
      setNewDomain("");
      closeTempModal();
      await fetchDomains();
    } catch (e: unknown) {
      setTempModalError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmittingTemp(false);
    }
  };

  const waitRemainingSec =
    tempAttempt && tempStep === "wait"
      ? Math.max(0, Math.ceil((tempAttempt.ready_at - now) / 1000))
      : 0;

  return (
    <div style={{ padding: "var(--page-padding)", maxWidth: "var(--page-max-width)" }}>
      <div style={{ marginBottom: "16px" }}>
        <h1 style={{ fontFamily: "var(--font-serif)", fontSize: "22px", fontWeight: 700, color: "var(--color-vast)", margin: 0, letterSpacing: "-0.3px" }}>
          Allowlist
        </h1>
        <p style={{ margin: "4px 0 0", fontSize: "12px", color: "var(--color-neutral-500)" }}>
          Sites always allowed, even in Lockdown mode.
        </p>
        <p style={{ margin: "5px 0 0", fontSize: "11px", color: "var(--color-neutral-400)" }}>
          <strong>*word</strong> applies to all URLs containing <strong>word</strong>.
        </p>
      </div>

      <form onSubmit={handleAdd} style={{ marginBottom: "16px" }}>
        <input
          type="text"
          value={newDomain}
          onChange={(e) => { setNewDomain(e.target.value); setError(null); }}
          placeholder="e.g. github.com or *game"
          aria-label="Site to allow"
          style={{ ...inputStyle(Boolean(error)), width: "100%", boxSizing: "border-box" }}
        />
        <div style={{ display: "flex", gap: "8px", marginTop: "8px" }}>
          <button type="submit" className="btn-primary" style={{ ...addButtonStyle, flex: 1, justifyContent: "center" }}>
            <Plus size={13} weight="bold" /> Add
          </button>
          <button
            type="button"
            className="btn-primary"
            onClick={() => void handleStartTempAllow()}
            style={{ ...addButtonStyle, flex: 1, justifyContent: "center" }}
          >
            <Clock size={13} weight="bold" /> Temp Allow
          </button>
        </div>
      </form>

      {error && (
        <div style={{ marginBottom: "12px", padding: "8px 12px", background: "var(--color-error-bg)", border: "1px solid var(--color-error-border)", borderRadius: "var(--radius-control)", fontSize: "12px", color: "var(--color-error-text)" }}>
          {error}
        </div>
      )}

      {tempStep && tempAttempt && (
        <TemporaryAllowModal
          step={tempStep}
          attempt={tempAttempt}
          waitRemainingSec={waitRemainingSec}
          domain={tempDomain}
          durationValue={tempDurationValue}
          durationUnit={tempDurationUnit}
          reason={tempReason}
          error={tempModalError}
          submitting={submittingTemp}
          onDomainChange={(value) => { setTempDomain(value); setTempModalError(null); }}
          onDurationValueChange={setTempDurationValue}
          onDurationUnitChange={setTempDurationUnit}
          onReasonChange={(value) => { setTempReason(value); setTempModalError(null); }}
          onCancel={closeTempModal}
          onSubmit={handleTempAllow}
        />
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: "6px", maxHeight: "300px", overflowY: "auto" }}>
        {phase === "loading" ? (
          <ListLoading />
        ) : phase === "error" ? (
          <ListLoadError
            message={loadError ?? "Could not load allowlist."}
            onRetry={() =>
              retryLoad(
                fetchWhitelistData,
                ([permanent, temporary]) => {
                  setDomains(Array.isArray(permanent) ? permanent : []);
                  setTemporaryAllows(Array.isArray(temporary) ? temporary : []);
                },
                "Could not load allowlist.",
              )
            }
          />
        ) : (
          <>
            {domains.length > 0 && (
              <>
                <div style={{ fontSize: "11px", fontWeight: 700, color: "var(--color-neutral-500)", textTransform: "uppercase", letterSpacing: "0.5px", marginTop: "2px" }}>
                  Permanent
                </div>
                {domains.map((entry) => (
                  <div key={entry.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 12px", background: "var(--color-surface)", border: "1px solid var(--color-lumen-dark)", borderRadius: "var(--radius-card)" }}>
                    <span style={{ fontSize: "13px", fontWeight: 500, color: "var(--color-vast)", overflowWrap: "anywhere" }}>{entry.domain}</span>
                    <button type="button" className="btn-icon-danger" aria-label={`Remove ${entry.domain}`} onClick={async () => {
                      setError(null);
                      try {
                        await ipc.removeWhitelist(entry.id);
                        await fetchDomains();
                      } catch (e) {
                        setError(errorMessage(e));
                      }
                    }} style={removeButtonStyle}>
                      <Trash size={14} weight="bold" />
                    </button>
                  </div>
                ))}
              </>
            )}

            {temporaryAllows.length > 0 && (
              <>
                <div style={{ fontSize: "11px", fontWeight: 700, color: "var(--color-neutral-500)", textTransform: "uppercase", letterSpacing: "0.5px", marginTop: "8px" }}>
                  Temporary
                </div>
                {temporaryAllows.map((entry) => (
                  <div key={entry.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", padding: "10px 12px", background: "var(--color-success-bg)", border: "1px solid var(--color-success-border)", borderRadius: "var(--radius-card)" }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", minWidth: 0 }}>
                        <span style={{ fontSize: "13px", fontWeight: 500, color: "var(--color-vast)", overflowWrap: "anywhere" }}>{entry.domain}</span>
                        <span style={{ padding: "2px 6px", borderRadius: "var(--radius-pill)", background: "var(--color-accent-100)", color: "var(--color-success-text)", fontSize: "9px", fontWeight: 700, letterSpacing: "0.3px" }}>TEMPORARY</span>
                      </div>
                      {entry.reason && (
                        <div style={{ marginTop: "2px", fontSize: "11px", color: "var(--color-neutral-500)", overflowWrap: "anywhere" }}>
                          {entry.reason}
                        </div>
                      )}
                      <div aria-live="polite" style={{ marginTop: "3px", fontSize: "11px", color: "var(--color-success-text)" }}>{remainingTime(entry.expires_at, now)}</div>
                    </div>
                    <button type="button" className="btn-icon-danger" aria-label={`Remove temporary allow for ${entry.domain}`} onClick={async () => {
                      setError(null);
                      try {
                        await ipc.removeTemporaryAllow(entry.id);
                        await fetchDomains();
                      } catch (e: unknown) {
                        setError(e instanceof Error ? e.message : String(e));
                      }
                    }} style={removeButtonStyle}>
                      <Trash size={14} weight="bold" />
                    </button>
                  </div>
                ))}
              </>
            )}

            {domains.length === 0 && temporaryAllows.length === 0 && (
              <ListEmpty message="No allowed sites yet. Add one above." />
            )}
          </>
        )}
      </div>
    </div>
  );
}
