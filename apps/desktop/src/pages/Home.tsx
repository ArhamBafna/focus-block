import { useEffect, useState } from "react";
import { ChallengePassView, ChallengeProof, ipc, StopChallengeView } from "../lib/ipc";
import { useSingleFlight } from "../lib/singleFlight";
import { ChallengeGate } from "../components/ChallengeGate";
import { useServiceStatus } from "../components/ServiceStatusProvider";
import { Play } from "@phosphor-icons/react/Play";
import { Stop } from "@phosphor-icons/react/Stop";
import { ShieldCheck } from "@phosphor-icons/react/ShieldCheck";
import { Warning } from "@phosphor-icons/react/Warning";
import { Infinity as InfinityIcon } from "@phosphor-icons/react/Infinity";

function formatTime(sec: number) {
  const m = Math.floor(sec / 60).toString().padStart(2, "0");
  const s = (sec % 60).toString().padStart(2, "0");
  return `${m}:${s}`;
}

const warningBannerStyle: React.CSSProperties = {
  marginBottom: "24px",
  padding: "12px 16px",
  background: "var(--color-warning-bg)",
  border: "1px solid var(--color-warning-border)",
  borderRadius: "var(--radius-control)",
  fontSize: "13px",
  color: "var(--color-warning-text)",
  maxWidth: "480px",
  width: "100%",
  display: "flex",
  alignItems: "center",
  gap: "10px",
  textAlign: "left",
};

export function ModeDescription({ mode }: { mode: "blocklist" | "lockdown" | null }) {
  return (
    <p
      id="mode-description"
      style={{
        fontSize: "13px",
        color: "var(--color-neutral-500)",
        margin: "16px 0 0",
        width: "100%",
        maxWidth: "360px",
        lineHeight: 1.45,
        minHeight: "38px",
      }}
    >
      {mode === "blocklist"
        ? "Block sites in your Blocklist for a set time."
        : mode === "lockdown"
          ? "Block all sites except those in your Allowlist for a set time."
          : "Focus blocks your Blocklist. Lockdown allows only your Allowlist."}
    </p>
  );
}

