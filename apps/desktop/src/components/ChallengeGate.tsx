import React, { useState, useEffect, useRef } from "react";
import type { ChallengeProof, MathChallengeAnswer } from "../lib/ipc";
import { useSingleFlight } from "../lib/singleFlight";
import { setupModalDialog } from "@shared";

export const TYPING_CHALLENGE_TEXT =
  "I'm stopping this focus session early because I'm letting a quick urge get the better of me. I know I set up this block when I was thinking clearly, to help me get things done. By turning it off now, I'm choosing to waste my time on cheap distractions instead of doing the actual work I promised myself I would do. I know I'll regret this choice as soon as I close this screen, but I'm still doing it. I, now, therefore, succumb to my urge and let go of the countless opportunities that will occur if I resume this session.";

function normalizeMintedAt(mintedAt?: number | string): number | undefined {
  if (typeof mintedAt === "number") return Number.isFinite(mintedAt) ? mintedAt : undefined;
  if (typeof mintedAt === "string") {
    const parsed = Date.parse(mintedAt);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function computeCountdownRemaining(
  durationSec: number,
  mintedAt?: number,
  now = Date.now()
): number {
  return typeof mintedAt === "number"
    ? Math.max(0, Math.ceil((mintedAt + durationSec * 1000 - now) / 1000))
    : durationSec;
}

export function isCountdownReady(
  timeLeft: number,
  durationSec: number,
  mintedAt?: number,
  now = Date.now()
): boolean {
  if (timeLeft > 0) return false;
  return typeof mintedAt !== "number" || computeCountdownRemaining(durationSec, mintedAt, now) <= 0;
}

export function isTypingChallengeValid(input: string): boolean {
  return input === TYPING_CHALLENGE_TEXT;
}

export function isMathInputValid(
  input: string,
  questionText: string,
  showError: boolean
): boolean {
  return questionText !== "" && !showError && /^-?\d+$/.test(input);
}

export function evaluateReflectionChallenge(input: string) {
  const lengthOk = input.length >= 80 && input.length <= 400;
  const noRepeats = !/(.)\1{3,}/.test(input);
  const words = input.toLowerCase().split(/\s+/).filter((w) => w.length > 0);
  const wordsOk = words.length >= 15;
  const varietyOk = words.length > 0 ? new Set(words).size / words.length >= 0.5 : false;
  return {
    lengthOk,
    noRepeats,
    words,
    wordsOk,
    varietyOk,
    isValid: lengthOk && noRepeats && wordsOk && varietyOk,
  };
}

interface Props {
  challengeType: string;
  onSuccess: (proof: ChallengeProof) => Promise<void> | void;
  onCancel: () => Promise<void> | void;
  mintedAt?: number | string;
  countdownDurationSec?: number | null;
  error?: string | null;
}

export function ChallengeGate({
  challengeType,
  onSuccess,
  onCancel,
  mintedAt,
  countdownDurationSec,
  error,
}: Props) {
  const [bypassCount, setBypassCount] = useState(0);
  const { inFlight: submitting, run: runSingleFlight } = useSingleFlight();
  const mintedAtMs = normalizeMintedAt(mintedAt);
  const dialogRef = useRef<HTMLDivElement>(null);
  const submittingRef = useRef(submitting);
  submittingRef.current = submitting;

  const submitChallenge = (proof: ChallengeProof) => {
    void runSingleFlight(async () => {
      await onSuccess(proof);
    });
  };

  const handleTitleClick = () => {
    if (submitting) return;
    const newCount = bypassCount + 1;
    setBypassCount(newCount);
    if (newCount >= 5) {
      submitChallenge({ type: "bypass", clicks: newCount });
    }
  };

  const handleCancel = () => {
    void runSingleFlight(async () => {
      await onCancel();
    });
  };

  const handleCancelRef = useRef(handleCancel);
  handleCancelRef.current = handleCancel;

  useEffect(() => {
    return setupModalDialog({
      container: dialogRef.current,
      getOnEscape: () => () => {
        if (!submittingRef.current) {
          handleCancelRef.current();
        }
      },
    });
  }, []);

  return (
    <div
      className="confirm-backdrop"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 50,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "20px",
        background: "rgba(26, 26, 26, 0.55)",
        backdropFilter: "blur(4px)",
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="challenge-gate-title"
        className="confirm-dialog"
        style={{
          width: "100%",
          maxWidth: "420px",
          maxHeight: "90vh",
          overflowY: "auto",
          background: "var(--color-background)",
          border: "1px solid var(--color-lumen-dark)",
          borderRadius: "var(--radius-card)",
          padding: "24px",
          boxSizing: "border-box",
          boxShadow: "0 20px 50px rgba(26, 26, 26, 0.25)",
          display: "flex",
          flexDirection: "column",
        }}
      >
        <h2
          id="challenge-gate-title"
          onClick={handleTitleClick}
          style={{
            cursor: "default",
            userSelect: "none",
            fontSize: "22px",
            fontFamily: "var(--font-serif)",
            color: "var(--color-vast)",
            textAlign: "center",
            margin: "0 0 16px 0",
          }}
        >
          Stop Session Challenge
        </h2>

        {error && (
          <div
            role="alert"
            style={{
              marginBottom: "12px",
              padding: "8px 10px",
              borderRadius: "var(--radius-control)",
              background: "var(--color-error-bg)",
              border: "1px solid var(--color-error-border)",
              color: "var(--color-error-text)",
              fontSize: "12px",
              textAlign: "center",
            }}
          >
            {error}
          </div>
        )}

        <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "center" }}>
          {challengeType === "countdown" && (
            <CountdownChallenge
              mintedAt={mintedAtMs}
              countdownDurationSec={countdownDurationSec ?? undefined}
              submitting={submitting}
              onSuccess={() => submitChallenge({ type: "countdown" })}
            />
          )}
          {challengeType === "typing" && (
            <TypingChallenge
              submitting={submitting}
              onSuccess={(text) => submitChallenge({ type: "typing", text })}
            />
          )}
          {challengeType === "pattern" && (
            <PatternChallenge
              submitting={submitting}
              onSuccess={(sequence) => submitChallenge({ type: "pattern", sequence })}
            />
          )}
          {challengeType === "math" && (
            <MathChallenge
              submitting={submitting}
              onSuccess={(answers) => submitChallenge({ type: "math", answers })}
            />
          )}
          {challengeType === "reflection" && (
            <ReflectionChallenge
              submitting={submitting}
              onSuccess={(text) => submitChallenge({ type: "reflection", text })}
            />
          )}
        </div>

        <button
          type="button"
          className="btn-primary"
          disabled={submitting}
          onClick={handleCancel}
          style={{
            marginTop: "24px",
            padding: "10px 20px",
            borderRadius: "var(--radius-pill)",
            border: "1px solid var(--color-lumen-dark)",
            background: "var(--color-surface)",
            color: "var(--color-neutral-600)",
            opacity: submitting ? 0.5 : 1,
            cursor: submitting ? "not-allowed" : "pointer",
            fontWeight: 600,
            fontFamily: "var(--font-sans)",
          }}
        >
          Cancel &amp; Resume Focus
        </button>
      </div>
    </div>
  );
}

