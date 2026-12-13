/**
 * @vitest-environment happy-dom
 */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ChallengeGate,
  TYPING_CHALLENGE_TEXT,
  evaluateReflectionChallenge,
  isCountdownReady,
  isMathInputValid,
  isTypingChallengeValid,
} from "./ChallengeGate";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  cleanup();
});

describe("Desktop ChallengeGate", () => {
  it("triggers bypass proof on 5 clicks on Stop Session Challenge heading", async () => {
    const onSuccess = vi.fn();
    render(
      <ChallengeGate
        challengeType="countdown"
        mintedAt={Date.now()}
        countdownDurationSec={30}
        onSuccess={onSuccess}
        onCancel={vi.fn()}
      />
    );

    const heading = screen.getByRole("heading", { name: "Stop Session Challenge" });
    for (let i = 0; i < 4; i++) {
      fireEvent.click(heading);
    }
    expect(onSuccess).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(heading);
      await Promise.resolve();
    });
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledWith({ type: "bypass", clicks: 5 });
  });

  it("enforces countdown, typing, math, and reflection validators", () => {
    const now = 1_700_000_000_000;
    expect(isCountdownReady(1, 30, now - 35_000, now)).toBe(false);
    expect(isCountdownReady(0, 30, now - 10_000, now)).toBe(false);
    expect(isCountdownReady(0, 30, now - 30_000, now)).toBe(true);

    expect(isTypingChallengeValid("")).toBe(false);
    expect(isTypingChallengeValid(TYPING_CHALLENGE_TEXT)).toBe(true);

    expect(isMathInputValid("", "12 × 3", false)).toBe(false);
    expect(isMathInputValid("36", "12 × 3", true)).toBe(false);
    expect(isMathInputValid("36", "12 × 3", false)).toBe(true);

    expect(evaluateReflectionChallenge("too short").isValid).toBe(false);
    expect(
      evaluateReflectionChallenge(
        "I need to finish an urgent deployment checklist with my team right now and review the incoming test results carefully."
      ).isValid
    ).toBe(true);
  });

  it("guards double clicks on Cancel & Resume Focus while in flight", async () => {
    let resolveCancel!: () => void;
    const onCancel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCancel = resolve;
        })
    );
    render(
      <ChallengeGate
        challengeType="typing"
        onSuccess={vi.fn()}
        onCancel={onCancel}
      />
    );

    const cancelBtn = screen.getByRole("button", { name: /Cancel & Resume Focus/i });
    await act(async () => {
      fireEvent.click(cancelBtn);
      fireEvent.click(cancelBtn);
      expect(onCancel).toHaveBeenCalledTimes(1);
      resolveCancel();
      await Promise.resolve();
    });
  });

  it("renders PatternChallenge grid cells as real buttons with aria-label and aria-pressed", () => {
    render(
      <ChallengeGate
        challengeType="pattern"
        onSuccess={vi.fn()}
        onCancel={vi.fn()}
      />
    );

    for (let i = 1; i <= 9; i++) {
      const cell = screen.getByRole("button", { name: `Pattern cell ${i}` });
      expect(cell.tagName).toBe("BUTTON");
      expect(cell.getAttribute("type")).toBe("button");
      expect(cell.getAttribute("aria-pressed")).toBe("false");
    }
  });

  it("closes on Escape, traps focus inside ChallengeGate dialog, and restores trigger focus", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Stop Session";
    document.body.appendChild(trigger);
    trigger.focus();

    const onCancel = vi.fn();
    const { unmount } = render(
      <ChallengeGate
        challengeType="typing"
        onSuccess={vi.fn()}
        onCancel={onCancel}
      />
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");

    const textarea = screen.getByRole("textbox", { name: "Type the confirmation paragraph" });
    const cancelBtn = screen.getByRole("button", { name: /Cancel & Resume Focus/i });

    expect(document.activeElement).toBe(textarea);

    // End Session is disabled initially so Tab wraps between textarea and cancelBtn
    // Shift+Tab from first element wraps to last
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(cancelBtn);

    // Tab from last element wraps to first
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(textarea);

    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
      await Promise.resolve();
    });
    expect(onCancel).toHaveBeenCalledTimes(1);

    unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});
