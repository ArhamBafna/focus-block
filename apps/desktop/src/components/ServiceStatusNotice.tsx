interface ServiceStatusNoticeProps {
  unreachable: boolean;
  degraded: boolean;
  error: string | null;
  sessionActive: boolean;
  sessionActiveMessage: string;
  onRetry: () => void;
}

const retryButtonStyle: React.CSSProperties = {
  padding: "5px 12px",
  fontSize: "12px",
  fontWeight: 600,
  fontFamily: "var(--font-sans)",
  background: "var(--color-vast)",
  color: "var(--color-lumen)",
  border: "none",
  borderRadius: "var(--radius-md)",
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
          background: "var(--color-glow-soft)",
          border: "1px solid var(--color-glow)",
          borderRadius: "var(--radius-md)",
          fontSize: "13px",
          color: "var(--color-vast)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "12px",
        }}
      >
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 600 }}>Service unreachable</div>
          <div style={{ fontSize: "12px", color: "var(--color-neutral-600)", marginTop: "2px" }}>
            {error
              ? `FocusBlock service could not be reached (${error}).`
              : "FocusBlock service is not running. Start it and retry."}
          </div>
        </div>
        <button type="button" onClick={onRetry} style={retryButtonStyle}>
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
            background: "var(--color-glow-soft)",
            border: "1px solid var(--color-glow)",
            borderRadius: "var(--radius-md)",
            fontSize: "12px",
            color: "var(--color-vast)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
          }}
        >
          <span>Connection to the service was lost. Showing the last known state — retrying.</span>
          <button type="button" onClick={onRetry} style={retryButtonStyle}>
            Retry
          </button>
        </div>
      )}

      {sessionActive && (
        <div
          role="status"
          style={{
            marginBottom: "12px",
            padding: "8px 12px",
            background: "var(--color-pulse-soft)",
            border: "1px solid var(--color-pulse)",
            borderRadius: "8px",
            fontSize: "12px",
            color: "var(--color-pulse)",
          }}
        >
          {sessionActiveMessage}
        </div>
      )}
    </>
  );
}