function CountdownChallenge({
  mintedAt,
  countdownDurationSec,
  submitting,
  onSuccess,
}: {
  mintedAt?: number;
  countdownDurationSec?: number;
  submitting: boolean;
  onSuccess: () => void;
}) {
  const durationSec = countdownDurationSec || 30;
  const computeRemaining = () => computeCountdownRemaining(durationSec, mintedAt);

  const [timeLeft, setTimeLeft] = useState(computeRemaining);

  useEffect(() => {
    setTimeLeft(computeRemaining());
    const t = setInterval(() => {
      if (typeof mintedAt === "number") {
        setTimeLeft(computeRemaining());
      } else {
        setTimeLeft((l) => (l > 0 ? l - 1 : 0));
      }
    }, 250);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mintedAt, durationSec]);

  const isReady = isCountdownReady(timeLeft, durationSec, mintedAt);
  const isDisabled = !isReady || submitting;

  const handleSubmit = () => {
    if (!isCountdownReady(timeLeft, durationSec, mintedAt) || submitting) return;
    onSuccess();
  };

  return (
    <div style={{ textAlign: "center" }}>
      <p style={{ marginBottom: "20px", color: "var(--color-neutral-500)", fontSize: "14px" }}>
        Take a moment. Do you really need to end this session?
      </p>
      <div style={{ fontSize: "40px", fontWeight: "bold", color: "var(--color-fathom)", fontVariantNumeric: "tabular-nums" }}>
        {timeLeft}s
      </div>
      <button
        type="button"
        className="btn-primary"
        disabled={isDisabled}
        onClick={handleSubmit}
        style={{
          marginTop: "20px",
          width: "100%",
          opacity: isDisabled ? 0.5 : 1,
          padding: "10px 20px",
          background: "var(--color-vast)",
          color: "var(--color-white)",
          borderRadius: "var(--radius-pill)",
          border: "none",
          cursor: isDisabled ? "not-allowed" : "pointer",
          fontWeight: 600,
          fontFamily: "var(--font-sans)",
        }}
      >
        End Session
      </button>
      {timeLeft > 0 && (
        <div style={{ fontSize: "12px", color: "var(--color-neutral-400)", marginTop: "12px", fontWeight: 500 }}>
          Button unlocks when timer reaches zero.
        </div>
      )}
    </div>
  );
}

