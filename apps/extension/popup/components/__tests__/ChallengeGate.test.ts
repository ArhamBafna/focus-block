import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  ChallengeGate,
  TYPING_CHALLENGE_TEXT,
  evaluateReflectionChallenge,
  isCountdownReady,
  isMathInputValid,
  isTypingChallengeValid,
} from "../ChallengeGate";
import type { AppSettings } from "../../lib/ipc";

const defaultSettings: AppSettings = {
  auto_start: false,
  block_windows_services: false,
  challenge_countdown_duration: 30,
  challenge_countdown_breathing: false,
  stop_challenge: "typing",
  stop_challenge_focus: false,
  stop_challenge_lockdown: true,
};

function renderGate(
  challengeType: string,
  extra: Partial<React.ComponentProps<typeof ChallengeGate>> = {}
): string {
  return renderToStaticMarkup(
    React.createElement(ChallengeGate, {
      challengeType,
      settings: defaultSettings,
      onSuccess: vi.fn(),
      onCancel: vi.fn(),
      ...extra,
    })
  );
}

describe("ChallengeGate submit buttons", () => {
  it("renders a real disabled End Session button for an incomplete typing challenge", () => {
    const html = renderGate("typing");
    expect(html).toMatch(/<button[^>]*\bdisabled(?:=""|(?=\s|>))[^>]*>End Session<\/button>/);
  });

  it("renders a real disabled End Session button while countdown is still running", () => {
    const html = renderGate("countdown", {
      mintedAt: Date.now(),
      countdownDurationSec: 30,
    });
    expect(html).toMatch(/<button[^>]*\bdisabled(?:=""|(?=\s|>))[^>]*>End Session<\/button>/);
  });

  it("enables the countdown End Session button once the timer reaches zero", () => {
    const html = renderGate("countdown", {
      mintedAt: Date.now() - 35_000,
      countdownDurationSec: 30,
    });
    const endButtonMatch = html.match(/<button[^>]*>End Session<\/button>/);
    expect(endButtonMatch).not.toBeNull();
    expect(endButtonMatch![0]).not.toMatch(/\bdisabled\b/);
  });

  it("renders a real disabled Submit button for an empty math challenge", () => {
    const html = renderGate("math");
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*\bdisabled(?:=""|(?=\s|>))[^>]*>Submit<\/button>/);
  });

  it("renders a real disabled End Session button for an incomplete reflection challenge", () => {
    const html = renderGate("reflection");
    expect(html).toMatch(/<button[^>]*\bdisabled(?:=""|(?=\s|>))[^>]*>End Session<\/button>/);
  });

  it("renders PatternChallenge grid cells as real buttons with aria-label and aria-pressed", () => {
    const html = renderGate("pattern");
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    for (let i = 1; i <= 9; i++) {
      expect(html).toMatch(
        new RegExp(`<button[^>]*type="button"[^>]*aria-label="Pattern cell ${i}"[^>]*aria-pressed="false"`)
      );
    }
  });
});

describe("ChallengeGate validity re-checks", () => {
  it("rejects partial, extra-whitespace, or empty typing input", () => {
    expect(isTypingChallengeValid("")).toBe(false);
    expect(isTypingChallengeValid(TYPING_CHALLENGE_TEXT.slice(0, 40))).toBe(false);
    expect(isTypingChallengeValid(`${TYPING_CHALLENGE_TEXT} `)).toBe(false);
    expect(isTypingChallengeValid(TYPING_CHALLENGE_TEXT)).toBe(true);
  });

  it("rejects countdown completion before timer and minted deadline expire", () => {
    const now = 1_700_000_000_000;
    expect(isCountdownReady(1, 30, now - 35_000, now)).toBe(false);
    expect(isCountdownReady(0, 30, now - 10_000, now)).toBe(false);
    expect(isCountdownReady(0, 30, now - 30_000, now)).toBe(true);
    expect(isCountdownReady(0, 30, undefined, now)).toBe(true);
  });

  it("rejects empty, non-numeric, or error-cooldown math submissions", () => {
    expect(isMathInputValid("", "12 × 3", false)).toBe(false);
    expect(isMathInputValid("-", "12 × 3", false)).toBe(false);
    expect(isMathInputValid("36", "", false)).toBe(false);
    expect(isMathInputValid("36", "12 × 3", true)).toBe(false);
    expect(isMathInputValid("-4", "12 − 16", false)).toBe(true);
    expect(isMathInputValid("36", "12 × 3", false)).toBe(true);
  });

  it("requires all reflection constraints to hold before allowing submit", () => {
    expect(evaluateReflectionChallenge("too short").isValid).toBe(false);
    expect(
      evaluateReflectionChallenge("word ".repeat(20)).isValid
    ).toBe(false);
    expect(
      evaluateReflectionChallenge(
        "I need to check something very important right now because my team is waiting on a production release update aaaand more words here."
      ).isValid
    ).toBe(false);

    const validReflection =
      "I need to finish an urgent deployment checklist with my team right now and review the incoming test results carefully.";
    expect(evaluateReflectionChallenge(validReflection).isValid).toBe(true);
  });
});