export default function Home() {
  const { status, loading, unreachable, degraded, refresh, retry } = useServiceStatus();
  const [durationInput, setDurationInput] = useState("25");
  const [activeModeHint, setActiveModeHint] = useState<"blocklist" | "lockdown" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingChallenge, setPendingChallenge] = useState<StopChallengeView | null>(null);
  const [challengeError, setChallengeError] = useState<string | null>(null);
  const { inFlight: stopInFlight, run: runStopFlight } = useSingleFlight();

  useEffect(() => {
    const activeId = status?.active_session?.session.id;
    if (pendingChallenge && (!activeId || activeId !== pendingChallenge.session_id)) {
      setPendingChallenge(null);
      setChallengeError(null);
    }
  }, [status?.active_session?.session.id, pendingChallenge]);

  const handleStartSession = async (mode: "blocklist" | "lockdown") => {
    const time = parseInt(durationInput, 10);
    if (isNaN(time) || time <= 0) {
      setActionError("Enter a valid number of minutes.");
      return;
    }
    setActionError(null);
    try {
      await ipc.startSession(mode, time);
      void refresh();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    }
  };

  const stopSession = async () => {
    const activeSession = status?.active_session;
    if (!activeSession) return;
    await runStopFlight(async () => {
      setActionError(null);
      setChallengeError(null);
      try {
        const settings = await ipc.getSettings();
        const requiresChallenge =
          activeSession.session.mode === "lockdown"
            ? settings.stop_challenge_lockdown
            : settings.stop_challenge_focus;
        if (!requiresChallenge) {
          await ipc.stopSession();
          await refresh();
          return;
        }
        const challenge = await ipc.mintStopChallenge();
        setPendingChallenge(challenge);
      } catch (e) {
        setActionError(e instanceof Error ? e.message : String(e));
        void refresh();
      }
    });
  };

  if (loading) {
    return (
      <div
        style={{
          maxWidth: "var(--page-max-width)",
          margin: "0 auto",
          padding: "var(--page-padding)",
          minHeight: "440px",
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

  const active = status?.active_session;

  if (unreachable) {
    return (
      <div
        style={{
          maxWidth: "var(--page-max-width)",
          margin: "0 auto",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          padding: "var(--page-padding)",
          textAlign: "center",
          gap: "20px",
        }}
      >
        <div style={{ ...warningBannerStyle, marginBottom: 0 }}>
          <Warning size={16} weight="bold" color="var(--color-warning-icon)" style={{ flexShrink: 0 }} />
          <span>FocusBlock service is not running. Start it to enable blocking.</span>
        </div>
        <div
          style={{
            width: "80px",
            height: "80px",
            borderRadius: "var(--radius-pill)",
            background: "var(--color-lumen-dark)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <ShieldCheck size={36} weight="bold" color="var(--color-neutral-400)" />
        </div>
        <h1 style={{ fontFamily: "var(--font-serif)", fontSize: "28px", fontWeight: 700, color: "var(--color-vast)", margin: 0 }}>
          Service Unreachable
        </h1>
        <p style={{ fontSize: "14px", color: "var(--color-neutral-500)", margin: 0, maxWidth: "320px" }}>
          Sessions cannot be started or stopped until the FocusBlock service is back. This page
          reconnects automatically.
        </p>
        <button
          type="button"
          className="btn-primary"
          onClick={() => void retry()}
          style={{
            padding: "10px 22px",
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

  return (
    <div
      style={{
        maxWidth: "var(--page-max-width)",
        margin: "0 auto",
        minHeight: "440px",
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
          <span>Connection to the service was lost. Showing the last known state — retrying.</span>
        </div>
      )}

      {/* Status icon */}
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
          fontSize: "28px",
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
          "Ready to Focus?"
        )}
      </h1>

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
            {active.remaining_sec !== null ? (
              formatTime(active.remaining_sec)
            ) : (
              <InfinityIcon size={48} weight="bold" aria-label="No planned end" />
            )}
          </div>
          <div style={{ fontSize: "13px", color: "var(--color-neutral-500)", marginBottom: "24px" }}>
            {active.session.blocklist_snapshot.length} site
            {active.session.blocklist_snapshot.length !== 1 ? "s" : ""} blocked
          </div>
          {actionError && (
            <div role="alert" style={{ marginBottom: "14px", fontSize: "12px", color: "var(--color-error-text)" }}>
              {actionError}
            </div>
          )}
          <button
            type="button"
            className="btn-primary"
            disabled={stopInFlight}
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
              cursor: stopInFlight ? "not-allowed" : "pointer",
              opacity: stopInFlight ? 0.6 : 1,
              boxShadow: "0 2px 12px rgba(26,26,26,0.15)",
            }}
            onMouseEnter={(event) => {
              if (!stopInFlight) event.currentTarget.style.opacity = "0.85";
            }}
            onMouseLeave={(event) => {
              event.currentTarget.style.opacity = stopInFlight ? "0.6" : "1";
            }}
          >
            <Stop weight="bold" size={17} />
            Stop Session
          </button>
        </>
      ) : (
        <>
          <div style={{ fontSize: "15px", color: "var(--color-neutral-500)", margin: "0 0 20px", maxWidth: "300px" }}>
            Start a focus session to block distracting sites.
          </div>

          {/* Inline duration picker (no native dialogs) */}
          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              fontSize: "13px",
              color: "var(--color-neutral-500)",
              marginBottom: actionError ? "10px" : "20px",
            }}
          >
            Duration
            <input
              type="text"
              inputMode="numeric"
              value={durationInput}
              onChange={(e) => {
                setDurationInput(e.target.value);
                setActionError(null);
              }}
              aria-label="Session duration in minutes"
              style={{
                width: "64px",
                padding: "8px 12px",
                fontSize: "14px",
                fontFamily: "var(--font-sans)",
                border: actionError ? "1.5px solid var(--color-error-border)" : "1.5px solid var(--color-lumen-dark)",
                borderRadius: "var(--radius-control)",
                background: "var(--color-surface)",
                color: "var(--color-vast)",
                transition: "border-color 0.15s",
                textAlign: "center",
              }}
            />
            minutes
          </label>

          {actionError && (
            <div role="alert" style={{ marginBottom: "14px", fontSize: "12px", color: "var(--color-error-text)" }}>
              {actionError}
            </div>
          )}

          <div style={{ display: "flex", gap: "12px", justifyContent: "center" }}>
            <button
              type="button"
              className="btn-primary"
              aria-describedby="mode-description"
              onClick={() => handleStartSession("blocklist")}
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
                cursor: "pointer",
                boxShadow: "0 4px 20px rgba(3,79,70,0.3)",
              }}
              onMouseEnter={(event) => {
                event.currentTarget.style.opacity = "0.9";
                setActiveModeHint("blocklist");
              }}
              onMouseLeave={(event) => {
                event.currentTarget.style.opacity = "1";
                setActiveModeHint(null);
              }}
              onFocus={() => setActiveModeHint("blocklist")}
              onBlur={() => setActiveModeHint(null)}
            >
              <Play weight="bold" size={17} />
              Focus
            </button>
            <button
              type="button"
              className="btn-primary"
              aria-describedby="mode-description"
              onClick={() => handleStartSession("lockdown")}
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
                cursor: "pointer",
                boxShadow: "0 4px 20px rgba(127, 28, 52, 0.3)",
              }}
              onMouseEnter={(event) => {
                event.currentTarget.style.opacity = "0.9";
                setActiveModeHint("lockdown");
              }}
              onMouseLeave={(event) => {
                event.currentTarget.style.opacity = "1";
                setActiveModeHint(null);
              }}
              onFocus={() => setActiveModeHint("lockdown")}
              onBlur={() => setActiveModeHint(null)}
            >
              <ShieldCheck weight="bold" size={17} />
              Lockdown
            </button>
          </div>
          <ModeDescription mode={activeModeHint} />
        </>
      )}

      {active && pendingChallenge && pendingChallenge.session_id === active.session.id && (
        <ChallengeGate
          challengeType={pendingChallenge.challenge_type}
          mintedAt={pendingChallenge.minted_at}
          countdownDurationSec={pendingChallenge.countdown_duration_sec}
          error={challengeError}
          onSuccess={async (proof: ChallengeProof) => {
            setChallengeError(null);
            setActionError(null);
            let pass: ChallengePassView;
            try {
              pass = await ipc.verifyStopChallenge(proof);
            } catch (e) {
              const message = e instanceof Error ? e.message : String(e);
              setChallengeError(message);
              setActionError(message);
              void refresh();
              return;
            }
            // The pass is already spent by the mint: close the gate before the
            // stop call so a refusal cannot trap the user behind a challenge
            // the service has already consumed.
            setPendingChallenge(null);
            try {
              await ipc.stopSession({ token: pass.token, session_id: pass.session_id });
              await refresh();
            } catch (e) {
              setActionError(e instanceof Error ? e.message : String(e));
              void refresh();
            }
          }}
          onCancel={async () => {
            setPendingChallenge(null);
            setChallengeError(null);
            setActionError(null);
            await refresh();
          }}
        />
      )}
    </div>
  );
}