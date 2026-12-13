import { useState, useEffect, useRef, useCallback } from "react";
import { ipc, DomainEntry } from "../lib/ipc";
import { useServiceStatus } from "../components/ServiceStatusProvider";
import { ServiceStatusNotice } from "../components/ServiceStatusNotice";
import { ListEmpty, ListLoadError, ListLoading, useLoadState } from "../components/LoadState";
import { Trash } from "@phosphor-icons/react/Trash";
import { Plus } from "@phosphor-icons/react/Plus";

export default function Allowlist() {
  const { status, unreachable, degraded, error: statusError, retry } = useServiceStatus();
  const [domains, setDomains] = useState<DomainEntry[]>([]);
  const [newDomain, setNewDomain] = useState("");
  const [error, setError] = useState<string | null>(null);
  const wasUnreachableRef = useRef(false);
  const { phase, loadError, runLoad, retryLoad } = useLoadState(setError);

  const sessionActive = !unreachable && Boolean(status?.active_session);

  const loadDomains = useCallback(
    () =>
      runLoad(
        () => ipc.listWhitelist(),
        (list) => setDomains(Array.isArray(list) ? list : []),
        "Could not load allowlist.",
      ),
    [runLoad],
  );

  useEffect(() => {
    void loadDomains();
  }, [loadDomains]);

  useEffect(() => {
    if (wasUnreachableRef.current && !unreachable) {
      void loadDomains();
    }
    wasUnreachableRef.current = unreachable;
  }, [unreachable, loadDomains]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newDomain.trim()) return;
    setError(null);
    try {
      await ipc.addWhitelist(newDomain);
      setNewDomain("");
      void loadDomains();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div style={{ padding: "var(--page-padding)", maxWidth: "var(--page-max-width)", margin: "0 auto" }}>
      {/* Header */}
      <div style={{ marginBottom: "28px" }}>
        <h1
          style={{
            fontFamily: "var(--font-serif)",
            fontSize: "24px",
            fontWeight: 700,
            color: "var(--color-vast)",
            margin: 0,
            letterSpacing: "-0.3px",
          }}
        >
          Allowlist
        </h1>
        <p style={{ margin: "6px 0 0", fontSize: "14px", color: "var(--color-neutral-500)" }}>
          Sites always allowed, even during Lockdown mode.
        </p>
      </div>

      {/* Add form */}
      <form onSubmit={handleAdd} style={{ display: "flex", gap: "10px", marginBottom: "24px" }}>
        <input
          type="text"
          value={newDomain}
          onChange={(e) => {
            setNewDomain(e.target.value);
            setError(null);
          }}
          placeholder="e.g. github.com or https://notion.so/"
          aria-label="Site to allow"
          style={{
            flex: 1,
            padding: "10px 14px",
            fontSize: "14px",
            fontFamily: "var(--font-sans)",
            border: error ? "1.5px solid var(--color-error-border)" : "1.5px solid var(--color-lumen-dark)",
            borderRadius: "var(--radius-control)",
            background: "var(--color-surface)",
            color: "var(--color-vast)",
            transition: "border-color 0.15s",
          }}
          onFocus={(e) => !error && ((e.target as HTMLElement).style.borderColor = "var(--color-fathom)")}
          onBlur={(e) => !error && ((e.target as HTMLElement).style.borderColor = "var(--color-lumen-dark)")}
        />
        <button
          type="submit"
          className="btn-primary"
          style={{
            display: "flex",
            alignItems: "center",
            gap: "6px",
            padding: "10px 18px",
            fontSize: "14px",
            fontWeight: 600,
            fontFamily: "var(--font-sans)",
            background: "var(--color-vast)",
            color: "var(--color-lumen)",
            border: "none",
            borderRadius: "var(--radius-control)",
            cursor: "pointer",
            whiteSpace: "nowrap",
          }}
          onMouseEnter={(e) => ((e.currentTarget as HTMLElement).style.opacity = "0.85")}
          onMouseLeave={(e) => ((e.currentTarget as HTMLElement).style.opacity = "1")}
        >
          <Plus size={15} weight="bold" />
          Add Domain
        </button>
      </form>

      <ServiceStatusNotice
        unreachable={unreachable}
        degraded={degraded}
        error={statusError}
        sessionActive={sessionActive}
        sessionActiveMessage="Cannot change allowed sites while a focus session is active."
        onRetry={() => void retry()}
      />

      {/* Error */}
      {error && (
        <div
          style={{
            marginBottom: "16px",
            padding: "10px 14px",
            background: "var(--color-error-bg)",
            border: "1px solid var(--color-error-border)",
            borderRadius: "var(--radius-control)",
            fontSize: "13px",
            color: "var(--color-error-text)",
          }}
        >
          {error}
        </div>
      )}

      {/* Domain list */}
      <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
        {phase === "loading" ? (
          <ListLoading />
        ) : phase === "error" ? (
          <ListLoadError
            message={loadError ?? "Could not load allowlist."}
            onRetry={() =>
              retryLoad(
                () => ipc.listWhitelist(),
                (list) => setDomains(Array.isArray(list) ? list : []),
                "Could not load allowlist.",
              )
            }
          />
        ) : (
          <>
            {domains.map((d) => (
              <div
                key={d.id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "12px 16px",
                  background: "var(--color-surface)",
                  border: "1px solid var(--color-lumen-dark)",
                  borderRadius: "var(--radius-card)",
                }}
              >
                <span style={{ fontSize: "14px", fontWeight: 500, color: "var(--color-vast)", overflowWrap: "anywhere" }}>
                  {d.domain}
                </span>
                <button
                  type="button"
                  className="btn-icon-danger"
                  aria-label={`Remove ${d.domain}`}
                  title={
                    sessionActive
                      ? "Cannot change allowed sites while a focus session is active"
                      : `Remove ${d.domain}`
                  }
                  disabled={sessionActive}
                  onClick={async () => {
                    if (sessionActive) return;
                    try {
                      await ipc.removeWhitelist(d.id);
                      void loadDomains();
                    } catch (e: unknown) {
                      setError(e instanceof Error ? e.message : String(e));
                    }
                  }}
                  style={{
                    background: "none",
                    border: "none",
                    cursor: sessionActive ? "not-allowed" : "pointer",
                    minWidth: "32px",
                    minHeight: "32px",
                    padding: "4px",
                    borderRadius: "var(--radius-control)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                    opacity: sessionActive ? 0.45 : 1,
                  }}
                >
                  <Trash size={16} weight="bold" />
                </button>
              </div>
            ))}
            {domains.length === 0 && (
              <ListEmpty
                message="No domains on your allowlist yet. Sites added here bypass Lockdown mode."
                padding="48px 0"
                fontSize="14px"
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
