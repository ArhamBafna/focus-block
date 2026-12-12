/**
 * @vitest-environment happy-dom
 *
 * Allowlist page: uses "Allowlist" heading, enforces session lock only when an
 * active session is confirmed, and surfaces an honest unreachable state with
 * Retry instead of faking an active session when the service cannot be reached.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MotionGlobalConfig } from "framer-motion";
import Allowlist from "./Allowlist";
import { ServiceStatusProvider } from "../components/ServiceStatusProvider";
import type { ServiceStatus } from "../lib/ipc";

MotionGlobalConfig.skipAnimations = true;

vi.mock("../lib/ipc", () => ({
  ipc: {
    listWhitelist: vi.fn(),
    addWhitelist: vi.fn(),
    removeWhitelist: vi.fn(),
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
            mode: "lockdown",
            started_at: new Date().toISOString(),
            planned_duration_sec: 1500,
            blocklist_snapshot: [],
            whitelist_snapshot: ["docs.rs"],
            status: "active",
            ended_at: null,
          },
          elapsed_sec: 0,
          remaining_sec: 1500,
        }
      : null,
  };
}

function renderAllowlist() {
  return render(
    <ServiceStatusProvider>
      <Allowlist />
    </ServiceStatusProvider>,
  );
}

beforeEach(() => {
  vi.mocked(ipc.listWhitelist).mockResolvedValue([{ id: 3, domain: "docs.rs" }]);
  vi.mocked(ipc.addWhitelist).mockResolvedValue(4);
  vi.mocked(ipc.removeWhitelist).mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Allowlist page", () => {
  it("renders with the Allowlist heading", async () => {
    vi.mocked(ipc.getStatusSafe).mockResolvedValue({ ok: true, data: status(false) });

    renderAllowlist();

    expect(await screen.findByRole("heading", { name: "Allowlist" })).toBeTruthy();
    expect(await screen.findByText("docs.rs")).toBeTruthy();
  });

  it("disables removal while a focus session is active", async () => {
    vi.mocked(ipc.getStatusSafe).mockResolvedValue({ ok: true, data: status(true) });

    renderAllowlist();
    const button = await screen.findByRole("button", { name: /remove docs.rs/i });

    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/cannot change allowed sites while a focus session is active/i)).toBeTruthy();
  });

  it("surfaces an honest service unreachable state with Retry and never claims an active session", async () => {
    vi.mocked(ipc.getStatusSafe).mockResolvedValue({
      ok: false,
      kind: "unavailable",
      message: "daemon not running",
    });

    renderAllowlist();

    expect(await screen.findByText(/service unreachable/i)).toBeTruthy();
    expect(screen.queryByText(/cannot change allowed sites while a focus session is active/i)).toBeNull();

    const removeBtn = await screen.findByRole("button", { name: /remove docs.rs/i });
    expect((removeBtn as HTMLButtonElement).disabled).toBe(false);

    vi.mocked(ipc.getStatusSafe).mockResolvedValue({ ok: true, data: status(false) });
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));

    expect(await screen.findByText("docs.rs")).toBeTruthy();
    expect(vi.mocked(ipc.getStatusSafe).mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
