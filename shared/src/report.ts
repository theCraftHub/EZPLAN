/**
 * Status updates: facts first (computed from the plan, works with AI off), wording second.
 * AI may only reword these facts; `onlyKnownNumbers` checks it added no numbers of its own.
 *
 * The update is read by everyone on the project, including people who never open the plan, so
 * the plain version is written in sentences: a one-line headline, a Summary that names the main
 * thing to watch, then Completed so far, Next steps and Also worth knowing (and Budget, only for
 * people who can see the budget).
 */
import { Calendar, toDay } from "./calendar";
import type { Progress, Schedule } from "./schedule";
import { allTasks, awaitingApproval, countsAsDone, type Plan } from "./schema";
import { budgetOf, money, type TimeEntry } from "./budget";

export type Rag = "green" | "amber" | "red";

/** The one thing the Summary points at, most urgent first: overdue work, a slip, a late pace, an approval. */
export type Watch =
  | { kind: "overdue"; title: string; owner: string | null; count: number }
  | { kind: "slipped"; title: string; days: number }
  | { kind: "pace"; forecastFinish: string }
  | { kind: "approval"; title: string; approver: string }
  | { kind: "none" };

export interface StatusFacts {
  planTitle: string;
  today: string;
  since: string;
  rag: Rag;
  health: string;
  percent: number;
  doneCount: number;
  countedTasks: number;
  finish: string;
  forecastFinish: string | null;
  baselineVarianceDays: number | null;
  doneSince: { title: string; by: string | null; date: string }[];
  slipped: { title: string; days: number }[];
  comingUp: { title: string; owner: string | null; start: string }[];
  overdue: { title: string; owner: string | null }[];
  milestones: { title: string; date: string; done: boolean }[];
  /** Everything finished (and approved where needed) since the start, newest first. */
  completed: { title: string; by: string | null; date: string | null }[];
  /** Phases with every task finished or skipped. */
  phasesDone: string[];
  /** Work under way now, with its scheduled end. */
  inProgress: { title: string; owner: string | null; end: string }[];
  /** Done tasks waiting for their approver. */
  waitingApproval: { title: string; approver: string }[];
  watch: Watch;
  /** Money (step N4), when the plan has any costs or rates. */
  budget?: { currency: string | null; planned: number; actual: number; forecast: number; overBy: number };
}

/** "Mar 14", or "Mar 14, 2028" when the year isn't the current one. */
const short = (iso: string, today?: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(today && iso.slice(0, 4) !== today.slice(0, 4) ? { year: "numeric" } : {}), timeZone: "UTC" });

export function statusFacts(plan: Plan, schedule: Schedule, progress: Progress, opts: { today: string; since?: string; rates?: Record<string, number>; time?: TimeEntry[] }): StatusFacts {
  const today = opts.today;
  const since = opts.since ?? new Date(Date.parse(`${today}T00:00:00Z`) - 7 * 86_400_000).toISOString().slice(0, 10);
  const cal = new Calendar();
  const tasks = allTasks(plan);
  const open = tasks.filter((t) => t.status !== "done" && t.status !== "skipped");
  const b = budgetOf(plan, { rates: opts.rates, time: opts.time });
  const rag: Rag = progress.suggestedHealth === "Off track" ? "red" : progress.suggestedHealth === "At risk" ? "amber" : "green";
  const at = (id: string) => schedule.tasks.get(id);
  const slipped = open
    .filter((t) => t.planned && at(t.id) && at(t.id)!.end > t.planned.end)
    .map((t) => ({ title: t.title, days: cal.workdaysBetween(t.planned!.end, at(t.id)!.end) }))
    .filter((s) => s.days > 0);
  const overdue = open.filter((t) => at(t.id)?.overdue).map((t) => ({ title: t.title, owner: t.owner ?? null }));
  const waitingApproval = tasks.filter(awaitingApproval).map((t) => ({ title: t.title, approver: t.approver! }));
  const complete = progress.suggestedHealth === "Complete";
  const worstSlip = [...slipped].sort((a, b) => b.days - a.days)[0];
  const watch: Watch = complete
    ? { kind: "none" }
    : overdue.length
      ? { kind: "overdue", title: overdue[0]!.title, owner: overdue[0]!.owner, count: overdue.length }
      : worstSlip
        ? { kind: "slipped", title: worstSlip.title, days: worstSlip.days }
        : progress.forecastFinish && progress.forecastFinish > schedule.finish
          ? { kind: "pace", forecastFinish: progress.forecastFinish }
          : waitingApproval.length
            ? { kind: "approval", ...waitingApproval[0]! }
            : { kind: "none" };
  return {
    planTitle: plan.title,
    today,
    since,
    rag,
    health: progress.suggestedHealth,
    percent: progress.percent,
    doneCount: progress.doneCount,
    countedTasks: progress.countedTasks,
    finish: schedule.finish,
    forecastFinish: progress.forecastFinish,
    baselineVarianceDays: progress.baselineVarianceDays,
    doneSince: tasks.filter((t) => t.status === "done" && t.done && t.done.date >= since).map((t) => ({ title: t.title, by: t.done!.by ?? null, date: t.done!.date })),
    slipped,
    comingUp: open
      // Not started yet and due to start within two weeks; one whose start has passed (but isn't overdue) starts today.
      .filter((t) => t.status === "todo" && !t.milestone && at(t.id) && !at(t.id)!.overdue && toDay(at(t.id)!.start) - toDay(today) <= 14)
      .sort((a, b) => at(a.id)!.start.localeCompare(at(b.id)!.start))
      .slice(0, 8)
      .map((t) => ({ title: t.title, owner: t.owner ?? null, start: at(t.id)!.start > today ? at(t.id)!.start : today })),
    overdue,
    milestones: tasks.filter((t) => t.milestone).map((t) => ({ title: t.title, date: at(t.id)?.end ?? schedule.finish, done: t.status === "done" })),
    completed: tasks
      .filter((t) => !t.milestone && countsAsDone(t))
      .map((t) => ({ title: t.title, by: t.done?.by ?? null, date: t.done?.date ?? null }))
      .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "")),
    phasesDone: plan.phases.filter((ph) => ph.tasks.length && ph.tasks.every((t) => countsAsDone(t) || t.status === "skipped")).map((ph) => ph.title),
    inProgress: open
      .filter((t) => t.status === "progress" && at(t.id))
      .sort((a, b) => at(a.id)!.end.localeCompare(at(b.id)!.end))
      .map((t) => ({ title: t.title, owner: t.owner ?? null, end: at(t.id)!.end })),
    waitingApproval,
    watch,
    ...(b.hasMoney ? { budget: { currency: b.currency, planned: b.planned, actual: b.actual, forecast: b.forecast, overBy: b.overBy } } : {}),
  };
}

