import { Warning } from "@phosphor-icons/react/Warning";

interface ServiceStatusNoticeProps {
  unreachable: boolean;
  degraded: boolean;
  error: string | null;
  sessionActive: boolean;
  sessionActiveMessage: string;
  onRetry: () => void;
}

const retryButtonStyle: React.CSSProperties = {
  padding: "6px 14px",
  fontSize: "12px",
  fontWeight: 600,
  fontFamily: "var(--font-sans)",
  background: "var(--color-vast)",
  color: "var(--color-lumen)",
  border: "none",
  borderRadius: "var(--radius-pill)",
  cursor: "pointer",
  whiteSpace: "nowrap",
  flexShrink: 0,
};

/**
 * Renders an honest service-unreachable or degraded banner with a Retry action,
 * or the session-lock banner when an active session is confirmed.
 */
export function ServiceStatusNotice({
  unreachable,
  degraded,
  error,
  sessionActive,
  sessionActiveMessage,
  onRetry,
}: ServiceStatusNoticeProps) {
  if (unreachable) {
    return (
      <div
        role="alert"
        style={{
          marginBottom: "14px",
          padding: "10px 14px",
          background: "var(--color-warning-bg)",
          border: "1px solid var(--color-warning-border)",
          borderRadius: "var(--radius-control)",
          fontSize: "13px",
          color: "var(--color-warning-text)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "12px",
        }}
      >
        <div style={{ display: "flex", alignItems: "flex-start", gap: "10px", minWidth: 0 }}>
          <Warning size={16} weight="bold" color="var(--color-warning-icon)" style={{ flexShrink: 0, marginTop: "2px" }} />
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 600 }}>Service unreachable</div>
            <div style={{ fontSize: "12px", color: "var(--color-warning-text)", marginTop: "2px" }}>
              {error
                ? `FocusBlock service could not be reached (${error}).`
                : "FocusBlock service is not running. Start it and retry."}
            </div>
          </div>
        </div>
        <button type="button" className="btn-primary" onClick={onRetry} style={retryButtonStyle}>
          Retry
        </button>
      </div>
    );
  }

  return (
    <>
      {degraded && (
        <div
          role="status"
          style={{
            marginBottom: "12px",
            padding: "10px 14px",
            background: "var(--color-warning-bg)",
            border: "1px solid var(--color-warning-border)",
            borderRadius: "var(--radius-control)",
            fontSize: "12px",
            color: "var(--color-warning-text)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
          }}
        >
          <span style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
            <Warning size={16} weight="bold" color="var(--color-warning-icon)" style={{ flexShrink: 0 }} />
            <span>Connection to the service was lost. Showing the last known state — retrying.</span>
          </span>
          <button type="button" className="btn-primary" onClick={onRetry} style={retryButtonStyle}>
            Retry
          </button>
        </div>
      )}

      {sessionActive && (
        <div
          role="status"
          style={{
            marginBottom: "12px",
            padding: "10px 14px",
            background: "var(--color-error-bg)",
            border: "1px solid var(--color-error-border)",
            borderRadius: "var(--radius-control)",
            fontSize: "12px",
            color: "var(--color-error-text)",
          }}
        >
          {sessionActiveMessage}
        </div>
      )}
    </>
  );
}
