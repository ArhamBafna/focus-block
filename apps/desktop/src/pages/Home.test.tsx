/**
 * @vitest-environment happy-dom
 *
 * Desktop Home status machine (issue #18): loading → unreachable (no Start
 * buttons) → ready with auto-recovery on the next poll, and mid-session
 * failure keeps last-known-good data instead of faking healthy idle.
 */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MotionGlobalConfig } from "framer-motion";
import Home from "./Home";
import { ServiceStatusProvider } from "../components/ServiceStatusProvider";
import type { ServiceStatus } from "../lib/ipc";
import { TYPING_CHALLENGE_TEXT } from "../components/ChallengeGate";

MotionGlobalConfig.skipAnimations = true;

vi.mock("../lib/ipc", () => ({
  ipc: {
    getStatusSafe: vi.fn(),
    startSession: vi.fn(),
    stopSession: vi.fn(),
    getSettings: vi.fn(),
    mintStopChallenge: vi.fn(),
    verifyStopChallenge: vi.fn(),
  },
}));

import { ipc } from "../lib/ipc";

const getStatusSafe = vi.mocked(ipc.getStatusSafe);
const stopSessionMock = vi.mocked(ipc.stopSession);
const getSettingsMock = vi.mocked(ipc.getSettings);
const mintStopChallengeMock = vi.mocked(ipc.mintStopChallenge);
const verifyStopChallengeMock = vi.mocked(ipc.verifyStopChallenge);

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Envelope =
  | { ok: true; data: Awaited<ReturnType<typeof buildStatus>> }
  | { ok: false; kind: "unavailable" | "app"; message: string };

interface Deferred {
  promise: Promise<Envelope>;
  resolve: (envelope: Envelope) => void;
}

function deferred(): Deferred {
  let resolve!: (envelope: Envelope) => void;
  const promise = new Promise<Envelope>((res) => (resolve = res));
  return { promise, resolve };
}

/** Queue of polls: each getStatusSafe call returns a deferred the test resolves manually. */
function queuePolls(): Deferred[] {
  const pending: Deferred[] = [];
  getStatusSafe.mockImplementation(() => {
    const entry = deferred();
    pending.push(entry);
    return entry.promise;
  });
  return pending;
}

function buildStatus(activeSession: null | {
  id: string;
  mode: "blocklist" | "lockdown";
  started_at: string;
  planned_duration_sec: number;
  blocklist_snapshot: string[];
}): ServiceStatus {
  if (!activeSession) {
    return { health: { running: true, version: "0.1.0-mock" }, active_session: null };
  }
  const elapsed = Math.floor((Date.now() - new Date(activeSession.started_at).getTime()) / 1000);
  return {
    health: { running: true, version: "0.1.0-mock" },
    active_session: {
      session: {
        ...activeSession,
        preset_id: null,
        ended_at: null,
        status: "active",
        whitelist_snapshot: [],
      },
      elapsed_sec: elapsed,
      remaining_sec: Math.max(0, activeSession.planned_duration_sec - elapsed),
    },
  };
}

const okIdle = (): Envelope => ({ ok: true, data: buildStatus(null) });

const okActive = (mode: "blocklist" | "lockdown" = "blocklist"): Envelope => ({
  ok: true,
  data: buildStatus({
    id: "session-1",
    mode,
    started_at: new Date().toISOString(),
    planned_duration_sec: 25 * 60,
    blocklist_snapshot: ["news.com"],
  }),
});

const unreachable = (): Envelope => ({
  ok: false,
  kind: "unavailable",
  message: "daemon not running",
});

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  getStatusSafe.mockReset();
  stopSessionMock.mockReset();
  getSettingsMock.mockReset();
  mintStopChallengeMock.mockReset();
  verifyStopChallengeMock.mockReset();
  getSettingsMock.mockResolvedValue({
    os_allowlist_enabled: true,
    stop_challenge_lockdown: true,
    stop_challenge_focus: false,
  });
  stopSessionMock.mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

function renderHome() {
  return render(
    <ServiceStatusProvider>
      <Home />
    </ServiceStatusProvider>,
  );
}

