import { useState, useEffect, useRef, useCallback } from "react";
import { ipc, AppBlockEntry, AppBlockTarget, DomainEntry, errorMessage } from "../lib/ipc";
import { useServiceStatus } from "../components/ServiceStatusProvider";
import { ServiceStatusNotice } from "../components/ServiceStatusNotice";
import { ListEmpty, ListLoadError, ListLoading, useLoadState } from "../components/LoadState";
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
    return { label: "Executable", value: target.path, icon: <File size={17} weight="bold" /> };
  }
  return {
    label: "Microsoft Store app",
    value: target.package_family_name,
    icon: <WindowsLogo size={17} weight="bold" />,
  };
}

export default function Blocklists() {
  const [domains, setDomains] = useState<DomainEntry[]>([]);
  const [newDomain, setNewDomain] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [appTargets, setAppTargets] = useState<AppBlockEntry[]>([]);
  const [appActionLoading, setAppActionLoading] = useState(false);
  const [storeApps, setStoreApps] = useState<StoreApp[]>([]);
  const [storeAppsLoading, setStoreAppsLoading] = useState(false);
  const [storePickerOpen, setStorePickerOpen] = useState(false);
  const [selectedPackageFamily, setSelectedPackageFamily] = useState("");
  const [appNotice, setAppNotice] = useState<Notice>(null);
  const { status, unreachable, degraded, error: statusError, retry } = useServiceStatus();
  const [pickerOpen, setPickerOpen] = useState(false);
  const wasUnreachableRef = useRef(false);

  const sessionActive = !unreachable && Boolean(status?.active_session);

  const domainsLoad = useLoadState(setError);
  const domainsRunLoad = domainsLoad.runLoad;
  const handleAppsRefreshError = useCallback((text: string) => {
    setAppNotice({ tone: "error", text });
  }, []);
  const appsLoad = useLoadState(handleAppsRefreshError);
  const appsRunLoad = appsLoad.runLoad;

  const loadDomains = useCallback(
    () =>
      domainsRunLoad(
        () => ipc.listBlocklist(),
        (list) => setDomains(Array.isArray(list) ? list : []),
        "Could not load blocklist.",
      ),
    [domainsRunLoad],
  );

  const loadAppTargets = useCallback(
    () =>
      appsRunLoad(
        () => ipc.listAppBlockTargets(),
        (res) => setAppTargets(Array.isArray(res?.targets) ? res.targets : []),
        "Could not load app targets.",
      ),
    [appsRunLoad],
  );

  useEffect(() => {
    void loadDomains();
    void loadAppTargets();
  }, [loadDomains, loadAppTargets]);

  useEffect(() => {
    if (wasUnreachableRef.current && !unreachable) {
      void loadDomains();
      void loadAppTargets();
    }
    wasUnreachableRef.current = unreachable;
  }, [unreachable, loadDomains, loadAppTargets]);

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
    } catch (e) {
      setAppNotice({ tone: "error", text: errorMessage(e) || "Failed to update blocked application." });
    }
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newDomain.trim()) return;
    setError(null);
    try {
      await ipc.addBlocklist(newDomain);
      setNewDomain("");
      void loadDomains();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const addAppTarget = async (target: AppBlockTarget, successMessage: string) => {
    setAppActionLoading(true);
    setAppNotice(null);
    try {
      await ipc.addAppBlockTarget(target);
      setAppTargets((await ipc.listAppBlockTargets()).targets);
      setAppNotice({ tone: "success", text: successMessage });
    } catch (e) {
      setAppNotice({ tone: "error", text: errorMessage(e) || "Could not add app target." });
    } finally {
      setAppActionLoading(false);
    }
  };

  const chooseExecutable = async () => {
    try {
      const path = await pickExecutable();
      if (path) await addAppTarget({ kind: "executable", path }, "Executable added to app blocking.");
    } catch (e) {
      setAppNotice({ tone: "error", text: errorMessage(e) || "Could not open executable picker." });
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
    } catch (e) {
      setAppNotice({ tone: "error", text: errorMessage(e) || "Could not list Microsoft Store apps." });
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
    } catch (e) {
      setAppNotice({ tone: "error", text: errorMessage(e) || "Could not remove app target." });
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
    borderRadius: "var(--radius-control)",
    cursor: "pointer",
  };

  return (
    <div style={{ padding: "var(--page-padding)", maxWidth: "var(--page-max-width)", margin: "0 auto" }}>
      {/* Header */}
      <div style={{ marginBottom: "16px" }}>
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
          Blocklist
        </h1>
        <p style={{ margin: "4px 0 0", fontSize: "12px", color: "var(--color-neutral-500)" }}>
          Sites blocked during every focus session.
        </p>
        <p style={{ margin: "6px 0 0", fontSize: "11px", color: "var(--color-neutral-400)" }}>
          These sites are saved with your sessions and sync live with the Chrome extension.
        </p>
      </div>

      {/* Add form */}
      <form onSubmit={handleAdd} style={{ display: "flex", gap: "8px", marginBottom: "16px" }}>
        <input
          type="text"
          value={newDomain}
          onChange={(e) => { setNewDomain(e.target.value); setError(null); }}
          placeholder="e.g. youtube.com or reddit.com"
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

      <ServiceStatusNotice
        unreachable={unreachable}
        degraded={degraded}
        error={statusError}
        sessionActive={sessionActive}
        sessionActiveMessage="Cannot remove blocked sites while a focus session is active."
        onRetry={() => void retry()}
      />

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
        {domainsLoad.phase === "loading" ? (
          <ListLoading />
        ) : domainsLoad.phase === "error" ? (
          <ListLoadError
            message={domainsLoad.loadError ?? "Could not load blocklist."}
            onRetry={() =>
              domainsLoad.retryLoad(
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
                  title={sessionActive ? "Cannot remove blocked sites while a focus session is active" : `Remove ${d.domain}`}
                  disabled={sessionActive}
                  onClick={async () => {
                    if (sessionActive) return;
                    try {
                      await ipc.removeBlocklist(d.id);
                      void loadDomains();
                    } catch (e) {
                      setError(errorMessage(e));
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

      {/* Blocked Applications Section */}
      <section style={{ marginTop: "32px", paddingTop: "24px", borderTop: "1px solid var(--color-lumen-dark)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "18px", gap: "16px", flexWrap: "wrap" }}>
          <div>
            <h2 style={{ margin: 0, fontFamily: "var(--font-serif)", fontSize: "20px", fontWeight: 700, color: "var(--color-vast)", letterSpacing: "-0.2px" }}>
              Blocked Applications
            </h2>
            <p style={{ margin: "5px 0 0", fontSize: "13px", color: "var(--color-neutral-500)" }}>
              Apps and packages blocked by Windows service during focus sessions.
            </p>
          </div>
          <button
            type="button"
            className="btn-primary"
            onClick={() => setPickerOpen(true)}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              padding: "10px 18px",
              fontSize: "13px",
              fontWeight: 600,
              fontFamily: "var(--font-sans)",
              background: "var(--color-vast)",
              color: "var(--color-dawn)",
              border: "1px solid var(--color-border-strong)",
              borderRadius: "var(--radius-pill)",
              cursor: "pointer",
              boxShadow: "0 2px 10px rgba(26, 26, 26, 0.14)",
            }}
          >
            <SquaresFour size={17} weight="bold" color="var(--color-dawn)" />
            Add Apps
          </button>
        </div>

        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginBottom: "14px" }}>
          <button type="button" onClick={chooseExecutable} disabled={appActionLoading} style={appButtonStyle}>
            <File size={16} weight="bold" /> Select .exe
          </button>
          <button type="button" onClick={openStorePicker} disabled={appActionLoading} style={appButtonStyle}>
            <WindowsLogo size={16} weight="bold" /> Select Store App
          </button>
        </div>

        {storePickerOpen && (
          <div style={{ display: "flex", gap: "8px", alignItems: "center", marginBottom: "14px", padding: "12px", background: "var(--color-neutral-50)", borderRadius: "var(--radius-card)" }}>
            {storeAppsLoading ? (
              <span style={{ display: "flex", alignItems: "center", gap: "7px", color: "var(--color-neutral-500)", fontSize: "13px" }}>
                <SpinnerGap size={16} weight="bold" className="animate-spin" /> Loading installed Store apps…
              </span>
            ) : (
              <>
                <select
                  aria-label="Microsoft Store application"
                  value={selectedPackageFamily}
                  onChange={(event) => setSelectedPackageFamily(event.target.value)}
                  disabled={storeApps.length === 0 || appActionLoading}
                  style={{ flex: 1, minWidth: "180px", padding: "9px 10px", border: "1px solid var(--color-lumen-dark)", borderRadius: "var(--radius-control)", background: "var(--color-surface)", fontFamily: "var(--font-sans)", fontSize: "13px" }}
                >
                  {storeApps.map((app) => (
                    <option key={app.packageFamilyName} value={app.packageFamilyName}>
                      {app.displayName} — {app.packageFamilyName}
                    </option>
                  ))}
                </select>
                <button type="button" onClick={addSelectedStoreApp} disabled={!selectedPackageFamily || appActionLoading} style={{ ...appButtonStyle, background: "var(--color-vast)", color: "var(--color-lumen)", borderColor: "var(--color-vast)" }}>
                  <Plus size={15} weight="bold" /> Add App
                </button>
              </>
            )}
          </div>
        )}

        {appNotice && (
          <div style={{ marginBottom: "14px", padding: "10px 12px", borderRadius: "var(--radius-control)", fontSize: "13px", color: appNotice.tone === "error" ? "var(--color-error-text)" : "var(--color-success-text)", background: appNotice.tone === "error" ? "var(--color-error-bg)" : "var(--color-success-bg)", border: `1px solid ${appNotice.tone === "error" ? "var(--color-error-border)" : "var(--color-success-border)"}` }}>
            {appNotice.text}
          </div>
        )}

        {appsLoad.phase === "loading" ? (
          <ListLoading label="Loading app targets…" />
        ) : appsLoad.phase === "error" ? (
          <ListLoadError
            message={appsLoad.loadError ?? "Could not load app targets."}
            onRetry={() =>
              appsLoad.retryLoad(
                () => ipc.listAppBlockTargets(),
                (res) => setAppTargets(Array.isArray(res?.targets) ? res.targets : []),
                "Could not load app targets.",
              )
            }
          />
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            {appTargets.map((entry) => {
              const details = appTargetDetails(entry.target);
              return (
                <div key={entry.id} style={{ display: "flex", alignItems: "center", gap: "11px", padding: "12px 14px", background: "var(--color-surface)", border: "1px solid var(--color-lumen-dark)", borderRadius: "var(--radius-card)" }}>
                  <span style={{ color: "var(--color-fathom)", display: "flex" }}>{details.icon}</span>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: "12px", color: "var(--color-neutral-500)", marginBottom: "2px" }}>{details.label}</div>
                    <div style={{ fontSize: "13px", fontWeight: 500, color: "var(--color-vast)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={details.value}>{details.value}</div>
                  </div>
                  <button type="button" className="btn-icon-danger" onClick={() => removeAppTarget(entry.id)} disabled={appActionLoading} aria-label={`Remove ${details.label}`} style={{ background: "none", border: "none", cursor: "pointer", minWidth: "32px", minHeight: "32px", padding: "4px", borderRadius: "var(--radius-control)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                    <Trash size={16} weight="bold" />
                  </button>
                </div>
              );
            })}
            {appTargets.length === 0 && (
              <ListEmpty
                message='No applications blocked yet. Click "Add Apps" or select an .exe or Microsoft Store app above.'
                padding="30px 0"
                fontSize="14px"
              />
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
