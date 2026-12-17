/**
 * Rule-building hardening (issue #19): regex metacharacters in stored entries
 * can never reach a DNR regexFilter/urlFilter as raw pattern text, and a
 * failed reconcile pass resolves instead of becoming an unhandled rejection.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { installChromeMock, type ChromeMockHandles } from "./chrome-mock";

type WorkerModule = typeof import("../service-worker");

let mock: ChromeMockHandles;
let worker: WorkerModule;

beforeEach(async () => {
  vi.resetModules();
  mock = installChromeMock();
  worker = await import("../service-worker");
});

describe("isValidStoredDomain", () => {
  it.each([
    ["youtube.com", true],
    ["*game", true],
    ["*google.com", true],
    ["*mail.google", true],
    ["sub.deep.example.co", true],
    ["*foo(bar", false],
    ["bad(.com", false],
    ["a+plus.com", false],
    ["pipe|.com", false],
    ["caret^.com", false],
    ["dollar$.com", false],
    ["*wild*double", false],
    ["*", false],
    ["*e", false],
    ["*abc", false],
    ["nodot", false],
    ["", false],
    [42, false],
    [null, false],
  ])("isValidStoredDomain(%j) is %j", (input, expected) => {
    expect(worker.isValidStoredDomain(input)).toBe(expected);
  });
});

describe("buildRules", () => {
  it("plain domain produces exact and www rules for both allow and block actions", () => {
    const allowRules = worker.buildRules([], ["example.com"], [], "test-extension-id");
    expect(allowRules).toHaveLength(2);
    const filters = allowRules.map((r) => (r.condition as { urlFilter?: string }).urlFilter);
    expect(filters).toContain("||example.com^");
    expect(filters).toContain("||www.example.com^");

    const blockRules = worker.buildRules(["example.com"], [], [], "test-extension-id");
    expect(blockRules).toHaveLength(2);
    for (const rule of blockRules) {
      expect(rule.action.type).toBe(2);
      expect(rule.action.redirect?.url).toBe(
        "chrome-extension://test-extension-id/blocked/index.html?url=example.com"
      );
      expect((rule.condition as { regexFilter?: string }).regexFilter).toBeUndefined();
    }
    const blockFilters = blockRules.map((r) => (r.condition as { urlFilter?: string }).urlFilter);
    expect(blockFilters).toContain("||example.com^");
    expect(blockFilters).toContain("||www.example.com^");
  });

  it("redirect rules use urlFilter for subdomains without regexFilter", () => {
    const rules = worker.buildRules(["mail.example.com"], [], [], "test-extension-id");

    const urlFilters = rules.map((r) => (r.condition as { urlFilter?: string }).urlFilter);
    expect(urlFilters).toContain("||mail.example.com^");
    expect(urlFilters).toContain("||www.mail.example.com^");
    for (const rule of rules) {
      expect((rule.condition as { regexFilter?: string }).regexFilter).toBeUndefined();
    }
  });

  it("wildcard entry produces a urlFilter redirect rule", () => {
    const rules = worker.buildRules(["*game"], [], [], "test-extension-id");

    expect(rules).toHaveLength(1);
    const condition = rules[0].condition as { urlFilter?: string; regexFilter?: string };
    expect(condition.urlFilter).toBe("*game*");
    expect(condition.regexFilter).toBeUndefined();
    expect(rules[0].action.redirect?.url).toBe(
      "chrome-extension://test-extension-id/blocked/index.html?url=game"
    );
  });

  it("metacharacter entries are skipped entirely instead of corrupting the rule set", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rules = worker.buildRules(
      ["*foo(bar", "bad(.com", "good.com", "*x*y"],
      [],
      [],
      "test-extension-id"
    );

    expect(rules).toHaveLength(2);
    const patterns = rules.map((r) => (r.condition as { urlFilter?: string }).urlFilter as string);
    expect(patterns).toContain("||good.com^");
    expect(patterns).toContain("||www.good.com^");
    const joined = patterns.join("|");
    expect(joined).not.toContain("*foo");
    expect(joined).not.toContain("bad");
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("installs 2,000 blocklist domains without hitting Chrome's 1,000 regex rule limit", async () => {
    const domains = Array.from({ length: 2000 }, (_, i) => ({
      id: i + 1,
      domain: `site-${i}.example.com`,
    }));
    mock.data.set("blocklist", domains);
    mock.data.set("whitelist", []);

    await worker.startSession("blocklist", 25);

    expect(mock.dnrRules).toHaveLength(4000);
    const active = mock.data.get("active_session") as { status?: string } | null;
    expect(active?.status).toBe("active");
  });

  it("whitelist allow rules outrank blocklist redirects on the same domain", () => {
    const rules = worker.buildRules(["dual.com"], ["dual.com"], [], "test-extension-id");

    const allows = rules.filter((r) => r.action.type === chrome.declarativeNetRequest.RuleActionType.ALLOW);
    const blocks = rules.filter((r) => r.action.type === chrome.declarativeNetRequest.RuleActionType.REDIRECT);
    expect(allows.length).toBeGreaterThan(0);
    expect(blocks.length).toBeGreaterThan(0);
    expect(Math.min(...allows.map((r) => r.priority!))).toBeGreaterThan(Math.max(...blocks.map((r) => r.priority!)));
  });
});

describe("buildLockdownRules", () => {
  it("blocks everything except whitelists, temporary allows, and extension pages", () => {
    const rules = worker.buildLockdownRules(["allowed.com"], ["temp.com"], "test-extension-id");

    const catchAll = rules.find((r) => r.priority === 1);
    expect(catchAll?.action.type).toBe(2);
    expect((catchAll?.condition as { urlFilter?: string }).urlFilter).toBeUndefined();

    const allowFilters = rules
      .filter((r) => r.action.type === chrome.declarativeNetRequest.RuleActionType.ALLOW)
      .map((r) => (r.condition as { urlFilter?: string }).urlFilter);
    expect(allowFilters.some((f) => f?.includes("allowed.com"))).toBe(true);
    expect(allowFilters.some((f) => f?.includes("temp.com"))).toBe(true);
    expect(allowFilters.some((f) => f?.includes("chrome-extension://test-extension-id"))).toBe(true);

    for (const rule of rules) {
      if (rule.action.type === chrome.declarativeNetRequest.RuleActionType.REDIRECT) expect(rule.priority).toBe(1);
    }
  });
});

describe("requestReconcile failure handling", () => {
  function dnr(): { getDynamicRules: () => Promise<chrome.declarativeNetRequest.Rule[]> } {
    return (
      globalThis as unknown as {
        chrome: { declarativeNetRequest: { getDynamicRules: () => Promise<chrome.declarativeNetRequest.Rule[]> } };
      }
    ).chrome.declarativeNetRequest;
  }

  it("resolves and logs when the rules engine throws instead of rejecting", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    dnr().getDynamicRules = () => Promise.reject(new Error("DNR exploded"));

    mock.data.set("active_session", {
      kind: "manual",
      id: "s1",
      preset_id: null,
      mode: "blocklist",
      started_at: new Date().toISOString(),
      planned_duration_sec: 3600,
      status: "active",
      ended_at: null,
      blocklist_snapshot: ["example.com"],
      whitelist_snapshot: [],
    });

    await expect(worker.requestReconcile()).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith("[FocusBlocker] Reconcile pass failed:", expect.any(Error));
    errorSpy.mockRestore();
  });

  it("keeps reconciling on later triggers after a failed pass", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let fail = true;
    dnr().getDynamicRules = async () => {
      if (fail) throw new Error("DNR down");
      return [];
    };

    mock.data.set("active_session", null);
    await worker.requestReconcile();
    expect(errorSpy).toHaveBeenCalled();

    fail = false;
    await expect(worker.requestReconcile()).resolves.toBeUndefined();
    errorSpy.mockRestore();
  });

  it("does not commit active_session for a scheduled session when rule installation fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const chromeDnr = (
      globalThis as unknown as {
        chrome: {
          declarativeNetRequest: {
            updateDynamicRules: (opts: unknown) => Promise<void>;
          };
        };
      }
    ).chrome.declarativeNetRequest;
    chromeDnr.updateDynamicRules = async (opts: unknown) => {
      const addRules = (opts as { addRules?: unknown[] })?.addRules ?? [];
      if (addRules.length > 0) {
        throw new Error("Simulated DNR rejection");
      }
    };

    const now = new Date();
    const startMin = now.getHours() * 60 + now.getMinutes();
    const endMin = (startMin + 60) % (24 * 60);
    const fmt = (m: number) =>
      `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

    mock.data.set("blocklist", [{ id: 1, domain: "example.com" }]);
    mock.data.set("schedules", [
      {
        id: "sched-1",
        start_time: fmt(startMin),
        end_time: fmt(endMin === 0 ? 1439 : endMin),
        mode: "blocklist",
        days_of_week: [now.getDay()],
        ends_on: null,
      },
    ]);

    await worker.requestReconcile();
    expect(mock.data.get("active_session") ?? null).toBeNull();
    expect(mock.dnrRules).toHaveLength(0);
    errorSpy.mockRestore();
  });

  it("does not commit active_session for syncNativePolicy when rule installation fails or list is oversized", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const oversized = Array.from({ length: worker.MAX_STORED_LIST_ENTRIES + 1 }, (_, i) => `s${i}.example.com`);

    await worker.syncNativePolicy({
      active: true,
      mode: "blocklist",
      expires_at: new Date(Date.now() + 1200_000).toISOString(),
      blocklist: oversized,
      whitelist: [],
    });
    expect(mock.data.get("active_session") ?? null).toBeNull();

    const chromeDnr = (
      globalThis as unknown as {
        chrome: {
          declarativeNetRequest: {
            updateDynamicRules: (opts: unknown) => Promise<void>;
          };
        };
      }
    ).chrome.declarativeNetRequest;
    chromeDnr.updateDynamicRules = async (opts: unknown) => {
      const addRules = (opts as { addRules?: unknown[] })?.addRules ?? [];
      if (addRules.length > 0) {
        throw new Error("Simulated DNR rejection");
      }
    };

    await worker.syncNativePolicy({
      active: true,
      mode: "blocklist",
      expires_at: new Date(Date.now() + 1200_000).toISOString(),
      blocklist: ["example.com"],
      whitelist: [],
    });
    expect(mock.data.get("active_session") ?? null).toBeNull();
    expect(mock.dnrRules).toHaveLength(0);
    errorSpy.mockRestore();
  });
});
