/**
 * Full-size image preview, ported from T3 Code's `chat/ExpandedImageDialog.tsx`
 * (pingdotgg/t3code, MIT). "Draw on image" draws in place, as theirs does, with Chud Code's tools
 * (ImageAnnotator); Chud Code adds a Compare button.
 */
import React, { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, MessageSquarePlus, MoveHorizontal, Pencil, X } from 'lucide-react';
import { MediaActionButton, MediaPreviewDialog } from './MediaPreviewDialog';
import { ExpandedZoomableImage, type ExpandedZoomableImageHandle } from './ExpandedZoomableImage';
import { ImageContextMenu } from './ImageContextMenu';
import { ImageAnnotator } from './ImageAnnotator';
import type { GalleryItem, ImageGallery } from './imageGallery';
import { resolveLightboxDisplayName } from './imagePreview.logic';
import { resolveLocalImagePath } from '../../shared/imagePath';
import type { ChatFileAttachment } from '../../shared/types';

export interface LightboxImageTarget {
  src: string;
  caption?: string;
  filePath?: string;
  /** The images the arrows step through; `src` above is the one that was opened. */
  gallery?: ImageGallery;
}

interface Props {
  target: LightboxImageTarget;
  onClose: () => void;
  /** Attaches a drawing made on the shown image. */
  onAttachDrawing?: (attachment: ChatFileAttachment) => void;
  /** For a host with no way to attach: it opens the editor itself. */
  onAnnotate?: (src: string, caption?: string) => void;
  onCompare?: (src: string, caption?: string) => void;
  /** Attaches the shown file to the message being written. */
  onAttach?: (filePath: string) => void;
  onOpenFile?: (filePath: string) => void;
}

/**
 * The full image behind an arrow step: thumbnails in the chat are smaller copies, so a local file is
 * read again. `undefined` while it loads.
 */
function useOriginalSrc(item: GalleryItem, opened: boolean, filePath: string | undefined): string | undefined {
  const [loaded, setLoaded] = useState<{ path: string; src: string } | null>(null);
  const needsLoad = !opened && Boolean(filePath) && !item.src.startsWith('data:');

  useEffect(() => {
    if (!needsLoad || !filePath) return;
    let active = true;
    const finish = (url?: string | null) => {
      if (active) setLoaded({ path: filePath, src: url || item.src });
    };
    const load = window.commandDeck?.loadLocalImage;
    if (load) void load(filePath).then(finish, () => finish());
    else finish();
    return () => {
      active = false;
    };
  }, [needsLoad, filePath, item.src]);

  if (!needsLoad) return item.src;
  return loaded && loaded.path === filePath ? loaded.src : undefined;
}