export interface ReportText {
  headline: string;
  sections: { title: string; text: string }[];
}

/** How many names a sentence lists before it says "and N more". */
const LIST_MAX = 6;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** "A", "A and B", "A, B and C", or "A, B, C and 4 more". */
export function joinAnd(items: string[], max = LIST_MAX): string {
  const shown = items.length > max ? [...items.slice(0, max), `${items.length - max} more`] : items;
  return shown.length <= 1 ? (shown[0] ?? "") : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}
/** Groups items by a person (in first-seen order); items with nobody come last under null. */
function byPerson<T>(items: T[], who: (x: T) => string | null): [string | null, T[]][] {
  const groups = new Map<string | null, T[]>();
  for (const x of items) groups.set(who(x), [...(groups.get(who(x)) ?? []), x]);
  return [...groups].sort(([a], [b]) => Number(a === null) - Number(b === null));
}
const sentence = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);
const q = (title: string) => `"${title}"`;

function summaryOf(f: StatusFacts, d: (iso: string) => string): string {
  if (f.health === "Complete") return `All the work is done: ${plural(f.countedTasks, "task")} finished.`;
  const late = f.forecastFinish && f.forecastFinish > f.finish ? f.forecastFinish : null;
  const state =
    f.rag === "green" ? `The project is on schedule to finish ${d(f.finish)}.`
    : f.rag === "amber" ? `The project is at risk of slipping, but is still planned to finish ${d(f.finish)}.`
    : late ? `The project is off track: at the current pace it would finish ${d(late)}, not ${d(f.finish)}.`
    : `The project is off track: the finish has moved to ${d(f.finish)}.`;
  const recent = f.completed.filter((c) => c.date && c.date >= f.since).length;
  const done = f.doneCount === 0
    ? "Nothing is finished yet."
    : `${f.doneCount} of ${plural(f.countedTasks, "task")} ${f.doneCount === 1 ? "is" : "are"} done${recent ? `, ${recent} of them since ${d(f.since)}` : ""}.`;
  const w = f.watch;
  const watch =
    w.kind === "overdue" ? (w.count === 1 ? `The main thing to watch is ${q(w.title)}, which is overdue${w.owner ? ` (${w.owner})` : ""}.` : `The main thing to watch is ${plural(w.count, "overdue task")}, starting with ${q(w.title)}${w.owner ? ` (${w.owner})` : ""}.`)
    : w.kind === "slipped" ? `The main thing to watch is ${q(w.title)}, which has slipped ${plural(w.days, "working day")} against the plan.`
    : w.kind === "pace" ? (f.rag === "red" ? "The main thing to watch is the pace of work." : `The main thing to watch is the pace: at the current rate the work would finish ${d(w.forecastFinish)}.`)
    : w.kind === "approval" ? `The main thing to watch is ${q(w.title)}, which is done but waiting for ${w.approver} to approve it.`
    : "Nothing needs special attention right now.";
  return [state, done, watch].join(" ");
}

