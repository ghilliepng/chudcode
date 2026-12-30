/**
 * Small stand-ins for the T3 Code UI primitives the ported Roadmap dashboard uses (Button, Select,
 * ToggleGroup, ScrollArea, Sheet, toasts, provider icons). Same props as the fork's components, styled
 * with Chud Code's theme tokens (see tailwind.config.cjs), so the ported JSX stays as close to the
 * fork as possible.
 */
import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckIcon, ChevronDownIcon, XIcon } from 'lucide-react';
import { ProviderIcon } from '../ProviderIcon';
import type { ProviderId } from '../../../shared/types';

export function cn(...parts: Array<string | false | null | undefined | 0>): string {
  return parts.filter(Boolean).join(' ');
}

// ── Button ──────────────────────────────────────────────────────────────────────────────────────

export type ButtonVariant =
  | 'default'
  | 'outline'
  | 'secondary'
  | 'ghost'
  | 'ghost-muted'
  | 'ghost-destructive'
  | 'destructive'
  | 'destructive-outline'
  | 'link';
export type ButtonSize =
  | 'default'
  | 'sm'
  | 'xs'
  | 'micro'
  | 'compact'
  | 'lg'
  | 'icon'
  | 'icon-sm'
  | 'icon-xs'
  | 'icon-micro';

const BUTTON_BASE =
  'relative inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap border font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none disabled:opacity-60 [&_svg]:pointer-events-none [&_svg]:shrink-0';

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  default: 'border-primary bg-primary text-primary-foreground hover:bg-primary/90',
  outline: 'border-input bg-input/30 text-foreground hover:bg-input/60',
  secondary: 'border-transparent bg-muted text-foreground hover:bg-muted/80',
  ghost: 'border-transparent text-foreground hover:bg-muted',
  'ghost-muted': 'border-transparent text-muted-foreground hover:bg-muted hover:text-foreground',
  'ghost-destructive': 'border-transparent text-muted-foreground hover:bg-muted hover:text-destructive',
  destructive: 'border-destructive bg-destructive text-white hover:bg-destructive/90',
  'destructive-outline': 'border-input bg-input/30 text-destructive hover:border-destructive/32 hover:bg-destructive/5',
  link: 'border-transparent underline-offset-4 hover:underline',
};

const BUTTON_SIZES: Record<ButtonSize, string> = {
  default: 'h-8 rounded-lg px-3 text-sm [&_svg:not([class*=size-])]:size-4',
  lg: 'h-9 rounded-lg px-3.5 text-sm [&_svg:not([class*=size-])]:size-4',
  sm: 'h-7 rounded-md px-2.5 text-xs [&_svg:not([class*=size-])]:size-3.5',
  xs: 'h-6 rounded-md px-2 text-xs [&_svg:not([class*=size-])]:size-3.5',
  compact: 'h-7 rounded-md px-2 text-xs [&_svg:not([class*=size-])]:size-3.5',
  micro: 'h-5 gap-1 rounded-sm px-1.5 text-[11px] [&_svg:not([class*=size-])]:size-3',
  icon: 'size-8 rounded-lg [&_svg:not([class*=size-])]:size-4',
  'icon-sm': 'size-7 rounded-md [&_svg:not([class*=size-])]:size-3.5',
  'icon-xs': 'size-6 rounded-md [&_svg:not([class*=size-])]:size-3.5',
  'icon-micro': 'size-5 rounded-sm p-0 [&_svg:not([class*=size-])]:size-3',
};

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'default', size = 'default', className, type, ...props },
  ref
) {
  return (
    <button
      ref={ref}
      type={type ?? 'button'}
      className={cn(BUTTON_BASE, BUTTON_VARIANTS[variant], BUTTON_SIZES[size], className)}
      {...props}
    />
  );
});

// ── Select (compound API like the fork's Base UI select) ────────────────────────────────────────

interface SelectCtx {
  value: string | null;
  open: boolean;
  setOpen: (open: boolean) => void;
  choose: (value: string) => void;
  triggerRef: React.MutableRefObject<HTMLButtonElement | null>;
  disabled: boolean;
}

const SelectContext = createContext<SelectCtx | null>(null);

