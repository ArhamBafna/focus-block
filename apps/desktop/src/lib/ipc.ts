import { invoke } from "@tauri-apps/api/core";
import {
  ALL_DAYS,
  isValidStoredDomain,
  localDateKey,
  normalizeDomain,
  type ActiveSessionView,
  type AppBlockEntry,
  type AppBlockTarget,
  type AppBlockTargetList,
  type AppSettings,
  type BlockedAppEvent,
  type ChallengePass,
  type ChallengePassView,
  type ChallengeProof,
  type DomainEntry,
  type EnforcementMode,
  type MathChallengeAnswer,
  type Preset,
  type ResponseData,
  type Schedule,
  type ScheduleList,
  type ServiceHealth,
  type ServiceStatus,
  type Session,
  type SessionMode,
  type SessionStarted,
  type SessionStatus,
  type StopChallengeType,
  type StopChallengeView,
  type TemporaryAllowList,
  type TemporaryAllowPrepareResult,
  type TemporaryAllowRecord,
  type TemporaryAllowUnit,
  validateSchedule,
} from "@shared";
import { handleMockRequest, type MockRequestData } from "./ipc-mock";

export {
  ALL_DAYS,
  isValidStoredDomain,
  localDateKey,
  normalizeDomain,
  validateSchedule,
  type ActiveSessionView,
  type AppBlockEntry,
  type AppBlockTarget,
  type AppBlockTargetList,
  type AppSettings,
  type BlockedAppEvent,
  type ChallengePass,
  type ChallengePassView,
  type ChallengeProof,
  type DomainEntry,
  type EnforcementMode,
  type MathChallengeAnswer,
  type Preset,
  type Schedule,
  type ScheduleList,
  type ServiceHealth,
  type ServiceStatus,
  type Session,
  type SessionMode,
  type SessionStarted,
  type SessionStatus,
  type StopChallengeType,
  type StopChallengeView,
  type TemporaryAllowList,
  type TemporaryAllowPrepareResult,
  type TemporaryAllowRecord,
  type TemporaryAllowUnit,
};

export interface ExtensionBridgeStatus {
  linked: boolean;
  manifest_path?: string | null;
  host_path?: string | null;
  message: string;
}

/** True when the app runs inside a Tauri webview (vs. a plain browser tab). */
export function isTauriRuntime(): boolean {
  if (typeof window === "undefined") return false;
  const w = window as unknown as {
    __TAURI_INTERNALS__?: unknown;
    __TAURI_IPC__?: unknown;
  };
  return w.__TAURI_INTERNALS__ !== undefined || w.__TAURI_IPC__ !== undefined;
}

const isTauri = isTauriRuntime();

// ── Bridge envelope ──────────────────────────────────────────────────────────
//
// The bridge resolves EVERY command with exactly one envelope. Application
// errors and transport failures travel the same channel as distinct arms, so
// callers never guess payload shapes or juggle rejected promises.

export type BridgeFailureKind = "app" | "unavailable";

export interface BridgeFailure {
  kind: BridgeFailureKind;
  message: string;
}

export type ResponseDataKind = ResponseData["kind"];

export interface TaggedResponseData<T = unknown> {
  kind: ResponseDataKind;
  value: T;
}

export type BridgeEnvelope<T> = { ok: true; data: T } | ({ ok: false } & BridgeFailure);

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

interface RawBridgeResponse {
  status: "Ok" | "Err";
  data?: unknown;
  message?: unknown;
}

async function request<T>(
  cmd: string,
  expectedKind: ResponseDataKind,
  data?: unknown
): Promise<BridgeEnvelope<T>> {
  if (!isTauri) {
    try {
      return { ok: true, data: handleMockRequest<T>(cmd, data as MockRequestData | undefined) };
    } catch (e) {
      return { ok: false, kind: "app", message: errorMessage(e) };
    }
  }

  const req = data ? { cmd, data } : { cmd };

  let raw: RawBridgeResponse | undefined;
  try {
    raw = (await invoke<unknown>("ipc_request", { request: req })) as RawBridgeResponse;
  } catch (e) {
    // Rejection means the bridge/daemon itself failed, not the command.
    return { ok: false, kind: "unavailable", message: errorMessage(e) };
  }

  // Decode once, typed: IpcResponse is tagged `status` and ResponseData is
  // tagged `kind` + `value` so empty lists (domains/presets/sessions) never
  // collide or mis-decode.
  if (raw?.status === "Ok") {
    const payload = raw.data as { kind?: unknown; value?: unknown } | undefined;
    if (
      !payload ||
      typeof payload !== "object" ||
      typeof payload.kind !== "string" ||
      !("value" in payload)
    ) {
      return { ok: false, kind: "unavailable", message: "Unrecognized bridge response" };
    }
    if (payload.kind !== expectedKind) {
      return {
        ok: false,
        kind: "unavailable",
        message: `Unexpected response kind: expected ${expectedKind}, got ${payload.kind}`,
      };
    }
    return { ok: true, data: payload.value as T };
  }
  if (raw?.status === "Err") {
    return { ok: false, kind: "app", message: String(raw.message ?? "Unknown service error") };
  }
  return { ok: false, kind: "unavailable", message: "Unrecognized bridge response" };
}

