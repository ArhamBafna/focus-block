import { useEffect, useRef, useState } from "react";
import {
  ipc,
  isMirrorSession,
  ServiceStatus,
  AppSettings,
  shouldTriggerStopChallenge,
} from "../lib/ipc";
import { Play, Stop, ShieldCheck, Warning, Infinity as InfinityIcon } from "@phosphor-icons/react";
import { ChallengeGate } from "../components/ChallengeGate";
import { useSingleFlight } from "../lib/singleFlight";

function formatTime(sec: number) {
  const m = Math.floor(sec / 60).toString().padStart(2, "0");
  const s = (sec % 60).toString().padStart(2, "0");
  return `${m}:${s}`;
}

/** One honest status for the page; no phase fakes readiness (issue #21). */
type HomePhase = "loading" | "unreachable" | "ready";

const warningBannerStyle: React.CSSProperties = {
  marginBottom: "16px",
  padding: "10px 14px",
  background: "var(--color-warning-bg)",
  border: "1px solid var(--color-warning-border)",
  borderRadius: "var(--radius-control)",
  fontSize: "12px",
  color: "var(--color-warning-text)",
  width: "100%",
  display: "flex",
  alignItems: "center",
  gap: "8px",
  textAlign: "left",
};

export function ModeDescription({ mode }: { mode: "blocklist" | "lockdown" | null }) {
  return (
    <p
      style={{
        fontSize: "14px",
        color: "var(--color-neutral-500)",
        margin: "16px 0 0",
        width: "100%",
        maxWidth: "320px",
        lineHeight: 1.45,
        minHeight: "41px",
      }}
    >
      {mode === "blocklist"
        ? "block sites in blocked list for a set time"
        : mode === "lockdown"
          ? "block all sites except those in allow list for a set time"
          : "hover over button for details"}
    </p>
  );
}

