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
});
