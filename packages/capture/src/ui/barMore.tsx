/**
 * The dev toolbar's bars in one row on every window: when a bar is too wide, the connection chip and the
 * basket take their short forms, then tools move into a "More" menu, one at a time and only as many as
 * needed. The buttons are the bar's own (same names, actions and shortcuts), only drawn as rows.
 * The extension's bar never uses this.
 */
import type { ComponentChildren, JSX, RefObject } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Button, IconChevron, type ButtonProps } from '@luci-dev/ui';

/** The styles' phone layout (max-width: 639px): there the tools have the second row for themselves. */
const PHONE_MAX = 639;

export interface BarTool {
  id: string;
  /** In use or open: "More" shows it while the tool itself is in the menu. */
  active?: boolean;
  /** `row` is true in the More menu. */
  render: (row: boolean) => ComponentChildren;
}

/** One of the bar's tools: an icon in the bar; a row with its name and help text in the More menu. */
export function ToolButton({ row, tip, label, badge, ...props }: ButtonProps & { row: boolean }) {
  const shared = { ...props, ...(label !== undefined ? { label } : {}) };
  if (!row) return <Button iconOnly size="lg" class="tool" {...shared} {...(tip !== undefined ? { tip } : {})} {...(badge !== undefined ? { badge } : {})} />;
  return (
    <Button {...shared} variant="ghost" size="lg" class="more-row">
      <span class="more-text">{label}{tip && <span class="dim">{tip}</span>}</span>
    </Button>
  );
}

const outerWidth = (win: Window, el: Element) => {
  const cs = win.getComputedStyle(el);
  return cs.display === 'none' ? null : el.getBoundingClientRect().width + parseFloat(cs.marginLeft) + parseFloat(cs.marginRight);
};

/** How wide the bar's one row (on phones: its tools' row) is, and how much room it has. */
function measureRow(win: Window, bar: HTMLElement): { width: number; room: number } {
  const cs = win.getComputedStyle(bar);
  const phone = win.innerWidth <= PHONE_MAX;
  const widths = [...bar.children]
    .filter(el => !phone || win.getComputedStyle(el).order === '3')
    .map(el => outerWidth(win, el))
    .filter((w): w is number => w !== null);
  const gap = parseFloat(cs.columnGap) || 0;
  const padding = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
  const max = phone ? bar.getBoundingClientRect().width : parseFloat(cs.maxWidth) || win.innerWidth;
  return { width: widths.reduce((a, b) => a + b, 0) + gap * Math.max(0, widths.length - 1), room: max - padding };
}

/**
 * `level` 0: everything as it is; 1: short forms; 1 + n: the first n tools of `order` are in "More"; one
 * more, when that is still too wide: the phone bar's narrow mode switch, without separators or gaps.
 * Each step up remembers the width it saved, so a wider window takes tools back without trying.
 */
export function useBarFit(win: Window, barRef: RefObject<HTMLDivElement>, order: readonly string[], enabled: boolean): { size: 'short' | 'tight' | undefined; moved: ReadonlySet<string> } {
  const [level, setLevel] = useState(0);
  const [, measureAgain] = useState(0);
  const saved = useRef<number[]>([]);
  const last = useRef<{ key: string; level: number; width: number } | null>(null);

  useEffect(() => {
    const bar = barRef.current;
    if (!enabled || !bar) return;
    const again = () => measureAgain(n => n + 1);
    win.addEventListener('resize', again);
    const RO = (win as unknown as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    const watch = RO ? new RO(again) : null;
    watch?.observe(bar);
    return () => { win.removeEventListener('resize', again); watch?.disconnect(); };
  }, [enabled]);

  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!enabled || !bar) return;
    const key = `${win.innerWidth <= PHONE_MAX}|${order.join()}`;
    if (last.current && last.current.key !== key) {
      // Other tools, or the other layout: their widths say nothing about these
      last.current = null;
      saved.current = [];
      if (level !== 0) { setLevel(0); return; }
    }
    const { width, room } = measureRow(win, bar);
    if (!width) return;
    if (last.current && level === last.current.level + 1) saved.current[level] = last.current.width - width;
    last.current = { key, level, width };
    if (width > room) {
      if (level < order.length + 2) setLevel(level + 1);
      return;
    }
    let back = level, before = width;
    for (let l = level; l > 0; l -= 1) {
      before += saved.current[l] ?? Number.POSITIVE_INFINITY;
      if (before <= room) back = l - 1;
    }
    if (back !== level) setLevel(back);
  });

  const shown = enabled ? level : 0;
  return { size: shown > order.length + 1 ? 'tight' : shown > 0 ? 'short' : undefined, moved: new Set(order.slice(0, Math.max(0, shown - 1))) };
}

