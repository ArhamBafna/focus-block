/**
 * Desktop ipc over the real Tauri bridge: every command resolves exactly one
 * typed envelope; transport failure maps to the "unavailable" arm, service
 * errors to the "app" arm, and errors carry their kind (issue #18).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResponseDataKind } from "./ipc";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

type IpcModule = typeof import("./ipc");

let mod: IpcModule["ipc"];
let getStatusSafe: IpcModule["ipc"]["getStatusSafe"];

beforeEach(async () => {
  vi.resetModules();
  invokeMock.mockReset();
  // Force the Tauri branch of the isTauri check before the module loads.
  (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };
  const imported = await import("./ipc");
  mod = imported.ipc;
  getStatusSafe = imported.ipc.getStatusSafe;
});

/** Every public command except getStatusSafe rejects on failure, paired with its ResponseData tag. */
const everyCommand: [string, ResponseDataKind, () => Promise<unknown>][] = [
  ["ping", "unit", () => mod.ping()],
  ["getHealth", "health", () => mod.getHealth()],
  ["getStatus", "status", () => mod.getStatus()],
  ["listBlocklist", "domains", () => mod.listBlocklist()],
  ["addBlocklist", "id", () => mod.addBlocklist("news.com")],
  ["removeBlocklist", "unit", () => mod.removeBlocklist(1)],
  ["removeBlocklistDomain", "unit", () => mod.removeBlocklistDomain("news.com")],
  ["listAppBlockTargets", "app_targets", () => mod.listAppBlockTargets()],
  ["addAppBlockTarget", "id", () => mod.addAppBlockTarget({ kind: "executable", path: "C:\\app.exe" })],
  ["removeAppBlockTarget", "unit", () => mod.removeAppBlockTarget(1)],
  ["listWhitelist", "domains", () => mod.listWhitelist()],
  ["addWhitelist", "id", () => mod.addWhitelist("docs.com")],
  ["removeWhitelist", "unit", () => mod.removeWhitelist(2)],
  ["removeWhitelistDomain", "unit", () => mod.removeWhitelistDomain("docs.com")],
  ["listPresets", "presets", () => mod.listPresets()],
  ["createPreset", "unit", () => mod.createPreset("Deep Work", "blocklist", 50, ["news.com"], [])],
  ["deletePreset", "unit", () => mod.deletePreset("p1")],
  ["startSession", "session_started", () => mod.startSession("blocklist", 25)],
  ["stopSession", "unit", () => mod.stopSession()],
  ["mintStopChallenge", "stop_challenge", () => mod.mintStopChallenge()],
  ["verifyStopChallenge", "challenge_pass", () => mod.verifyStopChallenge({ type: "countdown" })],
  ["prepareTemporaryAllow", "temporary_allow_prepared", () => mod.prepareTemporaryAllow()],
  ["addTemporaryAllow", "temporary_allow", () => mod.addTemporaryAllow("docs.com", 5, "minutes", "docs", "att-1")],
  ["listTemporaryAllows", "temporary_allows", () => mod.listTemporaryAllows()],
  ["removeTemporaryAllow", "unit", () => mod.removeTemporaryAllow("temp-1")],
  ["listHistory", "sessions", () => mod.listHistory()],
  ["clearHistory", "unit", () => mod.clearHistory()],
  ["getSettings", "settings", () => mod.getSettings()],
  ["updateSettings", "unit", () => mod.updateSettings({ os_allowlist_enabled: true, stop_challenge_lockdown: true, stop_challenge_focus: false })],
  ["clearLastBlockedApp", "unit", () => mod.clearLastBlockedApp()],
  ["deleteSchedule", "unit", () => mod.deleteSchedule("sched-1")],
];

describe("daemon-down transport failure", () => {
  beforeEach(() => {
    invokeMock.mockRejectedValue(new Error("daemon not running"));
  });

  it.each(everyCommand)("%s surfaces an unavailable-kind rejection", async (_name, _kind, run) => {
    await expect(run()).rejects.toMatchObject({
      kind: "unavailable",
      message: "daemon not running",
    });
  });

  it("getStatusSafe resolves the raw unavailable envelope instead of throwing", async () => {
    await expect(getStatusSafe()).resolves.toEqual({
      ok: false,
      kind: "unavailable",
      message: "daemon not running",
    });
  });
});

describe("service application error", () => {
  beforeEach(() => {
    invokeMock.mockResolvedValue({ status: "Err", message: "session already active" });
  });

  it.each(everyCommand)("%s surfaces an app-kind rejection", async (_name, _kind, run) => {
    await expect(run()).rejects.toMatchObject({
      kind: "app",
      message: "session already active",
    });
  });

  it("getStatusSafe resolves the raw app envelope instead of throwing", async () => {
    await expect(getStatusSafe()).resolves.toEqual({
      ok: false,
      kind: "app",
      message: "session already active",
    });
  });
});

