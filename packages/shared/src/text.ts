import { COLOR_PALETTE } from './types';

export function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, Math.max(0, max - 1))}…`;
}

const TAG = /<\/?[A-Za-z][\w:.-]*(?:\s[^<>]*)?>/g;
/** A tag the hook's 200-char prompt limit cut before its ">". */
const CUT_TAG = /<\/?[A-Za-z][\w:.-]*(?:\s[^<>]*)?$/;

/** True when text still holds markup such as `<agent-message from="x">` (but not "a < b"). */
export function hasMarkup(text: string): boolean {
  return new RegExp(TAG.source).test(text) || CUT_TAG.test(text);
}

function stripMarkup(text: string): string {
  return text.replace(TAG, ' ').replace(CUT_TAG, ' ');
}

/** Short card title from a prompt: markup tags are dropped, so `<tag attr="x">text</tag>` becomes `text`. */
export function titleFromPrompt(prompt: string, max: number): string {
  return truncate(stripMarkup(prompt), max);
}

/** Repairs a title saved before tags were stripped; clean titles come back unchanged. */
export function cleanStoredTitle(title: string): string {
  return hasMarkup(title) ? stripMarkup(title).replace(/\s+/g, ' ').trim() : title;
}

export function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

export function colorFor(sessionId: string): string {
  let hash = 0;
  for (let i = 0; i < sessionId.length; i++) {
    hash = (hash * 31 + sessionId.charCodeAt(i)) >>> 0;
  }
  return COLOR_PALETTE[hash % COLOR_PALETTE.length] ?? COLOR_PALETTE[0];
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
