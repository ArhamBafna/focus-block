/**
 * @vitest-environment happy-dom
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MotionGlobalConfig } from "framer-motion";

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

import { AppBlockedModal } from "./AppBlockedModal";
import type { BlockedAppEvent } from "../lib/ipc";

MotionGlobalConfig.skipAnimations = true;
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FORBIDDEN_DARK_OR_NEON_RE =
  /#000000|#ffffff|#1a1a1a|#333333|#2a2a2a|#8a8a80|#a0a095|#f0d7ff|#e3bbff|rgba\(240,\s*215,\s*255|\bbg-black\b|\bbg-white\b|\btext-white\b|linear-gradient/i;

describe("AppBlockedModal", () => {
  afterEach(() => {
    cleanup();
  });

  const mockEvent: BlockedAppEvent = {
    app_name: "Zoom",
    executable_path: "C:\\Users\\User\\AppData\\Roaming\\Zoom\\bin\\Zoom.exe",
    timestamp: new Date().toISOString(),
    count: 1,
  };

  it("does not render when isOpen is false", () => {
    render(
      <AppBlockedModal
        event={mockEvent}
        isOpen={false}
        onDismiss={vi.fn()}
        onBackToFocus={vi.fn()}
      />
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("renders centered modal with app name and message when open", () => {
    render(
      <AppBlockedModal
        event={mockEvent}
        isOpen={true}
        onDismiss={vi.fn()}
        onBackToFocus={vi.fn()}
      />
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog).toBeTruthy();
    expect(screen.getByText("Zoom Blocked")).toBeTruthy();
    expect(
      screen.getByText(
        (_, el) =>
          el?.tagName.toLowerCase() === "p" &&
          (el?.textContent?.includes("FocusBlock closed Zoom to protect your focus session") ?? false)
      )
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: /Back to Focus/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Close alert/i })).toBeTruthy();
  });

  it("displays debounced launch count badge when count > 1", () => {
    const multiEvent: BlockedAppEvent = {
      ...mockEvent,
      count: 4,
    };

    render(
      <AppBlockedModal
        event={multiEvent}
        isOpen={true}
        onDismiss={vi.fn()}
        onBackToFocus={vi.fn()}
      />
    );

    expect(screen.getByText("Blocked 4 launch attempts")).toBeTruthy();
  });

  it("calls onBackToFocus when Back to Focus button is clicked", () => {
    const handleBackToFocus = vi.fn();
    render(
      <AppBlockedModal
        event={mockEvent}
        isOpen={true}
        onDismiss={vi.fn()}
        onBackToFocus={handleBackToFocus}
      />
    );

    const button = screen.getByRole("button", { name: /Back to Focus/i });
    fireEvent.click(button);
    expect(handleBackToFocus).toHaveBeenCalledTimes(1);
  });

  it("calls onDismiss when close button is clicked", () => {
    const handleDismiss = vi.fn();
    render(
      <AppBlockedModal
        event={mockEvent}
        isOpen={true}
        onDismiss={handleDismiss}
        onBackToFocus={vi.fn()}
      />
    );

    const closeButton = screen.getByRole("button", { name: /Close alert/i });
    fireEvent.click(closeButton);
    expect(handleDismiss).toHaveBeenCalledTimes(1);
  });

  it("calls onDismiss when Escape key is pressed", () => {
    const handleDismiss = vi.fn();
    render(
      <AppBlockedModal
        event={mockEvent}
        isOpen={true}
        onDismiss={handleDismiss}
        onBackToFocus={vi.fn()}
      />
    );

    fireEvent.keyDown(document, { key: "Escape" });
    expect(handleDismiss).toHaveBeenCalledTimes(1);
  });

  it("traps Tab/Shift+Tab focus inside dialog and restores focus on close", () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Trigger";
    document.body.appendChild(trigger);
    trigger.focus();

    const { rerender } = render(
      <AppBlockedModal
        event={mockEvent}
        isOpen={true}
        onDismiss={vi.fn()}
        onBackToFocus={vi.fn()}
      />
    );

    const closeBtn = screen.getByRole("button", { name: /Close alert/i });
    const backBtn = screen.getByRole("button", { name: /Back to Focus/i });

    expect(document.activeElement).toBe(backBtn);

    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(closeBtn);

    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(backBtn);

    rerender(
      <AppBlockedModal
        event={mockEvent}
        isOpen={false}
        onDismiss={vi.fn()}
        onBackToFocus={vi.fn()}
      />
    );

    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it("uses warm design tokens and avoids dark hardcodes, purple gradients, and neon glow", () => {
    const multiEvent: BlockedAppEvent = {
      ...mockEvent,
      count: 3,
    };

    render(
      <AppBlockedModal
        event={multiEvent}
        isOpen={true}
        onDismiss={vi.fn()}
        onBackToFocus={vi.fn()}
      />
    );

    const dialog = screen.getByRole("dialog");
    const panel = dialog.querySelector("[data-motion-transition]") as HTMLElement;
    expect(panel).toBeTruthy();
    expect(panel.style.backgroundColor).toBe("var(--color-lumen)");
    expect(panel.style.borderColor).toBe("var(--color-border)");
    expect(panel.style.boxShadow).not.toContain("240, 215, 255");

    const title = screen.getByText("Zoom Blocked");
    expect(title.style.color).toBe("var(--color-vast)");

    const body = screen.getByText((_, el) =>
      el?.tagName.toLowerCase() === "p" &&
      (el.textContent?.includes("FocusBlock closed Zoom") ?? false)
    );
    expect(body.style.color).toBe("var(--color-neutral-500)");

    const badge = screen.getByText("Blocked 3 launch attempts");
    expect(badge.style.backgroundColor).toBe("var(--color-dawn)");
    expect(badge.style.color).toBe("var(--color-vast)");

    const backBtn = screen.getByRole("button", { name: /Back to Focus/i });
    expect(backBtn.className).toContain("var(--color-fathom)");
    expect(backBtn.className).toContain("var(--color-lumen)");

    expect(dialog.innerHTML).not.toMatch(FORBIDDEN_DARK_OR_NEON_RE);
  });

  it("uses a crisp ease-out transition (~180ms) with no spring or bounce", () => {
    render(
      <AppBlockedModal
        event={mockEvent}
        isOpen={true}
        onDismiss={vi.fn()}
        onBackToFocus={vi.fn()}
      />
    );

    const panel = screen.getByRole("dialog").querySelector("[data-motion-transition]");
    const transition = JSON.parse(panel?.getAttribute("data-motion-transition") ?? "{}");
    expect(transition.type).not.toBe("spring");
    expect(transition.bounce).toBeUndefined();
    expect(transition.duration).toBe(0.18);
    expect(transition.ease).toBeTruthy();
  });
});
