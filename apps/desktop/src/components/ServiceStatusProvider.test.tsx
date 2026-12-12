/**
 * @vitest-environment happy-dom
 *
 * Verifies that the desktop app runs exactly ONE status poller across
 * App -> Home -> Blocklists -> Allowlist navigation, and that
 * ServiceStatusProvider reports honest unreachable/degraded states.
 */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MotionGlobalConfig } from "framer-motion";
import App from "../App";
import { ipc, ServiceStatus } from "../lib/ipc";
import { ServiceStatusProvider, useServiceStatus } from "./ServiceStatusProvider";

MotionGlobalConfig.skipAnimations = true;

vi.mock("../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/ipc")>();
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      getStatus: vi.fn(),
      getStatusSafe: vi.fn(),
      listBlocklist: vi.fn(),
      listAppBlockTargets: vi.fn(),
      listWhitelist: vi.fn(),
      clearLastBlockedApp: vi.fn().mockResolvedValue(null),
    },
  };
});

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const getStatus = vi.mocked(ipc.getStatus);
const getStatusSafe = vi.mocked(ipc.getStatusSafe);
const listBlocklist = vi.mocked(ipc.listBlocklist);
const listAppBlockTargets = vi.mocked(ipc.listAppBlockTargets);
const listWhitelist = vi.mocked(ipc.listWhitelist);

function buildStatus(active: boolean): ServiceStatus {
  return {
    health: { running: true, version: "0.1.0-test" },
    active_session: active
      ? {
          session: {
            id: "session-1",
            preset_id: null,
            mode: "blocklist",
            started_at: new Date().toISOString(),
            planned_duration_sec: 1500,
            blocklist_snapshot: ["news.com"],
            whitelist_snapshot: [],
            status: "active",
            ended_at: null,
          },
          elapsed_sec: 0,
          remaining_sec: 1500,
        }
      : null,
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  getStatusSafe.mockResolvedValue({ ok: true, data: buildStatus(false) });
  listBlocklist.mockResolvedValue([]);
  listAppBlockTargets.mockResolvedValue({ targets: [] });
  listWhitelist.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("Single desktop status poller", () => {
  it("runs only one status poller across App, Home, Blocklists, and Allowlist", async () => {
    const setIntervalSpy = vi.spyOn(window, "setInterval");

    render(<App />);
    await flush();

    // Only one interval registered and one initial poll executed.
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(getStatusSafe).toHaveBeenCalledTimes(1);
    expect(getStatus).not.toHaveBeenCalled();

    // Navigate to Blocklists: no additional poller created.
    fireEvent.click(screen.getByTitle("Block"));
    await flush();
    expect(screen.getByRole("heading", { name: "Blocklist" })).toBeTruthy();
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(getStatusSafe).toHaveBeenCalledTimes(1);
    expect(getStatus).not.toHaveBeenCalled();

    // Navigate to Allowlist via nav label "Allowlist": still only one poller.
    fireEvent.click(screen.getByTitle("Allowlist"));
    await flush();
    expect(screen.getByRole("heading", { name: "Allowlist" })).toBeTruthy();
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(getStatusSafe).toHaveBeenCalledTimes(1);
    expect(getStatus).not.toHaveBeenCalled();

    // Advance by 3 seconds: exactly 3 additional polls (1 per second), not 3*3 or 3*4.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    await flush();
    expect(getStatusSafe).toHaveBeenCalledTimes(4);
    expect(getStatus).not.toHaveBeenCalled();

    // Navigate back to Focus (Home): still the same single poller.
    fireEvent.click(screen.getByTitle("Focus"));
    await flush();
    expect(screen.getByText(/ready to focus/i)).toBeTruthy();
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);

    setIntervalSpy.mockRestore();
  });

  it("clears stale idle status when a subsequent poll becomes unreachable and never treats it as active", async () => {
    function Probe() {
      const { status, loading, unreachable, error, retry } = useServiceStatus();
      return (
        <div>
          <span data-testid="loading">{String(loading)}</span>
          <span data-testid="unreachable">{String(unreachable)}</span>
          <span data-testid="active">{String(Boolean(status?.active_session))}</span>
          <span data-testid="error">{error ?? ""}</span>
          <button type="button" onClick={() => void retry()}>
            Retry
          </button>
        </div>
      );
    }

    render(
      <ServiceStatusProvider>
        <Probe />
      </ServiceStatusProvider>,
    );
    await flush();

    expect(screen.getByTestId("loading").textContent).toBe("false");
    expect(screen.getByTestId("unreachable").textContent).toBe("false");
    expect(screen.getByTestId("active").textContent).toBe("false");

    getStatusSafe.mockResolvedValueOnce({
      ok: false,
      kind: "unavailable",
      message: "daemon down",
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await flush();

    expect(screen.getByTestId("unreachable").textContent).toBe("true");
    expect(screen.getByTestId("active").textContent).toBe("false");
    expect(screen.getByTestId("error").textContent).toBe("daemon down");

    // Manual retry recovers immediately.
    getStatusSafe.mockResolvedValueOnce({ ok: true, data: buildStatus(true) });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await flush();

    expect(screen.getByTestId("unreachable").textContent).toBe("false");
    expect(screen.getByTestId("active").textContent).toBe("true");
    expect(screen.getByTestId("error").textContent).toBe("");
  });
});