describe("success payload", () => {
  it.each(everyCommand)("%s unwraps the tagged Ok data", async (_name, kind, run) => {
    invokeMock.mockResolvedValue({ status: "Ok", data: { kind, value: { payload: true } } });
    await expect(run()).resolves.toEqual({ payload: true });
  });

  it("getStatusSafe wraps the data in an ok envelope", async () => {
    invokeMock.mockResolvedValue({ status: "Ok", data: { kind: "status", value: { payload: true } } });
    await expect(getStatusSafe()).resolves.toEqual({
      ok: true,
      data: { payload: true },
    });
  });

  it("decodes empty list variants cleanly with their respective tags", async () => {
    invokeMock
      .mockResolvedValueOnce({ status: "Ok", data: { kind: "domains", value: [] } })
      .mockResolvedValueOnce({ status: "Ok", data: { kind: "domains", value: [] } })
      .mockResolvedValueOnce({ status: "Ok", data: { kind: "presets", value: [] } })
      .mockResolvedValueOnce({ status: "Ok", data: { kind: "sessions", value: [] } })
      .mockResolvedValueOnce({ status: "Ok", data: { kind: "app_targets", value: { targets: [] } } })
      .mockResolvedValueOnce({ status: "Ok", data: { kind: "schedules", value: { schedules: [] } } })
      .mockResolvedValueOnce({
        status: "Ok",
        data: { kind: "temporary_allows", value: { temporary_allows: [] } },
      });

    await expect(mod.listBlocklist()).resolves.toEqual([]);
    await expect(mod.listWhitelist()).resolves.toEqual([]);
    await expect(mod.listPresets()).resolves.toEqual([]);
    await expect(mod.listHistory()).resolves.toEqual([]);
    await expect(mod.listAppBlockTargets()).resolves.toEqual({ targets: [] });
    await expect(mod.listSchedules()).resolves.toEqual([]);
    await expect(mod.listTemporaryAllows()).resolves.toEqual({ temporary_allows: [] });
  });

  it("rejects a mismatched ResponseData tag instead of silently decoding the wrong list", async () => {
    invokeMock.mockResolvedValue({ status: "Ok", data: { kind: "domains", value: [] } });
    await expect(mod.listPresets()).rejects.toMatchObject({
      kind: "unavailable",
      message: "Unexpected response kind: expected presets, got domains",
    });

    invokeMock.mockResolvedValue({ status: "Ok", data: { kind: "presets", value: [] } });
    await expect(mod.listHistory()).rejects.toMatchObject({
      kind: "unavailable",
      message: "Unexpected response kind: expected sessions, got presets",
    });
  });

  it("rejects legacy untagged Ok payloads", async () => {
    invokeMock.mockResolvedValue({ status: "Ok", data: [] });
    await expect(mod.listPresets()).rejects.toMatchObject({ kind: "unavailable" });

    invokeMock.mockResolvedValue({ status: "Ok", data: null });
    await expect(mod.ping()).rejects.toMatchObject({ kind: "unavailable" });
  });
});

describe("malformed bridge response", () => {
  beforeEach(() => {
    invokeMock.mockResolvedValue({ nonsense: true });
  });

  it("maps an unrecognized response to the unavailable arm", async () => {
    await expect(mod.ping()).rejects.toMatchObject({ kind: "unavailable" });
    await expect(getStatusSafe()).resolves.toMatchObject({ ok: false, kind: "unavailable" });
  });
});

describe("site list mutation timestamps", () => {
  it("sends a positive client_ts on blocklist and whitelist mutations", async () => {
    invokeMock.mockImplementation(async (_command, args) => {
      const cmd = (args as { request: { cmd: string } }).request.cmd;
      if (cmd === "AddBlocklist" || cmd === "AddWhitelist") {
        return { status: "Ok", data: { kind: "id", value: 1 } };
      }
      return { status: "Ok", data: { kind: "unit", value: null } };
    });

    await mod.addBlocklist("*game");
    await mod.removeBlocklist(1);
    await mod.removeBlocklistDomain("*game");
    await mod.addWhitelist("*google.com");
    await mod.removeWhitelist(2);
    await mod.removeWhitelistDomain("*google.com");

    expect(invokeMock).toHaveBeenCalledTimes(6);
    const expected = [
      ["AddBlocklist", { domain: "*game" }],
      ["RemoveBlocklist", { id: 1 }],
      ["RemoveBlocklistDomain", { domain: "*game" }],
      ["AddWhitelist", { domain: "*google.com" }],
      ["RemoveWhitelist", { id: 2 }],
      ["RemoveWhitelistDomain", { domain: "*google.com" }],
    ] as const;

    expected.forEach(([cmd, fields], index) => {
      const call = invokeMock.mock.calls[index];
      expect(call[0]).toBe("ipc_request");
      const req = (call[1] as { request: { cmd: string; data: Record<string, unknown> } }).request;
      expect(req.cmd).toBe(cmd);
      expect(req.data).toMatchObject(fields);
      expect(typeof req.data.client_ts).toBe("number");
      expect(req.data.client_ts as number).toBeGreaterThan(0);
    });
  });
});
