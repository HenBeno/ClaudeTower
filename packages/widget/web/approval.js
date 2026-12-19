import { h } from './dom.js';
import { icon } from './icons.js';
import { localizeCommand, localizeRisk } from './command-text.js';
import { t } from './i18n.js';

// Approval UI for sessions started from the widget. Drafts live in `drafts` so a
// re-render (every snapshot) never loses what the user already picked or typed.

const OTHER = '__other__';

function questionBlock(q, request, drafts, rerender, onDecide) {
  const draft = drafts.get(request.id) ?? {};
  const picked = draft[q.question] ?? [];
  const custom = draft[`${OTHER}${q.question}`] ?? '';
  const pick = (label) => {
    const multi = q.multiSelect === true;
    const current = drafts.get(request.id) ?? {};
    const prev = current[q.question] ?? [];
    const next = multi ? (prev.includes(label) ? prev.filter((l) => l !== label) : [...prev, label]) : [label];
    drafts.set(request.id, { ...current, [q.question]: next });
    // One choice sends immediately. Waiting for "Send answer" is what left the question open in Claude.
    if (!multi) {
      const answers = collectAnswers(request, drafts);
      if (answers) onDecide(request, { behavior: 'answer', answers });
    }
    rerender();
  };
  return h('div', { class: 'question' },
    q.header ? h('div', { class: 'q-header', dir: 'auto' }, q.header) : null,
    h('div', { class: 'action', dir: 'auto' }, q.question),
    q.multiSelect ? h('div', { class: 'q-hint' }, t('pickMore')) : null,
    h('div', { class: 'q-options' }, q.options.map((o) =>
      h('button', { class: `opt${picked.includes(o.label) ? ' picked' : ''}`, 'aria-pressed': picked.includes(o.label), dir: 'auto',
        onclick: (e) => { e.stopPropagation(); pick(o.label); } },
        h('span', { class: 'opt-label' }, o.label),
        o.description ? h('span', { class: 'opt-desc', dir: 'auto' }, o.description) : null))),
    h('input', { class: 'other', type: 'text', placeholder: t('ownAnswer'), value: custom, dir: 'auto', 'data-key': `${request.id}:${q.question}`,
      onclick: (e) => e.stopPropagation(),
      oninput: (e) => drafts.set(request.id, { ...(drafts.get(request.id) ?? {}), [`${OTHER}${q.question}`]: e.target.value }) }));
}

/** Answers payload for a question request, or undefined while something is unanswered. */
export function collectAnswers(request, drafts) {
  const draft = drafts.get(request.id) ?? {};
  const answers = {};
  for (const q of request.questions ?? []) {
    const typed = (draft[`${OTHER}${q.question}`] ?? '').trim();
    const picked = draft[q.question] ?? [];
    if (typed) answers[q.question] = typed;
    else if (picked.length > 0) answers[q.question] = q.multiSelect ? picked : picked[0];
    else return undefined;
  }
  return answers;
}

const ARM_TIMEOUT_MS = 4000;

