/**
 * Live desktop-policy channel tests.
 *
 * The mirror used to arrive on the one-minute native-sync alarm only, so a
 * desktop session started in the desktop app could sit unblocked in Chrome for
 * almost a minute — long enough for the user to conclude the sync is broken.
 * These tests pin the replacement: a long-lived native port whose pushes reach
 * the rules engine immediately, with the alarm left as the fallback.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { installChromeMock, type ChromeMockHandles } from "./chrome-mock";
import type { ActiveSessionRecord } from "../service-worker";

let mock: ChromeMockHandles;
let sw: typeof import("../service-worker");

beforeEach(async () => {
  vi.resetModules();
  mock = installChromeMock();
  sw = await import("../service-worker");
});

function rawGet<T>(key: string): T | undefined {
  return mock.data.get(key) as T | undefined;
}

function activeDesktopPolicy(blocklist: string[] = ["news.com"]) {
  return {
    active: true as const,
    mode: "blocklist" as const,
    blocklist,
    whitelist: [] as string[],
    expires_at: new Date(Date.now() + 25 * 60 * 1000).toISOString(),
  };
}

function rulesMention(domain: string): boolean {
  return mock.dnrRules.some((rule) => JSON.stringify(rule).split("\\").join("").includes(domain));
}

function port() {
  const opened = mock.nativePorts.at(-1);
  if (!opened) throw new Error("no native port was opened");
  return opened;
}

/** The mirror and its rules are applied a microtask apart; wait for both. */
async function expectBlocking(domain: string) {
  await vi.waitFor(() => {
    expect(rawGet<ActiveSessionRecord>("active_session")).not.toBeNull();
    expect(rulesMention(domain)).toBe(true);
  });
}

describe("live native policy channel", () => {
  it("opens one host port on worker start and subscribes for pushes", () => {
    expect(mock.nativePorts).toHaveLength(1);
    expect(port().name).toBe("com.focusblock.bridge");
    expect(port().messages).toEqual([{ type: "subscribe-policy", interval_ms: 1000 }]);

    // A second call must reuse the live port instead of spawning a host again.
    sw.connectNativePolicyPort();
    expect(mock.nativePorts).toHaveLength(1);
  });

  it("blocks a domain as soon as the desktop session is pushed", async () => {
    port().emitMessage({ type: "policy", policy: activeDesktopPolicy(["youtube.com"]) });

    await vi.waitFor(() => {
      expect(rawGet<ActiveSessionRecord>("active_session")?.blocklist_snapshot).toEqual([
        "youtube.com",
      ]);
    });
    expect(rulesMention("youtube.com")).toBe(true);
  });

  it("unblocks when a pushed policy says the desktop session ended", async () => {
    port().emitMessage({ type: "policy", policy: activeDesktopPolicy() });
    await expectBlocking("news.com");

    port().emitMessage({ type: "policy", policy: { active: false, mode: null } });

    await vi.waitFor(() => {
      expect(rawGet("active_session")).toBeNull();
    });
    expect(mock.dnrRules).toHaveLength(0);
  });

  it("accepts the bare one-shot reply shape on the same channel", async () => {
    // The lease refresh asks over the port, and the host answers a direct
    // question with the policy itself rather than the push envelope.
    port().emitMessage(activeDesktopPolicy(["games.com"]));

    await vi.waitFor(() => {
      expect(rawGet<ActiveSessionRecord>("active_session")?.blocklist_snapshot).toEqual([
        "games.com",
      ]);
    });
  });

  it("keeps blocking when a push carries an error instead of a policy", async () => {
    port().emitMessage({ type: "policy", policy: activeDesktopPolicy() });
    await expectBlocking("news.com");

    port().emitMessage({
      type: "policy",
      policy: { active: false, error: "service unavailable" },
    });

    // "Unknown" is not "the desktop session ended".
    await expectBlocking("news.com");
  });

  it("schedules a reconnect when the host disconnects", () => {
    port().disconnect("native host has exited");

    const reconnect = mock.createdAlarms.filter((alarm) => alarm.name === "focus_native_reconnect");
    expect(reconnect).toHaveLength(1);
    const when = (reconnect[0]?.info as { when?: number } | undefined)?.when ?? 0;
    expect(when).toBeGreaterThan(Date.now());

    // The next connect attempt must open a fresh port, not reuse the dead one.
    sw.connectNativePolicyPort();
    expect(mock.nativePorts).toHaveLength(2);
  });

  it("ignores messages that are not policies", async () => {
    port().emitMessage({ hello: "world" });
    port().emitMessage(null);
    port().emitMessage({ type: "policy" });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rawGet("active_session")).toBeUndefined();
    expect(mock.dnrRules).toHaveLength(0);
  });
});
