import { useState, useEffect, useCallback, useRef } from "react";
import { Link } from "react-router-dom";
import { CheckCircle, SpinnerGap, WarningCircle } from "@phosphor-icons/react";

import { ipc, AppSettings, APP_VERSION } from "../lib/ipc";
import { ListLoadError, ListLoading, useLoadState } from "../components/LoadState";

export function Toggle({
  checked,
  onChange,
  ariaLabel,
}: {
  checked: boolean;
  onChange: () => void;
  ariaLabel: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      onClick={onChange}
      style={{
        position: "relative",
        display: "inline-flex",
        alignItems: "center",
        width: "44px",
        height: "24px",
        borderRadius: "var(--radius-pill)",
        background: checked ? "var(--color-fathom)" : "var(--color-neutral-200)",
        border: "none",
        cursor: "pointer",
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
          borderRadius: "var(--radius-pill)",
          background: "var(--color-surface)",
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
  layout = "horizontal",
}: {
  title: React.ReactNode;
  description: string;
  control: React.ReactNode;
  layout?: "horizontal" | "vertical";
}) {
  const hasDescription = Boolean(description);
  const isVertical = layout === "vertical";
  return (
    <div
      style={{
        display: "flex",
        flexDirection: isVertical ? "column" : "row",
        alignItems: isVertical ? "stretch" : (hasDescription ? "flex-start" : "center"),
        justifyContent: "space-between",
        gap: isVertical ? "8px" : "12px",
        padding: "12px 14px",
        background: "var(--color-surface)",
        border: "1px solid var(--color-lumen-dark)",
        borderRadius: "var(--radius-card)",
      }}
    >
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: "13px", fontWeight: 600, color: "var(--color-vast)", marginBottom: hasDescription ? "3px" : 0 }}>
          {title}
        </div>
        {hasDescription && (
          <div style={{ fontSize: "11px", color: "var(--color-neutral-500)", lineHeight: 1.5 }}>
            {description}
          </div>
        )}
      </div>
      <div style={{ flexShrink: 0, paddingTop: (!isVertical && hasDescription) ? "1px" : 0 }}>
        {control}
      </div>
    </div>
  );
}

