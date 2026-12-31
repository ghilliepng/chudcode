/**
 * Right-click menu of the image viewer, with the image actions T3 Code offers in its media menu
 * (pingdotgg/t3code, MIT, `media/MediaActions.tsx`). Portaled above the dialog.
 */
import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

export interface ImageMenuTarget {
  src: string;
  name: string;
  filePath?: string;
}

interface Props {
  at: { x: number; y: number };
  target: ImageMenuTarget;
  onDone: (message?: string) => void;
  onOpenFile?: (filePath: string) => void;
}

/** PNG copy of the picture on screen, for formats the clipboard can't take as they are. */
function rasterizeToPng(img: HTMLImageElement | null): string | null {
  if (!img || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) return null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0);
    const dataUrl = canvas.toDataURL('image/png');
    return dataUrl.startsWith('data:image/png') ? dataUrl : null;
  } catch {
    return null;
  }
}

async function copyImage({ src, filePath }: ImageMenuTarget): Promise<boolean> {
  const copyViaMain = window.commandDeck?.copyImage;
  if (!copyViaMain) return false;
  const attempt = async (candidate: string) => {
    try {
      return (await copyViaMain(candidate)) === true;
    } catch {
      return false;
    }
  };
  // The file on disk first (the original bytes), then what is shown, then a PNG of it
  if (filePath && (await attempt(filePath))) return true;
  if (await attempt(src)) return true;
  const png = rasterizeToPng(document.querySelector('[data-image-stage] img'));
  return png ? attempt(png) : false;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (window.commandDeck?.copyText && (await window.commandDeck.copyText(text)) === true) return true;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function saveImage({ src, name, filePath }: ImageMenuTarget) {
  const link = document.createElement('a');
  link.href = src;
  link.download = filePath?.split(/[\\/]/).pop() || name;
  link.click();
}

export const ImageContextMenu: React.FC<Props> = ({ at, target, onDone, onOpenFile }) => {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    const close = () => onDoneRef.current();
    const outside = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        close();
        return;
      }
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && menuRef.current) {
        const items = Array.from(menuRef.current.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'));
        if (items.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        const current = items.indexOf(document.activeElement as HTMLButtonElement);
        const next = e.key === 'ArrowDown' ? current + 1 : current <= 0 ? items.length - 1 : current - 1;
        items[next % items.length]?.focus();
      }
    };
    const events = ['pointerdown', 'wheel'] as const;
    events.forEach((name) => window.addEventListener(name, outside, true));
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', close);
    menuRef.current?.focus({ preventScroll: true });
    return () => {
      events.forEach((name) => window.removeEventListener(name, outside, true));
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', close);
    };
  }, []);

  const path = target.filePath;
  const actions: { label: string; run: () => Promise<string | undefined> | string | undefined }[] = [];
  if (path) {
    actions.push({
      label: 'Copy full path',
      run: async () => ((await copyText(path)) ? 'Path copied' : "Couldn't copy path"),
    });
  }
  if (/^https?:/i.test(target.src)) {
    actions.push({
      label: 'Copy URL',
      run: async () => ((await copyText(target.src)) ? 'URL copied' : "Couldn't copy URL"),
    });
  }
  if (path && onOpenFile) {
    actions.push({ label: 'Open in file viewer', run: () => void onOpenFile(path) as undefined });
  }
  actions.push({ label: 'Save image', run: () => void saveImage(target) as undefined });
  actions.push({
    label: 'Copy image',
    run: async () => ((await copyImage(target)) ? 'Image copied' : "Couldn't copy image"),
  });

  const height = actions.length * 30 + 12;
  const menuNode = (
    <div
      ref={menuRef}
      role="menu"
      tabIndex={-1}
      data-image-context-menu="true"
      className="t3-media-menu titlebar-no-drag"
      style={{
        left: Math.max(4, Math.min(at.x, window.innerWidth - 204)),
        top: Math.max(4, Math.min(at.y, window.innerHeight - height - 4)),
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {actions.map((action) => (
        <button
          key={action.label}
          type="button"
          role="menuitem"
          onClick={() => void Promise.resolve(action.run()).then((message) => onDoneRef.current(message))}
        >
          {action.label}
        </button>
      ))}
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(menuNode, document.body) : menuNode;
};