function TypingChallenge({
  submitting,
  onSuccess,
}: {
  submitting: boolean;
  onSuccess: (text: string) => void;
}) {
  const textToType = TYPING_CHALLENGE_TEXT;
  const [input, setInput] = useState("");
  const [errorMsg, setErrorMsg] = useState("");

  const handlePaste = (e: React.ClipboardEvent) => {
    e.preventDefault();
    setErrorMsg("Pasting is disabled. Please type the text yourself.");
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      setErrorMsg("Newlines aren't allowed. Keep matching the text exactly.");
    }
  };

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    setInput(val);
    if (val.length > 0 && !textToType.startsWith(val)) {
      setErrorMsg("Typo detected! Check the red text.");
    } else {
      setErrorMsg("");
    }
  };

  const isValid = isTypingChallengeValid(input);
  const isDisabled = !isValid || submitting;

  const handleSubmit = () => {
    if (submitting) return;
    if (!isTypingChallengeValid(input)) {
      setErrorMsg("You must complete the text exactly to end the session.");
      return;
    }
    onSuccess(input);
  };

  return (
    <div>
      <p
        style={{
          userSelect: "none",
          fontSize: "13px",
          lineHeight: "1.5",
          color: "var(--color-neutral-600)",
          background: "var(--color-surface)",
          padding: "12px",
          borderRadius: "var(--radius-card)",
          marginBottom: "16px",
          marginTop: 0,
        }}
      >
        {textToType.split("").map((char, i) => {
          let color = "inherit";
          if (i < input.length) {
            color = input[i] === char ? "var(--color-fathom)" : "var(--color-error-text)";
          }
          return (
            <span key={i} style={{ color }}>
              {char}
            </span>
          );
        })}
      </p>
      <textarea
        value={input}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        placeholder="Type the exact text above..."
        aria-label="Type the confirmation paragraph"
        style={{
          width: "100%",
          height: "100px",
          padding: "8px",
          borderRadius: "var(--radius-control)",
          border: "1px solid var(--color-neutral-200)",
          background: "var(--color-surface)",
          color: "var(--color-vast)",
          resize: "none",
          fontFamily: "var(--font-sans)",
          boxSizing: "border-box",
        }}
      />
      {errorMsg && (
        <div style={{ fontSize: "12px", color: "var(--color-error-text)", marginTop: "8px", fontWeight: 500 }}>
          {errorMsg}
        </div>
      )}
      <button
        type="button"
        className="btn-primary"
        disabled={isDisabled}
        onClick={handleSubmit}
        style={{
          marginTop: "16px",
          width: "100%",
          opacity: isDisabled ? 0.5 : 1,
          padding: "10px",
          background: "var(--color-vast)",
          color: "var(--color-white)",
          borderRadius: "var(--radius-pill)",
          border: "none",
          cursor: isDisabled ? "not-allowed" : "pointer",
          fontWeight: 600,
          fontFamily: "var(--font-sans)",
        }}
      >
        End Session
      </button>
    </div>
  );
}

