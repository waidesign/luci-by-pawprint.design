/**
 * Push back (v0.9): one Side effect row as one Feedback item that asks to undo only that. What it holds from
 * the page (names, selectors, values, text) stays in its own fields, so the prompt can show it as quoted data.
 */
import { z } from 'zod';

export const PUSH_BACK_CHANGE_ID = /^[a-z0-9]{8,64}$/;

/** One property of the side effect, as Luci read it before and after the agent's turn. */
export const pushBackChangeSchema = z.object({
  kind: z.enum(['style', 'text', 'class', 'attribute']),
  property: z.string().min(1).max(200),
  /** Empty when it was not set. */
  from: z.string().max(4000),
  to: z.string().max(4000)
});
export type PushBackChange = z.infer<typeof pushBackChangeSchema>;

export const pushBackSchema = z.object({
  /** The same change always has the same id, so a second click, a reload or a second tab adds nothing. */
  changeId: z.string().regex(PUSH_BACK_CHANGE_ID),
  /** Why it is a side effect, as the row says it. */
  reason: z.string().trim().min(1).max(1000),
  /** The edited file the change came from. */
  file: z.string().min(1).max(1000).optional(),
  /** What changed on every element of the row. */
  changes: z.array(pushBackChangeSchema).max(200),
  /** Every element of the row, with what tells it apart from another one that takes its place. */
  elements: z.array(z.object({
    key: z.string().min(1).max(4000),
    selector: z.string().min(1).max(4000),
    component: z.string().max(400).optional(),
    text: z.string().max(400).optional(),
    /** What changed on this element only, besides `changes`: each card has its own text, for example. */
    changes: z.array(pushBackChangeSchema).max(200).optional(),
    /** What changed on elements inside this one: the row only counts them. */
    inside: z.array(z.object({ key: z.string().min(1).max(4000), selector: z.string().min(1).max(4000), changes: z.array(pushBackChangeSchema).min(1).max(200) })).max(200).optional(),
    /** Something inside was added or removed, or there is more than `inside` lists: Luci can't tell when all of it is back. */
    insideUnsure: z.boolean().optional()
  })).min(1).max(5000),
  /** The changes the person asked for, as their rows say them. */
  keep: z.array(z.string().min(1).max(1000)).max(20),
  /** How the page was shown: its values count only in the same width and color scheme. */
  view: z.object({ width: z.number().nonnegative(), dark: z.boolean() })
});
export type PushBack = z.infer<typeof pushBackSchema>;
export type PushBackInside = NonNullable<PushBack['elements'][number]['inside']>[number];

/** Luci keeps this much of a text: two longer ones that start the same can't be told apart. */
export const PUSH_BACK_TEXT_MAX = 200;

const changeText = (c: PushBackChange) => JSON.stringify([c.kind, c.property, c.from, c.to]);

/** The changes of a row's elements: what all of them share, and what each has on its own. */
export function splitPushBackChanges(elements: readonly (readonly PushBackChange[])[]): { shared: PushBackChange[]; own: PushBackChange[][] } {
  const sets = elements.map(changes => new Set(changes.map(changeText)));
  const isShared = (c: PushBackChange) => sets.every(s => s.has(changeText(c)));
  return { shared: (elements[0] ?? []).filter(isShared), own: elements.map(changes => changes.filter(c => !isShared(c))) };
}

/** The id of a side effect: its route, its elements and what changed on them, in any order. */
export function pushBackChangeId(route: string, elements: readonly (string | { key: string; changes: readonly PushBackChange[]; inside?: readonly PushBackInside[] | undefined })[], changes: readonly PushBackChange[]): string {
  const keyOf = (key: string, changes: readonly PushBackChange[], inside: readonly PushBackInside[] = []): string => (changes.length + inside.length
    ? JSON.stringify([key, changes.map(changeText).sort(), ...(inside.length ? [inside.map(i => keyOf(i.key, i.changes)).sort()] : [])])
    : key);
  const keys = elements.map(e => (typeof e === 'string' ? e : keyOf(e.key, e.changes, e.inside)));
  const text = JSON.stringify([route, keys.sort(), changes.map(changeText).sort()]);
  // cyrb53 twice with two seeds: only equal input has to give an equal id, nothing secret depends on it
  const hash = (seed: number) => {
    let a = 0xdeadbeef ^ seed;
    let b = 0x41c6ce57 ^ seed;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      a = Math.imul(a ^ c, 2654435761);
      b = Math.imul(b ^ c, 1597334677);
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36).padStart(11, '0');
  };
  return `${hash(0)}${hash(1)}`;
}

/** Whether `now` is exactly `pushed` the other way round: the same properties, each from its new value to the old one. */
export function isPushBackReversed(pushed: readonly PushBackChange[], now: readonly PushBackChange[]): boolean {
  const id = (c: PushBackChange, from: string, to: string) => JSON.stringify([c.kind, c.property, from, to]);
  const back = new Set(pushed.map(c => id(c, c.to, c.from)));
  return back.size > 0 && back.size === now.length && now.every(c => back.has(id(c, c.from, c.to)));
}

/** An element as Luci read it last (the Blink watcher's element state). */
export interface PushBackElementNow {
  structuralKey: string;
  selector: string;
  component?: string;
  declared: Readonly<Record<string, { value: string; unreadable?: boolean }>>;
  untracedDeclared?: Readonly<Record<string, { value: string; unreadable?: boolean }>>;
  styles: Readonly<Record<string, string>>;
  classes: readonly string[];
  attributes: Readonly<Record<string, string>>;
  ownText: string;
  /** Properties the pointer or the focus changes now. */
  interactionProps?: readonly string[];
}

function valueNow(el: PushBackElementNow, c: PushBackChange): string | null {
  if (c.kind === 'text') return el.ownText;
  if (c.kind === 'class') return [...el.classes].sort().join(' ');
  if (c.kind === 'attribute') return el.attributes[c.property] ?? '';
  if (el.interactionProps?.includes(c.property)) return null;
  const read = el.declared[c.property] ?? el.untracedDeclared?.[c.property];
  if (read?.unreadable) return null;
  return read?.value ?? el.styles[c.property] ?? '';
}

/**
 * Whether the whole side effect is undone: every element of the row is there, is still the same one, and has
 * every property back. Anything that can't be told apart for sure (an element that is gone, was replaced or
 * can't be read) is a no. `textOf` gives an element's text on the page now.
 */
export function isPushBackUndone(p: PushBack, elements: ReadonlyMap<string, PushBackElementNow>, textOf: (selector: string) => string | null): boolean {
  return p.elements.every(e => {
    const changes = [...p.changes, ...(e.changes ?? [])];
    if (!changes.length) return false;
    const textChanged = changes.some(c => c.kind === 'text');
    const now = elements.get(e.key);
    if (!now || now.selector !== e.selector || (now.component ?? '') !== (e.component ?? '')) return false;
    if (e.text !== undefined && !textChanged && textOf(e.selector) !== e.text) return false;
    if (e.insideUnsure) return false;
    const isBack = (el: PushBackElementNow, c: PushBackChange) => !(c.kind === 'text' && c.from.length >= PUSH_BACK_TEXT_MAX) && valueNow(el, c) === c.from;
    return changes.every(c => isBack(now, c)) && (e.inside ?? []).every(i => {
      const el = elements.get(i.key);
      return el?.selector === i.selector && i.changes.every(c => isBack(el, c));
    });
  });
}
