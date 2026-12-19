import { locale } from './i18n.js';

// Collector labels stay English. The Hebrew UI translates the ones it shows.

const LABELS = {
  'Delete files': 'מחיקת קבצים', 'Edit file': 'עריכת קובץ', 'Write file': 'כתיבת קובץ',
  Question: 'שאלה', Plan: 'תוכנית', 'Read files': 'קריאת קבצים', Shell: 'מעטפת',
  'Git push': 'Git push', 'Git push · force': 'Git push · בכוח', 'Git push · delete': 'Git push · מחיקה',
  'Git commit': 'Git commit', 'Git commit · amend': 'Git commit · תיקון',
  'Git branch': 'Git branch', 'Git branch · delete': 'Git branch · מחיקה',
  'Git · read': 'Git · קריאה', 'Git reset': 'Git reset', 'Git reset · hard': 'Git reset · hard',
  'Git clean': 'Git clean', 'Git merge': 'Git merge', 'Git rebase': 'Git rebase', 'Git pull': 'Git pull',
  'Git add': 'Git add', 'Git stash': 'Git stash',
  'Node · tests': 'Node · בדיקות', 'Node · build': 'Node · בנייה', 'Node · lint': 'Node · lint',
  'Node · format': 'Node · עיצוב', 'Node · install': 'Node · התקנה', 'Node · uninstall': 'Node · הסרה',
  'Node · publish': 'Node · פרסום', 'Node · script': 'Node · סקריפט', Node: 'Node',
  'Python · tests': 'Python · בדיקות', 'Python · install': 'Python · התקנה', 'Python · uninstall': 'Python · הסרה', Python: 'Python',
  Docker: 'Docker', 'Docker compose': 'Docker compose', 'Docker run': 'Docker run', 'Docker build': 'Docker build',
  'Docker push': 'Docker push', 'Docker · delete': 'Docker · מחיקה', 'Docker · read': 'Docker · קריאה',
  Kubernetes: 'Kubernetes', Terraform: 'Terraform', 'Terraform apply': 'Terraform apply', 'Terraform destroy': 'Terraform destroy',
  Network: 'רשת', 'Network · send': 'רשת · שליחה', Remote: 'מרוחק', 'Remote copy': 'העתקה מרוחקת',
  Files: 'קבצים', System: 'מערכת', Build: 'בנייה', Web: 'רשת', 'Web search': 'חיפוש ברשת',
  Subagent: 'סוכן משנה', Tool: 'כלי',
};

const ALLOW = {
  Allow: 'אשר', 'Allow delete': 'אשר מחיקה', 'Allow edit': 'אשר עריכה', 'Allow write': 'אשר כתיבה',
  'Allow push': 'אשר push', 'Allow commit': 'אשר commit', 'Allow merge': 'אשר מיזוג',
  'Allow install': 'אשר התקנה', 'Allow publish': 'אשר פרסום', 'Allow apply': 'אשר החלה',
  'Allow destroy': 'אשר הריסה', 'Allow stop': 'אשר עצירה', 'Approve plan': 'אשר תוכנית',
};

const RISK = {
  'Deletes files recursively or forcefully': 'מוחק קבצים באופן רקורסיבי או בכוח',
  'Force-pushes and can overwrite remote history': 'דוחף בכוח ועלול לדרוס היסטוריה מרוחקת',
  'Discards uncommitted changes (git reset --hard)': 'מוחק שינויים שלא נשמרו (git reset --hard)',
  'Discards untracked files (git clean)': 'מוחק קבצים שלא במעקב (git clean)',
  'Pipes a download straight into a shell': 'מעביר הורדה ישירות למעטפת',
  'Runs with administrator rights (sudo)': 'רץ עם הרשאות מנהל (sudo)',
  'Opens file permissions to everyone': 'פותח הרשאות קבצים לכולם',
  'Writes directly to a disk device': 'כותב ישירות להתקן דיסק',
  'Drops a database object': 'מוחק אובייקט במסד הנתונים',
};

const ACTIONS = [
  [/^Edit (.+)$/, (name) => `עריכה של ${name}`],
  [/^Write (.+)$/, (name) => `כתיבה של ${name}`],
  [/^Delete (.+) and everything inside$/, (name) => `מחיקה של ${name} וכל מה שבפנים`],
  [/^Delete (.+)$/, (name) => `מחיקה של ${name}`],
  [/^Run (.+)$/, (name) => `הרצה של ${name}`],
  [/^Open (.+)$/, (name) => `פתיחה של ${name}`],
  [/^Install (.+)$/, (name) => `התקנה של ${name}`],
  [/^Remove (.+)$/, (name) => `הסרה של ${name}`],
];

const ACTION_EXACT = {
  'Look at files': 'הסתכלות על קבצים',
  'Answer a question': 'מענה על שאלה',
  'Approve the plan and start working': 'אישור התוכנית והתחלת העבודה',
  'Run a shell command': 'הרצת פקודת מעטפת',
  'Search the web': 'חיפוש ברשת',
  'Look at the repository status': 'הסתכלות על מצב המאגר',
  'Look at the changes': 'הסתכלות על השינויים',
  'Create a commit': 'יצירת commit',
  'Run the test suite': 'הרצת חבילת הבדיקות',
  'Install the project dependencies': 'התקנת התלויות של הפרויקט',
};

function translateAction(action) {
  if (ACTION_EXACT[action]) return ACTION_EXACT[action];
  for (const [pattern, render] of ACTIONS) {
    const match = pattern.exec(action);
    if (match) return render(match[1]);
  }
  return action;
}

function translateLabel(label) {
  if (LABELS[label]) return LABELS[label];
  if (label.endsWith(' · admin')) return `${translateLabel(label.slice(0, -8))} · מנהל`;
  if (label.startsWith('GitHub ')) return label;
  if (label.startsWith('MCP · ')) return label;
  if (label.startsWith('Build · ')) return `בנייה · ${label.slice(8)}`;
  if (label.startsWith('Git ')) return label;
  if (label.startsWith('Docker ')) return label;
  return label;
}

export function localizeCommand(cmd) {
  if (!cmd || locale !== 'he') return cmd;
  return {
    ...cmd,
    label: translateLabel(cmd.label ?? ''),
    action: translateAction(cmd.action ?? ''),
    allowLabel: ALLOW[cmd.allowLabel] ?? cmd.allowLabel,
  };
}

export function localizeRisk(reason) {
  if (!reason || locale !== 'he') return reason;
  return RISK[reason] ?? reason;
}
