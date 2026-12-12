/**
 * @vitest-environment happy-dom
 *
 * Desktop must not offer a way to undo an active focus session: the domain
 * delete control is disabled while a session owns the blocklist. When the
 * service is unreachable, Blocklists shows an honest unreachable state with
 * Retry and never fakes an active session.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MotionGlobalConfig } from "framer-motion";
import Blocklists from "./Blocklists";
import { ServiceStatusProvider } from "../components/ServiceStatusProvider";
import type { ServiceStatus } from "../lib/ipc";

MotionGlobalConfig.skipAnimations = true;

vi.mock("../lib/ipc", () => ({
  ipc: {
    listBlocklist: vi.fn(),
    removeBlocklist: vi.fn(),
    listAppBlockTargets: vi.fn(),
    getStatusSafe: vi.fn(),
  },
}));

import { ipc } from "../lib/ipc";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function status(active: boolean): ServiceStatus {
  return {
    health: { running: true, version: "test" },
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

function renderBlocklists() {
  return render(
    <ServiceStatusProvider>
      <Blocklists />
    </ServiceStatusProvider>,
  );
}

beforeEach(() => {
  vi.mocked(ipc.listBlocklist).mockResolvedValue([{ id: 7, domain: "news.com" }]);
  vi.mocked(ipc.listAppBlockTargets).mockResolvedValue({ targets: [] });
  vi.mocked(ipc.removeBlocklist).mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Blocklists session guard and unreachable state", () => {
  it("disables domain removal while a focus session is active", async () => {
    vi.mocked(ipc.getStatusSafe).mockResolvedValue({ ok: true, data: status(true) });

    renderBlocklists();
    const button = await screen.findByRole("button", { name: /remove news.com/i });

    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/cannot remove blocked sites while a focus session is active/i)).toBeTruthy();
  });

  it("allows domain removal again once the session ends", async () => {
    vi.mocked(ipc.getStatusSafe).mockResolvedValue({ ok: true, data: status(false) });

    renderBlocklists();
    const button = await screen.findByRole("button", { name: /remove news.com/i });

    expect((button as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows an honest service unreachable state with Retry instead of faking an active session", async () => {
    vi.mocked(ipc.getStatusSafe).mockResolvedValue({
      ok: false,
      kind: "unavailable",
      message: "daemon not running",
    });

    renderBlocklists();

    expect(await screen.findByText(/service unreachable/i)).toBeTruthy();
    expect(screen.queryByText(/cannot remove blocked sites while a focus session is active/i)).toBeNull();

    const removeBtn = await screen.findByRole("button", { name: /remove news.com/i });
    expect((removeBtn as HTMLButtonElement).disabled).toBe(false);

    vi.mocked(ipc.getStatusSafe).mockResolvedValue({ ok: true, data: status(false) });
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));

    expect(await screen.findByText("news.com")).toBeTruthy();
    expect(vi.mocked(ipc.getStatusSafe).mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("shows loading before initial load resolves and never flashes empty state", async () => {
    let resolveList!: (rows: { id: number; domain: string }[]) => void;
    vi.mocked(ipc.getStatusSafe).mockResolvedValue({ ok: true, data: status(false) });
    vi.mocked(ipc.listBlocklist).mockImplementation(
      () => new Promise((resolve) => { resolveList = resolve; }),
    );

    renderBlocklists();

    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.getByText("Loading app targets…")).toBeTruthy();
    expect(screen.queryByText(/no domains yet/i)).toBeNull();

    resolveList([]);
    expect(await screen.findByText(/no domains yet/i)).toBeTruthy();
  });

  it("shows an error state with Retry when initial listBlocklist fails and recovers on Retry", async () => {
    vi.mocked(ipc.getStatusSafe).mockResolvedValue({ ok: true, data: status(false) });
    vi.mocked(ipc.listBlocklist).mockRejectedValueOnce(new Error("Database offline"));

    renderBlocklists();

    expect(await screen.findByText("Database offline")).toBeTruthy();
    expect(screen.queryByText(/no domains yet/i)).toBeNull();

    vi.mocked(ipc.listBlocklist).mockResolvedValueOnce([{ id: 9, domain: "reddit.com" }]);
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));

    const removeBtn = await screen.findByRole("button", { name: /remove reddit\.com/i });
    expect(removeBtn.style.minWidth).toBe("32px");
    expect(removeBtn.style.minHeight).toBe("32px");
  });
});
