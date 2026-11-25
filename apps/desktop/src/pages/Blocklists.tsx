import { useState, useEffect } from "react";
import { ipc, AppBlockEntry, AppBlockTarget, DomainEntry } from "../lib/ipc";
import { File } from "@phosphor-icons/react/File";
import { Plus } from "@phosphor-icons/react/Plus";
import { SpinnerGap } from "@phosphor-icons/react/SpinnerGap";
import { SquaresFour } from "@phosphor-icons/react/SquaresFour";
import { Trash } from "@phosphor-icons/react/Trash";
import { WindowsLogo } from "@phosphor-icons/react/WindowsLogo";
import { listStoreApps, pickExecutable, StoreApp } from "../lib/app-picker";
import { AppPickerModal, DiscoveredApp } from "../components/AppPickerModal";

type Notice = { tone: "success" | "error"; text: string } | null;

function appTargetDetails(target: AppBlockTarget) {
  if (target.kind === "executable") {
    return { label: "Executable", value: target.path, icon: <File size={17} /> };
  }
  return {
    label: "Microsoft Store app",
    value: target.package_family_name,
    icon: <WindowsLogo size={17} />,
  };
}

export default function Blocklists() {
  const [domains, setDomains] = useState<DomainEntry[]>([]);
  const [newDomain, setNewDomain] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [appTargets, setAppTargets] = useState<AppBlockEntry[]>([]);
  const [appsLoading, setAppsLoading] = useState(true);
  const [appActionLoading, setAppActionLoading] = useState(false);
  const [storeApps, setStoreApps] = useState<StoreApp[]>([]);
  const [storeAppsLoading, setStoreAppsLoading] = useState(false);
  const [storePickerOpen, setStorePickerOpen] = useState(false);
  const [selectedPackageFamily, setSelectedPackageFamily] = useState("");
  const [appNotice, setAppNotice] = useState<Notice>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [sessionActive, setSessionActive] = useState(false);

  const fetchSessionState = async () => {
    try {
      const current = await ipc.getStatus();
      setSessionActive(Boolean(current.active_session));
    } catch {
      // An unreachable service cannot grant permission to bypass the lock;
      // keep removals disabled rather than assuming no session is running.
      setSessionActive(true);
    }
  };

  const fetchDomains = async () => {
    try {
      const list = await ipc.listBlocklist();
      setDomains(Array.isArray(list) ? list : []);
    } catch (e) {
      console.error(e);
      setDomains([]);
    }
  };

  const fetchAppTargets = async () => {
    setAppsLoading(true);
    try {
      const res = await ipc.listAppBlockTargets();
      setAppTargets(Array.isArray(res?.targets) ? res.targets : []);
    } catch (e: any) {
      setAppNotice({ tone: "error", text: e?.message || "Could not load app targets." });
      setAppTargets([]);
    } finally {
      setAppsLoading(false);
    }
  };

  useEffect(() => {
    fetchDomains();
    fetchAppTargets();
    void fetchSessionState();
    const timer = window.setInterval(() => {
      void fetchSessionState();
    }, 2000);
    return () => window.clearInterval(timer);
  }, []);

  const handleToggleApp = async (app: DiscoveredApp) => {
    const match = appTargets.find((entry) => {
      if (entry.target.kind === "executable" && app.target.kind === "executable") {
        return entry.target.path.toLowerCase() === app.target.path.toLowerCase();
      }
      if (entry.target.kind === "package" && app.target.kind === "package") {
        return (
          entry.target.package_family_name.toLowerCase() ===
          app.target.package_family_name.toLowerCase()
        );
      }
      return false;
    });

    try {
      if (match) {
        await ipc.removeAppBlockTarget(match.id);
        setAppNotice({ tone: "success", text: `Removed ${app.displayName} from blocked apps.` });
      } else {
        await ipc.addAppBlockTarget(app.target);
        setAppNotice({ tone: "success", text: `Added ${app.displayName} to blocked apps.` });
      }
      const res = await ipc.listAppBlockTargets();
      setAppTargets(Array.isArray(res?.targets) ? res.targets : []);
    } catch (e: any) {
      setAppNotice({ tone: "error", text: e?.message || "Failed to update blocked application." });
    }
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newDomain.trim()) return;
    setError(null);
    try {
      await ipc.addBlocklist(newDomain);
      setNewDomain("");
      fetchDomains();
    } catch (e: any) {
      setError(e?.message || String(e));
    }
  };

  const addAppTarget = async (target: AppBlockTarget, successMessage: string) => {
    setAppActionLoading(true);
    setAppNotice(null);
    try {
      await ipc.addAppBlockTarget(target);
      setAppTargets((await ipc.listAppBlockTargets()).targets);
      setAppNotice({ tone: "success", text: successMessage });
    } catch (e: any) {
      setAppNotice({ tone: "error", text: e?.message || "Could not add app target." });
    } finally {
      setAppActionLoading(false);
    }
  };

  const chooseExecutable = async () => {
    try {
      const path = await pickExecutable();
      if (path) await addAppTarget({ kind: "executable", path }, "Executable added to app blocking.");
    } catch (e: any) {
      setAppNotice({ tone: "error", text: e?.message || "Could not open executable picker." });
    }
  };

  const openStorePicker = async () => {
    setStorePickerOpen(true);
    setAppNotice(null);
    if (storeApps.length > 0) return;
    setStoreAppsLoading(true);
    try {
      const apps = await listStoreApps();
      setStoreApps(apps);
      setSelectedPackageFamily(apps[0]?.packageFamilyName || "");
      if (apps.length === 0) {
        setAppNotice({ tone: "error", text: "No Microsoft Store apps were found for this Windows account." });
      }
    } catch (e: any) {
      setAppNotice({ tone: "error", text: e?.message || "Could not list Microsoft Store apps." });
    } finally {
      setStoreAppsLoading(false);
    }
  };

  const addSelectedStoreApp = async () => {
    if (!selectedPackageFamily) return;
    await addAppTarget(
      { kind: "package", package_family_name: selectedPackageFamily },
      "Microsoft Store app added to app blocking.",
    );
  };

  const removeAppTarget = async (id: number) => {
    setAppActionLoading(true);
    setAppNotice(null);
    try {
      await ipc.removeAppBlockTarget(id);
      setAppTargets((await ipc.listAppBlockTargets()).targets);
      setAppNotice({ tone: "success", text: "App target removed." });
    } catch (e: any) {
      setAppNotice({ tone: "error", text: e?.message || "Could not remove app target." });
    } finally {
      setAppActionLoading(false);
    }
  };

  const appButtonStyle: React.CSSProperties = {
    display: "flex",
    alignItems: "center",
    gap: "7px",
    padding: "9px 13px",
    fontSize: "13px",
    fontWeight: 600,
    fontFamily: "var(--font-sans)",
    background: "var(--color-surface)",
    color: "var(--color-vast)",
    border: "1px solid var(--color-lumen-dark)",
    borderRadius: "9px",
    cursor: "pointer",
  };

  return (
    <div style={{ padding: "20px", maxWidth: "720px" }}>
      {/* Header */}
      <div style={{ marginBottom: "16px" }}>
        <h1
          style={{
            fontSize: "18px",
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
        <p style={{ margin: "6px 0 0", fontSize: "11px", color: "var(--color-neutral-400)" }}>
          These sites are saved with your sessions. Browser blocking currently uses the
          extension's own list; syncing this list to Chrome is planned.
        </p>
      </div>

      {/* Add form */}
      <form onSubmit={handleAdd} style={{ display: "flex", gap: "8px", marginBottom: "16px" }}>
        <input
          type="text"
          value={newDomain}
          onChange={(e) => { setNewDomain(e.target.value); setError(null); }}
          placeholder="e.g. youtube.com or reddit.com"
          style={{
            flex: 1,
            padding: "8px 12px",
            fontSize: "13px",
            fontFamily: "var(--font-sans)",
            border: error ? "1.5px solid #e05c5c" : "1.5px solid var(--color-lumen-dark)",
            borderRadius: "8px",
            background: "var(--color-surface)",
            color: "var(--color-vast)",
            outline: "none",
            transition: "border-color 0.15s",
          }}
          onFocus={(e) => !error && ((e.target as HTMLElement).style.borderColor = "var(--color-fathom)")}
          onBlur={(e) => !error && ((e.target as HTMLElement).style.borderColor = "var(--color-lumen-dark)")}
        />
        <button
          type="submit"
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
            borderRadius: "8px",
            cursor: "pointer",
            whiteSpace: "nowrap",
            transition: "opacity 0.15s",
          }}
          onMouseEnter={(e) => ((e.currentTarget as HTMLElement).style.opacity = "0.85")}
          onMouseLeave={(e) => ((e.currentTarget as HTMLElement).style.opacity = "1")}
        >
          <Plus size={13} weight="bold" />
          Add
        </button>
      </form>

      {/* A running session owns the list; explain why deletion is unavailable. */}
      {sessionActive && (
        <div
          role="status"
          style={{
            marginBottom: "12px",
            padding: "8px 12px",
            background: "#fff0f0",
            border: "1px solid #f8d0d0",
            borderRadius: "8px",
            fontSize: "12px",
            color: "var(--color-pulse)",
          }}
        >
          Cannot remove blocked sites while a focus session is active.
        </div>
      )}

      {/* Error */}
      {error && (
        <div
          style={{
            marginBottom: "12px",
            padding: "8px 12px",
            background: "#fff0f0",
            border: "1px solid #f8d0d0",
            borderRadius: "8px",
            fontSize: "12px",
            color: "var(--color-pulse)",
          }}
        >
          {error}
        </div>
      )}

      {/* Domain list */}
      <div style={{ display: "flex", flexDirection: "column", gap: "6px", maxHeight: "340px", overflowY: "auto" }}>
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
              borderRadius: "8px",
            }}
          >
            <span style={{ fontSize: "13px", fontWeight: 500, color: "var(--color-vast)" }}>
              {d.domain}
            </span>
            <button
              aria-label={`Remove ${d.domain}`}
              title={sessionActive ? "Cannot remove blocked sites while a focus session is active" : `Remove ${d.domain}`}
              disabled={sessionActive}
              onClick={async () => {
                if (sessionActive) return;
                try {
                  await ipc.removeBlocklist(d.id);
                  fetchDomains();
                } catch (e: any) {
                  setError(e?.message || String(e));
                }
              }}
              style={{
                background: "none",
                border: "none",
                cursor: sessionActive ? "not-allowed" : "pointer",
                padding: "3px",
                borderRadius: "5px",
                color: "var(--color-neutral-400)",
                display: "flex",
                alignItems: "center",
                opacity: sessionActive ? 0.45 : 1,
                transition: "color 0.15s",
              }}
              onMouseEnter={(e) => ((e.currentTarget as HTMLElement).style.color = "#e05c5c")}
              onMouseLeave={(e) => ((e.currentTarget as HTMLElement).style.color = "var(--color-neutral-400)")}
            >
              <Trash size={14} />
            </button>
          </div>
        ))}
        {domains.length === 0 && (
          <div
            style={{
              textAlign: "center",
              padding: "36px 0",
              color: "var(--color-neutral-400)",
              fontSize: "13px",
            }}
          >
            No domains yet. Add one above.
          </div>
        )}
      </div>

      {/* Blocked Applications Section */}
      <section style={{ marginTop: "32px", paddingTop: "24px", borderTop: "1px solid var(--color-lumen-dark)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "18px", gap: "16px", flexWrap: "wrap" }}>
          <div>
            <h2 style={{ margin: 0, fontSize: "18px", fontWeight: 700, color: "var(--color-vast)", letterSpacing: "-0.2px" }}>
              Blocked Applications
            </h2>
            <p style={{ margin: "5px 0 0", fontSize: "13px", color: "var(--color-neutral-500)" }}>
              Apps and packages blocked by Windows service during focus sessions.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              padding: "10px 18px",
              fontSize: "13px",
              fontWeight: 600,
              fontFamily: "var(--font-sans)",
              background: "#1a1a1a",
              color: "#f0d7ff",
              border: "1px solid rgba(240, 215, 255, 0.35)",
              borderRadius: "10px",
              cursor: "pointer",
              boxShadow: "0 0 14px rgba(240, 215, 255, 0.15)",
              transition: "all 0.2s ease",
            }}
            onMouseEnter={(e) => {
              (e.currentTarget as HTMLElement).style.borderColor = "#f0d7ff";
              (e.currentTarget as HTMLElement).style.boxShadow = "0 0 18px rgba(240, 215, 255, 0.35)";
            }}
            onMouseLeave={(e) => {
              (e.currentTarget as HTMLElement).style.borderColor = "rgba(240, 215, 255, 0.35)";
              (e.currentTarget as HTMLElement).style.boxShadow = "0 0 14px rgba(240, 215, 255, 0.15)";
            }}
          >
            <SquaresFour size={17} weight="bold" color="#f0d7ff" />
            Add Apps
          </button>
        </div>

        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginBottom: "14px" }}>
          <button type="button" onClick={chooseExecutable} disabled={appActionLoading} style={appButtonStyle}>
            <File size={16} /> Select .exe
          </button>
          <button type="button" onClick={openStorePicker} disabled={appActionLoading} style={appButtonStyle}>
            <WindowsLogo size={16} /> Select Store app
          </button>
        </div>

        {storePickerOpen && (
          <div style={{ display: "flex", gap: "8px", alignItems: "center", marginBottom: "14px", padding: "12px", background: "var(--color-neutral-50)", borderRadius: "10px" }}>
            {storeAppsLoading ? (
              <span style={{ display: "flex", alignItems: "center", gap: "7px", color: "var(--color-neutral-500)", fontSize: "13px" }}>
                <SpinnerGap size={16} className="animate-spin" /> Loading installed Store apps…
              </span>
            ) : (
              <>
                <select
                  value={selectedPackageFamily}
                  onChange={(event) => setSelectedPackageFamily(event.target.value)}
                  disabled={storeApps.length === 0 || appActionLoading}
                  style={{ flex: 1, minWidth: "180px", padding: "9px 10px", border: "1px solid var(--color-lumen-dark)", borderRadius: "8px", background: "var(--color-surface)", fontFamily: "var(--font-sans)", fontSize: "13px" }}
                >
                  {storeApps.map((app) => (
                    <option key={app.packageFamilyName} value={app.packageFamilyName}>
                      {app.displayName} — {app.packageFamilyName}
                    </option>
                  ))}
                </select>
                <button type="button" onClick={addSelectedStoreApp} disabled={!selectedPackageFamily || appActionLoading} style={{ ...appButtonStyle, background: "var(--color-vast)", color: "var(--color-lumen)", borderColor: "var(--color-vast)" }}>
                  <Plus size={15} weight="bold" /> Add app
                </button>
              </>
            )}
          </div>
        )}

        {appNotice && (
          <div style={{ marginBottom: "14px", padding: "10px 12px", borderRadius: "8px", fontSize: "13px", color: appNotice.tone === "error" ? "#b02020" : "var(--color-fathom)", background: appNotice.tone === "error" ? "#fff0f0" : "var(--color-accent-50)", border: `1px solid ${appNotice.tone === "error" ? "#f8d0d0" : "var(--color-accent-100)"}` }}>
            {appNotice.text}
          </div>
        )}

        {appsLoading ? (
          <div style={{ display: "flex", alignItems: "center", gap: "8px", padding: "24px 0", color: "var(--color-neutral-500)", fontSize: "14px" }}>
            <SpinnerGap size={17} className="animate-spin" /> Loading app targets…
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            {appTargets.map((entry) => {
              const details = appTargetDetails(entry.target);
              return (
                <div key={entry.id} style={{ display: "flex", alignItems: "center", gap: "11px", padding: "12px 14px", background: "var(--color-surface)", border: "1px solid var(--color-lumen-dark)", borderRadius: "10px" }}>
                  <span style={{ color: "var(--color-fathom)", display: "flex" }}>{details.icon}</span>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: "12px", color: "var(--color-neutral-500)", marginBottom: "2px" }}>{details.label}</div>
                    <div style={{ fontSize: "13px", fontWeight: 500, color: "var(--color-vast)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={details.value}>{details.value}</div>
                  </div>
                  <button type="button" onClick={() => removeAppTarget(entry.id)} disabled={appActionLoading} aria-label={`Remove ${details.label}`} style={{ background: "none", border: "none", cursor: "pointer", padding: "4px", borderRadius: "6px", color: "var(--color-neutral-400)", display: "flex", alignItems: "center" }}>
                    <Trash size={16} />
                  </button>
                </div>
              );
            })}
            {appTargets.length === 0 && (
              <div style={{ textAlign: "center", padding: "30px 0", color: "var(--color-neutral-400)", fontSize: "14px" }}>
                No applications blocked yet. Click "Add Apps" or select an .exe or Microsoft Store app above.
              </div>
            )}
          </div>
        )}
      </section>

      {/* Wispr Flow App Picker Modal */}
      <AppPickerModal
        isOpen={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onToggleApp={handleToggleApp}
        blockedApps={appTargets}
      />
    </div>
  );
}
