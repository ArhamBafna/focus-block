import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { Topbar } from "../App";
import { IdleStartControls, ModeDescription } from "../pages/Home";
import Blocklists from "../pages/Blocklists";
import Whitelist, { TemporaryAllowModal } from "../pages/Whitelist";
import Schedule from "../pages/Schedule";
import History from "../pages/History";
import Settings, { Toggle } from "../pages/Settings";
import Privacy from "../pages/Privacy";
import { ListLoadError } from "../components/LoadState";

describe("Extension popup 380px layout, wrapping, transitions, and initial states", () => {
  it("renders all 6 nav items inside a non-scrolling 380px grid header", () => {
    const html = renderToStaticMarkup(
      React.createElement(MemoryRouter, null, React.createElement(Topbar)),
    );
    for (const label of ["Focus", "Block", "Allowlist", "Schedule", "History", "Settings"]) {
      expect(html).toContain(`title="${label}"`);
      expect(html).toContain(`>${label}<`);
    }
    expect(html).toContain("grid-template-columns:repeat(6, minmax(0, 1fr))");
    expect(html).not.toContain("min-width:66px");
    expect(html).not.toContain("min-width:50px");
  });

  it("renders visible mode descriptions without hover-only text or nowrap overflow", () => {
    const defaultHtml = renderToStaticMarkup(
      React.createElement(ModeDescription, { mode: null }),
    );
    const lockdownHtml = renderToStaticMarkup(
      React.createElement(ModeDescription, { mode: "lockdown" }),
    );
    const blocklistHtml = renderToStaticMarkup(
      React.createElement(ModeDescription, { mode: "blocklist" }),
    );

    expect(defaultHtml).toContain("Focus blocks your Blocklist. Lockdown allows only your Allowlist.");
    expect(defaultHtml).not.toContain("hover over button for details");
    expect(lockdownHtml).toContain("Block all sites except those in your Allowlist for a set time.");
    expect(lockdownHtml).not.toContain("white-space:nowrap");
    expect(blocklistHtml).toContain("Block sites in your Blocklist for a set time.");
    expect(blocklistHtml).not.toContain("white-space:nowrap");
  });

  it("renders 1-step inline duration start controls with Focus and Lockdown buttons", () => {
    const html = renderToStaticMarkup(
      React.createElement(IdleStartControls, {
        durationInput: "25",
        onDurationChange: vi.fn(),
        actionError: null,
        isSubmitting: false,
        activeModeHint: null,
        onModeHintChange: vi.fn(),
        onStartSession: vi.fn(),
      }),
    );

    expect(html).toContain('aria-label="Session duration in minutes"');
    expect(html).toContain('value="25"');
    expect(html).toContain(">Focus</button>");
    expect(html).toContain(">Lockdown</button>");
    expect(html).toContain('aria-describedby="mode-description"');
    expect(html).not.toContain(">Start</button>");
  });

  it("renders loading states instead of flashing empty copy before initial fetch resolves", () => {
    const blocklistsHtml = renderToStaticMarkup(React.createElement(Blocklists));
    expect(blocklistsHtml).toContain("Loading…");
    expect(blocklistsHtml).not.toContain("No domains yet");

    const whitelistHtml = renderToStaticMarkup(React.createElement(Whitelist));
    expect(whitelistHtml).toContain("Loading…");
    expect(whitelistHtml).not.toContain("No allowed sites yet");

    const scheduleHtml = renderToStaticMarkup(React.createElement(Schedule));
    expect(scheduleHtml).toContain("Loading…");
    expect(scheduleHtml).not.toContain("No schedules yet");

    const historyHtml = renderToStaticMarkup(React.createElement(History));
    expect(historyHtml).toContain("Loading…");
    expect(historyHtml).not.toContain("No sessions yet");

    const settingsHtml = renderToStaticMarkup(React.createElement(Settings));
    expect(settingsHtml).toContain("Loading…");
  });

  it("renders ListLoadError with alert role and Retry action", () => {
    const html = renderToStaticMarkup(
      React.createElement(ListLoadError, { message: "Storage read failed", onRetry: vi.fn() }),
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("Storage read failed");
    expect(html).toContain(">Retry</button>");
  });

  it("renders Whitelist temporary allow modal with confirm-backdrop and confirm-dialog transitions", () => {
    const attempt = {
      attempt_id: "att-1",
      wait_sec: 10,
      ready_at: Date.now() + 10_000,
      used_count: 0,
      max_count: 3,
      remaining_count: 3,
    };

    const waitHtml = renderToStaticMarkup(
      React.createElement(TemporaryAllowModal, {
        step: "wait",
        attempt,
        waitRemainingSec: 10,
        domain: "",
        durationValue: 15,
        durationUnit: "minutes",
        reason: "",
        error: null,
        submitting: false,
        onDomainChange: vi.fn(),
        onDurationValueChange: vi.fn(),
        onDurationUnitChange: vi.fn(),
        onReasonChange: vi.fn(),
        onCancel: vi.fn(),
        onSubmit: vi.fn(),
      }),
    );
    expect(waitHtml).toContain("confirm-backdrop");
    expect(waitHtml).toContain("confirm-dialog");

    const formHtml = renderToStaticMarkup(
      React.createElement(TemporaryAllowModal, {
        step: "form",
        attempt,
        waitRemainingSec: 0,
        domain: "github.com",
        durationValue: 15,
        durationUnit: "minutes",
        reason: "Docs",
        error: null,
        submitting: false,
        onDomainChange: vi.fn(),
        onDurationValueChange: vi.fn(),
        onDurationUnitChange: vi.fn(),
        onReasonChange: vi.fn(),
        onCancel: vi.fn(),
        onSubmit: vi.fn(),
      }),
    );
    expect(formHtml).toContain("confirm-backdrop");
    expect(formHtml).toContain("confirm-dialog");
    expect(waitHtml).toContain('role="dialog"');
    expect(waitHtml).toContain('aria-modal="true"');
    expect(formHtml).toContain('role="dialog"');
    expect(formHtml).toContain('aria-modal="true"');
  });

  it("renders Privacy issues link opening in a new tab with rel=noreferrer", () => {
    const html = renderToStaticMarkup(
      React.createElement(MemoryRouter, null, React.createElement(Privacy)),
    );
    expect(html).toMatch(
      /<a[^>]*href="https:\/\/github\.com\/ArhamBafna\/focus-block\/issues"[^>]*target="_blank"[^>]*rel="noreferrer"[^>]*>github\.com\/ArhamBafna\/focus-block\/issues<\/a>/,
    );
  });

  it("renders Settings Toggle switches with role=switch, aria-checked, and aria-label", () => {
    const html = renderToStaticMarkup(
      React.createElement(Toggle, {
        checked: true,
        ariaLabel: "Require stop challenge in Lockdown sessions",
        onChange: vi.fn(),
      }),
    );
    expect(html).toContain('type="button"');
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('aria-label="Require stop challenge in Lockdown sessions"');
  });
});