export function Select({
  value,
  onValueChange,
  disabled,
  children,
}: {
  value: string | null | undefined;
  onValueChange?: (value: string) => void;
  disabled?: boolean;
  children?: React.ReactNode;
  /** Accepted for API parity; items are rendered from children. */
  items?: unknown;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const choose = useCallback(
    (next: string) => {
      setOpen(false);
      onValueChange?.(next);
    },
    [onValueChange]
  );
  return (
    <SelectContext.Provider
      value={{ value: value ?? null, open, setOpen, choose, triggerRef, disabled: disabled === true }}
    >
      {children}
    </SelectContext.Provider>
  );
}

const SELECT_TRIGGER_SIZES: Record<string, string> = {
  default: 'h-8 rounded-lg px-2.5 text-sm',
  sm: 'h-7 rounded-md px-2 text-xs',
  xs: 'h-6 rounded-md px-2 text-xs',
  compact: 'h-7 rounded-md px-2 text-xs',
  micro: 'h-5 rounded-sm px-1.5 text-[11px]',
};

export function SelectTrigger({
  className,
  size = 'default',
  variant = 'default',
  children,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { size?: string; variant?: 'default' | 'ghost' }) {
  const ctx = useContext(SelectContext);
  return (
    <button
      ref={(el) => {
        if (ctx) ctx.triggerRef.current = el;
      }}
      type="button"
      aria-haspopup="listbox"
      aria-expanded={ctx?.open ?? false}
      disabled={ctx?.disabled || rest.disabled}
      onClick={() => ctx?.setOpen(!ctx.open)}
      className={cn(
        'relative inline-flex min-w-0 cursor-pointer select-none items-center justify-between gap-1 border text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-60 [&_svg]:shrink-0',
        variant === 'ghost'
          ? 'border-transparent text-foreground hover:bg-muted'
          : 'border-input bg-background/60 text-foreground hover:bg-input/40',
        SELECT_TRIGGER_SIZES[size] ?? SELECT_TRIGGER_SIZES.default,
        className
      )}
      {...rest}
    >
      <span className="flex min-w-0 items-center gap-1 truncate">{children}</span>
      <ChevronDownIcon aria-hidden className="-me-0.5 size-3.5 opacity-70" />
    </button>
  );
}

export function SelectValue({ children, placeholder }: { children?: React.ReactNode; placeholder?: string }) {
  const ctx = useContext(SelectContext);
  return <span className="truncate">{children ?? ctx?.value ?? placeholder ?? ''}</span>;
}

export function SelectPopup({
  children,
  align = 'start',
  className,
}: {
  children?: React.ReactNode;
  align?: 'start' | 'end' | 'center';
  alignItemWithTrigger?: boolean;
  className?: string;
}) {
  const ctx = useContext(SelectContext);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number; minWidth: number; maxHeight: number } | null>(null);

  useLayoutEffect(() => {
    if (!ctx?.open) return;
    const place = () => {
      const trigger = ctx.triggerRef.current;
      if (!trigger) return;
      const r = trigger.getBoundingClientRect();
      const popupWidth = popupRef.current?.offsetWidth ?? r.width;
      const below = window.innerHeight - r.bottom - 8;
      const above = r.top - 8;
      const openUp = below < 180 && above > below;
      const maxHeight = Math.max(120, Math.min(360, openUp ? above : below));
      let left = align === 'end' ? r.right - popupWidth : align === 'center' ? r.left + r.width / 2 - popupWidth / 2 : r.left;
      left = Math.max(6, Math.min(left, window.innerWidth - popupWidth - 6));
      const popupHeight = Math.min(popupRef.current?.offsetHeight ?? maxHeight, maxHeight);
      setPos({ top: openUp ? r.top - 4 - popupHeight : r.bottom + 4, left, minWidth: r.width, maxHeight });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [ctx?.open, align, ctx?.triggerRef]);

  useEffect(() => {
    if (!ctx?.open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (popupRef.current?.contains(t) || ctx.triggerRef.current?.contains(t)) return;
      ctx.setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') ctx.setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [ctx]);

  if (!ctx?.open) return null;
  return createPortal(
    <div
      ref={popupRef}
      role="listbox"
      className={cn(
        'roadmap-root fixed z-[400] overflow-y-auto rounded-lg border border-border bg-popover p-1 text-foreground shadow-xl shadow-black/40',
        className
      )}
      style={{
        top: pos?.top ?? -9999,
        left: pos?.left ?? -9999,
        minWidth: pos?.minWidth,
        maxHeight: pos?.maxHeight,
      }}
    >
      {children}
    </div>,
    document.body
  );
}

export function SelectItem({
  value,
  children,
  disabled,
  className,
}: {
  value: string;
  children?: React.ReactNode;
  disabled?: boolean;
  className?: string;
}) {
  const ctx = useContext(SelectContext);
  const selected = ctx?.value === value;
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      disabled={disabled}
      onClick={() => ctx?.choose(value)}
      className={cn(
        'flex w-full min-h-7 cursor-pointer items-center gap-2 whitespace-nowrap rounded-sm px-2 py-1 text-left text-xs outline-none hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60',
        selected && 'bg-foreground/[0.08]',
        className
      )}
    >
      <span className="flex min-w-0 flex-1 items-center gap-1.5">{children}</span>
      {selected ? <CheckIcon className="size-3.5 opacity-80" /> : <span className="size-3.5" />}
    </button>
  );
}

// ── Toggle / ToggleGroup ────────────────────────────────────────────────────────────────────────

interface ToggleGroupCtx {
  value: readonly string[];
  toggle: (value: string) => void;
  variant: string;
}
const ToggleGroupContext = createContext<ToggleGroupCtx | null>(null);

export function ToggleGroup({
  value,
  onValueChange,
  variant = 'segmented',
  multiple = false,
  className,
  children,
  ...rest
}: {
  value: readonly string[];
  onValueChange?: (value: string[]) => void;
  variant?: string;
  size?: string;
  multiple?: boolean;
  className?: string;
  children?: React.ReactNode;
  'aria-label'?: string;
}) {
  const toggle = (v: string) => {
    if (multiple) {
      onValueChange?.(value.includes(v) ? value.filter((x) => x !== v) : [...value, v]);
    } else {
      onValueChange?.(value.includes(v) ? [] : [v]);
    }
  };
  return (
    <ToggleGroupContext.Provider value={{ value, toggle, variant }}>
      <div
        role="group"
        aria-label={rest['aria-label']}
        className={cn('flex w-fit', variant === 'segmented' ? 'gap-0.5 rounded-lg bg-input/40 p-0.5' : 'gap-0.5', className)}
      >
        {children}
      </div>
    </ToggleGroupContext.Provider>
  );
}

export function Toggle({
  value,
  pressed,
  onPressedChange,
  className,
  children,
  disabled,
  title,
  ...rest
}: {
  value?: string;
  pressed?: boolean;
  onPressedChange?: (pressed: boolean) => void;
  className?: string;
  children?: React.ReactNode;
  disabled?: boolean;
  title?: string;
  size?: string;
  variant?: string;
  'aria-label'?: string;
}) {
  const group = useContext(ToggleGroupContext);
  const isPressed = group && value !== undefined ? group.value.includes(value) : pressed === true;
  const segmented = (group?.variant ?? rest.variant) === 'segmented';
  return (
    <button
      type="button"
      aria-pressed={isPressed}
      aria-label={rest['aria-label']}
      title={title}
      disabled={disabled}
      data-pressed={isPressed ? '' : undefined}
      onClick={() => {
        if (group && value !== undefined) group.toggle(value);
        else onPressedChange?.(!isPressed);
      }}
      className={cn(
        'inline-flex cursor-pointer items-center justify-center gap-1 whitespace-nowrap border border-transparent font-medium transition-colors disabled:pointer-events-none disabled:opacity-60 [&_svg]:shrink-0',
        segmented
          ? cn('h-6 min-w-0 rounded-md px-2.5 text-xs', isPressed ? 'bg-input/80 text-foreground shadow-sm' : 'text-muted-foreground hover:bg-input/40 hover:text-foreground')
          : cn('h-7 min-w-7 rounded-md px-1.5 text-xs', isPressed ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground'),
        className
      )}
    >
      {children}
    </button>
  );
}

// ── ScrollArea ──────────────────────────────────────────────────────────────────────────────────

export function ScrollArea({
  className,
  children,
}: {
  className?: string;
  children?: React.ReactNode;
  observeContent?: boolean;
  scrollFade?: boolean;
}) {
  return <div className={cn('overflow-y-auto overflow-x-hidden composited-scroll', className)}>{children}</div>;
}

// ── Sheet (slide-over drawer) ───────────────────────────────────────────────────────────────────

interface SheetCtx {
  open: boolean;
  onOpenChange?: (open: boolean) => void;
}
const SheetContext = createContext<SheetCtx>({ open: false });

export function Sheet({
  open,
  onOpenChange,
  children,
}: {
  open: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: React.ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onOpenChange?.(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onOpenChange]);
  return <SheetContext.Provider value={{ open, onOpenChange }}>{open ? children : null}</SheetContext.Provider>;
}

export function SheetPopup({
  side = 'right',
  className,
  children,
}: {
  side?: 'right' | 'left';
  variant?: string;
  className?: string;
  children?: React.ReactNode;
  showCloseButton?: boolean;
}) {
  const { onOpenChange } = useContext(SheetContext);
  return createPortal(
    <div className="roadmap-root fixed inset-0 z-[300] flex" role="dialog" aria-modal="true">
      <div className="absolute inset-0 bg-black/45 backdrop-blur-[2px]" onClick={() => onOpenChange?.(false)} />
      <div
        className={cn(
          'relative flex h-full w-full flex-col border-border bg-popover text-foreground shadow-2xl shadow-black/50',
          side === 'right' ? 'ml-auto border-l' : 'mr-auto border-r',
          'sm:my-2 sm:h-[calc(100%-1rem)] sm:rounded-xl sm:border',
          side === 'right' ? 'sm:mr-2' : 'sm:ml-2',
          className
        )}
      >
        <button
          type="button"
          aria-label="Close"
          onClick={() => onOpenChange?.(false)}
          className="absolute right-2.5 top-2.5 z-10 rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <XIcon className="size-4" />
        </button>
        {children}
      </div>
    </div>,
    document.body
  );
}

export function SheetHeader({ className, children }: { className?: string; children?: React.ReactNode }) {
  return <div className={cn('flex flex-col gap-1 p-4 pe-10', className)}>{children}</div>;
}

export function SheetTitle({ className, children }: { className?: string; children?: React.ReactNode }) {
  return <h2 className={cn('text-sm font-semibold text-foreground', className)}>{children}</h2>;
}

export function SheetDescription({ className, children }: { className?: string; children?: React.ReactNode }) {
  return <p className={cn('text-xs text-muted-foreground', className)}>{children}</p>;
}

// ── Toasts ──────────────────────────────────────────────────────────────────────────────────────

export interface RoadmapToast {
  id: number;
  type: 'success' | 'error' | 'warning' | 'info' | 'loading';
  title: string;
  description?: string;
}

type ToastListener = (toasts: RoadmapToast[]) => void;
let toastSeq = 0;
let toastList: RoadmapToast[] = [];
const toastListeners = new Set<ToastListener>();

function publishToasts() {
  for (const l of toastListeners) l(toastList);
}

export const toastManager = {
  add(input: { type?: RoadmapToast['type']; title: string; description?: string; timeout?: number }): number {
    const id = ++toastSeq;
    toastList = [...toastList.slice(-3), { id, type: input.type ?? 'info', title: input.title, description: input.description }];
    publishToasts();
    window.setTimeout(() => toastManager.close(id), input.timeout ?? 4500);
    return id;
  },
  close(id: number) {
    toastList = toastList.filter((t) => t.id !== id);
    publishToasts();
  },
};

/** Renders the dashboard's toasts (bottom-right). Mounted once by RoadmapPage. */
export function RoadmapToaster() {
  const [toasts, setToasts] = useState<RoadmapToast[]>(toastList);
  useEffect(() => {
    toastListeners.add(setToasts);
    return () => {
      toastListeners.delete(setToasts);
    };
  }, []);
  if (toasts.length === 0) return null;
  return createPortal(
    <div className="roadmap-root pointer-events-none fixed bottom-4 right-4 z-[500] flex w-80 flex-col gap-2">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={cn(
            'pointer-events-auto rounded-lg border bg-popover px-3 py-2 text-xs shadow-xl shadow-black/40',
            t.type === 'success' && 'border-success/40',
            t.type === 'error' && 'border-destructive/50',
            t.type === 'warning' && 'border-warning/50',
            (t.type === 'info' || t.type === 'loading') && 'border-info/40'
          )}
        >
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <div className="font-medium text-foreground">{t.title}</div>
              {t.description ? <div className="mt-0.5 text-muted-foreground">{t.description}</div> : null}
            </div>
            <button
              type="button"
              aria-label="Dismiss"
              className="text-muted-foreground hover:text-foreground"
              onClick={() => toastManager.close(t.id)}
            >
              <XIcon className="size-3.5" />
            </button>
          </div>
        </div>
      ))}
    </div>,
    document.body
  );
}

// ── Provider icon ───────────────────────────────────────────────────────────────────────────────

/** The fork's driver kinds, mapped to Chud Code providers. */
export type DriverKind = 'claudeAgent' | 'codex' | 'antigravity';

export function providerForDriver(driver: string): ProviderId {
  if (driver === 'codex') return 'codex';
  if (driver === 'antigravity') return 'antigravity';
  return 'claude';
}

export function ProviderInstanceIcon({
  driverKind,
  displayName,
  iconClassName,
  className,
}: {
  driverKind: string;
  displayName?: string;
  iconClassName?: string;
  className?: string;
  accentColor?: string;
}) {
  return (
    <span className={cn('inline-flex shrink-0 items-center', className)}>
      <ProviderIcon provider={providerForDriver(driverKind)} className={iconClassName ?? 'size-3.5'} title={displayName} />
    </span>
  );
}

// ── Page container ──────────────────────────────────────────────────────────────────────────────

export function WorkspacePageContainer({
  className,
  children,
}: {
  width?: 'full' | 'default';
  className?: string;
  children?: React.ReactNode;
}) {
  return <div className={cn('mx-auto w-full px-4 py-4 sm:px-5', className)}>{children}</div>;
}
