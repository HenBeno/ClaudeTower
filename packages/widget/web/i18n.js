// Hebrew when Hebrew is one of the preferred languages. Electron reports en-US first
// (the app ships no Hebrew locale pack) and puts the Windows language after it, so the
// first tag alone would leave a Hebrew machine in English.
function languageTags() {
  if (typeof navigator === 'undefined') return [];
  const list = Array.isArray(navigator.languages) ? [...navigator.languages] : [];
  if (navigator.language) list.unshift(navigator.language);
  return list;
}

const HEBREW = languageTags().some((tag) => /^(he|iw)\b/i.test(tag));

export const locale = HEBREW ? 'he' : 'en';

if (typeof document !== 'undefined' && HEBREW) {
  document.documentElement.lang = 'he';
  document.documentElement.dir = 'rtl';
}

const EN = {
  working: 'working', idle: 'idle', stale: 'stale', done: 'done', failed: 'failed',
  needs_permission: 'Needs Permission', needs_input: 'Needs Input',
  allowed: 'Allowed. Running now…', denied: 'Denied', answered: 'Answered. Claude is continuing…',
  workingNow: 'Working…', ready: 'Ready for your next message', failedLine: 'Stopped with an error',
  staleLine: 'No updates for a while', finished: 'Finished', session: 'Claude Code session',
  answerInClaude: 'Answer this one in Claude Code.',
  tasks: 'Tasks', current: ' (current)', noTasks: 'This session has no task list',
  back: 'Back to all sessions', lastReply: 'Last reply', lastCommand: 'Last command',
  noTool: 'No tool yet', recent: 'Recent activity', noEvents: 'No events yet',
  finishedList: 'Finished', hiddenList: 'Hidden', showAgain: 'Show again',
  openProject: 'Open project', dismiss: 'Dismiss', hide: 'Hide',
  hideTip: 'Hide from the list (the session keeps running)',
  goTerminal: 'Go to the terminal',
  noTerminal: "Couldn't find the terminal for this session.",
  noTerminalOpen: "Couldn't find the terminal for this session. Open the project in VS Code?",
  jumpTo: 'Jump to',
  question: 'Question', allow: 'Allow', deny: 'Deny', send: 'Send answer', skip: 'Skip',
  pickMore: 'Pick one or more', ownAnswer: 'Or type your own answer',
  confirm: 'Click again to confirm', showLess: 'Show less', showCommand: 'Show full command',
  showChange: 'Show the whole change', showCut: 'Show more (preview is cut)',
  moved: 'Moved to Claude Code',
  countdownTip: 'Time left to answer here. After that, Claude Code asks you in its own window.',
  alreadyAllowed: 'Already allowed', alreadyDenied: 'Already denied', alreadyAnswered: 'Already answered',
  cancelled: 'Request was cancelled', alreadyHandled: 'Already handled',
  sendFailed: 'Could not send the decision', messageFailed: 'Could not send the message',
  sessionEnded: 'This session has ended', restoreFailed: 'Could not restore',
  connect: 'Connect', connected: 'Connected', offline: 'Offline',
  waiting: 'waiting', sessions: 'sessions', sessionOne: 'session',
  soundOff: 'Sound is off. Turn on', soundOn: 'Sound is on. Turn off',
  closeTray: 'Close to the menu bar', restoreWindow: 'Restore the full window',
  stripTip: 'Compact strip: avatars only', miniTip: 'Minimize to a small bar',
  emptyTitle: 'No Claude Code sessions right now',
  emptySub: 'Start a session in your terminal and it shows up here.',
  connecting: 'Connecting…',
  missingToken: 'Open this page from the Agent Tower launcher; the access token is missing.',
  lostService: 'Agent Tower lost its background service. Quit and reopen Agent Tower.',
  cannotReach: 'Cannot reach the collector.',
  notConnected: "Claude Code isn't connected to Agent Tower yet, so no sessions show up.",
  approvalsOff: 'Approving from here is off for terminal sessions.',
  newSession: 'New session', projectFolder: 'Project folder', sessionPrompt: 'What should Claude do?',
  startSession: 'Start', startNeedsBoth: 'Enter a project folder and a task.', startFailed: 'Could not start the session.',
  replyIdle: 'Reply to Claude…', replyBusy: 'Claude is working: your message waits its turn',
  endSession: 'End this session', end: 'End', stop: 'Stop', sendBtn: 'Send', starting: 'Starting', failedPrefix: 'Failed',
  todayAbout: 'Today: about', openSummary: 'Open the daily summary', atList: 'at list prices. Open the daily summary',
  sessionLength: 'Session length', youAllowed: 'Permissions you allowed', youDenied: 'Permissions you denied',
  approved: 'approved', deniedCount: 'denied',
  costTip: 'Estimated at Anthropic list prices from the local transcript. Your plan may bill differently.',
  last7: 'Last 7 days', today: 'Today', week: '7 days',
  waitedForYou: 'Claude waited for you', waitedSub: 'on permissions and questions',
  tokens: 'Tokens', atListPrices: 'at list prices', costUnknown: 'cost shows for known models',
  topCommands: 'Most approved commands', weekApprovals: 'Approvals this week', nothingApproved: 'Nothing approved yet',
  approvedTimes: 'approved',
};