function completedOf(f: StatusFacts, d: (iso: string) => string): string {
  if (!f.completed.length) return "Nothing is finished yet.";
  const recent = f.completed.filter((c) => c.date && c.date >= f.since);
  const earlier = f.completed.filter((c) => !(c.date && c.date >= f.since));
  const lines: string[] = [];
  if (recent.length) {
    const who = byPerson(recent, (c) => c.by).map(([by, xs]) => (by ? `${by} finished ${joinAnd(xs.map((x) => x.title))}.` : `${sentence(joinAnd(xs.map((x) => x.title)))} ${xs.length === 1 ? "was" : "were"} also finished.`));
    lines.push(`Since ${d(f.since)}: ${who.join(" ")}`);
  }
  if (earlier.length) lines.push(`${recent.length ? "Before that" : "Since the start"}: ${joinAnd(earlier.map((c) => c.title))}.`);
  if (f.phasesDone.length) lines.push(`${f.phasesDone.length === 1 ? "Phase" : "Phases"} finished: ${joinAnd(f.phasesDone)}.`);
  lines.push(`${f.doneCount} of ${plural(f.countedTasks, "task")} done in all.`);
  return lines.join(" ");
}

function nextStepsOf(f: StatusFacts, d: (iso: string) => string): string {
  if (f.health === "Complete") return "Nothing left to do.";
  const lines: string[] = [];
  for (const [owner, xs] of byPerson(f.inProgress, (t) => t.owner)) {
    const items = joinAnd(xs.map((x) => `${x.title} (${x.end < f.today ? "overdue" : `until ${d(x.end)}`})`));
    lines.push(owner ? `${owner} is working on ${items}.` : `Under way with nobody assigned: ${items}.`);
  }
  for (const [owner, xs] of byPerson(f.comingUp, (t) => t.owner)) {
    const when = (x: { start: string }) => (x.start <= f.today ? "today" : `on ${d(x.start)}`);
    lines.push(owner
      ? `${owner} starts ${joinAnd(xs.map((x) => `${x.title} ${when(x)}`))}.`
      : `Ready to start with nobody assigned yet: ${joinAnd(xs.map((x) => `${x.title} (${x.start <= f.today ? "today" : d(x.start)})`))}.`);
  }
  if (f.waitingApproval.length) lines.push(`Waiting on: ${joinAnd(byPerson(f.waitingApproval, (a) => a.approver).map(([who, xs]) => `${who} to approve ${joinAnd(xs.map((x) => x.title))}`))}.`);
  return lines.length ? lines.join(" ") : "Nothing is under way or due to start in the next two weeks.";
}

function alsoOf(f: StatusFacts, d: (iso: string) => string): string {
  const lines: string[] = [];
  if (f.overdue.length) lines.push(`${f.overdue.length === 1 ? "One task is" : `${f.overdue.length} tasks are`} overdue: ${joinAnd(f.overdue.map((o) => `${o.title}${o.owner ? ` (${o.owner})` : ""}`))}.`);
  if (f.slipped.length) lines.push(`Running late against the baseline: ${joinAnd(f.slipped.map((s) => `${s.title} (${plural(s.days, "working day")})`))}.`);
  if (f.forecastFinish && f.forecastFinish > f.finish) lines.push(`At the current pace the work would finish ${d(f.forecastFinish)} instead of ${d(f.finish)}.`);
  if (f.baselineVarianceDays) lines.push(`The finish is ${plural(Math.abs(f.baselineVarianceDays), "working day")} ${f.baselineVarianceDays > 0 ? "later than" : "earlier than"} the baseline.`);
  const next = f.milestones.filter((m) => !m.done).sort((a, b) => a.date.localeCompare(b.date))[0];
  if (next) lines.push(`Next milestone: ${next.title}, ${d(next.date)}.`);
  return lines.length ? lines.join(" ") : "Nothing else to flag.";
}

/** The update written from facts alone (always available; also what the AI rewords). */
export function templateReport(f: StatusFacts): ReportText {
  const d = (iso: string) => short(iso, f.today);
  const complete = f.health === "Complete";
  return {
    headline: `${f.planTitle}: ${f.health.toLowerCase()}, ${f.percent}% done, ${complete ? "finished" : "finishing"} ${d(f.finish)}.`,
    sections: [
      { title: "Summary", text: summaryOf(f, d) },
      { title: "Completed so far", text: completedOf(f, d) },
      { title: "Next steps", text: nextStepsOf(f, d) },
      { title: "Also worth knowing", text: alsoOf(f, d) },
      // Kept as its own section: the server adds it after any AI wording, which never sees money.
      ...(f.budget ? [{ title: "Budget", text: `${money(f.budget.actual, f.budget.currency, "en-US")} spent of ${money(f.budget.planned, f.budget.currency, "en-US")} planned; forecast ${money(f.budget.forecast, f.budget.currency, "en-US")}.${f.budget.overBy > 0 ? ` Heading ${money(f.budget.overBy, f.budget.currency, "en-US")} over budget.` : ""}` }] : []),
    ],
  };
}

