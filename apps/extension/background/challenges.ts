import {
  shouldTriggerStopChallenge,
  type ActiveChallenge,
  type StopPassRecord,
} from "../shared/storage-types";
import {
  CHALLENGE_TYPES,
  TYPING_CHALLENGE_TEXT,
  generateSecretToken,
  generateToken,
  getEffectiveChallengeSettings,
  setIfChanged,
  storageGet,
  storageSet,
  withLock,
} from "./storage";

const CHALLENGE_TTL_MS = 15 * 60 * 1000;
const STOP_PASS_TTL_MS = 5 * 60 * 1000;

export type ChallengeProof =
  | { type: "countdown" }
  | { type: "typing"; text: string }
  | { type: "pattern"; sequence: number[] }
  | { type: "math"; answers: { a: number; b: number; op: "mul" | "sub"; answer: number }[] }
  | { type: "reflection"; text: string }
  | { type: "bypass"; clicks: number };

export interface StopPassView {
  token: string;
  session_id: string;
  expires_at: number;
}

export async function mintChallenge(): Promise<ActiveChallenge> {
  return withLock(async () => {
    const active = await storageGet("active_session");
    if (!active || active.status !== "active") {
      throw new Error("No active session.");
    }
    if (active.kind === "desktop_mirror") {
      throw new Error("This session was started in the Focus Block app. End it there.");
    }
    const challengeSettings = await getEffectiveChallengeSettings(active);
    if (!shouldTriggerStopChallenge(active.mode, challengeSettings)) {
      throw new Error("No stop challenge is required for this session.");
    }

    const now = Date.now();
    const existing = await storageGet("active_challenge");
    if (
      existing &&
      existing.status === "pending" &&
      existing.session_id === active.id &&
      existing.expires_at > now
    ) {
      return existing;
    }

    let challengeType = challengeSettings.stop_challenge;
    if (challengeType === "random") {
      challengeType = CHALLENGE_TYPES[Math.floor(Math.random() * CHALLENGE_TYPES.length)];
    }
    if (!CHALLENGE_TYPES.includes(challengeType as (typeof CHALLENGE_TYPES)[number])) {
      throw new Error("Unsupported stop challenge type.");
    }

    const challenge: ActiveChallenge = {
      id: generateToken(),
      session_id: active.id,
      type: challengeType,
      status: "pending",
      minted_at: now,
      expires_at: now + CHALLENGE_TTL_MS,
      ...(challengeType === "countdown"
        ? { countdown_duration_sec: challengeSettings.challenge_countdown_duration || 30 }
        : {}),
    };
    await storageSet("active_challenge", challenge);
    await setIfChanged("stop_pass", null);
    return challenge;
  });
}

function isValidReflectionText(text: string): boolean {
  if (text.length < 80 || text.length > 400) return false;
  if (/(.)\1{3,}/.test(text)) return false;
  const words = text.toLowerCase().split(/\s+/).filter((w) => w.length > 0);
  if (words.length < 15) return false;
  return new Set(words).size / words.length >= 0.5;
}

function verifyChallengeProof(
  challenge: ActiveChallenge,
  proof: ChallengeProof | undefined
): void {
  if (!proof || typeof proof !== "object") {
    throw new Error("Challenge completion proof is required.");
  }

  if (proof.type === "bypass") {
    if (typeof proof.clicks !== "number" || proof.clicks < 5) {
      throw new Error("Challenge bypass requirements not met.");
    }
    return;
  }

  if (proof.type !== challenge.type) {
    throw new Error("Challenge proof type does not match active challenge.");
  }

  switch (proof.type) {
    case "countdown": {
      const waitMs = (challenge.countdown_duration_sec ?? 30) * 1000;
      if (Date.now() < challenge.minted_at + waitMs) {
        throw new Error("Countdown challenge is not finished yet.");
      }
      return;
    }
    case "typing": {
      if (typeof proof.text !== "string" || proof.text !== TYPING_CHALLENGE_TEXT) {
        throw new Error("Typing challenge text does not match.");
      }
      return;
    }
    case "reflection": {
      if (typeof proof.text !== "string" || !isValidReflectionText(proof.text)) {
        throw new Error("Reflection challenge requirements are not met.");
      }
      return;
    }
    case "pattern": {
      const valid =
        Array.isArray(proof.sequence) &&
        proof.sequence.length === 10 &&
        proof.sequence.every((n) => Number.isInteger(n) && n >= 0 && n <= 8);
      if (!valid) {
        throw new Error("Pattern challenge is not completed.");
      }
      return;
    }
    case "math": {
      const valid =
        Array.isArray(proof.answers) &&
        proof.answers.length === 3 &&
        proof.answers.every((item) => {
          if (!item || typeof item !== "object") return false;
          if (
            !Number.isInteger(item.a) ||
            !Number.isInteger(item.b) ||
            !Number.isInteger(item.answer)
          ) {
            return false;
          }
          if (item.op === "mul") {
            return (
              item.a >= 10 &&
              item.a <= 99 &&
              item.b >= 2 &&
              item.b <= 9 &&
              item.answer === item.a * item.b
            );
          }
          if (item.op === "sub") {
            return (
              item.a >= 100 &&
              item.a <= 999 &&
              item.b >= 10 &&
              item.b <= 99 &&
              item.answer === item.a - item.b
            );
          }
          return false;
        });
      if (!valid) {
        throw new Error("Math challenge answers are incorrect.");
      }
      return;
    }
  }
}

export async function verifyChallenge(proof: ChallengeProof): Promise<StopPassView> {
  return withLock(async () => {
    const active = await storageGet("active_session");
    if (!active || active.status !== "active") {
      throw new Error("No active session.");
    }
    if (active.kind === "desktop_mirror") {
      throw new Error("This session was started in the Focus Block app. End it there.");
    }

    const challenge = await storageGet("active_challenge");
    if (!challenge || challenge.status !== "pending") {
      throw new Error("No pending stop challenge. Start the stop challenge first.");
    }
    if (challenge.session_id !== active.id) {
      await setIfChanged("active_challenge", null);
      throw new Error("Stop challenge belongs to a different session.");
    }
    const now = Date.now();
    if (now > challenge.expires_at) {
      await setIfChanged("active_challenge", null);
      throw new Error("Stop challenge expired. Please try again.");
    }

    verifyChallengeProof(challenge, proof);

    await storageSet("active_challenge", { ...challenge, status: "passed" });
    const pass: StopPassRecord = {
      token: generateSecretToken(),
      session_id: active.id,
      challenge_id: challenge.id,
      issued_at: now,
      expires_at: now + STOP_PASS_TTL_MS,
      used: false,
    };
    await storageSet("stop_pass", pass);

    return {
      token: pass.token,
      session_id: pass.session_id,
      expires_at: pass.expires_at,
    };
  });
}

export async function cancelChallenge(): Promise<null> {
  return withLock(async () => {
    await setIfChanged("active_challenge", null);
    await setIfChanged("stop_pass", null);
    return null;
  });
}