/** "0:55" or "1:05". */
export function formatRemaining(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** Text for the countdown; the page refreshes it in place every second (see refreshCountdowns). */
export function countdownText(expiresAt, now = Date.now()) {
  const left = expiresAt - now;
  return left > 0 ? formatRemaining(left) : t('moved');
}

export function refreshCountdowns(root = document, now = Date.now()) {
  for (const el of root.querySelectorAll('[data-expires]')) el.textContent = countdownText(Number(el.getAttribute('data-expires')), now);
}

const countdownTip = () => t('countdownTip');

function countdown(request) {
  if (!request.expiresAt) return null;
  return h('span', { class: 'countdown', title: countdownTip() },
    icon('clock', 13), h('span', { 'data-expires': request.expiresAt }, countdownText(request.expiresAt)));
}

/** What the request does. Older collectors send no `command`: fall back to the summary. */
export function commandOf(request) {
  if (request.command) return localizeCommand(request.command);
  const question = request.kind === 'question';
  return localizeCommand({ kind: question ? 'question' : 'tool', label: question ? t('question') : request.toolName, tone: request.risk ? 'danger' : 'normal', action: request.summary, allowLabel: t('allow') });
}

export function badge(cmd) {
  return h('span', { class: `badge k-${cmd.kind}` }, icon(cmd.kind, 14), h('span', {}, cmd.label));
}

function riskLine(request) {
  return request.risk ? h('div', { class: 'risk', role: 'alert' }, icon('alert', 14), h('span', {}, localizeRisk(request.risk.reason))) : null;
}

const LONG_COMMAND = 140;

/** The exact command, dimmer than the sentence above it; long ones fold. Non-shell tools show their summary. */
function commandBlock(request, { expanded, rerender }) {
  if (!request.detail) return request.command && request.summary !== request.command.action ? h('div', { class: 'cmd plain', dir: 'ltr' }, request.summary) : null;
  const long = request.detail.length > LONG_COMMAND || request.detail.includes('\n');
  const open = expanded.has(request.id);
  return h('div', { class: 'cmd-wrap' },
    h('pre', { class: `cmd${long && !open ? ' folded' : ''}`, dir: 'ltr' }, h('span', { class: 'prompt' }, '$ '), request.detail),
    long ? h('button', { class: 'link', onclick: (e) => { e.stopPropagation(); open ? expanded.delete(request.id) : expanded.add(request.id); rerender(); } }, open ? t('showLess') : t('showCommand')) : null);
}

const DIFF_FOLDED_LINES = 8;
const DIFF_SIGN = { add: '+', del: '-', ctx: ' ' };

/** Red/green preview of an Edit / Write: what the file will look like, before you allow it. */
function diffBlock(request, { expanded, rerender }) {
  const { diff } = request;
  const key = `diff:${request.id}`;
  const open = expanded.has(key);
  const long = diff.lines.length > DIFF_FOLDED_LINES || diff.truncated;
  const shown = open ? diff.lines : diff.lines.slice(0, DIFF_FOLDED_LINES);
  const toggle = (e) => { e.stopPropagation(); open ? expanded.delete(key) : expanded.add(key); rerender(); };
  return h('div', { class: 'cmd-wrap' },
    h('div', { class: 'diff-head' },
      diff.path ? h('span', { class: 'diff-path', dir: 'ltr', title: diff.path }, diff.path.split(/[\\/]/).filter(Boolean).pop() ?? diff.path) : null,
      h('span', { class: 'diff-add' }, `+${diff.added}`), h('span', { class: 'diff-del' }, `-${diff.removed}`)),
    h('pre', { class: 'diff', dir: 'ltr' }, shown.map((l) => h('span', { class: `dl dl-${l.op}` }, `${DIFF_SIGN[l.op]} ${l.text}`))),
    long ? h('button', { class: 'link', onclick: toggle }, open ? t('showLess') : diff.truncated ? t('showCut') : t('showChange')) : null);
}

const hint = (isTop, key) => (isTop ? h('kbd', {}, key) : null);

/** A dangerous action needs a second click. Returns true when the decision was sent. */
export function pressAllow(request, ctx) {
  if (commandOf(request).tone === 'danger' && !ctx.armed.has(request.id)) {
    ctx.armed.add(request.id);
    ctx.rerender();
    setTimeout(() => { ctx.armed.delete(request.id); ctx.rerender(); }, ARM_TIMEOUT_MS);
    return false;
  }
  ctx.armed.delete(request.id);
  ctx.onDecide(request, { behavior: 'allow' });
  return true;
}

function permissionBlock(request, ctx, isTop) {
  const cmd = commandOf(request);
  const armed = ctx.armed.has(request.id);
  const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
  return h('div', { class: `approval tone-${cmd.tone}` },
    h('div', { class: 'approval-head' }, badge(cmd), countdown(request)),
    h('div', { class: 'action', dir: 'auto' }, cmd.action),
    riskLine(request),
    request.diff?.lines?.length ? diffBlock(request, ctx) : commandBlock(request, ctx),
    h('div', { class: 'approval-actions' },
      h('button', { class: `primary tone-${cmd.tone}${armed ? ' armed' : ''}`, onclick: stop(() => pressAllow(request, ctx)) },
        armed ? t('confirm') : cmd.allowLabel, hint(isTop, 'Y')),
      h('button', { class: 'secondary', onclick: stop(() => ctx.onDecide(request, { behavior: 'deny' })) }, t('deny'), hint(isTop, 'N'))));
}

export function approvalBlock(request, ctx) {
  const isTop = request.id === ctx.topId;
  if (request.kind === 'permission') return permissionBlock(request, ctx, isTop);
  const { drafts, rerender, onDecide } = ctx;
  const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
  const answers = collectAnswers(request, drafts);
  return h('div', { class: 'approval tone-ask' },
    h('div', { class: 'approval-head' }, badge(commandOf(request)), countdown(request)),
    (request.questions ?? []).map((q) => questionBlock(q, request, drafts, rerender, onDecide)),
    h('div', { class: 'approval-actions' },
      h('button', { class: 'primary tone-ask', disabled: answers ? undefined : true, title: answers ? undefined : t('ownAnswer'),
        onclick: stop(() => answers && onDecide(request, { behavior: 'answer', answers })) }, t('send')),
      h('button', { class: 'secondary', onclick: stop(() => onDecide(request, { behavior: 'deny', message: 'The user declined to answer' })) }, t('skip'))));
}

export function runBanner(run, { onStop, onDismiss }) {
  const text = run.status === 'failed' ? `${t('failedPrefix')}: ${run.title}${run.error ? ` (${run.error})` : ''}` : `${t('starting')}: ${run.title}`;
  return h('div', { class: `run-banner ${run.status}` }, h('span', { dir: 'auto' }, text),
    run.status === 'failed' ? h('button', { onclick: () => onDismiss(run.id) }, t('dismiss')) : h('button', { onclick: () => onStop(run.id) }, t('stop')));
}

/** Reply box for a session started from the widget: send a follow-up, or end the session. */
export function runControls(run, { drafts, onSend, onStop }) {
  const key = `msg:${run.id}`;
  const value = drafts.get(key) ?? '';
  const send = (input) => { const text = input.value.trim(); if (text) onSend(run.id, text, key); };
  const input = h('input', {
    type: 'text', class: 'reply', value, 'data-key': key, dir: 'auto',
    placeholder: run.status === 'idle' ? t('replyIdle') : t('replyBusy'),
    onclick: (e) => e.stopPropagation(),
    oninput: (e) => drafts.set(key, e.target.value),
    onkeydown: (e) => { e.stopPropagation(); if (e.key === 'Enter' && !e.isComposing) send(e.target); },
  });
  return h('div', { class: 'reply-row' }, input,
    h('button', { class: 'primary', onclick: (e) => { e.stopPropagation(); send(input); } }, t('sendBtn')),
    h('button', { class: 'secondary', title: t('endSession'), onclick: (e) => { e.stopPropagation(); onStop(run.id); } }, t('end')));
}