/** The update as plain text, ready to paste into an email or chat. */
export function reportAsText(r: ReportText): string {
  return [r.headline, "", ...r.sections.flatMap((s) => [s.title, s.text, ""])].join("\n").trim();
}

const numbersIn = (s: string) => new Set((s.match(/\d+(?:[.,]\d+)?/g) ?? []).map((n) => n.replace(",", ".")));

/** True when every number in the reworded text already appears in the facts (no invented figures). */
export function onlyKnownNumbers(text: ReportText, facts: StatusFacts): boolean {
  const known = numbersIn(JSON.stringify(facts) + " " + JSON.stringify(templateReport(facts)));
  for (const n of numbersIn([text.headline, ...text.sections.flatMap((s) => [s.title, s.text])].join(" "))) if (!known.has(n)) return false;
  return true;
}

const CURRENCY_AMOUNT = /[$€£¥₹]\s?\d|\d\s?[$€£¥₹]|\d\s?(?:USD|EUR|GBP|SEK|NOK|DKK|CHF|JPY|CAD|AUD|NZD|INR)\b|\b(?:USD|EUR|GBP|SEK|NOK|DKK|CHF|JPY|CAD|AUD|NZD|INR)\s?\d/i;
/** Marks that can sit inside one written number: grouping or decimal marks, one at a time. */
const INSIDE_NUMBER = /^[.,'’    ]$/;

/**
 * The values a written number can mean, whichever convention it uses: grouping marks dropped
 * ("1.200" is 1200), or the last "." or "," as the decimal mark ("1.200,50" is 1200.5). In cents.
 */
export function numberReadings(written: string): number[] {
  const digits = (x: string) => x.replace(/[^\d]/g, "");
  const out = new Set<number>([Number(digits(written)) * 100]);
  const m = /^(.*)[.,](\d{1,2})$/.exec(written);
  if (m) out.add(Number(digits(m[1]!) || "0") * 100 + Number(m[2]!.padEnd(2, "0")));
  return [...out].filter(Number.isFinite);
}

/**
 * Every way the digits in a text could be read as one number: each run of digits alone, and each
 * stretch of up to five neighbouring runs joined by a single grouping or decimal mark ("1.200",
 * "1 200", "1'200", "1.200,00"), under both conventions. Neighbouring numbers ("T3 1200",
 * "1200, 98765") are therefore also read one by one, never only merged.
 */
export function numberCandidates(text: string): number[] {
  const runs = [...text.matchAll(/\d+/g)].map((m) => ({ at: m.index!, digits: m[0] }));
  const out = new Set<number>();
  for (let i = 0; i < runs.length; i++) {
    let written = runs[i]!.digits;
    for (const c of numberReadings(written)) out.add(c);
    for (let j = i + 1; j < runs.length && j < i + 5; j++) {
      const gap = text.slice(runs[j - 1]!.at + runs[j - 1]!.digits.length, runs[j]!.at);
      if (!INSIDE_NUMBER.test(gap)) break;
      written += gap + runs[j]!.digits;
      for (const c of numberReadings(written)) out.add(c);
    }
  }
  return [...out];
}

/**
 * A backstop on AI wording (which is made from facts without any money): true when it shows money
 * outside the Budget section: an amount marked with a currency, or any reading of its numbers (see
 * numberCandidates) equal to one of the budget figures. `figures`: more money the plan has (phase,
 * task and wage totals) besides the facts' own.
 */
export function moneyOutsideBudget(text: ReportText, facts: StatusFacts, figures: number[] = []): boolean {
  const outside = [text.headline, ...text.sections.filter((s) => s.title.trim().toLowerCase() !== "budget").flatMap((s) => [s.title, s.text])].join("\n");
  if (CURRENCY_AMOUNT.test(outside)) return true;
  const b = facts.budget;
  if (b?.currency && /^[A-Za-z]{3}$/.test(b.currency) && new RegExp(`\\b${b.currency}\\b`, "i").test(outside) && /\d/.test(outside)) return true;
  const money = new Set([...(b ? [b.planned, b.actual, b.forecast, b.overBy] : []), ...figures].filter((n) => n > 0).map((n) => Math.round(n * 100)));
  if (!money.size) return false;
  return numberCandidates(outside).some((c) => money.has(c));
}
