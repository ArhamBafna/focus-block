/**
 * @vitest-environment happy-dom
 *
 * History page: shows loading before the first read settles, surfaces an
 * honest error with Retry on load failure instead of flashing an empty state,
 * and shows the empty state only after a successful empty response.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import History from "./History";

vi.mock("../lib/ipc", () => ({
  ipc: {
    listHistory: vi.fn(),
    clearHistory: vi.fn(),
  },
}));

import { ipc } from "../lib/ipc";

const listHistory = vi.mocked(ipc.listHistory);

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("History page load states", () => {
  it("shows loading before initial fetch resolves without flashing empty state", async () => {
    let resolveHistory!: (rows: Awaited<ReturnType<typeof listHistory>>) => void;
    listHistory.mockImplementation(
      () => new Promise((resolve) => { resolveHistory = resolve; }),
    );

    render(<History />);

    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.queryByText(/no sessions yet/i)).toBeNull();

    resolveHistory([]);
    expect(await screen.findByText(/no sessions yet/i)).toBeTruthy();
  });

  it("shows error state with Retry when listHistory fails and recovers on Retry", async () => {
    listHistory.mockRejectedValueOnce(new Error("History read failed"));

    render(<History />);

    expect(await screen.findByText("History read failed")).toBeTruthy();
    expect(screen.queryByText(/no sessions yet/i)).toBeNull();

    listHistory.mockResolvedValueOnce([
      {
        id: "h1",
        preset_id: null,
        mode: "blocklist",
        started_at: new Date().toISOString(),
        planned_duration_sec: 1500,
        ended_at: new Date().toISOString(),
        status: "completed",
        blocklist_snapshot: [],
        whitelist_snapshot: [],
      },
    ]);

    fireEvent.click(screen.getByRole("button", { name: /retry/i }));

    expect(await screen.findByText(/blocklist Session/i)).toBeTruthy();
    expect(listHistory).toHaveBeenCalledTimes(2);
  });

  it("handles Escape, focus trap, and focus restoration on the Clear history confirm dialog", async () => {
    listHistory.mockResolvedValueOnce([
      {
        id: "h1",
        preset_id: null,
        mode: "blocklist",
        started_at: new Date().toISOString(),
        planned_duration_sec: 1500,
        ended_at: new Date().toISOString(),
        status: "completed",
        blocklist_snapshot: [],
        whitelist_snapshot: [],
      },
    ]);

    render(<History />);
    await screen.findByText(/blocklist Session/i);

    const clearTrigger = screen.getByRole("button", { name: /^Clear$/i });
    clearTrigger.focus();
    fireEvent.click(clearTrigger);

    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");

    const cancelBtn = screen.getByRole("button", { name: /^Cancel$/i });
    const confirmBtn = screen.getByRole("button", { name: /^Clear history$/i });

    expect(document.activeElement).toBe(cancelBtn);

    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(confirmBtn);

    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(cancelBtn);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(clearTrigger);
  });
});
