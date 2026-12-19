import { h } from './dom.js';
import { icon } from './icons.js';
import { locale, t } from './i18n.js';
import { formatCost, formatDuration, formatTokens } from './summary.js';

// Daily summary: what your Claude sessions did today (or over the last 7 days), from /stats.

const TOP_COMMANDS = 6;
const WEEK = 7;
const EMPTY_DAY = { sessions: 0, approvals: 0, denied: 0, waitedMs: 0, commands: {}, tokens: 0, costUsd: 0 };

/** "2026-12-17" in local time, matching the collector's dayKey. */
export function dayKey(at = Date.now()) {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const lastDays = (n, now = Date.now()) => Array.from({ length: n }, (_, i) => dayKey(now - (n - 1 - i) * 86_400_000));

function addDays(a, b) {
  const commands = { ...a.commands };
  for (const [k, v] of Object.entries(b.commands ?? {})) commands[k] = (commands[k] ?? 0) + v;
  return { sessions: a.sessions + b.sessions, approvals: a.approvals + b.approvals, denied: a.denied + b.denied, waitedMs: a.waitedMs + b.waitedMs, commands, tokens: a.tokens + b.tokens, costUsd: a.costUsd + b.costUsd };
}

/** One day, or the sum of the last 7. */
export function rangeTotals(stats, range, now = Date.now()) {
  const keys = range === 'week' ? lastDays(WEEK, now) : [dayKey(now)];
  return keys.reduce((acc, k) => addDays(acc, stats?.days?.[k] ?? EMPTY_DAY), EMPTY_DAY);
}

function tile(label, value, sub, cls = '') {
  return h('div', { class: `tile ${cls}` }, h('div', { class: 'tile-value' }, value), h('div', { class: 'tile-label' }, label), sub ? h('div', { class: 'tile-sub' }, sub) : null);
}

function commandBars(commands) {
  const top = Object.entries(commands).sort((a, b) => b[1] - a[1]).slice(0, TOP_COMMANDS);
  if (top.length === 0) return h('div', { class: 'no-tasks' }, t('nothingApproved'));
  const max = top[0][1];
  return h('div', { class: 'cmd-bars' }, top.map(([label, n]) =>
    h('div', { class: 'cmd-bar', title: `${label}: ${t('approvedTimes')} ${n}` },
      h('span', { class: 'cmd-name', dir: 'ltr' }, label),
      h('span', { class: 'cmd-track' }, h('i', { style: `width:${Math.max(4, Math.round((n / max) * 100))}%` })),
      h('span', { class: 'cmd-n' }, String(n)))));
}

/** Seven small columns of the selected metric; the label under each is the weekday. */
function weekColumns(stats, now = Date.now()) {
  const keys = lastDays(WEEK, now);
  const values = keys.map((k) => stats?.days?.[k]?.approvals ?? 0);
  const max = Math.max(1, ...values);
  const weekday = locale === 'he' ? 'he-IL' : 'en-GB';
  return h('div', { class: 'week', role: 'img', 'aria-label': `${t('weekApprovals')}: ${values.join(', ')}` },
    keys.map((k, i) => h('div', { class: `week-col${i === WEEK - 1 ? ' today' : ''}`, title: `${k}: ${values[i]} ${t('approvedTimes')}` },
      h('span', { class: 'week-n' }, values[i] ? String(values[i]) : ''),
      h('span', { class: 'week-bar' }, h('i', { style: `height:${Math.round((values[i] / max) * 100)}%` })),
      h('span', { class: 'week-day' }, new Date(`${k}T12:00:00`).toLocaleDateString(weekday, { weekday: 'narrow' })))));
}

export function dailyView(stats, { range, onRange, onBack }) {
  const totals = rangeTotals(stats, range);
  const seg = (key, label) => h('button', { class: `seg${range === key ? ' on' : ''}`, 'aria-pressed': range === key, onclick: () => onRange(key) }, label);
  const cost = totals.costUsd > 0 ? `~${formatCost(totals.costUsd)}` : '';
  return h('div', { class: 'detail daily', dir: locale === 'he' ? 'rtl' : 'ltr' },
    h('div', { class: 'back-bar' }, h('button', { class: 'back', onclick: onBack }, icon('back', 14), t('back'))),
    h('div', { class: 'detail-scroll' },
      h('div', { class: 'daily-head' }, h('h2', {}, range === 'week' ? t('last7') : t('today')), h('div', { class: 'segs' }, seg('today', t('today')), seg('week', t('week')))),
      h('div', { class: 'tiles' },
        tile(t('sessions'), String(totals.sessions)),
        tile(t('waitedForYou'), totals.waitedMs ? formatDuration(totals.waitedMs) : '0', t('waitedSub'), 'lime'),
        tile(t('approved'), String(totals.approvals), null, 'ok'),
        tile(t('deniedCount'), String(totals.denied), null, totals.denied ? 'bad' : ''),
        tile(t('tokens'), formatTokens(totals.tokens), cost ? `${cost} ${t('atListPrices')}` : t('costUnknown'), 'wide')),
      h('h3', {}, t('topCommands')), commandBars(totals.commands),
      h('h3', {}, t('weekApprovals')), weekColumns(stats)));
}
