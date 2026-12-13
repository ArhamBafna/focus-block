import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Whitelist, {
  hasExpiredTemporaryAllow,
  shouldRefreshWhitelistOnStorageChange,
} from "../Whitelist";

describe("Whitelist temporary allow refresh", () => {
  it("detects expired temporary allows for worker-backed refresh", () => {
    expect(hasExpiredTemporaryAllow([], 1000)).toBe(false);
    expect(hasExpiredTemporaryAllow([{ expires_at: 2000 }], 1000)).toBe(false);
    expect(hasExpiredTemporaryAllow([{ expires_at: 1000 }], 1000)).toBe(true);
    expect(hasExpiredTemporaryAllow([{ expires_at: 2000 }, { expires_at: 500 }], 1000)).toBe(true);
  });

  it("refreshes on local storage updates to whitelist, temporary_allowlist, or active_session", () => {
    expect(shouldRefreshWhitelistOnStorageChange({ temporary_allowlist: {} }, "local")).toBe(true);
    expect(shouldRefreshWhitelistOnStorageChange({ whitelist: {} }, "local")).toBe(true);
    expect(shouldRefreshWhitelistOnStorageChange({ active_session: {} }, "local")).toBe(true);
    expect(shouldRefreshWhitelistOnStorageChange({ history: {} }, "local")).toBe(false);
    expect(shouldRefreshWhitelistOnStorageChange({ temporary_allowlist: {} }, "sync")).toBe(false);
  });

  it("renders cleanly without browser globals during SSR", () => {
    const html = renderToStaticMarkup(React.createElement(Whitelist));
    expect(html).toContain("Allowlist");
  });
});
