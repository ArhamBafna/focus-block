/**
 * @vitest-environment happy-dom
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MotionGlobalConfig } from "framer-motion";
import type { AppBlockTarget } from "../lib/ipc";

// Icons are extracted through Tauri; every call here stands in for a process.
const getAppIcon = vi.fn<(target: AppBlockTarget) => Promise<string | null>>();
const listInstalledApps = vi.fn();

vi.mock("../lib/app-picker", () => ({
  listInstalledApps: () => listInstalledApps(),
  getAppIcon: (target: AppBlockTarget) => getAppIcon(target),
}));

vi.mock("framer-motion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("framer-motion")>();
  const MotionDiv = actual.motion.div;
  const WrappedMotionDiv = ({ transition, ...props }: React.ComponentProps<typeof MotionDiv>) => (
    <MotionDiv
      {...props}
      transition={transition}
      data-motion-transition={transition ? JSON.stringify(transition) : undefined}
    />
  );
  return {
    ...actual,
    motion: new Proxy(actual.motion, {
      get(target, prop, receiver) {
        if (prop === "div") {
          return WrappedMotionDiv;
        }
        return Reflect.get(target, prop, receiver);
      },
    }),
  };
});

import { AppPickerModal } from "./AppPickerModal";

MotionGlobalConfig.skipAnimations = true;
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FORBIDDEN_DARK_OR_NEON_RE =
  /#000000|#ffffff|#1a1a1a|#333333|#2a2a2a|#8a8a80|#a0a095|#f0d7ff|#e3bbff|rgba\(240,\s*215,\s*255|\bbg-black\b|\bbg-white\b|\btext-white\b|linear-gradient/i;

/** A promise a test can settle by hand, so it can interleave a keystroke. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const app = (name: string, path: string) => ({
  displayName: name,
  target: { kind: "executable", path } as AppBlockTarget,
  category: "Apps",
});

describe("AppPickerModal icon loading", () => {
  afterEach(() => {
    cleanup();
    getAppIcon.mockReset();
    listInstalledApps.mockReset();
  });

  it("keeps an icon that arrives after a keystroke aborted the batch", async () => {
    const pending = deferred<string | null>();
    listInstalledApps.mockResolvedValue([app("Alpha", "C:\\Apps\\alpha.exe")]);
    getAppIcon.mockReturnValue(pending.promise);

    render(
      <AppPickerModal isOpen onClose={vi.fn()} onToggleApp={vi.fn()} blockedApps={[]} />
    );

    await screen.findByText("Alpha");
    await waitFor(() => expect(getAppIcon).toHaveBeenCalledTimes(1));

    // Typing changes the search term, which tears down the running effect while
    // the extraction for Alpha is still in flight.
    const search = screen.getByPlaceholderText("Search apps...");
    await act(async () => {
      fireEvent.change(search, { target: { value: "Al" } });
    });

    // The extraction finishes after the teardown. Its answer must still reach the
    // list the user is looking at, with no further typing.
    await act(async () => {
      pending.resolve("data:image/png;base64,AAAA");
    });

    await waitFor(() => {
      expect(document.querySelector('img[src="data:image/png;base64,AAAA"]')).not.toBeNull();
    });
    // And it was never re-extracted: the aborted run's answer was reused.
    expect(getAppIcon).toHaveBeenCalledTimes(1);
  });

  it("does not re-extract an app whose icon extraction returned nothing", async () => {
    listInstalledApps.mockResolvedValue([app("Beta", "C:\\Apps\\beta.exe")]);
    getAppIcon.mockResolvedValue(null);

    render(
      <AppPickerModal isOpen onClose={vi.fn()} onToggleApp={vi.fn()} blockedApps={[]} />
    );

    await screen.findByText("Beta");
    await waitFor(() => expect(getAppIcon).toHaveBeenCalledTimes(1));

    const search = screen.getByPlaceholderText("Search apps...");
    await act(async () => {
      fireEvent.change(search, { target: { value: "Be" } });
    });
    await act(async () => {
      fireEvent.change(search, { target: { value: "" } });
    });

    // The letter placeholder stays, and no second process is spawned for it.
    expect(getAppIcon).toHaveBeenCalledTimes(1);
    expect(document.querySelector('img[src="data:image/png;base64,AAAA"]')).toBeNull();
  });

  it("safely handles unmounting the modal while an icon extraction is in flight", async () => {
    const pending = deferred<string | null>();
    listInstalledApps.mockResolvedValue([app("Gamma", "C:\\Apps\\gamma.exe")]);
    getAppIcon.mockReturnValue(pending.promise);

    const { unmount } = render(
      <AppPickerModal isOpen onClose={vi.fn()} onToggleApp={vi.fn()} blockedApps={[]} />
    );

    await screen.findByText("Gamma");
    await waitFor(() => expect(getAppIcon).toHaveBeenCalledTimes(1));

    // Unmount modal while extraction promise is in-flight
    unmount();

    // Resolving after unmount must not throw or update unmounted state
    await act(async () => {
      pending.resolve("data:image/png;base64,GGGG");
    });

    expect(getAppIcon).toHaveBeenCalledTimes(1);
  });
});

describe("AppPickerModal warm styling and behavior", () => {
  afterEach(() => {
    cleanup();
    getAppIcon.mockReset();
    listInstalledApps.mockReset();
  });

  it("renders warm tokens, active/inactive app states, and no dark or purple glow hardcodes", async () => {
    const blockedApp = app("Discord", "C:\\Apps\\discord.exe");
    const unblockedApp = app("Slack", "C:\\Apps\\slack.exe");
    listInstalledApps.mockResolvedValue([blockedApp, unblockedApp]);
    getAppIcon.mockResolvedValue(null);

    const handleToggle = vi.fn();
    const handleClose = vi.fn();

    const { container } = render(
      <AppPickerModal
        isOpen
        onClose={handleClose}
        onToggleApp={handleToggle}
        blockedApps={[blockedApp]}
      />
    );

    await screen.findByText("Discord");
    await screen.findByText("Slack");

    const panel = container.querySelector("[data-motion-transition]") as HTMLElement;
    expect(panel).toBeTruthy();
    expect(panel.style.backgroundColor).toBe("var(--color-lumen)");
    expect(panel.style.borderColor).toBe("var(--color-border)");

    const transition = JSON.parse(panel.getAttribute("data-motion-transition") ?? "{}");
    expect(transition.type).not.toBe("spring");
    expect(transition.bounce).toBeUndefined();
    expect(transition.duration).toBe(0.18);
    expect(transition.ease).toBeTruthy();

    const heading = screen.getByText("Block Applications");
    expect(heading.style.color).toBe("var(--color-vast)");

    const subtitle = screen.getByText("Select apps to block during your focus sessions.");
    expect(subtitle.style.color).toBe("var(--color-neutral-500)");

    const search = screen.getByPlaceholderText("Search apps...");
    expect(search.className).toContain("var(--color-surface)");
    expect(search.className).toContain("var(--color-vast)");
    expect(search.className).toContain("var(--color-fathom)");

    const discordRow = screen.getByRole("button", { name: "Discord" });
    const slackRow = screen.getByRole("button", { name: "Slack" });
    expect(discordRow.getAttribute("aria-pressed")).toBe("true");
    expect(slackRow.getAttribute("aria-pressed")).toBe("false");
    expect(discordRow.className).toContain("var(--color-accent-50)");
    expect(discordRow.className).toContain("var(--color-fathom)");
    expect(slackRow.className).toContain("var(--color-surface)");
    expect(slackRow.className).toContain("var(--color-border)");

    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(screen.getByRole("textbox", { name: "Search apps" })).toBeTruthy();

    fireEvent.click(slackRow);
    expect(handleToggle).toHaveBeenCalledWith(unblockedApp);

    const closeBtn = screen.getByRole("button", { name: "Close application picker" });
    fireEvent.click(closeBtn);
    expect(handleClose).toHaveBeenCalledTimes(1);

    expect(container.innerHTML).not.toMatch(FORBIDDEN_DARK_OR_NEON_RE);
  });

  it("closes on Escape, traps Tab/Shift+Tab focus, and restores trigger focus on close", async () => {
    listInstalledApps.mockResolvedValue([app("Alpha", "C:\\Apps\\alpha.exe")]);
    getAppIcon.mockResolvedValue(null);

    const trigger = document.createElement("button");
    trigger.textContent = "Add Apps";
    document.body.appendChild(trigger);
    trigger.focus();

    const handleClose = vi.fn();
    const { rerender } = render(
      <AppPickerModal isOpen onClose={handleClose} onToggleApp={vi.fn()} blockedApps={[]} />
    );

    const closeBtn = screen.getByRole("button", { name: "Close application picker" });
    const searchInput = screen.getByRole("textbox", { name: "Search apps" });
    const alphaBtn = await screen.findByRole("button", { name: "Alpha" });

    expect(document.activeElement).toBe(searchInput);

    // Shift+Tab from first element wraps to last focusable element
    closeBtn.focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(alphaBtn);

    // Tab from last element wraps to first focusable element
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(closeBtn);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(handleClose).toHaveBeenCalledTimes(1);

    rerender(
      <AppPickerModal isOpen={false} onClose={handleClose} onToggleApp={vi.fn()} blockedApps={[]} />
    );
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it("renders error state with semantic error tokens", async () => {
    listInstalledApps.mockRejectedValue(new Error("Service unavailable"));

    const { container } = render(
      <AppPickerModal isOpen onClose={vi.fn()} onToggleApp={vi.fn()} blockedApps={[]} />
    );

    const errEl = await screen.findByText(/Failed to load applications: Service unavailable/);
    expect(errEl.style.color).toBe("var(--color-error-text)");
    expect(errEl.style.backgroundColor).toBe("var(--color-error-bg)");
    expect(errEl.style.borderColor).toBe("var(--color-error-border)");
    expect(container.innerHTML).not.toMatch(FORBIDDEN_DARK_OR_NEON_RE);
  });
});
