/**
 * Computes the extra right padding (in px) needed inside the main chat pane so that
 * the centred reading column, composer, and New session card share a horizontal centreline
 * at 50% of the full app window rather than 50% of the space to the right of the floating sidebar.
 *
 * Keeps the existing column width (`clamp(600px, 41.5vw, 1100px)`), never pushes content
 * across the sidebar or right docked panels, and yields smoothly when docked panels open
 * or the window becomes narrow.
 */

export const CHAT_COLUMN_MIN_WIDTH_PX = 600;
export const CHAT_COLUMN_VW_RATIO = 0.415;
export const CHAT_COLUMN_MAX_WIDTH_PX = 1100;
export const CHAT_BASE_PADDING_PX = 24; // Tailwind px-6
export const CHAT_SCROLLBAR_GUTTER_PX = 6; // ::-webkit-scrollbar width with scrollbar-gutter: stable both-edges

export interface ChatCenterLayoutInput {
  /** Full app window width (window.innerWidth). */
  windowWidth: number;
  /** Left edge of the main chat pane in viewport coordinates (rect.left). */
  paneLeft: number;
  /** Right edge of the main chat pane in viewport coordinates (rect.right). */
  paneRight: number;
  /** Base horizontal padding on each side of the scroll and composer containers. */
  basePaddingPx?: number;
  /** Symmetric scrollbar gutter on each side of the scroll container. */
  scrollbarGutterPx?: number;
  /** Minimum column max-width from .chat-column-width. */
  minColumnWidthPx?: number;
  /** Viewport width ratio from .chat-column-width. */
  columnWidthVwRatio?: number;
  /** Maximum column max-width from .chat-column-width. */
  maxColumnWidthPx?: number;
}

export function computeChatCenterExtraRight({
  windowWidth,
  paneLeft,
  paneRight,
  basePaddingPx = CHAT_BASE_PADDING_PX,
  scrollbarGutterPx = CHAT_SCROLLBAR_GUTTER_PX,
  minColumnWidthPx = CHAT_COLUMN_MIN_WIDTH_PX,
  columnWidthVwRatio = CHAT_COLUMN_VW_RATIO,
  maxColumnWidthPx = CHAT_COLUMN_MAX_WIDTH_PX,
}: ChatCenterLayoutInput): number {
  if (
    !Number.isFinite(windowWidth) ||
    !Number.isFinite(paneLeft) ||
    !Number.isFinite(paneRight) ||
    windowWidth <= 0 ||
    paneRight <= paneLeft
  ) {
    return 0;
  }

  const paneWidth = paneRight - paneLeft;
  const minSideInset = Math.max(0, basePaddingPx) + Math.max(0, scrollbarGutterPx);
  const usableWidth = Math.max(0, paneWidth - 2 * minSideInset);
  const desiredColumnWidth = Math.max(
    minColumnWidthPx,
    Math.min(maxColumnWidthPx, windowWidth * columnWidthVwRatio)
  );
  const columnWidth = Math.min(desiredColumnWidth, usableWidth);

  const paneCenter = (paneLeft + paneRight) / 2;
  const windowCenter = windowWidth / 2;
  const minCenter = paneLeft + minSideInset + columnWidth / 2;

  // Pull the column's centreline left toward 50% of the full window when the pane's centre is
  // to the right of windowCenter, but never closer to the sidebar than minSideInset and never
  // to the right of paneCenter (when wide docked panels are open on the right).
  const targetCenter = Math.min(paneCenter, Math.max(windowCenter, minCenter));
  const extraRight = Math.max(0, 2 * (paneCenter - targetCenter));
  return Math.round(extraRight * 2) / 2;
}
