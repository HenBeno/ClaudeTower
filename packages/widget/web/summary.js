import { h } from './dom.js';
import { icon } from './icons.js';
import { t } from './i18n.js';

// "What it finished" + cost facts for a card, and the small formatters shared with the daily view.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** "45s", "12m", "1h 05m". */
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < MINUTE) return `${Math.max(1, Math.round(ms / 1000))}s`;
  if (ms < HOUR) return `${Math.round(ms / MINUTE)}m`;
  const hours = Math.floor(ms / HOUR);
  return `${hours}h ${String(Math.round((ms % HOUR) / MINUTE)).padStart(2, '0')}m`;
}

/** "820", "12.4k", "1.3M". */
export function formatTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** "$0.42", "<$0.01". Always an estimate: list prices, not your plan's bill. */
export function formatCost(usd) {
  if (!Number.isFinite(usd)) return '';
  if (usd > 0 && usd < 0.01) return '<$0.01';
  return `$${usd < 100 ? usd.toFixed(2) : Math.round(usd)}`;
}

export const totalTokens = (u) => (u ? u.input + u.output + u.cacheWrite + u.cacheRead : 0);

const costTip = () => t('costTip');

function fact(iconName, text, title, cls = '') {
  return h('span', { class: `fact ${cls}`, ...(title ? { title } : {}) }, icon(iconName, 12), h('span', {}, text));
}

/** One quiet line: duration, approvals, tokens and cost. Nothing is shown that we did not measure. */
export function factsLine(s, { finished }) {
  const c = s.counts;
  const u = s.usage;
  const parts = [
    finished && formatDuration(s.lastEventAt - s.startedAt) ? fact('clock', formatDuration(s.lastEventAt - s.startedAt), t('sessionLength')) : null,
    c?.approvals ? fact('check', `${c.approvals} ${t('approved')}`, t('youAllowed')) : null,
    c?.denied ? fact('x', `${c.denied} ${t('deniedCount')}`, t('youDenied'), 'bad') : null,
    u && totalTokens(u) ? fact('coin', `${formatTokens(totalTokens(u))} tok${u.costUsd !== undefined ? ` · ~${formatCost(u.costUsd)}` : ''}`, costTip()) : null,
  ].filter(Boolean);
  return parts.length ? h('div', { class: 'facts' }, parts) : null;
}

/** Excerpt of Claude's last reply, so you know what a finished session did without opening it. */
export function finishBlock(s) {
  if (!s.lastMessage) return null;
  return h('div', { class: 'finish', dir: 'auto', title: s.lastMessage }, h('span', { class: 'finish-text' }, s.lastMessage));
}