/** Turn an envelope into a plain promise; the error carries its kind. */
function unwrap<T>(envelope: BridgeEnvelope<T>): Promise<T> {
  if (envelope.ok) return Promise.resolve(envelope.data);
  const error = new Error(envelope.message) as Error & { kind?: BridgeFailureKind };
  error.kind = envelope.kind;
  return Promise.reject(error);
}

type StatusListener = (status: ServiceStatus) => void;
const statusListeners = new Set<StatusListener>();

export function subscribeStatus(listener: StatusListener): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

export const ipc = {
  ping: () => request<null>("Ping", "unit").then(unwrap),
  getHealth: () => request<ServiceHealth>("Health", "health").then(unwrap),
  getStatus: () => request<ServiceStatus>("GetStatus", "status").then(unwrap),

  /** Envelope-returning status probe: daemon-down is an arm, never a throw. */
  getStatusSafe: () =>
    request<ServiceStatus>("GetStatus", "status").then((envelope) => {
      if (envelope.ok) {
        statusListeners.forEach((listener) => {
          try {
            listener(envelope.data);
          } catch {
            // ignore listener exceptions
          }
        });
      }
      return envelope;
    }),
  subscribeStatus,
  
  listBlocklist: () => request<DomainEntry[]>("ListBlocklist", "domains").then(unwrap),
  addBlocklist: (domain: string) => {
    const norm = normalizeDomain(domain);
    if (!norm) return Promise.reject(new Error("Invalid domain format"));
    return request<number>("AddBlocklist", "id", { domain: norm, client_ts: Date.now() }).then(unwrap);
  },
  removeBlocklist: (id: number) =>
    request<null>("RemoveBlocklist", "unit", { id, client_ts: Date.now() }).then(unwrap),
  removeBlocklistDomain: (domain: string) =>
    request<null>("RemoveBlocklistDomain", "unit", {
      domain: normalizeDomain(domain) ?? domain,
      client_ts: Date.now(),
    }).then(unwrap),

  listAppBlockTargets: async () =>
    await request<AppBlockTargetList>("ListAppBlockTargets", "app_targets").then(unwrap),
  addAppBlockTarget: (target: AppBlockTarget) =>
    request<number>("AddAppBlockTarget", "id", { target }).then(unwrap),
  removeAppBlockTarget: (id: number) =>
    request<null>("RemoveAppBlockTarget", "unit", { id }).then(unwrap),

  listWhitelist: () => request<DomainEntry[]>("ListWhitelist", "domains").then(unwrap),
  addWhitelist: (domain: string) => {
    const norm = normalizeDomain(domain);
    if (!norm) return Promise.reject(new Error("Invalid domain format"));
    return request<number>("AddWhitelist", "id", { domain: norm, client_ts: Date.now() }).then(unwrap);
  },
  removeWhitelist: (id: number) =>
    request<null>("RemoveWhitelist", "unit", { id, client_ts: Date.now() }).then(unwrap),
  removeWhitelistDomain: (domain: string) =>
    request<null>("RemoveWhitelistDomain", "unit", {
      domain: normalizeDomain(domain) ?? domain,
      client_ts: Date.now(),
    }).then(unwrap),

  listPresets: () => request<Preset[]>("ListPresets", "presets").then(unwrap),
  createPreset: (name: string, mode: SessionMode, duration_minutes: number, blocklist: string[], whitelist: string[]) => {
    const normBlocklist = blocklist.map(d => normalizeDomain(d)).filter((d): d is string => !!d);
    const normWhitelist = whitelist.map(d => normalizeDomain(d)).filter((d): d is string => !!d);
    return request<null>("CreatePreset", "unit", { name, mode, duration_minutes, blocklist: normBlocklist, whitelist: normWhitelist }).then(unwrap);
  },
  deletePreset: (id: string) => request<null>("DeletePreset", "unit", { id }).then(unwrap),

  startSession: (mode: SessionMode, duration_minutes: number, preset_id?: string) =>
    request<SessionStarted>("StartSession", "session_started", { mode, duration_minutes, preset_id }).then(unwrap),
  stopSession: (pass?: ChallengePass | null) =>
    request<null>("StopSession", "unit", pass ? { pass } : {}).then(unwrap),
  mintStopChallenge: () => request<StopChallengeView>("MintStopChallenge", "stop_challenge").then(unwrap),
  verifyStopChallenge: (proof: ChallengeProof) =>
    request<ChallengePassView>("VerifyStopChallenge", "challenge_pass", { proof }).then(unwrap),
  prepareTemporaryAllow: () =>
    request<TemporaryAllowPrepareResult>("PrepareTemporaryAllow", "temporary_allow_prepared").then(unwrap),
  addTemporaryAllow: (
    domain: string,
    duration_value: number,
    duration_unit: TemporaryAllowUnit,
    reason: string,
    attempt_id: string
  ) =>
    request<TemporaryAllowRecord>("AddTemporaryAllow", "temporary_allow", {
      domain,
      duration_value,
      duration_unit,
      reason,
      attempt_id,
    }).then(unwrap),
  listTemporaryAllows: () =>
    request<TemporaryAllowList>("ListTemporaryAllows", "temporary_allows").then(unwrap),
  removeTemporaryAllow: (id: string) =>
    request<null>("RemoveTemporaryAllow", "unit", { id }).then(unwrap),

  listHistory: (limit: number = 50) => request<Session[]>("ListHistory", "sessions", { limit }).then(unwrap),
  clearHistory: () => request<null>("ClearHistory", "unit").then(unwrap),

  getSettings: () => request<AppSettings>("GetSettings", "settings").then(unwrap),
  updateSettings: (settings: {
    os_allowlist_enabled: boolean;
    stop_challenge_lockdown?: boolean;
    stop_challenge_focus?: boolean;
  }) =>
    request<null>("UpdateSettings", "unit", {
      os_allowlist_enabled: settings.os_allowlist_enabled,
      stop_challenge_lockdown: settings.stop_challenge_lockdown ?? true,
      stop_challenge_focus: settings.stop_challenge_focus ?? false,
    }).then(unwrap),

  clearLastBlockedApp: () => request<null>("ClearLastBlockedApp", "unit").then(unwrap),
  listSchedules: async (): Promise<Schedule[]> => {
    const res = await request<ScheduleList>("ListSchedules", "schedules").then(unwrap);
    return res?.schedules ?? [];
  },
  createSchedule: async (
    startTime: string,
    endTime: string,
    mode: SessionMode,
    daysOfWeek: number[] = ALL_DAYS,
    endsOn: string | null = null
  ): Promise<Schedule> => {
    const schedules = await ipc.listSchedules();
    const { days, endsOn: cleanEndsOn } = validateSchedule(
      startTime,
      endTime,
      daysOfWeek,
      endsOn,
      schedules
    );

    const schedule: Schedule = {
      id: `schedule-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      start_time: startTime,
      end_time: endTime,
      mode,
      days_of_week: days,
      ends_on: cleanEndsOn,
    };

    await request<null>("CreateSchedule", "unit", { schedule }).then(unwrap);
    return schedule;
  },
  updateSchedule: async (
    id: string,
    startTime: string,
    endTime: string,
    mode: SessionMode,
    daysOfWeek: number[],
    endsOn: string | null
  ): Promise<Schedule> => {
    const schedules = await ipc.listSchedules();
    if (!schedules.some((s) => s.id === id)) {
      throw new Error("Schedule no longer exists.");
    }
    const { days, endsOn: cleanEndsOn } = validateSchedule(
      startTime,
      endTime,
      daysOfWeek,
      endsOn,
      schedules,
      id
    );

    const schedule: Schedule = {
      id,
      start_time: startTime,
      end_time: endTime,
      mode,
      days_of_week: days,
      ends_on: cleanEndsOn,
    };

    await request<null>("UpdateSchedule", "unit", { schedule }).then(unwrap);
    return schedule;
  },
  deleteSchedule: (id: string) => request<null>("DeleteSchedule", "unit", { id }).then(unwrap),

  checkExtensionBridge: async (): Promise<ExtensionBridgeStatus> => {
    if (isTauri) {
      return invoke<ExtensionBridgeStatus>("check_extension_bridge_status");
    }
    return { linked: true, message: "Mock bridge linked" };
  },

  repairExtensionBridge: async (): Promise<ExtensionBridgeStatus> => {
    if (isTauri) {
      return invoke<ExtensionBridgeStatus>("repair_extension_bridge");
    }
    return { linked: true, message: "Mock bridge repaired" };
  },
};
