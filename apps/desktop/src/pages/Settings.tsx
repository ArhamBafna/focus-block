import { useState, useEffect } from "react";
import { ipc, AppSettings, ExtensionBridgeStatus } from "../lib/ipc";

function Toggle({
  checked,
  onChange,
  ariaLabel,
  disabled,
}: {
  checked: boolean;
  onChange: () => void;
  ariaLabel?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={onChange}
      style={{
        position: "relative",
        display: "inline-flex",
        alignItems: "center",
        width: "44px",
        height: "24px",
        borderRadius: "100px",
        background: checked ? "var(--color-fathom)" : "var(--color-neutral-200)",
        border: "none",
        cursor: disabled ? "not-allowed" : "pointer",
        opacity: disabled ? 0.6 : 1,
        padding: 0,
        flexShrink: 0,
        transition: "background 0.2s ease",
      }}
    >
      <span
        style={{
          display: "block",
          width: "18px",
          height: "18px",
          borderRadius: "50%",
          background: "#fff",
          boxShadow: "0 1px 3px rgba(0,0,0,0.2)",
          transform: checked ? "translateX(23px)" : "translateX(3px)",
          transition: "transform 0.2s ease",
        }}
      />
    </button>
  );
}

function SettingRow({
  title,
  description,
  control,
}: {
  title: string;
  description: string;
  control: React.ReactNode;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "space-between",
        gap: "12px",
        padding: "12px 14px",
        background: "var(--color-surface)",
        border: "1px solid var(--color-lumen-dark)",
        borderRadius: "10px",
      }}
    >
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: "13px", fontWeight: 600, color: "var(--color-vast)", marginBottom: "3px" }}>
          {title}
        </div>
        <div style={{ fontSize: "11px", color: "var(--color-neutral-500)", lineHeight: 1.5 }}>
          {description}
        </div>
      </div>
      <div style={{ flexShrink: 0, paddingTop: "1px" }}>{control}</div>
    </div>
  );
}