function PatternChallenge({
  submitting,
  onSuccess,
}: {
  submitting: boolean;
  onSuccess: (sequence: number[]) => void;
}) {
  const [level, setLevel] = useState(1);
  const [sequence, setSequence] = useState<number[]>([]);
  const [userSequence, setUserSequence] = useState<number[]>([]);
  const [activeBlock, setActiveBlock] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [showError, setShowError] = useState(false);
  const [errorBlock, setErrorBlock] = useState<number | null>(null);
  const [levelSuccess, setLevelSuccess] = useState(false);
  const clickTimeoutRef = useRef<number | null>(null);
  const aliveRef = useRef(true);
  const levelUpTimeoutRef = useRef<number | null>(null);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (clickTimeoutRef.current) clearTimeout(clickTimeoutRef.current);
      if (levelUpTimeoutRef.current) clearTimeout(levelUpTimeoutRef.current);
    };
  }, []);

  const playSequence = async (seq: number[]) => {
    setPlaying(true);
    await new Promise((r) => setTimeout(r, 600));
    for (let i = 0; i < seq.length; i++) {
      if (!aliveRef.current) return;
      setActiveBlock(seq[i]);
      await new Promise((r) => setTimeout(r, 400));
      if (!aliveRef.current) return;
      setActiveBlock(null);
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!aliveRef.current) return;
    setPlaying(false);
  };

  const startLevel = (lvl: number, forceReset = false) => {
    setSequence((prev) => {
      let newSeq: number[];
      if (lvl === 1 || forceReset || prev.length === 0) {
        newSeq = Array.from({ length: 3 }, () => Math.floor(Math.random() * 9));
      } else {
        newSeq = [...prev];
        while (newSeq.length < lvl + 2) {
          newSeq.push(Math.floor(Math.random() * 9));
        }
      }
      setUserSequence([]);
      void playSequence(newSeq);
      return newSeq;
    });
    setLevel(lvl);
  };

  useEffect(() => {
    startLevel(1, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleBlockClick = (index: number) => {
    if (playing || showError || levelSuccess || submitting || sequence.length === 0) return;

    if (clickTimeoutRef.current) {
      clearTimeout(clickTimeoutRef.current);
    }
    setActiveBlock(index);
    clickTimeoutRef.current = window.setTimeout(() => {
      setActiveBlock(null);
    }, 150);

    const newUserSeq = [...userSequence, index];
    setUserSequence(newUserSeq);

    if (newUserSeq[newUserSeq.length - 1] !== sequence[newUserSeq.length - 1]) {
      setErrorBlock(index);
      setShowError(true);
      return;
    }

    if (newUserSeq.length === sequence.length) {
      if (sequence.length >= 10 && newUserSeq.every((v, i) => v === sequence[i])) {
        onSuccess(newUserSeq);
      } else if (sequence.length < 10) {
        setLevelSuccess(true);
        levelUpTimeoutRef.current = window.setTimeout(() => {
          if (!aliveRef.current) return;
          setLevelSuccess(false);
          startLevel(level + 1);
        }, 500);
      }
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
      <div style={{ marginBottom: "20px", color: "var(--color-neutral-600)", fontWeight: 600, fontSize: "14px" }}>
        Level {level} / 8
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 64px)", gap: "10px", position: "relative" }}>
        {levelSuccess && (
          <div
            style={{
              position: "absolute",
              inset: 0,
              background: "rgba(255,255,255,0.85)",
              backdropFilter: "blur(2px)",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              zIndex: 10,
              borderRadius: "var(--radius-control)",
            }}
          >
            <div style={{ color: "var(--color-fathom)", fontWeight: 600, fontSize: "16px", textAlign: "center" }}>
              Level Up!
            </div>
          </div>
        )}
        {showError && (
          <div
            style={{
              position: "absolute",
              inset: 0,
              background: "rgba(255,255,255,0.85)",
              backdropFilter: "blur(2px)",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              zIndex: 10,
              borderRadius: "var(--radius-control)",
            }}
          >
            <div style={{ color: "var(--color-error-text)", fontWeight: 600, marginBottom: "12px", fontSize: "14px", textAlign: "center" }}>
              Incorrect pattern!
            </div>
            <button
              type="button"
              className="btn-primary"
              disabled={submitting}
              onClick={() => {
                setShowError(false);
                setErrorBlock(null);
                startLevel(1, true);
              }}
              style={{
                padding: "8px 16px",
                background: "var(--color-vast)",
                color: "var(--color-white)",
                border: "none",
                borderRadius: "var(--radius-pill)",
                opacity: submitting ? 0.5 : 1,
                cursor: submitting ? "not-allowed" : "pointer",
                fontWeight: 600,
                fontSize: "13px",
                fontFamily: "var(--font-sans)",
              }}
            >
              Restart
            </button>
          </div>
        )}
        {Array.from({ length: 9 }).map((_, i) => (
          <button
            key={i}
            type="button"
            aria-label={`Pattern cell ${i + 1}`}
            aria-pressed={activeBlock === i}
            disabled={showError || levelSuccess || submitting}
            onClick={() => handleBlockClick(i)}
            style={{
              padding: 0,
              width: "64px",
              height: "64px",
              borderRadius: "var(--radius-control)",
              background:
                errorBlock === i
                  ? "var(--color-pulse)"
                  : activeBlock === i
                    ? "var(--color-fathom)"
                    : "var(--color-surface)",
              border:
                errorBlock === i
                  ? "1px solid var(--color-pulse)"
                  : activeBlock === i
                    ? "1px solid var(--color-fathom)"
                    : "1px solid var(--color-neutral-200)",
              cursor: playing || showError || levelSuccess || submitting ? "default" : "pointer",
              transition: "background 0.1s, transform 0.05s",
              transform: activeBlock === i || errorBlock === i ? "scale(0.95)" : "scale(1)",
            }}
          />
        ))}
      </div>
      <div style={{ marginTop: "24px", fontSize: "13px", color: "var(--color-neutral-500)", textAlign: "center" }}>
        {playing ? "Watch the pattern..." : "Repeat the pattern"}
      </div>
    </div>
  );
}

function MathChallenge({
  submitting,
  onSuccess,
}: {
  submitting: boolean;
  onSuccess: (answers: MathChallengeAnswer[]) => void;
}) {
  const [questionsSolved, setQuestionsSolved] = useState(0);
  const [solvedAnswers, setSolvedAnswers] = useState<MathChallengeAnswer[]>([]);
  const [currentQ, setCurrentQ] = useState<{
    q: string;
    a: number;
    b: number;
    op: "mul" | "sub";
    answer: number;
  }>({
    q: "",
    a: 0,
    b: 0,
    op: "mul",
    answer: 0,
  });
  const [input, setInput] = useState("");
  const [shake, setShake] = useState(false);
  const [showError, setShowError] = useState(false);
  const resetTimeoutRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimeoutRef.current) clearTimeout(resetTimeoutRef.current);
    };
  }, []);

  const generateQ = () => {
    const type = Math.random();
    if (type < 0.5) {
      const a = Math.floor(Math.random() * 90) + 10;
      const b = Math.floor(Math.random() * 8) + 2;
      return { q: `${a} × ${b}`, a, b, op: "mul" as const, answer: a * b };
    } else {
      const a = Math.floor(Math.random() * 900) + 100;
      const b = Math.floor(Math.random() * 90) + 10;
      return { q: `${a} − ${b}`, a, b, op: "sub" as const, answer: a - b };
    }
  };

  useEffect(() => {
    setCurrentQ(generateQ());
  }, []);

  const isAnswerReady = isMathInputValid(input, currentQ.q, showError) && !submitting;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!isMathInputValid(input, currentQ.q, showError) || submitting) return;
    const parsed = Number.parseInt(input, 10);
    if (!Number.isFinite(parsed)) return;

    if (parsed === currentQ.answer) {
      const nextSolved = [
        ...solvedAnswers,
        { a: currentQ.a, b: currentQ.b, op: currentQ.op, answer: currentQ.answer },
      ];
      if (nextSolved.length >= 3) {
        onSuccess(nextSolved);
      } else {
        setSolvedAnswers(nextSolved);
        setQuestionsSolved((q) => q + 1);
        setCurrentQ(generateQ());
        setInput("");
      }
    } else {
      setShake(true);
      setShowError(true);
      resetTimeoutRef.current = window.setTimeout(() => {
        setShake(false);
        setShowError(false);
        setSolvedAnswers([]);
        setQuestionsSolved(0);
        setCurrentQ(generateQ());
        setInput("");
      }, 1000);
    }
  };

  const shakeStyles = `
  @keyframes shake {
    0%, 100% { transform: translateX(0); }
    25% { transform: translateX(-5px); }
    75% { transform: translateX(5px); }
  }`;

  return (
    <div style={{ textAlign: "center" }}>
      <style>{shakeStyles}</style>
      <div
        style={{
          marginBottom: "20px",
          color: "var(--color-neutral-600)",
          fontWeight: 600,
          fontSize: "14px",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: "8px",
        }}
      >
        <div>Solve 3 in a row</div>
        <div style={{ display: "flex", gap: "8px" }}>
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              style={{
                width: "12px",
                height: "12px",
                borderRadius: "50%",
                background: i < questionsSolved ? "var(--color-fathom)" : "var(--color-surface)",
                border: "1px solid var(--color-neutral-300)",
              }}
            />
          ))}
        </div>
      </div>
      <div style={{ fontSize: "32px", fontWeight: "bold", marginBottom: "24px", color: "var(--color-vast)", fontFamily: "var(--font-sans)" }}>
        {currentQ.q} = ?
      </div>
      <form onSubmit={handleSubmit}>
        <input
          type="text"
          inputMode="numeric"
          pattern="[0-9-]*"
          aria-label="Math challenge answer"
          value={input}
          disabled={showError || submitting}
          onChange={(e) => {
            const val = e.target.value;
            if (val === "" || /^-?\d*$/.test(val)) {
              setInput(val);
            }
          }}
          style={{
            width: "120px",
            fontSize: "24px",
            padding: "12px",
            textAlign: "center",
            borderRadius: "var(--radius-control)",
            border: showError ? "1px solid var(--color-error-border)" : "1px solid var(--color-neutral-200)",
            background: "var(--color-surface)",
            fontWeight: 600,
            color: showError ? "var(--color-error-text)" : "var(--color-vast)",
            animation: shake ? "shake 0.2s ease-in-out 0s 2" : "none",
            transition: "border 0.2s, color 0.2s",
          }}
          autoFocus
        />
        <button type="submit" disabled={!isAnswerReady} style={{ display: "none" }}>
          Submit
        </button>
      </form>
      <div style={{ marginTop: "16px", fontSize: "12px", color: showError ? "var(--color-error-text)" : "var(--color-neutral-400)", fontWeight: showError ? 600 : 400 }}>
        {showError ? "Incorrect! Progress reset." : "Press Enter to submit. A mistake resets progress."}
      </div>
    </div>
  );
}

