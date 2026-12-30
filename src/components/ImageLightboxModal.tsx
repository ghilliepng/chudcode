import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { MoveHorizontal, Pencil, X } from 'lucide-react';
import { ZoomableImage } from './ZoomableImage';

export interface LightboxImageTarget {
  src: string;
  caption?: string;
  filePath?: string;
}

interface Props {
  target: LightboxImageTarget;
  onClose: () => void;
  onAnnotate?: (src: string, caption?: string) => void;
  onCompare?: (src: string, caption?: string) => void;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Top-layer enlarged image lightbox rendered via portal to `document.body` so ancestor stacking
 * contexts (split panes, side panels, composer bars, Environment/usage dropdowns, floating Raiden
 * widget, toasts) can never render above it. Keeps focus inside the modal while open so keyboard
 * shortcuts (Esc, +, -, 0) and right-click context menu actions remain immediately accessible.
 */
export const ImageLightboxModal: React.FC<Props> = ({
  target,
  onClose,
  onAnnotate,
  onCompare,
}) => {
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    dialogRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const openMenu = document.querySelector<HTMLElement>('[data-image-context-menu="true"]');
      const scope = openMenu || dialog;
      const focusables = Array.from(scope.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      if (focusables.length === 0) {
        e.preventDefault();
        dialog.focus({ preventScroll: true });
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey) {
        if (!active || active === first || !scope.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (!active || active === last || !scope.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  const modal = (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={target.caption ? `Image preview: ${target.caption}` : 'Image preview'}
      data-image-lightbox="true"
      tabIndex={-1}
      className="fixed inset-x-0 top-9 bottom-0 z-[600] bg-black/85 backdrop-blur-md flex flex-col titlebar-no-drag focus:outline-none"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        className="absolute top-4 right-5 z-30 flex items-center gap-2"
      >
        {onAnnotate && (
          <button
            type="button"
            onClick={() => {
              onClose();
              onAnnotate(target.src, target.caption);
            }}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-rose-500/25 hover:bg-rose-500/40 border border-rose-400/40 text-[12.5px] font-medium text-rose-100 transition-colors"
          >
            <Pencil className="w-3.5 h-3.5" />
            <span>Annotate</span>
          </button>
        )}
        {onCompare && (
          <button
            type="button"
            onClick={() => {
              onClose();
              onCompare(target.src, target.caption);
            }}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white/10 hover:bg-white/20 border border-white/15 text-[12.5px] font-medium text-white transition-colors"
          >
            <MoveHorizontal className="w-3.5 h-3.5" />
            <span>Compare</span>
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          aria-label="Close image preview"
          title="Close (Esc)"
          className="p-2 rounded-full bg-white/10 hover:bg-white/20 text-white"
        >
          <X className="w-5 h-5" />
        </button>
      </div>
      <ZoomableImage
        src={target.src}
        alt={target.caption || 'Preview'}
        caption={target.caption}
        filePath={target.filePath}
        onBackdropClick={onClose}
        className="p-6"
      />
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
};
