import { useState, useEffect, useCallback } from "react";
import { ipc, DomainEntry } from "../lib/ipc";
import { Trash, Plus } from "@phosphor-icons/react";
import { ListEmpty, ListLoadError, ListLoading, useLoadState } from "../components/LoadState";

export default function Blocklists() {
  const [domains, setDomains] = useState<DomainEntry[]>([]);
  const [newDomain, setNewDomain] = useState("");
  const [error, setError] = useState<string | null>(null);
  const { phase, loadError, runLoad, retryLoad } = useLoadState(setError);

  const loadBlocklist = useCallback(
    () =>
      runLoad(
        () => ipc.listBlocklist(),
        (list) => setDomains(Array.isArray(list) ? list : []),
        "Could not load blocklist.",
      ),
    [runLoad],
  );

  useEffect(() => {
    void loadBlocklist();
    // A queued edit can be rejected after the popup was closed; surface that
    // explanation the next time the user looks at the list.
    ipc.takeSyncError().then((message) => {
      if (message) setError(message);
    }).catch(() => undefined);
  }, [loadBlocklist]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newDomain.trim()) return;
    setError(null);
    try {
      await ipc.addBlocklist(newDomain);
      setNewDomain("");
      void loadBlocklist();
    } catch (e: any) {
      setError(e?.message || String(e));
    }
  };

  return (
    <div style={{ padding: "var(--page-padding)", maxWidth: "var(--page-max-width)" }}>
      {/* Header */}
      <div style={{ marginBottom: "16px" }}>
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
          Blocklist
        </h1>
        <p style={{ margin: "4px 0 0", fontSize: "12px", color: "var(--color-neutral-500)" }}>
          Sites blocked during every focus session.
        </p>
        <p style={{ margin: "5px 0 0", fontSize: "11px", color: "var(--color-neutral-400)" }}>
          <strong>*word</strong> applies to all URLs containing <strong>word</strong>.
        </p>
      </div>

      {/* Add form */}
      <form onSubmit={handleAdd} style={{ display: "flex", gap: "8px", marginBottom: "16px" }}>
        <input
          type="text"
          value={newDomain}
          onChange={(e) => { setNewDomain(e.target.value); setError(null); }}
          placeholder="e.g. youtube.com or *game"
          aria-label="Site to block"
          style={{
            flex: 1,
            padding: "8px 12px",
            fontSize: "13px",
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
            gap: "4px",
            padding: "8px 14px",
            fontSize: "13px",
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
          <Plus size={13} weight="bold" />
          Add
        </button>
      </form>

      {/* Error */}
      {error && (
        <div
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

      {/* Domain list */}
      <div style={{ display: "flex", flexDirection: "column", gap: "6px", maxHeight: "340px", overflowY: "auto" }}>
        {phase === "loading" ? (
          <ListLoading />
        ) : phase === "error" ? (
          <ListLoadError
            message={loadError ?? "Could not load blocklist."}
            onRetry={() =>
              retryLoad(
                () => ipc.listBlocklist(),
                (list) => setDomains(Array.isArray(list) ? list : []),
                "Could not load blocklist.",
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
                  padding: "10px 12px",
                  background: "var(--color-surface)",
                  border: "1px solid var(--color-lumen-dark)",
                  borderRadius: "var(--radius-card)",
                }}
              >
                <span style={{ fontSize: "13px", fontWeight: 500, color: "var(--color-vast)", overflowWrap: "anywhere" }}>
                  {d.domain}
                </span>
                <button
                  type="button"
                  className="btn-icon-danger"
                  aria-label={`Remove ${d.domain}`}
                  onClick={async () => {
                    setError(null);
                    try {
                      await ipc.removeBlocklist(d.id);
                      void loadBlocklist();
                    } catch (e: any) {
                      setError(e?.message || String(e));
                    }
                  }}
                  style={{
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
                  }}
                >
                  <Trash size={14} weight="bold" />
                </button>
              </div>
            ))}
            {domains.length === 0 && (
              <ListEmpty message="No domains yet. Add one above." />
            )}
          </>
        )}
      </div>
    </div>
  );
}