export default function Home() {
  // Last-known-good status. Kept during transient failures so an active
  // session keeps rendering instead of snapping to a fake idle state.
  const [status, setStatus] = useState<ServiceStatus | null>(null);
  // The mount effect runs once, so its closures read the latest status
  // through a ref instead of the render-scoped state variable.
  const statusRef = useRef<ServiceStatus | null>(null);
  const recordStatus = (next: ServiceStatus | null) => {
    statusRef.current = next;
    setStatus(next);
  };
  const [phase, setPhase] = useState<HomePhase>("loading");
  const [degraded, setDegraded] = useState(false);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [sessionInputMode, setSessionInputMode] = useState<"blocklist" | "lockdown" | null>(null);
  const [minutesStr, setMinutesStr] = useState("25");
  const [hoveredSessionMode, setHoveredSessionMode] = useState<"blocklist" | "lockdown" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const { inFlight: isSubmitting, run: runSingleFlight } = useSingleFlight();
  // Display-only clock: re-renders the countdown locally without sending any
  // message to the service worker.
  const [, setTick] = useState(0);

  const fetchStatus = async () => {
    const envelope = await ipc.getStatusSafe();
    if (envelope.ok) {
      recordStatus(envelope.data);
      setDegraded(false);
      setPhase("ready");
      return;
    }
    if (envelope.kind === "unavailable") {
      if (statusRef.current?.active_session) {
        // Mid-session transport loss: keep the session view, warn quietly.
        setDegraded(true);
        setPhase("ready");
      } else {
        setPhase("unreachable");
      }
      return;
    }
    // Application error: data channel works, but this probe failed.
    console.error("[FocusBlocker popup]", envelope.message);
    if (!statusRef.current) setPhase("unreachable");
    else setDegraded(true);
  };

  useEffect(() => {
    void fetchStatus();
    void ipc.getSettings().then(setSettings).catch(console.error);

    // Event-driven refresh: the service worker's storage writes are the source
    // of truth. No per-second getStatus/expire messages while the popup is open.
    const onStorageChanged = (
      changes: Record<string, unknown>,
      area: chrome.storage.AreaName
    ) => {
      if (area !== "local") return;
      if ("active_session" in changes || "active_challenge" in changes) {
        void fetchStatus();
      }
    };
    chrome.storage.onChanged.addListener(onStorageChanged);

    const displayClock = setInterval(() => setTick((t) => t + 1), 1000);

    return () => {
      clearInterval(displayClock);
      chrome.storage.onChanged.removeListener(onStorageChanged);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const startConfiguredSession = async () => {
    if (!sessionInputMode) return;
    const minutes = Number.parseInt(minutesStr, 10);
    if (!Number.isFinite(minutes) || minutes <= 0) {
      setActionError("Enter a valid number of minutes.");
      return;
    }

    await runSingleFlight(async () => {
      setActionError(null);
      try {
        await ipc.startSession(sessionInputMode, minutes);
        setSessionInputMode(null);
        await fetchStatus();
      } catch (error) {
        setActionError(error instanceof Error ? error.message : String(error));
      }
    });
  };

  const stopSession = async () => {
    const active = status?.active_session;
    if (!active) return;

    const effectiveSettings = active.session.challenge_settings
      ? { ...(settings ?? { auto_start: false, block_windows_services: false, challenge_countdown_duration: 30, challenge_countdown_breathing: false }), ...active.session.challenge_settings }
      : settings;

    const shouldChallenge = shouldTriggerStopChallenge(active.session.mode, effectiveSettings);

    await runSingleFlight(async () => {
      setActionError(null);
      try {
        if (shouldChallenge) {
          await ipc.startChallenge();
        } else {
          await ipc.stopSession();
        }
        await fetchStatus();
      } catch (error) {
        setActionError(error instanceof Error ? error.message : String(error));
      }
    });
  };

  if (phase === "loading") {
    return (
      <div
        style={{
          minHeight: "430px",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: "var(--color-neutral-400)",
          fontSize: "14px",
        }}
      >
        Loading…
      </div>
    );
  }

  if (phase === "unreachable") {
    return (
      <div
        style={{
          minHeight: "430px",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          padding: "var(--page-padding)",
          textAlign: "center",
          gap: "18px",
        }}
      >
        <Warning size={40} weight="bold" color="var(--color-warning-icon)" />
        <h1 style={{ fontFamily: "var(--font-serif)", fontSize: "24px", fontWeight: 700, color: "var(--color-vast)", margin: 0 }}>
          Background Unavailable
        </h1>
        <p style={{ fontSize: "13px", color: "var(--color-neutral-500)", margin: 0, maxWidth: "300px" }}>
          The Focus Blocker background service is not responding. Sessions cannot be started or
          stopped until it recovers.
        </p>
        <button
          type="button"
          className="btn-primary"
          onClick={() => { setPhase("loading"); void fetchStatus(); }}
          style={{
            padding: "10px 26px",
            fontSize: "14px",
            fontWeight: 600,
            fontFamily: "var(--font-sans)",
            background: "var(--color-vast)",
            color: "var(--color-lumen)",
            border: "none",
            borderRadius: "var(--radius-pill)",
            cursor: "pointer",
          }}
        >
          Retry
        </button>
      </div>
    );
  }

  const active = status?.active_session;
  const challenge = status?.active_challenge;
  // A session the desktop app started shows here so the same rules are visible,
  // but only the desktop app can end it.
  const mirrored = isMirrorSession(active?.session ?? null);

  // Live countdown computed from the session start time; no service-worker round trip.
  let remainingSec: number | null = null;
  if (active) {
    if (active.session.kind === "desktop_mirror") {
      // The mirror's own duration is only a keep-alive; the desktop session's
      // real end is `ends_at`, and null there means it has no planned end.
      const endsAt = active.session.ends_at ? Date.parse(active.session.ends_at) : Number.NaN;
      remainingSec = Number.isFinite(endsAt) ? Math.max(0, Math.ceil((endsAt - Date.now()) / 1000)) : null;
    } else {
      const elapsed = Math.floor((Date.now() - new Date(active.session.started_at).getTime()) / 1000);
      remainingSec = Math.max(0, active.session.planned_duration_sec - elapsed);
    }
  }

  const effectiveChallengeSettings = active?.session.challenge_settings && settings
    ? { ...settings, ...active.session.challenge_settings }
    : settings;

  if (!mirrored && challenge && challenge.status === "pending" && effectiveChallengeSettings) {
    return (
      <ChallengeGate
        challengeType={challenge.type}
        settings={effectiveChallengeSettings}
        mintedAt={challenge.minted_at}
        countdownDurationSec={challenge.countdown_duration_sec}
        error={actionError}
        onSuccess={async (proof) => {
          setActionError(null);
          try {
            const pass = await ipc.verifyChallenge(proof);
            await ipc.stopSession(pass.token);
            void fetchStatus();
          } catch (error) {
            setActionError(error instanceof Error ? error.message : String(error));
          }
        }}
        onCancel={async () => {
          setActionError(null);
          await ipc.cancelChallenge().catch((error: unknown) => {
            setActionError(error instanceof Error ? error.message : String(error));
          });
          void fetchStatus();
        }}
      />
    );
  }

  return (
    <div
      style={{
        minHeight: "430px",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        padding: "var(--page-padding)",
        textAlign: "center",
      }}
    >
      {/* Transient failure while showing last-known-good data */}
      {degraded && (
        <div style={warningBannerStyle}>
          <Warning size={16} weight="bold" color="var(--color-warning-icon)" style={{ flexShrink: 0 }} />
          <span>Lost contact with the background service. Showing the last known state — retrying.</span>
        </div>
      )}

      <div
        style={{
          width: "72px",
          height: "72px",
          borderRadius: "var(--radius-pill)",
          background: active ? "var(--color-fathom)" : "var(--color-lumen-dark)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          marginBottom: "20px",
          transition: "background 0.3s ease",
        }}
      >
        <ShieldCheck
          size={32}
          weight="bold"
          color={active ? "var(--color-lumen)" : "var(--color-neutral-400)"}
        />
      </div>

      <h1
        style={{
          fontFamily: "var(--font-serif)",
          fontSize: "26px",
          fontWeight: 700,
          letterSpacing: "-0.4px",
          color: "var(--color-vast)",
          margin: "0 0 6px",
        }}
      >
        {active ? (
          active.session.mode === "lockdown" ? (
            <span>
              <span style={{ color: "var(--color-error-text)" }}>Lockdown</span> Mode Active
            </span>
          ) : (
            "Focus Mode Active"
          )
        ) : (
          "ready to focus?"
        )}
      </h1>

      {actionError && !active && (
        <div role="alert" style={{ marginBottom: "8px", fontSize: "12px", color: "var(--color-error-text)" }}>
          {actionError}
        </div>
      )}

      {active ? (
        <>
          <div
            style={{
              fontSize: "52px",
              fontWeight: 700,
              letterSpacing: "-2px",
              fontVariantNumeric: "tabular-nums",
              color: "var(--color-fathom)",
              margin: "10px 0 20px",
              fontFamily: "var(--font-sans)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {remainingSec === null ? (
              <InfinityIcon size={48} weight="bold" aria-label="No planned end" />
            ) : remainingSec > 0 ? (
              formatTime(remainingSec)
            ) : mirrored ? (
              "Ending…"
            ) : (
              formatTime(0)
            )}
          </div>
          <div style={{ fontSize: "13px", color: "var(--color-neutral-500)", marginBottom: "24px" }}>
            {active.session.mode === "lockdown"
              ? "All sites blocked except your allowlist"
              : `${active.session.blocklist_snapshot.length} site${
                  active.session.blocklist_snapshot.length !== 1 ? "s" : ""
                } blocked`}
          </div>

          {actionError && (
            <div role="alert" style={{ marginBottom: "12px", fontSize: "12px", color: "var(--color-error-text)" }}>
              {actionError}
            </div>
          )}

          {mirrored ? (
            <div
              style={{
                padding: "11px 24px",
                borderRadius: "var(--radius-pill)",
                background: "var(--color-surface)",
                border: "1px solid var(--color-neutral-200)",
                fontSize: "13px",
                color: "var(--color-neutral-500)",
                maxWidth: "320px",
              }}
            >
              Started in the Focus Block app. End it there.
            </div>
          ) : (
            <button
              type="button"
              className="btn-primary"
              disabled={isSubmitting}
              onClick={stopSession}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "8px",
                padding: "11px 28px",
                fontSize: "15px",
                fontWeight: 600,
                fontFamily: "var(--font-sans)",
                background: "var(--color-vast)",
                color: "var(--color-lumen)",
                border: "none",
                borderRadius: "var(--radius-pill)",
                opacity: isSubmitting ? 0.5 : 1,
                cursor: isSubmitting ? "not-allowed" : "pointer",
                boxShadow: "0 2px 12px rgba(26,26,26,0.15)",
              }}
              onMouseEnter={(event) => {
                if (!isSubmitting) (event.currentTarget as HTMLElement).style.opacity = "0.85";
              }}
              onMouseLeave={(event) => {
                (event.currentTarget as HTMLElement).style.opacity = isSubmitting ? "0.5" : "1";
              }}
            >
              <Stop weight="bold" size={17} />
              Stop Session
            </button>
          )}
        </>
      ) : sessionInputMode ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "12px", alignItems: "center" }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              background: "var(--color-surface)",
              padding: "4px 12px",
              borderRadius: "var(--radius-pill)",
              border: "1px solid var(--color-neutral-200)",
            }}
          >
            <input
              type="number"
              aria-label="Session duration in minutes"
              value={minutesStr}
              onChange={(event) => { setMinutesStr(event.target.value); setActionError(null); }}
              style={{
                width: "50px",
                border: "none",
                background: "transparent",
                fontSize: "16px",
                fontWeight: 600,
                color: "var(--color-vast)",
                textAlign: "center",
                fontFamily: "var(--font-sans)",
              }}
              autoFocus
            />
            <span style={{ fontSize: "14px", color: "var(--color-vast)", fontWeight: 600 }}>minutes</span>
          </div>

          {actionError && (
            <div role="alert" style={{ fontSize: "12px", color: "var(--color-error-text)" }}>
              {actionError}
            </div>
          )}

          <div style={{ display: "flex", gap: "8px" }}>
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => { setSessionInputMode(null); setActionError(null); }}
              style={{
                padding: "10px 20px",
                fontSize: "14px",
                fontWeight: 600,
                fontFamily: "var(--font-sans)",
                background: "transparent",
                color: "var(--color-neutral-500)",
                border: "none",
                borderRadius: "var(--radius-pill)",
                opacity: isSubmitting ? 0.5 : 1,
                cursor: isSubmitting ? "not-allowed" : "pointer",
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={isSubmitting}
              onClick={startConfiguredSession}
              style={{
                padding: "10px 24px",
                fontSize: "14px",
                fontWeight: 600,
                fontFamily: "var(--font-sans)",
                background: sessionInputMode === "lockdown" ? "var(--color-pulse)" : "var(--color-fathom)",
                color: "var(--color-lumen)",
                border: "none",
                borderRadius: "var(--radius-pill)",
                opacity: isSubmitting ? 0.5 : 1,
                cursor: isSubmitting ? "not-allowed" : "pointer",
                boxShadow:
                  sessionInputMode === "lockdown"
                    ? "0 4px 12px rgba(127, 28, 52, 0.25)"
                    : "0 4px 12px rgba(3,79,70,0.25)",
              }}
            >
              Start
            </button>
          </div>
        </div>
      ) : (
        <>
          <div style={{ display: "flex", gap: "12px", justifyContent: "center" }}>
            <button
              type="button"
              className="btn-primary"
              disabled={isSubmitting}
              onClick={() => setSessionInputMode("blocklist")}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "8px",
                padding: "13px 24px",
                fontSize: "15px",
                fontWeight: 700,
                fontFamily: "var(--font-sans)",
                background: "var(--color-fathom)",
                color: "var(--color-lumen)",
                border: "none",
                borderRadius: "var(--radius-pill)",
                opacity: isSubmitting ? 0.5 : 1,
                cursor: isSubmitting ? "not-allowed" : "pointer",
                boxShadow: "0 4px 20px rgba(3,79,70,0.3)",
              }}
              onMouseEnter={(event) => {
                if (!isSubmitting) {
                  event.currentTarget.style.opacity = "0.9";
                }
                setHoveredSessionMode("blocklist");
              }}
              onMouseLeave={(event) => {
                event.currentTarget.style.opacity = isSubmitting ? "0.5" : "1";
                setHoveredSessionMode(null);
              }}
            >
              <Play weight="bold" size={17} />
              focus
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={isSubmitting}
              onClick={() => setSessionInputMode("lockdown")}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "8px",
                padding: "13px 24px",
                fontSize: "15px",
                fontWeight: 700,
                fontFamily: "var(--font-sans)",
                background: "var(--color-pulse)",
                color: "var(--color-lumen)",
                border: "none",
                borderRadius: "var(--radius-pill)",
                opacity: isSubmitting ? 0.5 : 1,
                cursor: isSubmitting ? "not-allowed" : "pointer",
                boxShadow: "0 4px 20px rgba(127, 28, 52, 0.3)",
              }}
              onMouseEnter={(event) => {
                if (!isSubmitting) {
                  event.currentTarget.style.opacity = "0.9";
                }
                setHoveredSessionMode("lockdown");
              }}
              onMouseLeave={(event) => {
                event.currentTarget.style.opacity = isSubmitting ? "0.5" : "1";
                setHoveredSessionMode(null);
              }}
            >
              <ShieldCheck weight="bold" size={17} />
              lockdown
            </button>
          </div>
          <ModeDescription mode={hoveredSessionMode} />
        </>
      )}
    </div>
  );
}