export interface MoreMenuProps {
  win: Window;
  /** The tools that are in the menu now, in the bar's order. */
  tools: readonly BarTool[];
  open: boolean;
  setOpen: (open: boolean) => void;
}

/** The "More" button, after the bar's tools. */
export function MoreButton({ tools, open, setOpen }: MoreMenuProps) {
  if (tools.length === 0) return null;
  return (
    <Button size="lg" class="tool more-btn" icon={IconChevron} label="More" data-action="more" aria-expanded={open}
      {...(tools.some(t => t.active) ? { 'aria-pressed': true } : {})} onClick={() => setOpen(!open)} />
  );
}

/** What "More" opens: the moved tools as rows. Arrow keys move, Escape goes back to "More", a choice closes it. */
export function MoreMenu({ win, tools, open, setOpen }: MoreMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  /** Known before the tool acts: the last Undo, Redo or Reset disables its own row. */
  const chosen = useRef(false);
  const shown = open && tools.length > 0;
  const rows = () => [...(ref.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
  const moreButton = () => (ref.current?.getRootNode() as ShadowRoot | undefined)?.querySelector<HTMLElement>('[data-action="more"]');
  useEffect(() => { if (open && tools.length === 0) setOpen(false); }, [open, tools.length]);
  useLayoutEffect(() => {
    if (!shown) return;
    rows()[0]?.focus();
    // On the window: before the bar's own Escape, which would leave the tool in use
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const back = moreButton();
      setOpen(false);
      back?.focus();
    };
    const onOutside = (e: PointerEvent) => {
      if (e.composedPath().some(n => n === ref.current || (n instanceof Element && n.getAttribute('data-action') === 'more'))) return;
      setOpen(false);
    };
    win.addEventListener('keydown', onKey, true);
    win.addEventListener('pointerdown', onOutside, true);
    return () => {
      win.removeEventListener('keydown', onKey, true);
      win.removeEventListener('pointerdown', onOutside, true);
    };
  }, [shown]);
  if (!shown) return null;

  const onKeyDown = (e: JSX.TargetedKeyboardEvent<HTMLDivElement>) => {
    const all = rows();
    const at = all.indexOf((e.currentTarget.getRootNode() as ShadowRoot).activeElement as HTMLButtonElement);
    const to = e.key === 'ArrowDown' ? (at + 1) % all.length
      : e.key === 'ArrowUp' ? (at - 1 + all.length) % all.length
        : e.key === 'Home' ? 0
          : e.key === 'End' ? all.length - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    e.stopPropagation();
    all[to]?.focus();
  };
  return (
    <div class="menu more-menu" role="group" aria-label="More" data-part="more-menu" ref={ref} onKeyDown={onKeyDown}
      onClickCapture={e => { chosen.current = Boolean((e.target as Element).closest('button:not(:disabled)')); }}
      onClick={() => { if (chosen.current) setOpen(false); }}>
      {tools.map(t => <div key={t.id} class="more-item">{t.render(true)}</div>)}
    </div>
  );
}