const HE = {
  working: 'עובד', idle: 'ממתין', stale: 'לא מעודכן', done: 'הסתיים', failed: 'נכשל',
  needs_permission: 'צריך אישור', needs_input: 'צריך תשובה',
  allowed: 'אושר. רץ עכשיו…', denied: 'נדחה', answered: 'נענתה. Claude ממשיך…',
  workingNow: 'עובד…', ready: 'מוכן להודעה הבאה', failedLine: 'נעצר עם שגיאה',
  staleLine: 'אין עדכון כבר זמן', finished: 'הסתיים', session: 'סשן של Claude Code',
  answerInClaude: 'על זה צריך לענות בתוך Claude Code.',
  tasks: 'משימות', current: ' (נוכחי)', noTasks: 'אין רשימת משימות בסשן הזה',
  back: 'חזרה לכל הסשנים', lastReply: 'תשובה אחרונה', lastCommand: 'פקודה אחרונה',
  noTool: 'עוד אין כלי', recent: 'פעילות אחרונה', noEvents: 'עוד אין אירועים',
  finishedList: 'שהסתיימו', hiddenList: 'מוסתרים', showAgain: 'הצג שוב',
  openProject: 'פתח פרויקט', dismiss: 'סגור', hide: 'הסתר',
  hideTip: 'הסתר מהרשימה (הסשן ממשיך לרוץ)',
  goTerminal: 'עבור לטרמינל',
  noTerminal: 'לא מצאתי את הטרמינל של הסשן הזה.',
  noTerminalOpen: 'לא מצאתי את הטרמינל של הסשן הזה. לפתוח את הפרויקט ב-VS Code?',
  jumpTo: 'מעבר אל',
  question: 'שאלה', allow: 'אשר', deny: 'דחה', send: 'שלח תשובה', skip: 'דלג',
  pickMore: 'אפשר לבחור כמה', ownAnswer: 'או כתוב תשובה משלך',
  confirm: 'לחץ שוב לאישור', showLess: 'הצג פחות', showCommand: 'הצג את כל הפקודה',
  showChange: 'הצג את כל השינוי', showCut: 'הצג עוד (התצוגה נחתכה)',
  moved: 'עבר ל-Claude Code',
  countdownTip: 'הזמן שנשאר לענות כאן. אחר כך Claude Code ישאל בחלון שלו.',
  alreadyAllowed: 'כבר אושר', alreadyDenied: 'כבר נדחה', alreadyAnswered: 'כבר נענתה',
  cancelled: 'הבקשה בוטלה', alreadyHandled: 'כבר טופל',
  sendFailed: 'לא הצלחתי לשלוח את ההחלטה', messageFailed: 'לא הצלחתי לשלוח את ההודעה',
  sessionEnded: 'הסשן הסתיים', restoreFailed: 'לא הצלחתי להחזיר',
  connect: 'התחבר', connected: 'מחובר', offline: 'לא מחובר',
  waiting: 'ממתינים', sessions: 'סשנים', sessionOne: 'סשן',
  soundOff: 'הקול כבוי. הדלק', soundOn: 'הקול דלוק. כבה',
  closeTray: 'סגור לשורת המשימות', restoreWindow: 'חזור לחלון המלא',
  stripTip: 'פס צר: רק דמויות', miniTip: 'מזער לפס קטן',
  emptyTitle: 'אין עכשיו סשנים של Claude Code',
  emptySub: 'פתח סשן בטרמינל והוא יופיע כאן.',
  connecting: 'מתחבר…',
  missingToken: 'פתח את הדף מתוך Agent Tower. חסר מפתח גישה.',
  lostService: 'השירות ברקע נעצר. סגור את Agent Tower ופתח אותו שוב.',
  cannotReach: 'אין חיבור לשירות של Agent Tower.',
  notConnected: 'Claude Code עוד לא מחובר ל-Agent Tower, אז לא מופיעים סשנים.',
  approvalsOff: 'אישור מהחלון הזה כבוי לסשנים בטרמינל.',
  newSession: 'סשן חדש', projectFolder: 'תיקיית הפרויקט', sessionPrompt: 'מה Claude צריך לעשות?',
  startSession: 'התחל', startNeedsBoth: 'צריך תיקיית פרויקט ומשימה.', startFailed: 'לא הצלחתי להתחיל את הסשן.',
  replyIdle: 'השב ל-Claude…', replyBusy: 'Claude עובד. ההודעה תחכה לתורה',
  endSession: 'סיים את הסשן', end: 'סיים', stop: 'עצור', sendBtn: 'שלח', starting: 'מתחיל', failedPrefix: 'נכשל',
  todayAbout: 'היום: בערך', openSummary: 'פתח את הסיכום היומי', atList: 'לפי מחירון. פתח את הסיכום היומי',
  sessionLength: 'אורך הסשן', youAllowed: 'אישורים שנתת', youDenied: 'בקשות שדחית',
  approved: 'אושרו', deniedCount: 'נדחו',
  costTip: 'הערכה לפי מחירון Anthropic, מהתמליל שנשמר במחשב. המנוי שלך עשוי לחייב אחרת.',
  last7: '7 הימים האחרונים', today: 'היום', week: '7 ימים',
  waitedForYou: 'Claude חיכה לך', waitedSub: 'על אישורים ושאלות',
  tokens: 'טוקנים', atListPrices: 'לפי מחירון', costUnknown: 'העלות מופיעה למודלים מוכרים',
  topCommands: 'הפקודות שאושרו הכי הרבה', weekApprovals: 'אישורים השבוע', nothingApproved: 'עדיין לא אושר כלום',
  approvedTimes: 'אושר',
};

const STR = { en: EN, he: HE };

export function t(key) {
  return STR[locale][key] ?? EN[key] ?? key;
}
