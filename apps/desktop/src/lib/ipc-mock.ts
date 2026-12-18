import type {
  AppBlockEntry,
  AppBlockTarget,
  AppSettings,
  BlockedAppEvent,
  ChallengePass,
  ChallengePassView,
  ChallengeProof,
  DomainEntry,
  Preset,
  Schedule,
  Session,
  SessionMode,
  StopChallengeView,
} from "./ipc";

/**
 * Payload shape the mock IPC layer accepts. Every command supplies only the
 * fields it needs, so each one is optional; handlers that require a field read
 * it with a non-null assertion because the real caller always sends it.
 */
export interface MockRequestData {
  id?: number | string;
  domain?: string;
  target?: AppBlockTarget;
  name?: string;
  mode?: SessionMode;
  duration_minutes?: number;
  blocklist?: string[];
  whitelist?: string[];
  preset_id?: string | null;
  pass?: ChallengePass;
  proof?: ChallengeProof;
  limit?: number;
  os_allowlist_enabled?: boolean;
  stop_challenge_lockdown?: boolean;
  stop_challenge_focus?: boolean;
  schedule?: Schedule;
}

export function handleMockRequest<T>(cmd: string, data?: MockRequestData): T {
  const payload = data ?? {};
  const getStorage = <V>(key: string, defaultValue: V): V => {
    const val = localStorage.getItem(`mock_${key}`);
    return val ? JSON.parse(val) : defaultValue;
  };
  const setStorage = <V>(key: string, value: V): void => {
    localStorage.setItem(`mock_${key}`, JSON.stringify(value));
  };

  switch (cmd) {
    case "Ping":
      return null as unknown as T;

    case "Health":
      return {
        running: true,
        version: "0.1.0-mock",
      } as unknown as T;

    case "GetStatus": {
      const activeSession = getStorage<Session | null>("active_session", null);
      let activeView = null;
      if (activeSession && activeSession.status === "active") {
        const elapsed = Math.floor((Date.now() - new Date(activeSession.started_at).getTime()) / 1000);
        const remaining = Math.max(0, activeSession.planned_duration_sec - elapsed);
        if (remaining <= 0) {
          activeSession.status = "completed";
          activeSession.ended_at = new Date().toISOString();
          setStorage("active_session", null);
          setStorage("pending_stop_challenge", null);
          setStorage("active_stop_pass", null);
          const history = getStorage<Session[]>("history", []);
          history.unshift(activeSession);
          setStorage("history", history);
        } else {
          activeView = {
            session: activeSession,
            elapsed_sec: elapsed,
            remaining_sec: remaining,
          };
        }
      }
      const lastBlocked = getStorage<BlockedAppEvent | null>("last_blocked_app", null);
      return {
        health: { running: true, version: "0.1.0-mock" },
        active_session: activeView,
        ...(lastBlocked ? { last_blocked_app: lastBlocked } : {}),
      } as unknown as T;
    }

    case "ListBlocklist":
      return getStorage<DomainEntry[]>("blocklist", []) as unknown as T;

    case "AddBlocklist": {
      const list = getStorage<DomainEntry[]>("blocklist", []);
      const newDomain = payload.domain!;
      const id = Date.now();
      if (!list.some((d) => d.domain === newDomain)) {
        list.push({ id, domain: newDomain });
        setStorage("blocklist", list);
      }
      return id as unknown as T;
    }

    case "RemoveBlocklist": {
      let list = getStorage<DomainEntry[]>("blocklist", []);
      list = list.filter((d) => d.id !== payload.id);
      setStorage("blocklist", list);
      return null as unknown as T;
    }

    case "RemoveBlocklistDomain": {
      // Browser mutations target the exact stored string: ids differ between
      // extension storage and the authoritative database.
      const list = getStorage<DomainEntry[]>("blocklist", []);
      setStorage("blocklist", list.filter((d) => d.domain !== payload.domain));
      return null as unknown as T;
    }

    case "ListAppBlockTargets":
      return { targets: getStorage<AppBlockEntry[]>("app_block_targets", []) } as unknown as T;

    case "AddAppBlockTarget": {
      const list = getStorage<AppBlockEntry[]>("app_block_targets", []);
      const id = Date.now();
      list.push({ id, target: payload.target! });
      setStorage("app_block_targets", list);
      return id as unknown as T;
    }

    case "RemoveAppBlockTarget": {
      let list = getStorage<AppBlockEntry[]>("app_block_targets", []);
      list = list.filter((t) => t.id !== payload.id);
      setStorage("app_block_targets", list);
      return null as unknown as T;
    }

    case "ListWhitelist":
      return getStorage<DomainEntry[]>("whitelist", []) as unknown as T;

    case "AddWhitelist": {
      const list = getStorage<DomainEntry[]>("whitelist", []);
      const newDomain = payload.domain!;
      const id = Date.now();
      if (!list.some((d) => d.domain === newDomain)) {
        list.push({ id, domain: newDomain });
        setStorage("whitelist", list);
      }
      return id as unknown as T;
    }

    case "RemoveWhitelist": {
      let list = getStorage<DomainEntry[]>("whitelist", []);
      list = list.filter((d) => d.id !== payload.id);
      setStorage("whitelist", list);
      return null as unknown as T;
    }

    case "RemoveWhitelistDomain": {
      const list = getStorage<DomainEntry[]>("whitelist", []);
      setStorage("whitelist", list.filter((d) => d.domain !== payload.domain));
      return null as unknown as T;
    }

    case "ListPresets":
      return getStorage<Preset[]>("presets", []) as unknown as T;

    case "CreatePreset": {
      const presets = getStorage<Preset[]>("presets", []);
      const newPreset: Preset = {
        id: Math.random().toString(36).substr(2, 9),
        name: payload.name!,
        mode: payload.mode!,
        duration_minutes: payload.duration_minutes!,
        blocklist: payload.blocklist!,
        whitelist: payload.whitelist!,
      };
      presets.push(newPreset);
      setStorage("presets", presets);
      return null as unknown as T;
    }

    case "DeletePreset": {
      let presets = getStorage<Preset[]>("presets", []);
      presets = presets.filter((p) => p.id !== payload.id);
      setStorage("presets", presets);
      return null as unknown as T;
    }

    case "StartSession": {
      const activeSession = getStorage<Session | null>("active_session", null);
      if (activeSession && activeSession.status === "active") {
        throw new Error("Session already active");
      }
      const blocklist = getStorage<DomainEntry[]>("blocklist", []).map((d) => d.domain);
      const whitelist = getStorage<DomainEntry[]>("whitelist", []).map((d) => d.domain);
      const newSession: Session = {
        id: Math.random().toString(36).substr(2, 9),
        preset_id: payload.preset_id || null,
        mode: payload.mode!,
        started_at: new Date().toISOString(),
        ended_at: null,
        planned_duration_sec: payload.duration_minutes! * 60,
        status: "active",
        blocklist_snapshot: blocklist,
        whitelist_snapshot: whitelist,
      };
      setStorage("active_session", newSession);
      setStorage("pending_stop_challenge", null);
      setStorage("active_stop_pass", null);
      return { challenge_pass: null } as unknown as T;
    }

    case "StopSession": {
      const activeSession = getStorage<Session | null>("active_session", null);
      const pass = payload?.pass as ChallengePass | undefined;
      if (!activeSession || activeSession.status !== "active") {
        if (pass) {
          throw new Error("No active session; stop challenge pass is invalid or already used.");
        }
        return null as unknown as T;
      }

      const settings = getStorage<AppSettings>("settings", {
        os_allowlist_enabled: false,
        stop_challenge_lockdown: true,
        stop_challenge_focus: false,
      });
      const required =
        activeSession.mode === "lockdown"
          ? settings.stop_challenge_lockdown
          : settings.stop_challenge_focus;

      if (required) {
        const storedPass = getStorage<ChallengePassView | null>("active_stop_pass", null);
        const valid =
          Boolean(pass) &&
          Boolean(storedPass) &&
          pass!.session_id === activeSession.id &&
          storedPass!.session_id === activeSession.id &&
          pass!.token.length > 0 &&
          pass!.token === storedPass!.token;
        if (!valid) {
          throw new Error("A valid stop challenge pass is required to end this session.");
        }
      }

      activeSession.status = "stopped";
      activeSession.ended_at = new Date().toISOString();
      setStorage("active_session", null);
      setStorage("pending_stop_challenge", null);
      setStorage("active_stop_pass", null);
      const history = getStorage<Session[]>("history", []);
      history.unshift(activeSession);
      setStorage("history", history);
      return null as unknown as T;
    }

    case "MintStopChallenge": {
      const activeSession = getStorage<Session | null>("active_session", null);
      if (!activeSession || activeSession.status !== "active") {
        throw new Error("No active session.");
      }
      const settings = getStorage<AppSettings>("settings", {
        os_allowlist_enabled: false,
        stop_challenge_lockdown: true,
        stop_challenge_focus: false,
      });
      const required =
        activeSession.mode === "lockdown"
          ? settings.stop_challenge_lockdown
          : settings.stop_challenge_focus;
      if (!required) {
        throw new Error("No stop challenge is required for this session.");
      }
      const now = Date.now();
      const challenge: StopChallengeView = {
        challenge_id: `mock-challenge-${now}-${Math.random().toString(36).slice(2, 8)}`,
        session_id: activeSession.id,
        challenge_type: "countdown",
        minted_at: new Date(now).toISOString(),
        expires_at: new Date(now + 15 * 60 * 1000).toISOString(),
        countdown_duration_sec: 30,
      };
      setStorage("pending_stop_challenge", challenge);
      return challenge as unknown as T;
    }

    case "VerifyStopChallenge": {
      const activeSession = getStorage<Session | null>("active_session", null);
      if (!activeSession || activeSession.status !== "active") {
        setStorage("pending_stop_challenge", null);
        throw new Error("No active session.");
      }
      const challenge = getStorage<StopChallengeView | null>("pending_stop_challenge", null);
      if (!challenge) {
        throw new Error("No pending stop challenge. Start the stop challenge first.");
      }
      if (challenge.session_id !== activeSession.id) {
        setStorage("pending_stop_challenge", null);
        throw new Error("Stop challenge belongs to a different session.");
      }
      const now = Date.now();
      if (now > Date.parse(challenge.expires_at)) {
        setStorage("pending_stop_challenge", null);
        throw new Error("Stop challenge expired. Please try again.");
      }

      const proof = payload?.proof as ChallengeProof | undefined;
      if (!proof || typeof proof !== "object") {
        throw new Error("Challenge completion proof is required.");
      }
      if (proof.type === "bypass") {
        if (typeof proof.clicks !== "number" || proof.clicks < 5) {
          throw new Error("Challenge bypass requirements not met.");
        }
      } else {
        if (proof.type !== challenge.challenge_type) {
          throw new Error("Challenge proof type does not match active challenge.");
        }
        switch (proof.type) {
          case "countdown": {
            const waitMs = (challenge.countdown_duration_sec ?? 30) * 1000;
            if (now < Date.parse(challenge.minted_at) + waitMs) {
              throw new Error("Countdown challenge is not finished yet.");
            }
            break;
          }
          case "typing": {
            if (typeof proof.text !== "string" || proof.text.length === 0) {
              throw new Error("Typing challenge text does not match.");
            }
            break;
          }
          case "pattern": {
            const valid =
              Array.isArray(proof.sequence) &&
              proof.sequence.length === 10 &&
              proof.sequence.every((n) => Number.isInteger(n) && n >= 0 && n <= 8);
            if (!valid) {
              throw new Error("Pattern challenge is not completed.");
            }
            break;
          }
          case "math": {
            const valid =
              Array.isArray(proof.answers) &&
              proof.answers.length === 3 &&
              proof.answers.every(
                (item) =>
                  item &&
                  Number.isInteger(item.a) &&
                  Number.isInteger(item.b) &&
                  Number.isInteger(item.answer) &&
                  (item.op === "mul"
                    ? item.answer === item.a * item.b
                    : item.op === "sub"
                      ? item.answer === item.a - item.b
                      : false)
              );
            if (!valid) {
              throw new Error("Math challenge answers are incorrect.");
            }
            break;
          }
          case "reflection": {
            if (typeof proof.text !== "string" || proof.text.length < 80 || proof.text.length > 400) {
              throw new Error("Reflection challenge requirements are not met.");
            }
            break;
          }
        }
      }

      setStorage("pending_stop_challenge", null);
      const pass: ChallengePassView = {
        token: `mock-pass-${now}-${Math.random().toString(36).slice(2, 10)}`,
        session_id: activeSession.id,
        expires_at: new Date(now + 5 * 60 * 1000).toISOString(),
      };
      setStorage("active_stop_pass", pass);
      return pass as unknown as T;
    }

    case "ListHistory": {
      const history = getStorage<Session[]>("history", []);
      const limit = payload?.limit || 50;
      return history.slice(0, limit) as unknown as T;
    }

    case "ClearHistory":
      setStorage("history", []);
      return null as unknown as T;

    case "GetSettings":
      return getStorage<AppSettings>("settings", {
        os_allowlist_enabled: false,
        stop_challenge_lockdown: true,
        stop_challenge_focus: false,
      }) as unknown as T;

    case "UpdateSettings": {
      const settings = getStorage<AppSettings>("settings", {
        os_allowlist_enabled: false,
        stop_challenge_lockdown: true,
        stop_challenge_focus: false,
      });
      const activeSession = getStorage<Session | null>("active_session", null);
      if (activeSession && activeSession.status === "active") {
        const nextLockdown =
          typeof payload.stop_challenge_lockdown === "boolean"
            ? payload.stop_challenge_lockdown
            : settings.stop_challenge_lockdown;
        const nextFocus =
          typeof payload.stop_challenge_focus === "boolean"
            ? payload.stop_challenge_focus
            : settings.stop_challenge_focus;
        if (
          nextLockdown !== settings.stop_challenge_lockdown ||
          nextFocus !== settings.stop_challenge_focus
        ) {
          throw new Error(
            "Cannot change stop challenge settings while a focus session is active. Stop the session first."
          );
        }
      }
      settings.os_allowlist_enabled = payload.os_allowlist_enabled!;
      if (typeof payload.stop_challenge_lockdown === "boolean") {
        settings.stop_challenge_lockdown = payload.stop_challenge_lockdown;
      }
      if (typeof payload.stop_challenge_focus === "boolean") {
        settings.stop_challenge_focus = payload.stop_challenge_focus;
      }
      setStorage("settings", settings);
      return null as unknown as T;
    }

    case "ListSchedules":
      return { schedules: getStorage<Schedule[]>("schedules", []) } as unknown as T;

    case "CreateSchedule": {
      const schedules = getStorage<Schedule[]>("schedules", []);
      const schedule = payload.schedule as Schedule;
      schedules.push(schedule);
      setStorage("schedules", schedules);
      return null as unknown as T;
    }

    case "UpdateSchedule": {
      let schedules = getStorage<Schedule[]>("schedules", []);
      const updated = payload.schedule as Schedule;
      schedules = schedules.map((s) => (s.id === updated.id ? updated : s));
      setStorage("schedules", schedules);
      return null as unknown as T;
    }

    case "DeleteSchedule": {
      let schedules = getStorage<Schedule[]>("schedules", []);
      schedules = schedules.filter((s) => s.id !== payload.id);
      setStorage("schedules", schedules);
      const activeSession = getStorage<Session | null>("active_session", null);
      if (activeSession && activeSession.scheduled_schedule_id === payload.id) {
        activeSession.status = "stopped";
        activeSession.ended_at = new Date().toISOString();
        setStorage("active_session", null);
        const history = getStorage<Session[]>("history", []);
        history.unshift(activeSession);
        setStorage("history", history);
      }
      return null as unknown as T;
    }
    case "ClearLastBlockedApp": {
      setStorage("last_blocked_app", null);
      return null as unknown as T;
    }

    default:
      throw new Error(`Unknown command: ${cmd}`);
  }
}
