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
});
