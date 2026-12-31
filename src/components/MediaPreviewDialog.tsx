/**
 * The media dialog from T3 Code (pingdotgg/t3code, MIT): `DialogPopup variant="media"` in
 * `ui/dialog.tsx` with `dialog-styles.ts` and the `media-action` / `media-navigation` buttons from
 * `ui/button.tsx`, without the Base UI dependency. Their Tailwind 4 classes are written out as the
 * `.t3-*` rules in index.css. Like theirs it fades in and unmounts outright.
 */
import React, { useEffect, useRef, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { decideLightboxEscapeAction } from './imagePreview.logic';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

interface WindowControlsOverlayLike {
  readonly visible: boolean;
  getTitlebarAreaRect(): DOMRect;
  addEventListener(type: 'geometrychange', listener: () => void): void;
  removeEventListener(type: 'geometrychange', listener: () => void): void;
}

function windowControlsOverlay(): WindowControlsOverlayLike | undefined {
  return typeof navigator === 'undefined'
    ? undefined
    : (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlayLike }).windowControlsOverlay;
}

/** Height of the native caption strip drawn over the page, or 0 when the window has none. */
export function titlebarHeight(): number {
  const overlay = windowControlsOverlay();
  return overlay?.visible ? overlay.getTitlebarAreaRect().height : 0;
}

export interface ViewerSize {
  width: number;
  height: number;
}

let viewerSize: ViewerSize = { width: 0, height: 0 };

// Cached so an unchanged size keeps its identity: a new one resets the zoom.
function readViewerSize(): ViewerSize {
  if (typeof window === 'undefined') return viewerSize;
  const next = { width: window.innerWidth, height: window.innerHeight - titlebarHeight() };
  if (next.width !== viewerSize.width || next.height !== viewerSize.height) viewerSize = next;
  return viewerSize;
}

function subscribeViewerSize(onChange: () => void) {
  const overlay = windowControlsOverlay();
  window.addEventListener('resize', onChange);
  overlay?.addEventListener('geometrychange', onChange);
  return () => {
    window.removeEventListener('resize', onChange);
    overlay?.removeEventListener('geometrychange', onChange);
  };
}

export function useViewerSize(): ViewerSize {
  return useSyncExternalStore(subscribeViewerSize, readViewerSize, readViewerSize);
}

export const MediaActionButton = React.forwardRef<
  HTMLButtonElement,
  React.ButtonHTMLAttributes<HTMLButtonElement> & { label: string; tooltip?: boolean }
>(function MediaActionButton({ label, tooltip, className = '', children, ...rest }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      data-tooltip={tooltip ? label : undefined}
      {...rest}
      className={`t3-media-button ${className}`}
    >
      {children}
    </button>
  );
});

interface MediaPreviewDialogProps {
  ariaLabel: string;
  onClose: () => void;
  onKeyDown?: (event: React.KeyboardEvent<HTMLDivElement>) => void;
  /** The popup's children: the media column, plus any previous / next buttons beside it. */
  children: ReactNode;
  dialogDataAttr?: 'lightbox' | 'compare' | 'annotate';
  /** Off while drawing, so a stray click cannot throw the drawing away. */
  closeOnEmptyArea?: boolean;
}

export const MediaPreviewDialog: React.FC<MediaPreviewDialogProps> = ({
  ariaLabel,
  onClose,
  onKeyDown,
  children,
  dialogDataAttr = 'lightbox',
  closeOnEmptyArea = true,
}) => {
  const popupRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // Only a press that starts and ends on the empty area closes; a drag across it does not.
  const emptyAreaPressRef = useRef(false);
  const titlebar = titlebarHeight();

  useEffect(() => {
    const popup = popupRef.current;
    const initial = popup?.querySelector<HTMLElement>('[data-media-initial-focus]');
    (initial ?? popup)?.focus({ preventScroll: true });
  }, []);

  // Keys are read from the popup, so focus returns to it when the focused picture is swapped out
  useEffect(() => {
    if (document.activeElement === document.body) popupRef.current?.focus({ preventScroll: true });
  });

  useEffect(() => {
    const handle = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // A text box inside the dialog takes its own Escape
        if (e.target instanceof Element && e.target.closest('[data-escape-local]')) return;
        const action = decideLightboxEscapeAction({
          defaultPrevented: e.defaultPrevented,
          contextMenuOpen: Boolean(document.querySelector('[data-image-context-menu="true"]')),
          repeat: e.repeat,
        });
        if (action === 'close-lightbox') {
          e.preventDefault();
          e.stopImmediatePropagation();
          onCloseRef.current();
        }
        return;
      }

      if (e.key !== 'Tab') return;
      const popup = popupRef.current;
      if (!popup) return;
      const scope = document.querySelector<HTMLElement>('[data-image-context-menu="true"]') || popup;
      const focusables = Array.from(scope.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (!first) {
        e.preventDefault();
        popup.focus({ preventScroll: true });
      } else if (e.shiftKey && (!active || active === first || !scope.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (!active || active === last || !scope.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', handle, true);
    return () => window.removeEventListener('keydown', handle, true);
  }, []);

  const isEmptyArea = (e: React.SyntheticEvent) => (e.target as HTMLElement).dataset?.mediaEmpty === 'true';

  const modal = (
    <div className="t3-media-root titlebar-no-drag" style={{ '--t3-titlebar': `${titlebar}px` } as CSSProperties}>
      <div aria-hidden="true" className="t3-media-backdrop" />
      <div
        data-media-empty="true"
        className="t3-media-viewport"
        onPointerDown={(e) => {
          emptyAreaPressRef.current = isEmptyArea(e);
        }}
        onPointerUp={(e) => {
          if (!isEmptyArea(e)) emptyAreaPressRef.current = false;
        }}
        onClick={(e) => {
          if (closeOnEmptyArea && emptyAreaPressRef.current && isEmptyArea(e)) onCloseRef.current();
          emptyAreaPressRef.current = false;
        }}
      >
        {titlebar > 0 && <div aria-hidden="true" className="t3-media-drag titlebar-drag" />}
        <div
          ref={popupRef}
          role="dialog"
          aria-modal="true"
          aria-label={ariaLabel}
          tabIndex={-1}
          data-media-empty="true"
          data-media-preview-dialog="true"
          data-image-lightbox={dialogDataAttr === 'lightbox' ? 'true' : undefined}
          data-image-compare={dialogDataAttr === 'compare' ? 'true' : undefined}
          data-image-annotate={dialogDataAttr === 'annotate' ? 'true' : undefined}
          onKeyDown={onKeyDown}
          className="t3-media-popup"
        >
          {children}
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
};