export const ImageLightboxModal: React.FC<Props> = ({
  target,
  onClose,
  onAttachDrawing,
  onAnnotate,
  onCompare,
  onAttach,
  onOpenFile,
}) => {
  const [imageOffset, setImageOffset] = useState(0);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const zoomRef = useRef<ExpandedZoomableImageHandle>(null);
  const [drawing, setDrawing] = useState(false);
  const [dirty, setDirty] = useState(false);
  const drawButtonRef = useRef<HTMLButtonElement>(null);
  const wasDrawingRef = useRef(false);

  // Leaving draw mode puts focus back on the button that started it
  useEffect(() => {
    if (wasDrawingRef.current && !drawing) drawButtonRef.current?.focus({ preventScroll: true });
    wasDrawingRef.current = drawing;
  }, [drawing]);

  const stopDrawing = () => {
    setDrawing(false);
    setDirty(false);
  };

  const items: GalleryItem[] = target.gallery?.items ?? [target];
  const start = target.gallery?.index ?? 0;
  const count = items.length;
  const index = (((start + imageOffset) % count) + count) % count;
  const item = items[index];
  const opened = index === start;
  const rawPath = (opened && target.filePath) || item.filePath || undefined;
  const filePath = resolveLocalImagePath(rawPath) || undefined;
  const src = useOriginalSrc(opened ? { ...item, src: target.src } : item, opened, filePath);
  const name = resolveLightboxDisplayName((opened ? target.caption : item.caption) || undefined, rawPath);
  const unavailable = src !== undefined && (!src || failedSrc === src);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 1400);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const navigate = (direction: -1 | 1) => {
    if (dirty) return;
    stopDrawing();
    setImageOffset((current) => current + direction);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || menu || drawing) return;
    if (zoomRef.current?.pan(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (count <= 1 || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
    event.preventDefault();
    event.stopPropagation();
    navigate(event.key === 'ArrowLeft' ? -1 : 1);
  };

  // Gone from the header for an image already attached to this message
  const canAttach = Boolean(onAttach && filePath && !item.fromComposer);

  return (
    <MediaPreviewDialog
      ariaLabel="Expanded image preview"
      // While drawing, Escape cancels the drawing and nothing else closes the preview
      onClose={drawing ? stopDrawing : onClose}
      closeOnEmptyArea={!drawing}
      onKeyDown={onKeyDown}
      dialogDataAttr="lightbox"
    >
      {count > 1 && (
        <MediaActionButton
          className="t3-media-nav t3-media-nav-previous"
          label="Previous media"
          disabled={dirty}
          onClick={() => navigate(-1)}
        >
          <ChevronLeft aria-hidden="true" />
        </MediaActionButton>
      )}

      {drawing && src ? (
        <ImageAnnotator
          src={src}
          name={name}
          onAttach={(attachment) => {
            onAttachDrawing?.(attachment);
            onClose();
          }}
          onCancel={stopDrawing}
          onDirtyChange={setDirty}
        />
      ) : (
        <div className="t3-media-column">
          <div className="t3-media-header" data-lightbox-toolbar="true">
            <span
              dir="auto"
              data-lightbox-filename="true"
              className="t3-media-title"
              title={filePath}
              aria-live="polite"
              aria-atomic="true"
            >
              {name}
              {count > 1 && <span className="t3-media-count">{` (${index + 1}/${count})`}</span>}
            </span>

            {canAttach && (
              <MediaActionButton
                data-lightbox-action="attach"
                label="Add to chat"
                tooltip
                disabled={!src || unavailable}
                onClick={() => {
                  onAttach?.(filePath!);
                  setNotice('Added to chat');
                }}
              >
                <MessageSquarePlus aria-hidden="true" />
              </MediaActionButton>
            )}

            {(onAttachDrawing || onAnnotate) && (
              <MediaActionButton
                ref={drawButtonRef}
                data-lightbox-action="annotate"
                label="Draw on image"
                tooltip
                disabled={!src || unavailable}
                onClick={() => {
                  if (onAttachDrawing) return setDrawing(true);
                  onClose();
                  onAnnotate?.(src!, name);
                }}
              >
                <Pencil aria-hidden="true" />
              </MediaActionButton>
            )}

            {onCompare && (
              <MediaActionButton
                data-lightbox-action="compare"
                label="Compare before / after"
                tooltip
                disabled={!src || unavailable}
                onClick={() => {
                  onClose();
                  onCompare(src!, name);
                }}
              >
                <MoveHorizontal aria-hidden="true" />
              </MediaActionButton>
            )}

            <MediaActionButton
              data-media-initial-focus="true"
              data-lightbox-close="true"
              label="Close image preview"
              onClick={onClose}
            >
              <X aria-hidden="true" />
            </MediaActionButton>
          </div>

          {unavailable ? (
            <div role="alert" className="t3-media-failure">
              <p>Image unavailable. The file may have been moved or deleted.</p>
            </div>
          ) : src ? (
            <ExpandedZoomableImage
              ref={zoomRef}
              key={`${index}:${src}`}
              src={src}
              name={name}
              onError={() => setFailedSrc(src)}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu({ x: e.clientX, y: e.clientY });
              }}
            />
          ) : null}

          {notice && (
            <div role="status" className="t3-media-notice">
              {notice}
            </div>
        )}
      </div>
      )}

      {count > 1 && (
        <MediaActionButton
          className="t3-media-nav t3-media-nav-next"
          label="Next media"
          disabled={dirty}
          onClick={() => navigate(1)}
        >
          <ChevronRight aria-hidden="true" />
        </MediaActionButton>
      )}

      {menu && src && (
        <ImageContextMenu
          at={menu}
          target={{ src, name, filePath }}
          onDone={(message) => {
            setMenu(null);
            if (message) setNotice(message);
          }}
          onOpenFile={
            onOpenFile
              ? (path) => {
                  onClose();
                  onOpenFile(path);
                }
              : undefined
          }
        />
      )}
    </MediaPreviewDialog>
  );
};
