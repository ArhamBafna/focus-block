import { useEffect, useRef, useState } from "react";
import { ChallengePassView, ChallengeProof, ipc, ServiceStatus, StopChallengeView } from "../lib/ipc";
import { useSingleFlight } from "../lib/singleFlight";
import { ChallengeGate } from "../components/ChallengeGate";
import { Play } from "@phosphor-icons/react/Play";
import { Stop } from "@phosphor-icons/react/Stop";
import { ShieldCheck } from "@phosphor-icons/react/ShieldCheck";

function formatTime(sec: number) {
  const m = Math.floor(sec / 60).toString().padStart(2, "0");
  const s = (sec % 60).toString().padStart(2, "0");
  return `${m}:${s}`;
}

/** One honest status for the page; no phase fakes readiness. */
type HomePhase = "loading" | "unreachable" | "ready";

const warningBannerStyle: React.CSSProperties = {
  marginBottom: "24px",
  padding: "12px 20px",
  background: "#fff8e0",
  border: "1px solid #f0d070",
  borderRadius: "10px",
  fontSize: "13px",
  color: "#7a5c00",
  maxWidth: "480px",
  width: "100%",
};

export default function Home() {
  // Last-known-good status. Kept during transient failures so an active
  // session keeps rendering instead of snapping to a fake idle state.
  const [status, setStatus] = useState<ServiceStatus | null>(null);
  // The poll effect mounts once, so its closures must read the latest status
  // through a ref instead of the render-scoped state variable.
  const statusRef = useRef<ServiceStatus | null>(null);
  const recordStatus = (next: ServiceStatus | null) => {
    statusRef.current = next;
    setStatus(next);
  };
  const [phase, setPhase] = useState<HomePhase>("loading");
  const [degraded, setDegraded] = useState(false);
  const [durationInput, setDurationInput] = useState("25");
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
    // Application error: data channel works, but this poll failed.
    console.error("[service]", envelope.message);
    if (!statusRef.current) setPhase("unreachable");
    else setDegraded(true);
  };

  useEffect(() => {
    fetchStatus();
    const interval = setInterval(fetchStatus, 1000);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleStartSession = async (mode: "blocklist" | "lockdown") => {
    const time = parseInt(durationInput, 10);
    if (isNaN(time) || time <= 0) {
      setActionError("Enter a valid number of minutes.");
      return;
    }
    setActionError(null);
    try {
      await ipc.startSession(mode, time);
      fetchStatus();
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
          await fetchStatus();
          return;
        }
        const challenge = await ipc.mintStopChallenge();
        setPendingChallenge(challenge);
      } catch (e) {
        setActionError(e instanceof Error ? e.message : String(e));
        void fetchStatus();
      }
    });
  };

  if (phase === "loading") {
    return (
      <div
        style={{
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

  if (phase === "unreachable") {
    return (
      <div
        style={{
          height: "100%",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          padding: "40px",
          textAlign: "center",
          gap: "20px",
        }}
      >
        <div style={{ ...warningBannerStyle, marginBottom: 0 }}>
          ⚠ FocusBlock service is not running. Start it to enable blocking.
        </div>
        <div
          style={{
            width: "80px",
            height: "80px",
            borderRadius: "50%",
            background: "var(--color-lumen-dark)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            opacity: 0.6,
          }}
        >
          <ShieldCheck size={36} weight="fill" color="var(--color-neutral-400)" />
        </div>
        <h1 style={{ fontSize: "24px", fontWeight: 700, color: "var(--color-vast)", margin: 0 }}>
          Service Unreachable
        </h1>
        <p style={{ fontSize: "14px", color: "var(--color-neutral-500)", margin: 0, maxWidth: "320px" }}>
          Sessions cannot be started or stopped until the FocusBlock service is back. This page
          reconnects automatically.
        </p>
      </div>
    );
  }

  return (
    <div
      style={{
        minHeight: "440px",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        padding: "24px 32px",
        textAlign: "center",
      }}
    >
      {/* Transient failure while showing last-known-good data */}
      {degraded && (
        <div style={warningBannerStyle}>
          ⚠ Connection to the service was lost. Showing the last known state — retrying.
        </div>
      )}

      {/* Status icon */}
      <div
        style={{
          width: "72px",
          height: "72px",
          borderRadius: "50%",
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
          weight="fill"
          color={active ? "var(--color-lumen)" : "var(--color-neutral-400)"}
        />
      </div>

      <h1
        style={{
          fontSize: "22px",
          fontWeight: 700,
          letterSpacing: "-0.5px",
          color: "var(--color-vast)",
          margin: "0 0 6px",
        }}
      >
        {active ? (
          active.session.mode === "lockdown" ? (
            <span>
              <span style={{ color: "var(--color-pulse)" }}>Lockdown</span> Mode Active
            </span>
          ) : (
            "Focus Mode Active"
          )
        ) : (
          "ready to focus?"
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
            }}
          >
            {active.remaining_sec !== null ? formatTime(active.remaining_sec) : "∞"}
          </div>
          <div style={{ fontSize: "13px", color: "var(--color-neutral-500)", marginBottom: "24px" }}>
            {active.session.blocklist_snapshot.length} site
            {active.session.blocklist_snapshot.length !== 1 ? "s" : ""} blocked
          </div>
          {actionError && (
            <div role="alert" style={{ marginBottom: "14px", fontSize: "12px", color: "var(--color-pulse)" }}>
              {actionError}
            </div>
          )}
          <button
            type="button"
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
              borderRadius: "100px",
              cursor: stopInFlight ? "not-allowed" : "pointer",
              opacity: stopInFlight ? 0.6 : 1,
              transition: "opacity 0.15s",
              boxShadow: "0 2px 12px rgba(26,26,26,0.15)",
            }}
            onMouseEnter={(event) => {
              if (!stopInFlight) event.currentTarget.style.opacity = "0.85";
            }}
            onMouseLeave={(event) => {
              event.currentTarget.style.opacity = stopInFlight ? "0.6" : "1";
            }}
          >
            <Stop weight="fill" size={17} />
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
                border: actionError ? "1.5px solid #e05c5c" : "1.5px solid var(--color-lumen-dark)",
                borderRadius: "8px",
                background: "var(--color-surface)",
                color: "var(--color-vast)",
                outline: "none",
                transition: "border-color 0.15s",
                textAlign: "center",
              }}
            />
            minutes
          </label>

          {actionError && (
            <div role="alert" style={{ marginBottom: "14px", fontSize: "12px", color: "#b02020" }}>
              {actionError}
            </div>
          )}

          <div style={{ display: "flex", gap: "12px", justifyContent: "center" }}>
            <button
              type="button"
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
                borderRadius: "100px",
                cursor: "pointer",
                transition: "opacity 0.15s, transform 0.15s",
                boxShadow: "0 4px 20px rgba(3,79,70,0.3)",
              }}
              onMouseEnter={(event) => {
                event.currentTarget.style.opacity = "0.9";
                event.currentTarget.style.transform = "translateY(-1px)";
              }}
              onMouseLeave={(event) => {
                event.currentTarget.style.opacity = "1";
                event.currentTarget.style.transform = "translateY(0)";
              }}
            >
              <Play weight="fill" size={17} />
              focus
            </button>
            <button
              type="button"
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
                borderRadius: "100px",
                cursor: "pointer",
                transition: "opacity 0.15s, transform 0.15s",
                boxShadow: "0 4px 20px rgba(127, 28, 52, 0.3)",
              }}
              onMouseEnter={(event) => {
                event.currentTarget.style.opacity = "0.9";
                event.currentTarget.style.transform = "translateY(-1px)";
              }}
              onMouseLeave={(event) => {
                event.currentTarget.style.opacity = "1";
                event.currentTarget.style.transform = "translateY(0)";
              }}
            >
              <ShieldCheck weight="fill" size={17} />
              lockdown
            </button>
          </div>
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
              void fetchStatus();
              return;
            }
            // The pass is already spent by the mint: close the gate before the
            // stop call so a refusal cannot trap the user behind a challenge
            // the service has already consumed.
            setPendingChallenge(null);
            try {
              await ipc.stopSession({ token: pass.token, session_id: pass.session_id });
              await fetchStatus();
            } catch (e) {
              setActionError(e instanceof Error ? e.message : String(e));
              void fetchStatus();
            }
          }}
          onCancel={async () => {
            setPendingChallenge(null);
            setChallengeError(null);
            setActionError(null);
            await fetchStatus();
          }}
        />
      )}
    </div>
  );
}