import React from 'react';
import { retryFailedChunks } from '../utils/lazyChunk';

interface Props {
  children?: React.ReactNode;
  /** Shown in the console so a failure can be traced to the part that broke. */
  label?: string;
  /** Extra classes for the fallback card (margins to match the part it replaces). */
  className?: string;
  /** When set, the fallback also shows a Dismiss button (e.g. closes the modal that failed). */
  onDismiss?: () => void;
}

interface State {
  error: Error | null;
}

/**
 * Renders its children unchanged. If they throw while rendering, shows a small
 * "This part failed to display" card with Retry instead of blanking the whole window.
 */
export class ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    console.error(`[ErrorBoundary${this.props.label ? `: ${this.props.label}` : ''}]`, error, info?.componentStack);
  }

  private dismiss = () => {
    this.setState({ error: null });
    this.props.onDismiss?.();
  };

  private retry = () => {
    retryFailedChunks();
    this.setState({ error: null });
  };

  render(): React.ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <div
        role="alert"
        className={`flex items-center gap-2.5 px-3 py-2 rounded-lg border border-rose-500/30 bg-rose-500/10 text-[12.5px] text-rose-200 ${
          this.props.className || 'my-2'
        }`}
      >
        <span className="flex-1 min-w-0 truncate" title={this.state.error.message}>
          This part failed to display.
        </span>
        <button
          type="button"
          onClick={this.retry}
          className="shrink-0 px-2 py-0.5 rounded bg-white/[0.08] hover:bg-white/[0.16] text-[12px] text-slate-100"
        >
          Retry
        </button>
        {this.props.onDismiss && (
          <button
            type="button"
            onClick={this.dismiss}
            className="shrink-0 px-2 py-0.5 rounded bg-white/[0.08] hover:bg-white/[0.16] text-[12px] text-slate-100"
          >
            Dismiss
          </button>
        )}
      </div>
    );
  }
}
