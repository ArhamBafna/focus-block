import { useState, useEffect, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { ipc, Preset, SessionMode } from "../lib/ipc";
import { ListEmpty, ListLoadError, ListLoading, useLoadState } from "../components/LoadState";
import { Trash } from "@phosphor-icons/react/Trash";
import { Plus } from "@phosphor-icons/react/Plus";
import { X } from "@phosphor-icons/react/X";
import { Clock } from "@phosphor-icons/react/Clock";
import { Shield } from "@phosphor-icons/react/Shield";
import { Play } from "@phosphor-icons/react/Play";

type NewPresetForm = {
  name: string;
  mode: SessionMode;
  duration_minutes: number;
  domains: string;
};

const EMPTY_FORM: NewPresetForm = { name: "", mode: "blocklist", duration_minutes: 25, domains: "" };

/** Split a free-text domain list on commas or whitespace, dropping empties. */
function parseDomains(text: string): string[] {
  return text.split(/[\s,]+/).filter(Boolean);
}

export default function Presets() {
  const navigate = useNavigate();
  const [presets, setPresets] = useState<Preset[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<NewPresetForm>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [startingId, setStartingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { phase, loadError, runLoad, retryLoad } = useLoadState(setError);

  const loadPresets = useCallback(
    () =>
      runLoad(
        () => ipc.listPresets(),
        (list) => setPresets(Array.isArray(list) ? list : []),
        "Could not load presets.",
      ),
    [runLoad],
  );

  useEffect(() => {
    void loadPresets();
  }, [loadPresets]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.name.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await ipc.createPreset(
        form.name.trim(),
        form.mode,
        form.duration_minutes,
        parseDomains(form.domains),
        []
      );
      setForm(EMPTY_FORM);
      setShowForm(false);
      void loadPresets();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create preset.");
    } finally {
      setSaving(false);
    }
  };

  const handleStart = async (preset: Preset) => {
    if (startingId) return;
    setStartingId(preset.id);
    setError(null);
    try {
      await ipc.startSession(preset.mode, preset.duration_minutes, preset.id);
      navigate("/");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start session.");
    } finally {
      setStartingId(null);
    }
  };

  const handleDelete = async (preset: Preset) => {
    setError(null);
    try {
      await ipc.deletePreset(preset.id);
      void loadPresets();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete preset.");
    }
  };

  return (
    <div style={{ padding: "var(--page-padding)", maxWidth: "var(--page-max-width)", margin: "0 auto" }}>
      {/* Header */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "16px" }}>
        <div>
          <h1 style={{ fontFamily: "var(--font-serif)", fontSize: "24px", fontWeight: 700, color: "var(--color-vast)", margin: 0, letterSpacing: "-0.3px" }}>
            Presets
          </h1>
          <p style={{ margin: "4px 0 0", fontSize: "12px", color: "var(--color-neutral-500)" }}>
            Saved session configurations you can launch instantly.
          </p>
        </div>
        <button
          type="button"
          className="btn-primary"
          onClick={() => setShowForm(true)}
          style={{
            display: "flex",
            alignItems: "center",
            gap: "4px",
            padding: "8px 14px",
            fontSize: "12px",
            fontWeight: 600,
            fontFamily: "var(--font-sans)",
            background: "var(--color-vast)",
            color: "var(--color-lumen)",
            border: "none",
            borderRadius: "var(--radius-pill)",
            cursor: "pointer",
            whiteSpace: "nowrap",
          }}
          onMouseEnter={(e) => ((e.currentTarget as HTMLElement).style.opacity = "0.85")}
          onMouseLeave={(e) => ((e.currentTarget as HTMLElement).style.opacity = "1")}
        >
          <Plus size={13} weight="bold" />
          New Preset
        </button>
      </div>

      {/* New Preset Form */}
      {showForm && (
        <div
          className="confirm-dialog"
          style={{
            marginBottom: "24px",
            padding: "20px",
            background: "var(--color-surface)",
            border: "1.5px solid var(--color-lumen-dark)",
            borderRadius: "var(--radius-card)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "16px" }}>
            <span style={{ fontSize: "15px", fontWeight: 600, color: "var(--color-vast)" }}>New Preset</span>
            <button
              type="button"
              className="btn-icon"
              aria-label="Close preset form"
              onClick={() => { setShowForm(false); setForm(EMPTY_FORM); }}
              style={{ background: "none", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", minWidth: "32px", minHeight: "32px", padding: "4px", borderRadius: "var(--radius-control)" }}
            >
              <X size={16} weight="bold" />
            </button>
          </div>
          <form onSubmit={handleCreate} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            <div>
              <label htmlFor="preset-name" style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "var(--color-neutral-600)", marginBottom: "6px", textTransform: "uppercase", letterSpacing: "0.5px" }}>
                Name
              </label>
              <input
                id="preset-name"
                type="text"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                placeholder="e.g. Deep Work, No Social"
                required
                style={{
                  width: "100%",
                  padding: "9px 12px",
                  fontSize: "14px",
                  fontFamily: "var(--font-sans)",
                  border: "1.5px solid var(--color-lumen-dark)",
                  borderRadius: "var(--radius-control)",
                  background: "var(--color-background)",
                  color: "var(--color-vast)",
                  boxSizing: "border-box",
                }}
                onFocus={(e) => ((e.target as HTMLElement).style.borderColor = "var(--color-fathom)")}
                onBlur={(e) => ((e.target as HTMLElement).style.borderColor = "var(--color-lumen-dark)")}
              />
            </div>

            <div style={{ display: "flex", gap: "12px" }}>
              <div style={{ flex: 1 }}>
                <label htmlFor="preset-mode" style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "var(--color-neutral-600)", marginBottom: "6px", textTransform: "uppercase", letterSpacing: "0.5px" }}>
                  Mode
                </label>
                <select
                  id="preset-mode"
                  value={form.mode}
                  onChange={(e) => setForm((f) => ({ ...f, mode: e.target.value as SessionMode }))}
                  style={{
                    width: "100%",
                    padding: "9px 12px",
                    fontSize: "14px",
                    fontFamily: "var(--font-sans)",
                    border: "1.5px solid var(--color-lumen-dark)",
                    borderRadius: "var(--radius-control)",
                    background: "var(--color-background)",
                    color: "var(--color-vast)",
                    boxSizing: "border-box",
                    cursor: "pointer",
                  }}
                >
                  <option value="blocklist">Blocklist</option>
                  <option value="lockdown">Lockdown</option>
                </select>
              </div>

              <div style={{ flex: 1 }}>
                <label htmlFor="preset-duration" style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "var(--color-neutral-600)", marginBottom: "6px", textTransform: "uppercase", letterSpacing: "0.5px" }}>
                  Duration (minutes)
                </label>
                <input
                  id="preset-duration"
                  type="number"
                  min={1}
                  max={480}
                  value={form.duration_minutes}
                  onChange={(e) => setForm((f) => ({ ...f, duration_minutes: parseInt(e.target.value) || 25 }))}
                  style={{
                    width: "100%",
                    padding: "9px 12px",
                    fontSize: "14px",
                    fontFamily: "var(--font-sans)",
                    border: "1.5px solid var(--color-lumen-dark)",
                    borderRadius: "var(--radius-control)",
                    background: "var(--color-background)",
                    color: "var(--color-vast)",
                    boxSizing: "border-box",
                  }}
                  onFocus={(e) => ((e.target as HTMLElement).style.borderColor = "var(--color-fathom)")}
                  onBlur={(e) => ((e.target as HTMLElement).style.borderColor = "var(--color-lumen-dark)")}
                />
              </div>
            </div>

            {form.mode === "blocklist" && (
              <div>
                <label htmlFor="preset-domains" style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "var(--color-neutral-600)", marginBottom: "6px", textTransform: "uppercase", letterSpacing: "0.5px" }}>
                  Domains (optional, comma-separated)
                </label>
                <input
                  id="preset-domains"
                  type="text"
                  value={form.domains}
                  onChange={(e) => setForm((f) => ({ ...f, domains: e.target.value }))}
                  placeholder="e.g. youtube.com, instagram.com"
                  style={{
                    width: "100%",
                    padding: "9px 12px",
                    fontSize: "14px",
                    fontFamily: "var(--font-sans)",
                    border: "1.5px solid var(--color-lumen-dark)",
                    borderRadius: "var(--radius-control)",
                    background: "var(--color-background)",
                    color: "var(--color-vast)",
                    boxSizing: "border-box",
                  }}
                  onFocus={(e) => ((e.target as HTMLElement).style.borderColor = "var(--color-fathom)")}
                  onBlur={(e) => ((e.target as HTMLElement).style.borderColor = "var(--color-lumen-dark)")}
                />
                <p style={{ margin: "4px 0 0", fontSize: "11px", color: "var(--color-neutral-400)" }}>
                  Leave empty to use whatever is in your blocklist when you press Start.
                </p>
              </div>
            )}

            <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end", marginTop: "4px" }}>
              <button
                type="button"
                onClick={() => { setShowForm(false); setForm(EMPTY_FORM); }}
                style={{
                  padding: "8px 16px",
                  fontSize: "14px",
                  fontWeight: 500,
                  fontFamily: "var(--font-sans)",
                  background: "transparent",
                  color: "var(--color-neutral-600)",
                  border: "1.5px solid var(--color-lumen-dark)",
                  borderRadius: "var(--radius-control)",
                  cursor: "pointer",
                }}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn-primary"
                disabled={saving}
                style={{
                  padding: "8px 20px",
                  fontSize: "14px",
                  fontWeight: 600,
                  fontFamily: "var(--font-sans)",
                  background: "var(--color-vast)",
                  color: "var(--color-lumen)",
                  border: "none",
                  borderRadius: "var(--radius-pill)",
                  cursor: saving ? "not-allowed" : "pointer",
                  opacity: saving ? 0.7 : 1,
                }}
              >
                {saving ? "Creating…" : "Create Preset"}
              </button>
            </div>
          </form>
        </div>
      )}

      {error && (
        <div role="alert" style={{ marginBottom: "12px", padding: "8px 12px", background: "var(--color-error-bg)", border: "1px solid var(--color-error-border)", borderRadius: "var(--radius-control)", fontSize: "12px", color: "var(--color-error-text)" }}>
          {error}
        </div>
      )}

      {/* Preset grid */}
      {phase === "loading" ? (
        <ListLoading />
      ) : phase === "error" ? (
        <ListLoadError
          message={loadError ?? "Could not load presets."}
          onRetry={() =>
            retryLoad(
              () => ipc.listPresets(),
              (list) => setPresets(Array.isArray(list) ? list : []),
              "Could not load presets.",
            )
          }
        />
      ) : (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "1fr", gap: "8px" }}>
            {presets.map((p) => (
              <div
                key={p.id}
                style={{
                  padding: "12px 14px",
                  background: "var(--color-surface)",
                  border: "1px solid var(--color-lumen-dark)",
                  borderRadius: "var(--radius-card)",
                  display: "flex",
                  flexDirection: "column",
                  gap: "8px",
                }}
              >
                <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "8px" }}>
                  <div>
                    <div style={{ fontSize: "15px", fontWeight: 600, color: "var(--color-vast)" }}>{p.name}</div>
                    <div style={{ display: "flex", alignItems: "center", gap: "10px", marginTop: "4px" }}>
                      <span style={{ display: "flex", alignItems: "center", gap: "4px", fontSize: "12px", color: "var(--color-neutral-500)" }}>
                        <Shield size={12} weight="bold" />
                        <span style={{ textTransform: "capitalize" }}>{p.mode}</span>
                      </span>
                      <span style={{ display: "flex", alignItems: "center", gap: "4px", fontSize: "12px", color: "var(--color-neutral-500)" }}>
                        <Clock size={12} weight="bold" />
                        {p.duration_minutes}m
                      </span>
                      <span style={{ fontSize: "12px", color: "var(--color-neutral-500)" }}>
                        {p.mode === "blocklist"
                          ? p.blocklist.length > 0
                            ? `${p.blocklist.length} site${p.blocklist.length === 1 ? "" : "s"}`
                            : "Uses current blocklist"
                          : "Everything"}
                      </span>
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={startingId !== null}
                      onClick={() => handleStart(p)}
                      aria-label={`Start preset ${p.name}`}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                        padding: "6px 12px",
                        fontSize: "12px",
                        fontWeight: 600,
                        fontFamily: "var(--font-sans)",
                        background: p.mode === "lockdown" ? "var(--color-pulse)" : "var(--color-fathom)",
                        color: "var(--color-lumen)",
                        border: "none",
                        borderRadius: "var(--radius-pill)",
                        cursor: startingId ? "not-allowed" : "pointer",
                        opacity: startingId && startingId !== p.id ? 0.6 : 1,
                      }}
                      onMouseEnter={(e) => ((e.currentTarget as HTMLElement).style.opacity = "0.9")}
                      onMouseLeave={(e) => ((e.currentTarget as HTMLElement).style.opacity = "1")}
                    >
                      <Play size={11} weight="bold" />
                      {startingId === p.id ? "Starting…" : "Start"}
                    </button>
                    <button
                      type="button"
                      className="btn-icon-danger"
                      disabled={startingId !== null}
                      onClick={() => handleDelete(p)}
                      style={{
                        background: "none",
                        border: "none",
                        cursor: startingId ? "not-allowed" : "pointer",
                        minWidth: "32px",
                        minHeight: "32px",
                        padding: "4px",
                        borderRadius: "var(--radius-control)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                      }}
                      aria-label={`Delete preset ${p.name}`}
                    >
                      <Trash size={15} weight="bold" />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>

          {presets.length === 0 && !showForm && (
            <ListEmpty message="No presets yet. Create one to quickly launch your favourite session setup." />
          )}
        </>
      )}
    </div>
  );
}