describe("Home phases", () => {
  it("starts in loading and lands on ready once the first poll succeeds", async () => {
    const polls = queuePolls();
    renderHome();

    expect(screen.getByText(/Loading/i)).toBeTruthy();

    polls[0].resolve(okIdle());
    await flush();

    expect(screen.getByText("Ready to Focus?")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Focus" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Lockdown" })).toBeTruthy();
    expect(screen.getByText("Focus blocks your Blocklist. Lockdown allows only your Allowlist.")).toBeTruthy();
    expect(screen.queryByText(/hover over button/i)).toBeNull();
  });

  it("updates visible mode description on keyboard focus/blur as well as hover", async () => {
    const polls = queuePolls();
    renderHome();

    polls[0].resolve(okIdle());
    await flush();

    const focusBtn = screen.getByRole("button", { name: "Focus" });
    const lockdownBtn = screen.getByRole("button", { name: "Lockdown" });

    fireEvent.focus(focusBtn);
    expect(screen.getByText("Block sites in your Blocklist for a set time.")).toBeTruthy();
    fireEvent.blur(focusBtn);
    expect(screen.getByText("Focus blocks your Blocklist. Lockdown allows only your Allowlist.")).toBeTruthy();

    fireEvent.focus(lockdownBtn);
    expect(screen.getByText("Block all sites except those in your Allowlist for a set time.")).toBeTruthy();
    fireEvent.blur(lockdownBtn);
    expect(screen.getByText("Focus blocks your Blocklist. Lockdown allows only your Allowlist.")).toBeTruthy();
  });

  it("renders unreachable without any Start buttons while the daemon is down", async () => {
    const polls = queuePolls();
    renderHome();

    polls[0].resolve(unreachable());
    await flush();

    expect(screen.getByText(/Service Unreachable/i)).toBeTruthy();
    expect(screen.getByText(/FocusBlock service is not running/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Retry/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Focus/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /lockdown/i })).toBeNull();
  });

  it("retries status poll when Retry button is clicked in unreachable state", async () => {
    const polls = queuePolls();
    renderHome();

    polls[0].resolve(unreachable());
    await flush();
    expect(screen.getByText(/Service Unreachable/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Retry/i }));
    expect(polls.length).toBe(2);
    polls[1].resolve(okIdle());
    await flush();

    expect(screen.getByText(/ready to focus/i)).toBeTruthy();
  });

  it("recovers to ready automatically on the next poll", async () => {
    const polls = queuePolls();
    renderHome();

    polls[0].resolve(unreachable());
    await flush();
    expect(screen.getByText(/Service Unreachable/i)).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(polls.length).toBeGreaterThanOrEqual(2);
    polls[1].resolve(okIdle());
    await flush();

    expect(screen.getByText(/ready to focus/i)).toBeTruthy();
    expect(screen.queryByText(/Service Unreachable/i)).toBeNull();
  });

  it("keeps the live session view during a mid-session outage instead of faking idle", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const polls = queuePolls();
      renderHome();

      polls[0].resolve(okActive());
      await flush();
      expect(screen.getByText(/Focus Mode Active/i)).toBeTruthy();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      polls[1].resolve(unreachable());
      await flush();

      // Last-known-good data still renders, with an honest degraded banner.
      expect(screen.getByText(/Focus Mode Active/i)).toBeTruthy();
      expect(screen.getByRole("button", { name: /Stop Session/i })).toBeTruthy();
      expect(screen.getByText(/Connection to the service was lost/i)).toBeTruthy();
      expect(screen.queryByText(/ready to focus/i)).toBeNull();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("treats an app-arm failure before any data as unreachable, not ready", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const polls = queuePolls();
      renderHome();

      polls[0].resolve({ ok: false, kind: "app", message: "store corrupted" });
      await flush();

      expect(screen.getByText(/Service Unreachable/i)).toBeTruthy();
      expect(screen.queryByRole("button", { name: /Focus/i })).toBeNull();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("Home stop challenge flow", () => {
  it("shows Stop Session Challenge for lockdown when lockdown toggle is on and stops only after verify", async () => {
    const polls = queuePolls();
    const callOrder: string[] = [];
    getSettingsMock.mockImplementation(async () => {
      callOrder.push("getSettings");
      return {
        os_allowlist_enabled: true,
        stop_challenge_lockdown: true,
        stop_challenge_focus: false,
      };
    });
    mintStopChallengeMock.mockImplementation(async () => {
      callOrder.push("mintStopChallenge");
      const now = Date.now();
      return {
        challenge_id: "chg-lockdown",
        session_id: "session-1",
        challenge_type: "countdown",
        minted_at: new Date(now).toISOString(),
        expires_at: new Date(now + 15 * 60 * 1000).toISOString(),
        countdown_duration_sec: 30,
      };
    });
    verifyStopChallengeMock.mockImplementation(async () => {
      callOrder.push("verifyStopChallenge");
      return {
        token: "pass-lockdown-1",
        session_id: "session-1",
        expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      };
    });
    stopSessionMock.mockImplementation(async () => {
      callOrder.push("stopSession");
      return null;
    });

    renderHome();
    polls[0].resolve(okActive("lockdown"));
    await flush();

    fireEvent.click(screen.getByRole("button", { name: /Stop Session/i }));
    await flush();

    expect(screen.getByText("Stop Session Challenge")).toBeTruthy();
    expect(stopSessionMock).not.toHaveBeenCalled();

    const endBtn = screen.getByRole("button", { name: "End Session" }) as HTMLButtonElement;
    expect(endBtn.disabled).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    await flush();

    expect((screen.getByRole("button", { name: "End Session" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "End Session" }));
    await flush();

    expect(verifyStopChallengeMock).toHaveBeenCalledWith({ type: "countdown" });
    expect(stopSessionMock).toHaveBeenCalledWith({
      token: "pass-lockdown-1",
      session_id: "session-1",
    });
    expect(callOrder).toEqual([
      "getSettings",
      "mintStopChallenge",
      "verifyStopChallenge",
      "stopSession",
    ]);
    expect(polls.length).toBeGreaterThanOrEqual(2);
    polls[1].resolve(okIdle());
    await flush();
    expect(screen.queryByText("Stop Session Challenge")).toBeNull();
  });

  it("stops a focus session immediately when focus challenge toggle is off", async () => {
    const polls = queuePolls();
    renderHome();
    polls[0].resolve(okActive("blocklist"));
    await flush();

    fireEvent.click(screen.getByRole("button", { name: /Stop Session/i }));
    await flush();

    expect(mintStopChallengeMock).not.toHaveBeenCalled();
    expect(verifyStopChallengeMock).not.toHaveBeenCalled();
    expect(stopSessionMock).toHaveBeenCalledTimes(1);
    expect(stopSessionMock).toHaveBeenCalledWith();
    expect(screen.queryByText("Stop Session Challenge")).toBeNull();
  });

  it("shows Stop Session Challenge for focus session when focus toggle is on and completes via typing proof", async () => {
    const polls = queuePolls();
    getSettingsMock.mockResolvedValue({
      os_allowlist_enabled: true,
      stop_challenge_lockdown: true,
      stop_challenge_focus: true,
    });
    mintStopChallengeMock.mockResolvedValue({
      challenge_id: "chg-focus",
      session_id: "session-1",
      challenge_type: "typing",
      minted_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    });
    verifyStopChallengeMock.mockResolvedValue({
      token: "pass-focus-1",
      session_id: "session-1",
      expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    });

    renderHome();
    polls[0].resolve(okActive("blocklist"));
    await flush();

    fireEvent.click(screen.getByRole("button", { name: /Stop Session/i }));
    await flush();

    expect(screen.getByText("Stop Session Challenge")).toBeTruthy();
    expect(stopSessionMock).not.toHaveBeenCalled();

    const textarea = screen.getByPlaceholderText("Type the exact text above...");
    fireEvent.change(textarea, { target: { value: TYPING_CHALLENGE_TEXT } });
    fireEvent.click(screen.getByRole("button", { name: "End Session" }));
    await flush();

    expect(verifyStopChallengeMock).toHaveBeenCalledWith({
      type: "typing",
      text: TYPING_CHALLENGE_TEXT,
    });
    expect(stopSessionMock).toHaveBeenCalledWith({
      token: "pass-focus-1",
      session_id: "session-1",
    });
  });

  it("closes modal without stopping when Cancel & Resume Focus is clicked", async () => {
    const polls = queuePolls();
    mintStopChallengeMock.mockResolvedValue({
      challenge_id: "chg-cancel",
      session_id: "session-1",
      challenge_type: "typing",
      minted_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    });

    renderHome();
    polls[0].resolve(okActive("lockdown"));
    await flush();

    fireEvent.click(screen.getByRole("button", { name: /Stop Session/i }));
    await flush();
    expect(screen.getByText("Stop Session Challenge")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Cancel & Resume Focus/i }));
    await flush();

    expect(screen.queryByText("Stop Session Challenge")).toBeNull();
    expect(verifyStopChallengeMock).not.toHaveBeenCalled();
    expect(stopSessionMock).not.toHaveBeenCalled();
  });

  it("closes the challenge gate when the stop call fails after a verified pass", async () => {
    const polls = queuePolls();
    mintStopChallengeMock.mockResolvedValue({
      challenge_id: "chg-stop-fail",
      session_id: "session-1",
      challenge_type: "typing",
      minted_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    });
    verifyStopChallengeMock.mockResolvedValue({
      token: "pass-stop-fail",
      session_id: "session-1",
      expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    });
    stopSessionMock.mockRejectedValue(new Error("Service refused the stop"));

    renderHome();
    polls[0].resolve(okActive("lockdown"));
    await flush();

    fireEvent.click(screen.getByRole("button", { name: /Stop Session/i }));
    await flush();

    const textarea = screen.getByPlaceholderText("Type the exact text above...");
    fireEvent.change(textarea, { target: { value: TYPING_CHALLENGE_TEXT } });
    fireEvent.click(screen.getByRole("button", { name: "End Session" }));
    await flush();

    expect(screen.queryByText("Stop Session Challenge")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("Service refused the stop");
  });

  it("surfaces service errors in the actionError banner", async () => {
    const polls = queuePolls();
    mintStopChallengeMock.mockRejectedValue(new Error("Service refused stop challenge"));

    renderHome();
    polls[0].resolve(okActive("lockdown"));
    await flush();

    fireEvent.click(screen.getByRole("button", { name: /Stop Session/i }));
    await flush();

    expect(screen.getByRole("alert").textContent).toContain("Service refused stop challenge");
    expect(stopSessionMock).not.toHaveBeenCalled();
  });
});
