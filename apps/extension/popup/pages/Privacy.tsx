import { ArrowLeft } from "@phosphor-icons/react";
import { Link } from "react-router-dom";

const sectionStyle: React.CSSProperties = {
  marginBottom: "14px",
  padding: "12px 14px",
  background: "var(--color-surface)",
  border: "1px solid var(--color-lumen-dark)",
  borderRadius: "var(--radius-card)",
};

const headingStyle: React.CSSProperties = {
  fontSize: "13px",
  fontWeight: 700,
  color: "var(--color-vast)",
  margin: "0 0 6px",
};

const bodyStyle: React.CSSProperties = {
  fontSize: "12px",
  color: "var(--color-neutral-500)",
  lineHeight: 1.55,
  margin: 0,
};

const listItemStyle: React.CSSProperties = {
  fontSize: "12px",
  color: "var(--color-neutral-500)",
  lineHeight: 1.55,
};

export default function Privacy() {
  return (
    <div style={{ padding: "var(--page-padding)", maxWidth: "var(--page-max-width)" }}>
      {/* Header */}
      <div style={{ marginBottom: "16px" }}>
        <Link
          to="/settings"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "4px",
            fontSize: "11px",
            fontWeight: 600,
            color: "var(--color-neutral-500)",
            textDecoration: "none",
            marginBottom: "8px",
          }}
        >
          <ArrowLeft size={12} weight="bold" />
          Settings
        </Link>
        <h1 style={{ fontFamily: "var(--font-serif)", fontSize: "22px", fontWeight: 700, color: "var(--color-vast)", margin: 0, letterSpacing: "-0.3px" }}>
          Privacy
        </h1>
        <p style={{ margin: "4px 0 0", fontSize: "12px", color: "var(--color-neutral-500)" }}>
          What FocusBlock does — and does not do — with data.
        </p>
      </div>

      <div style={sectionStyle}>
        <h2 style={headingStyle}>No Servers. No Accounts. No Analytics.</h2>
        <p style={bodyStyle}>
          FocusBlock has no accounts, no servers and no analytics. What it records
          about your focus sessions stays on this computer, and nothing is sent
          anywhere.
        </p>
      </div>

      <div style={sectionStyle}>
        <h2 style={headingStyle}>What This Records</h2>
        <ul style={{ margin: "0", paddingLeft: "18px" }}>
          <li style={listItemStyle}>Your Blocklist and Allowlist</li>
          <li style={listItemStyle}>Temporary allow exceptions</li>
          <li style={listItemStyle}>Schedule windows you configure</li>
          <li style={listItemStyle}>Start and end times of your own sessions</li>
          <li style={listItemStyle}>Stop-challenge settings</li>
        </ul>
        <p style={{ ...bodyStyle, marginTop: "6px" }}>
          Not recorded: page contents, the pages you visit, search terms,
          keystrokes, or anything on a site you did not block.
        </p>
      </div>

      <div style={sectionStyle}>
        <h2 style={headingStyle}>Where It Lives</h2>
        <p style={bodyStyle}>
          On its own, everything stays in Chrome's storage inside your profile.
          With the desktop app installed, the extension gives your Blocklist and
          Allowlist to the desktop program on this same computer, so a session
          started in either place applies in both. That copy lives in a database
          the background service reads, at %ProgramData%\FocusBlock. The transfer
          is inside this computer; nothing crosses a network.
        </p>
      </div>

      <div style={sectionStyle}>
        <h2 style={headingStyle}>Who Can Read It</h2>
        <p style={bodyStyle}>
          Browser storage is readable by any program running as your Windows
          user. The database sits in a folder the installer restricts to the
          Windows system account and administrators — which means that on a
          shared computer, another administrator account can read your focus
          history.
        </p>
      </div>

      <div style={sectionStyle}>
        <h2 style={headingStyle}>How the Permissions Are Used</h2>
        <p style={bodyStyle}>
          <strong>Block sites</strong> — network rules that redirect blocked
          sites during a session; host access to all sites is needed because you
          may block any site. <strong>Storage</strong> — keeps your lists and
          settings on this device. <strong>Alarms</strong> — ends sessions and
          activates schedules on time. <strong>Native messaging</strong> — talks
          to the FocusBlock desktop program on this computer, and to nothing
          else. The extension never reads page contents or monitors activity
          beyond enforcing your own block rules.
        </p>
      </div>

      <div style={sectionStyle}>
        <h2 style={headingStyle}>What Leaves This Computer</h2>
        <p style={bodyStyle}>
          Nothing. No analytics, no crash reports, no update checks, no
          advertising, and no font or script requests to any outside service.
        </p>
      </div>

      <div style={sectionStyle}>
        <h2 style={headingStyle}>Retention and Deletion</h2>
        <p style={bodyStyle}>
          Data is kept only until you remove it: clear history from the History
          tab, remove sites from the Block/Allowlist tabs, delete schedules
          anytime. Uninstalling the extension removes the browser copy. The
          machine-wide database belongs to the desktop app, so it is removed by
          uninstalling that app — not by uninstalling the extension.
        </p>
      </div>

      <div style={sectionStyle}>
        <h2 style={headingStyle}>Contact</h2>
        <p style={bodyStyle}>
          Questions? Open an issue at
          <br />
          <a
            href="https://github.com/ArhamBafna/focus-block/issues"
            target="_blank"
            rel="noreferrer"
            style={{ color: "var(--color-fathom)", fontWeight: 600, textDecoration: "underline" }}
          >
            github.com/ArhamBafna/focus-block/issues
          </a>
        </p>
      </div>
    </div>
  );
}