export default function Settings() {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [bridgeStatus, setBridgeStatus] = useState<ExtensionBridgeStatus | null>(null);
  const [bridgeLoading, setBridgeLoading] = useState(true);
  const [repairing, setRepairing] = useState(false);
  const [repairError, setRepairError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    ipc
      .getSettings()
      .then((s) => {
        if (mounted) setSettings(s);
      })
      .catch((err) => {
        console.error(err);
        if (mounted) {
          setLoadError(
            err instanceof Error ? err.message : "Service not running or unreachable"
          );
        }
      });

    ipc
      .checkExtensionBridge()
      .then((status) => {
        if (mounted) {
          setBridgeStatus(status);
          setBridgeLoading(false);
        }
      })
      .catch((err) => {
        console.error(err);
        if (mounted) {
          setBridgeStatus({
            linked: false,
            manifest_path: null,
            host_path: null,
            message: err instanceof Error ? err.message : "Bridge check failed",
          });
          setBridgeLoading(false);
        }
      });

    return () => {
      mounted = false;
    };
  }, []);

  const toggleSetting = async (key: keyof AppSettings) => {
    if (!settings || saving) return;
    const updated: AppSettings = { ...settings, [key]: !settings[key] };
    setSaving(true);
    setSaveError(null);
    try {
      await ipc.updateSettings(updated);
      setSettings(updated);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : "Could not save setting.");
    } finally {
      setSaving(false);
    }
  };

  const handleRepair = async () => {
    setRepairing(true);
    setRepairError(null);
    try {
      const status = await ipc.repairExtensionBridge();
      setBridgeStatus(status);
    } catch (e) {
      console.error("[settings] repairExtensionBridge failed:", e);
      setRepairError(e instanceof Error ? e.message : "Repair failed.");
    } finally {
      setRepairing(false);
    }
  };

  return (
    <div style={{ padding: "20px", maxWidth: "380px" }}>
      {/* Header */}
      <div style={{ marginBottom: "16px" }}>
        <h1 style={{ fontSize: "18px", fontWeight: 700, color: "var(--color-vast)", margin: 0, letterSpacing: "-0.3px" }}>
          Settings
        </h1>
        <p style={{ margin: "4px 0 0", fontSize: "12px", color: "var(--color-neutral-500)" }}>
          Configure how Focus Blocker behaves.
        </p>
      </div>

      {settings === null ? (
        loadError ? (
          <div
            role="alert"
            style={{
              padding: "10px 12px",
              background: "var(--color-pulse-soft)",
              border: "1px solid var(--color-pulse)",
              borderRadius: "8px",
              fontSize: "12px",
              color: "var(--color-pulse)",
              marginBottom: "12px",
            }}
          >
            {loadError}
          </div>
        ) : (
          <div style={{ color: "var(--color-neutral-400)", fontSize: "13px", marginBottom: "12px" }}>Loading…</div>
        )
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "12px" }}>
          <SettingRow
            title="OS Essentials Allowlist"
            description="Allow essential Windows services even during Lockdown mode."
            control={
              <Toggle
                checked={settings.os_allowlist_enabled}
                ariaLabel="OS Essentials Allowlist"
                disabled={saving}
                onChange={() => void toggleSetting("os_allowlist_enabled")}
              />
            }
          />
          <SettingRow
            title="Require stop challenge in Lockdown"
            description="Require a stop challenge before ending a Lockdown session early."
            control={
              <Toggle
                checked={settings.stop_challenge_lockdown}
                ariaLabel="Require stop challenge in Lockdown"
                disabled={saving}
                onChange={() => void toggleSetting("stop_challenge_lockdown")}
              />
            }
          />
          <SettingRow
            title="Require stop challenge in Focus"
            description="Require a stop challenge before ending a Focus session early."
            control={
              <Toggle
                checked={settings.stop_challenge_focus}
                ariaLabel="Require stop challenge in Focus"
                disabled={saving}
                onChange={() => void toggleSetting("stop_challenge_focus")}
              />
            }
          />
          {saveError && (
            <div role="alert" style={{ padding: "8px 12px", background: "var(--color-pulse-soft)", border: "1px solid var(--color-pulse)", borderRadius: "8px", fontSize: "12px", color: "var(--color-pulse)" }}>
              {saveError}
            </div>
          )}
        </div>
      )}

      {/* Extension bridge status footer - always rendered */}
      <div
        style={{
          marginTop: "8px",
          padding: "10px 14px",
          background: "var(--color-neutral-50)",
          border: "1px solid var(--color-lumen-dark)",
          borderRadius: "10px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "12px" }}>
          <span
            style={{
              color: bridgeLoading ? "var(--color-neutral-400)" : bridgeStatus?.linked ? "var(--color-fathom)" : "var(--color-glow)",
              fontSize: "13px",
              lineHeight: 1,
            }}
          >
            {bridgeLoading ? "◌" : bridgeStatus?.linked ? "●" : "○"}
          </span>
          <span
            style={{
              fontWeight: 500,
              color: bridgeLoading ? "var(--color-neutral-500)" : bridgeStatus?.linked ? "var(--color-neutral-700)" : "var(--color-neutral-600)",
            }}
          >
            {bridgeLoading ? "Checking extension link…" : bridgeStatus?.linked ? "Extension linked" : "Extension not linked"}
          </span>
        </div>
        {!bridgeLoading && !bridgeStatus?.linked && (
          <button
            type="button"
            onClick={handleRepair}
            disabled={repairing}
            style={{
              background: "var(--color-surface)",
              border: "1px solid var(--color-neutral-200)",
              borderRadius: "6px",
              padding: "3px 10px",
              fontSize: "11px",
              fontWeight: 600,
              color: "var(--color-vast)",
              cursor: repairing ? "default" : "pointer",
              opacity: repairing ? 0.6 : 1,
            }}
          >
            {repairing ? "Repairing…" : "Repair"}
          </button>
        )}
      </div>
      {repairError && (
        <div
          role="alert"
          style={{
            marginTop: "8px",
            padding: "8px 12px",
            background: "var(--color-pulse-soft)",
            border: "1px solid var(--color-pulse)",
            borderRadius: "8px",
            fontSize: "11px",
            color: "var(--color-pulse)",
          }}
        >
          {repairError}
        </div>
      )}
    </div>
  );
}
