/**
 * @vitest-environment happy-dom
 *
 * Desktop must not offer a way to undo an active focus session: the domain
 * delete control is disabled while a session owns the blocklist.
 */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MotionGlobalConfig } from "framer-motion";
import Blocklists from "./Blocklists";
import type { ServiceStatus } from "../lib/ipc";

MotionGlobalConfig.skipAnimations = true;

vi.mock("../lib/ipc", () => ({
  ipc: {
    listBlocklist: vi.fn(),
    removeBlocklist: vi.fn(),
    listAppBlockTargets: vi.fn(),
    getStatus: vi.fn(),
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

beforeEach(() => {
  vi.mocked(ipc.listBlocklist).mockResolvedValue([{ id: 7, domain: "news.com" }]);
  vi.mocked(ipc.listAppBlockTargets).mockResolvedValue({ targets: [] });
  vi.mocked(ipc.removeBlocklist).mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Blocklists session guard", () => {
  it("disables domain removal while a focus session is active", async () => {
    vi.mocked(ipc.getStatus).mockResolvedValue(status(true));

    render(<Blocklists />);
    const button = await screen.findByRole("button", { name: /remove news.com/i });

    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/cannot remove blocked sites while a focus session is active/i)).toBeTruthy();
  });

  it("allows domain removal again once the session ends", async () => {
    vi.mocked(ipc.getStatus).mockResolvedValue(status(false));

    render(<Blocklists />);
    const button = await screen.findByRole("button", { name: /remove news.com/i });

    expect((button as HTMLButtonElement).disabled).toBe(false);
  });
});