export default function Settings() {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [desktopConnected, setDesktopConnected] = useState<boolean | null>(null);
  const mountedRef = useRef(true);
  const { phase, loadError, runLoad, retryLoad } = useLoadState(setError);

  const checkDesktopLink = useCallback(() => {
    ipc
      .checkNativePolicy()
      .then((connected) => {
        if (mountedRef.current) setDesktopConnected(connected);
      })
      .catch(() => {
        if (mountedRef.current) setDesktopConnected(false);
      });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void runLoad(() => ipc.getSettings(), setSettings, "Could not load settings.");
    checkDesktopLink();

    return () => {
      mountedRef.current = false;
    };
  }, [checkDesktopLink, runLoad]);

  // One generic saver keyed by setting name. Only one save runs at a time;
  // failures surface inline instead of a browser-native dialog.
  const saveSetting = async <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    if (!settings || saving) return;
    setSaving(true);
    setError(null);
    try {
      const updated = { ...settings, [key]: value } as AppSettings;
      await ipc.updateSettings(updated);
      setSettings(updated);
    } catch (e) {
      setError(
        "Could not save this setting. " + (e instanceof Error ? e.message : String(e))
      );
    } finally {
      setSaving(false);
    }
  };

  const changeStopChallenge = (e: React.ChangeEvent<HTMLSelectElement>) => {
    void saveSetting("stop_challenge", e.target.value);
  };

  const changeCountdownDuration = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const duration = parseInt(e.target.value, 10);
    if (!Number.isNaN(duration)) void saveSetting("challenge_countdown_duration", duration);
  };

  const toggleLockdownChallenge = () => {
    if (settings) void saveSetting("stop_challenge_lockdown", !settings.stop_challenge_lockdown);
  };

  const toggleFocusChallenge = () => {
    if (settings) void saveSetting("stop_challenge_focus", !settings.stop_challenge_focus);
  };

  const toggleCountdownBreathing = () => {
    if (settings) void saveSetting("challenge_countdown_breathing", !settings.challenge_countdown_breathing);
  };

  return (
    <div style={{ padding: "var(--page-padding)", maxWidth: "var(--page-max-width)" }}>
      {/* Header */}
      <div style={{ marginBottom: "16px" }}>
        <h1 style={{ fontFamily: "var(--font-serif)", fontSize: "22px", fontWeight: 700, color: "var(--color-vast)", margin: 0, letterSpacing: "-0.3px" }}>
          Settings
        </h1>
        <p style={{ margin: "4px 0 0", fontSize: "12px", color: "var(--color-neutral-500)" }}>
          Configure how Focus Blocker behaves.
        </p>
      </div>

      {settings === null ? (
        phase === "error" ? (
          <ListLoadError
            message={loadError ?? "Could not load settings."}
            onRetry={() => {
              checkDesktopLink();
              retryLoad(() => ipc.getSettings(), setSettings, "Could not load settings.");
            }}
          />
        ) : (
          <ListLoading />
        )
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          {error && (
            <div
              role="alert"
              style={{
                padding: "9px 10px",
                borderRadius: "var(--radius-control)",
                background: "var(--color-error-bg)",
                border: "1px solid var(--color-error-border)",
                color: "var(--color-error-text)",
                fontSize: "12px",
                lineHeight: 1.35,
              }}
            >
              {error}
            </div>
          )}
          <SettingRow
            layout="vertical"
            title="Session Stop Challenge"
            description="Challenge required to end a session early."
            control={
              <select
                value={settings.stop_challenge}
                onChange={changeStopChallenge}
                aria-label="Session stop challenge"
                style={{
                  width: "100%",
                  padding: "6px 10px",
                  borderRadius: "var(--radius-control)",
                  border: "1px solid var(--color-neutral-200)",
                  background: "var(--color-surface)",
                  color: "var(--color-vast)",
                  fontSize: "13px",
                  fontFamily: "var(--font-sans)",
                  cursor: "pointer",
                }}
              >
                <option value="none">None</option>
                <option value="random">Random Challenge</option>
                <option value="countdown">Countdown Timer</option>
                <option value="typing">Type a Paragraph</option>
                <option value="pattern">Pattern Memory Puzzle</option>
                <option value="math">Mental Challenge (Math/Logic)</option>
                <option value="reflection">Reflection Prompt</option>
              </select>
            }
          />

          {settings.stop_challenge !== "none" && (
            <>
              <SettingRow
                title="Lockdown Sessions"
                description="Challenge required before stopping a lockdown session early."
                control={
                  <Toggle
                    checked={settings.stop_challenge_lockdown}
                    ariaLabel="Require stop challenge in Lockdown sessions"
                    onChange={toggleLockdownChallenge}
                  />
                }
              />
              <SettingRow
                title="Focus Sessions"
                description="Challenge required before stopping a standard focus session early."
                control={
                  <Toggle
                    checked={settings.stop_challenge_focus}
                    ariaLabel="Require stop challenge in Focus sessions"
                    onChange={toggleFocusChallenge}
                  />
                }
              />
            </>
          )}

          {settings.stop_challenge === "countdown" && (settings.stop_challenge_lockdown || settings.stop_challenge_focus) && (
            <div style={{ paddingLeft: "16px", borderLeft: "2px solid var(--color-neutral-200)", display: "flex", flexDirection: "column", gap: "8px", marginLeft: "4px" }}>
              <SettingRow
                title="Timer Duration"
                description="How long to wait before ending the session."
                control={
                  <select
                    value={settings.challenge_countdown_duration}
                    onChange={changeCountdownDuration}
                    aria-label="Countdown timer duration"
                    style={{
                      padding: "6px 10px",
                      borderRadius: "var(--radius-control)",
                      border: "1px solid var(--color-neutral-200)",
                      background: "var(--color-surface)",
                      color: "var(--color-vast)",
                      fontSize: "13px",
                      fontFamily: "var(--font-sans)",
                      cursor: "pointer",
                    }}
                  >
                    <option value={15}>15s</option>
                    <option value={30}>30s</option>
                    <option value={60}>60s</option>
                    <option value={120}>2 min</option>
                  </select>
                }
              />
              <SettingRow
                title="Breathing Exercises"
                description="Follow a guided breathing exercise during the countdown."
                control={
                  <Toggle
                    checked={settings.challenge_countdown_breathing}
                    ariaLabel="Breathing exercises during countdown"
                    onChange={toggleCountdownBreathing}
                  />
                }
              />
            </div>
          )}

          {/* Extension info & desktop sync status */}
          <div
            style={{
              marginTop: "8px",
              padding: "12px 14px",
              background: "var(--color-neutral-50)",
              border: "1px solid var(--color-lumen-dark)",
              borderRadius: "var(--radius-card)",
              fontSize: "11px",
              color: "var(--color-neutral-500)",
              lineHeight: 1.6,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong style={{ color: "var(--color-neutral-700)" }}>
                Focus Blocker Extension v{typeof chrome !== "undefined" && chrome.runtime?.getManifest ? chrome.runtime.getManifest().version : APP_VERSION}
              </strong>
              <span
                style={{
                  fontSize: "11px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                  color: desktopConnected === true ? "var(--color-success-text)" : desktopConnected === false ? "var(--color-warning-text)" : "var(--color-neutral-400)",
                  fontWeight: 500,
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center" }}>
                  {desktopConnected === true ? (
                    <CheckCircle size={13} weight="bold" color="var(--color-success-icon)" />
                  ) : desktopConnected === false ? (
                    <WarningCircle size={13} weight="bold" color="var(--color-warning-icon)" />
                  ) : (
                    <SpinnerGap size={13} weight="bold" className="animate-spin" color="var(--color-neutral-400)" />
                  )}
                </span>
                <span>{desktopConnected === true ? "Desktop connected" : desktopConnected === false ? "Desktop not running" : "Checking…"}</span>
              </span>
            </div>
            <div style={{ marginTop: "4px" }}>
              <Link
                to="/privacy"
                style={{
                  color: "var(--color-fathom)",
                  fontWeight: 600,
                  textDecoration: "none",
                }}
              >
                Privacy
              </Link>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