function ReflectionChallenge({
  submitting,
  onSuccess,
}: {
  submitting: boolean;
  onSuccess: (text: string) => void;
}) {
  const [input, setInput] = useState("");

  const { lengthOk, noRepeats, words, wordsOk, varietyOk, isValid } =
    evaluateReflectionChallenge(input);
  const isDisabled = !isValid || submitting;

  const handleSubmit = () => {
    if (!evaluateReflectionChallenge(input).isValid || submitting) return;
    onSuccess(input);
  };

  return (
    <div>
      <p style={{ fontWeight: 600, color: "var(--color-vast)", margin: "0 0 12px 0", fontSize: "14px" }}>
        Why do you want to end this session?
      </p>
      <textarea
        value={input}
        onChange={(e) => setInput(e.target.value)}
        placeholder="Be honest with yourself..."
        aria-label="Reason for ending session"
        style={{
          width: "100%",
          height: "140px",
          padding: "12px",
          borderRadius: "var(--radius-control)",
          border: "1px solid var(--color-neutral-200)",
          background: "var(--color-surface)",
          color: "var(--color-vast)",
          resize: "none",
          fontFamily: "var(--font-sans)",
          boxSizing: "border-box",
          fontSize: "14px",
          lineHeight: "1.5",
        }}
      />

      <div style={{ marginTop: "12px", background: "var(--color-surface)", padding: "12px", borderRadius: "var(--radius-card)" }}>
        <div style={{ fontSize: "12px", color: "var(--color-neutral-600)", fontWeight: 600, marginBottom: "8px" }}>
          Requirements:
        </div>
        <ul
          style={{
            margin: 0,
            paddingLeft: "20px",
            fontSize: "12px",
            color: "var(--color-neutral-600)",
            display: "flex",
            flexDirection: "column",
            gap: "4px",
          }}
        >
          <li style={{ color: lengthOk ? "var(--color-fathom)" : "inherit", transition: "color 0.2s" }}>
            {input.length} / 80-400 characters
          </li>
          <li style={{ color: wordsOk ? "var(--color-fathom)" : "inherit", transition: "color 0.2s" }}>
            At least 15 words ({words.length})
          </li>
          <li style={{ color: varietyOk ? "var(--color-fathom)" : "inherit", transition: "color 0.2s" }}>
            Use a variety of words (no spamming)
          </li>
          <li style={{ color: noRepeats ? "var(--color-fathom)" : "var(--color-error-text)", transition: "color 0.2s" }}>
            No repeated letters (e.g. "aaaa")
          </li>
        </ul>
      </div>

      <button
        type="button"
        className="btn-primary"
        disabled={isDisabled}
        onClick={handleSubmit}
        style={{
          marginTop: "16px",
          width: "100%",
          opacity: isDisabled ? 0.5 : 1,
          padding: "10px",
          background: "var(--color-vast)",
          color: "var(--color-white)",
          borderRadius: "var(--radius-pill)",
          border: "none",
          cursor: isDisabled ? "not-allowed" : "pointer",
          fontWeight: 600,
          fontFamily: "var(--font-sans)",
        }}
      >
        End Session
      </button>
    </div>
  );
}
