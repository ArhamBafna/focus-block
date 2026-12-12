/**
 * Extension domain normalization: input accepted here is later turned into
 * DNR rules, so anything that would break `updateDynamicRules` must be
 * rejected before it is stored.
 */

import { describe, expect, it } from "vitest";
import { isValidStoredDomain, normalizeDomain } from "../ipc";

describe("normalizeDomain (extension)", () => {
  it("normalizes browser site input without desktop service", () => {
    expect(normalizeDomain("HTTPS://www.YouTube.com/watch?v=1")).toBe("youtube.com");
    expect(normalizeDomain("example.com:8080")).toBe("example.com");
  });

  it("enforces the four-character wildcard floor and keeps *google.com as wildcard", () => {
    expect(normalizeDomain("*game")).toBe("*game");
    expect(normalizeDomain("*google.com")).toBe("*google.com");
    expect(normalizeDomain("*e")).toBeNull();
    expect(normalizeDomain("*abc")).toBeNull();
    expect(normalizeDomain("not a site")).toBeNull();
    expect(normalizeDomain("*game*")).toBeNull();

    expect(isValidStoredDomain("*game")).toBe(true);
    expect(isValidStoredDomain("*google.com")).toBe(true);
    expect(isValidStoredDomain("*e")).toBe(false);
    expect(isValidStoredDomain("*abc")).toBe(false);
  });
});
