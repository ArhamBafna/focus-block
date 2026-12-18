import React, { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";

class ErrorBoundary extends React.Component<{children: React.ReactNode}, {hasError: boolean, error: unknown}> {
  constructor(props: {children: React.ReactNode}) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: unknown) {
    return { hasError: true, error };
  }

  render() {
    if (this.state.hasError) {
      const detail =
        this.state.error instanceof Error
          ? this.state.error.message
          : String(this.state.error);
      return (
        <div style={{ padding: 16, color: "var(--color-error-text)", background: "var(--color-background)", height: "100%", boxSizing: "border-box", display: "flex", flexDirection: "column", gap: 8, fontFamily: "var(--font-sans)" }}>
          <h3 style={{ margin: 0, color: "var(--color-vast)", fontFamily: "var(--font-serif)", fontSize: 16 }}>Extension Error</h3>
          <p style={{ color: "var(--color-neutral-500)", margin: 0, fontSize: 12 }}>An unexpected error occurred in the popup.</p>
          <pre style={{ padding: 8, background: "var(--color-surface)", border: "1px solid var(--color-lumen-dark)", borderRadius: "var(--radius-control)", overflow: "auto", fontSize: 11, flex: 1 }}>{detail}</pre>
          <button type="button" className="btn-primary" onClick={() => window.location.reload()} style={{ padding: "6px 14px", background: "var(--color-vast)", color: "var(--color-lumen)", border: "none", borderRadius: "var(--radius-pill)", cursor: "pointer", fontSize: 12, fontWeight: 600, alignSelf: "flex-start" }}>Reload</button>
        </div>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>
);
