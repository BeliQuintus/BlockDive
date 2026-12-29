import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
  componentStack: string | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    error: null,
    componentStack: null,
  };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    this.setState({
      error,
      componentStack: info.componentStack ?? null,
    });
  }

  handleReload = (): void => {
    this.setState({ error: null, componentStack: null });
    if (typeof window !== 'undefined' && window.location) {
      window.location.reload();
    }
  };

  render(): ReactNode {
    const { error, componentStack } = this.state;
    if (!error) {
      return this.props.children;
    }

    return (
      <div
        role="alert"
        style={{
          padding: '24px',
          margin: '24px',
          borderRadius: '8px',
          border: '1px solid #f87171',
          background: '#1e293b',
          color: '#f8fafc',
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
          fontSize: '12.5px',
          lineHeight: 1.5,
          overflow: 'auto',
          maxHeight: 'calc(100vh - 48px)',
        }}
      >
        <h2 style={{ margin: '0 0 8px', fontSize: '15px', color: '#f87171' }}>
          Code Flow Explorer failed to render
        </h2>
        <p style={{ margin: '0 0 12px', color: '#e2e8f0' }}>{error.message || String(error)}</p>
        {(error.stack || componentStack) && (
          <pre
            style={{
              margin: '0 0 16px',
              padding: '12px',
              borderRadius: '6px',
              background: '#0f172a',
              color: '#cbd5e1',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              fontSize: '11.5px',
            }}
          >
            {[error.stack, componentStack].filter(Boolean).join('\n\n')}
          </pre>
        )}
        <button
          type="button"
          onClick={this.handleReload}
          style={{
            background: '#0f172a',
            color: '#38bdf8',
            border: '1px solid #475569',
            borderRadius: '4px',
            padding: '6px 14px',
            cursor: 'pointer',
            fontSize: '12px',
          }}
        >
          Reload
        </button>
      </div>
    );
  }
}
