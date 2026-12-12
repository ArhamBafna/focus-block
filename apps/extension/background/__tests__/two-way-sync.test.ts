/**
 * Chrome -> desktop two-way sync tests.
 *
 * The popup owns no authoritative list: every edit must reach the desktop
 * service, and an edit made while the service is down must survive until it
 * comes back. These tests pin the queue, its chronological replay, and the
 * session lock that keeps an active focus session from being loosened.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installChromeMock, type ChromeMockHandles } from "./chrome-mock";
import type { PendingSyncAction } from "../service-worker";

let mock: ChromeMockHandles;
let sw: typeof import("../service-worker");

const SESSION_ERROR = "Cannot remove blocked sites while a focus session is active";

beforeEach(async () => {
  vi.resetModules();
  mock = installChromeMock();
  sw = await import("../service-worker");
});

afterEach(() => {
  vi.useRealTimers();
});

function rawGet<T>(key: string): T | undefined {
  return mock.data.get(key) as T | undefined;
}

function rawSet(key: string, value: unknown): void {
  mock.data.set(key, value);
}

function port() {
  const opened = mock.nativePorts.at(-1);
  if (!opened) throw new Error("no native port was opened");
  return opened;
}

function queue(): PendingSyncAction[] {
  return rawGet<PendingSyncAction[]>("pending_sync_actions") ?? [];
}

function domains(key: string): string[] {
  return ((rawGet<{ id: number; domain: string }[]>(key)) ?? []).map((entry) => entry.domain);
}

/** Answer the next service-request the worker posted, keeping policy pushes intact. */
function replyOk(data: unknown = { kind: "unit", value: null }) {
  port().emitMessage({ status: "Ok", data });
}

function replyError(message: string) {
  port().emitMessage({ status: "Err", message });
}

function serviceRequests(): Record<string, unknown>[] {
  return port().messages
    .filter((message): message is Record<string, unknown> =>
      Boolean(message) && (message as Record<string, unknown>).type === "service-request"
    )
    .map((message) => (message as { request: Record<string, unknown> }).request);
}

describe("two-way site list sync", () => {
  it("applies an add optimistically and queues it when the native port is closed", async () => {
    port().disconnect("native host has exited");

    const response = await mock.emitRuntimeMessage({
      type: "list:add-blocklist",
      domain: "youtube.com",
    });

    expect(response).toMatchObject({ ok: true });
    expect(domains("blocklist")).toEqual(["youtube.com"]);
    const pending = queue();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      type: "add_blocklist",
      domain: "youtube.com",
    });
    expect(typeof pending[0].id).toBe("string");
    expect(typeof pending[0].timestamp).toBe("number");
  });

  it("replays queued edits in timestamp order with client_ts and clears acknowledged ones", async () => {
    const earlier = Date.now() - 2000;
    rawSet("pending_sync_actions", [
      { id: "c", type: "remove_blocklist", domain: "reddit.com", timestamp: earlier + 2 },
      { id: "b", type: "add_whitelist", domain: "mail.example", timestamp: earlier + 1 },
      { id: "d", type: "remove_whitelist", domain: "docs.example", timestamp: earlier + 3 },
      { id: "a", type: "add_blocklist", domain: "youtube.com", timestamp: earlier },
    ]);

    const flushing = sw.flushPendingSyncActions();
    await vi.waitFor(() => expect(serviceRequests()).toHaveLength(1));
    expect(serviceRequests()[0]).toEqual({
      cmd: "AddBlocklist",
      data: { domain: "youtube.com", client_ts: earlier },
    });

    // Only the first request is answered; the second is sent next.
    replyOk({ kind: "id", value: 1 });
    await vi.waitFor(() => expect(serviceRequests()).toHaveLength(2));
    expect(serviceRequests()[1]).toEqual({
      cmd: "AddWhitelist",
      data: { domain: "mail.example", client_ts: earlier + 1 },
    });
    expect(queue().map((action) => action.domain)).toEqual([
      "reddit.com",
      "mail.example",
      "docs.example",
    ]);

    replyOk({ kind: "id", value: 2 });
    await vi.waitFor(() => expect(serviceRequests()).toHaveLength(3));
    expect(serviceRequests()[2]).toEqual({
      cmd: "RemoveBlocklistDomain",
      data: { domain: "reddit.com", client_ts: earlier + 2 },
    });

    replyOk();
    await vi.waitFor(() => expect(serviceRequests()).toHaveLength(4));
    expect(serviceRequests()[3]).toEqual({
      cmd: "RemoveWhitelistDomain",
      data: { domain: "docs.example", client_ts: earlier + 3 },
    });

    replyOk();
    await flushing;
    expect(queue()).toHaveLength(0);
  });

  it("reverts the optimistic edit and surfaces the session lock message", async () => {
    rawSet("blocklist", [{ id: 1, domain: "youtube.com" }]);

    const promise = mock.emitRuntimeMessage({
      type: "list:remove-blocklist",
      id: 1,
      domain: "youtube.com",
    });
    await vi.waitFor(() => expect(serviceRequests()).toHaveLength(1));
    replyError(SESSION_ERROR);

    const response = await promise;
    expect(response).toMatchObject({
      ok: false,
      error: SESSION_ERROR,
    });
    expect(domains("blocklist")).toEqual(["youtube.com"]);
    expect(queue()).toHaveLength(0);
  });

  it("keeps a pending edit when the service is unreachable", async () => {
    port().disconnect("native host has exited");
    rawSet("pending_sync_actions", [
      {
        id: "pending-1",
        type: "remove_blocklist",
        domain: "youtube.com",
        timestamp: Date.now(),
      },
    ]);

    await sw.flushPendingSyncActions();

    expect(queue()).toHaveLength(1);
  });

  it("flushes the queue when a native port reconnects", async () => {
    rawSet("pending_sync_actions", [
      {
        id: "offline-1",
        type: "add_blocklist",
        domain: "offline.example",
        timestamp: Date.now(),
      },
    ]);
    port().disconnect("native host has exited");

    sw.connectNativePolicyPort();
    await vi.waitFor(() => expect(serviceRequests()).toHaveLength(1));
    replyOk({ kind: "id", value: 1 });

    await vi.waitFor(() => expect(queue()).toHaveLength(0));
  });

  it("does not let a pushed desktop snapshot overwrite an unsynced edit", async () => {
    rawSet("blocklist", [{ id: 1, domain: "local-only.example" }]);
    rawSet("pending_sync_actions", [
      {
        id: "pending-1",
        type: "add_blocklist",
        domain: "local-only.example",
        timestamp: Date.now(),
      },
    ]);

    await sw.syncNativePolicy({
      active: false,
      blocklist: ["desktop.example"],
      whitelist: [],
    });

    expect(domains("blocklist")).toEqual(["local-only.example"]);
  });

  it("drains rapid additions sequentially in a single flush loop without stalling", async () => {
    const firstPromise = mock.emitRuntimeMessage({
      type: "list:add-blocklist",
      domain: "first.example",
    });

    // Wait until the first request is dispatched over native port
    await vi.waitFor(() => expect(serviceRequests()).toHaveLength(1));

    // While first request is in-flight, emit a second rapid addition
    const secondPromise = mock.emitRuntimeMessage({
      type: "list:add-blocklist",
      domain: "second.example",
    });

    // Reply to first request
    replyOk({ kind: "id", value: 1 });

    // The drain loop must automatically pick up and dispatch the second request
    await vi.waitFor(() => expect(serviceRequests()).toHaveLength(2));
    expect(serviceRequests()[1]).toEqual({
      cmd: "AddBlocklist",
      data: { domain: "second.example", client_ts: expect.any(Number) },
    });

    // Reply to second request
    replyOk({ kind: "id", value: 2 });

    await Promise.all([firstPromise, secondPromise]);
    expect(queue()).toHaveLength(0);
  });

  it("rejects whitelist removal immediately when a focus session is active", async () => {
    rawSet("active_session", {
      kind: "manual",
      id: "active-1",
      preset_id: null,
      status: "active",
      ended_at: null,
      mode: "blocklist",
      started_at: new Date().toISOString(),
      planned_duration_sec: 1800,
      blocklist_snapshot: [],
      whitelist_snapshot: ["allowed.example"],
    });
    rawSet("whitelist", [{ id: 1, domain: "allowed.example" }]);

    const response = await mock.emitRuntimeMessage({
      type: "list:remove-whitelist",
      id: 1,
      domain: "allowed.example",
    });

    expect(response).toMatchObject({
      ok: false,
      error: "Cannot change allowed sites while a focus session is active",
    });
    expect(domains("whitelist")).toEqual(["allowed.example"]);
    expect(queue()).toHaveLength(0);
  });

  it("rejects a concurrent site list edit when startSession acquires the lock first", async () => {
    port().disconnect("native host has exited");
    rawSet("blocklist", [{ id: 1, domain: "youtube.com" }]);

    // Pause startSession inside withLock before it writes active_session so
    // active_session is still unset when the concurrent list edit arrives.
    const originalUpdate = chrome.declarativeNetRequest.updateDynamicRules.bind(
      chrome.declarativeNetRequest
    );
    let releaseDnr!: () => void;
    let dnrEntered!: () => void;
    const dnrReached = new Promise<void>((resolve) => {
      dnrEntered = resolve;
    });
    const dnrGate = new Promise<void>((resolve) => {
      releaseDnr = resolve;
    });
    (
      chrome.declarativeNetRequest as {
        updateDynamicRules: typeof originalUpdate;
      }
    ).updateDynamicRules = async (options) => {
      dnrEntered();
      await dnrGate;
      await originalUpdate(options);
    };

    const startPromise = sw.startSession("blocklist", 25);
    await dnrReached;

    const removePromise = mock.emitRuntimeMessage({
      type: "list:remove-blocklist",
      id: 1,
      domain: "youtube.com",
    });

    // Let mutateSiteList progress to its pre-lock check (buggy) or lock queue (fixed).
    await Promise.resolve();
    await Promise.resolve();

    releaseDnr();
    await startPromise;

    const response = await removePromise;
    expect(response).toMatchObject({
      ok: false,
      error: SESSION_ERROR,
    });
    expect(domains("blocklist")).toEqual(["youtube.com"]);
    expect(queue()).toHaveLength(0);
  });

  it("ignores legacy untagged Ok native replies instead of acknowledging the queued mutation", async () => {
    vi.useFakeTimers();
    const pendingPromise = mock.emitRuntimeMessage({
      type: "list:add-blocklist",
      domain: "untagged.example",
    });

    await vi.waitFor(() => expect(serviceRequests()).toHaveLength(1));

    // Untagged Ok reply must not settle the in-flight request; it times out as retryable.
    port().emitMessage({ status: "Ok", data: 1 });
    await vi.advanceTimersByTimeAsync(5500);
    await pendingPromise;

    expect(queue()).toHaveLength(1);
    expect(queue()[0].domain).toBe("untagged.example");
  });
});
