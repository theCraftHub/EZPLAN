/** What the Overview puts first: things that need the viewer now, and work coming up. */
import { allTasks, awaitingApproval, isSuppressed, money, sameName, type Plan, type Suppression, type Task, type TaskStatus } from "@rakuplan/shared";
import type { planMath } from "./math";

type Math = NonNullable<ReturnType<typeof planMath>>;

export type AttentionItem = {
  kind: "overdue" | "approval" | "approvals" | "slipped" | "budget" | "update" | "issues" | "problem";
  text: string;
  to: string;
  taskId?: string;
};

const OVERDUE_LINES = 5;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const isOpen = (t: Task) => t.status !== "done" && t.status !== "skipped";

export function needsAttention(i: {
  plan: Plan;
  math: Math;
  planId: string;
  me?: string;
  manager?: boolean;
  statusUpdateOverdue: boolean;
  openIssues: number;
  overBy: number;
  currency: string | null;
  /** What the person chose not to be told about again (Plan Check's "Don't suggest this on this project again"). */
  suppressions?: readonly Suppression[];
}): AttentionItem[] {
  const out: AttentionItem[] = [];
  const base = `/p/${i.planId}`;
  const tasks = allTasks(i.plan);
  const task = (id: string) => `${base}/checklist?task=${encodeURIComponent(id)}`;

  // Most urgent first: the oldest due date (or planned finish) leads.
  const dueDay = (t: Task) => (t.due ?? i.math.schedule.tasks.get(t.id)?.end ?? "").slice(0, 10);
  const overdue = tasks.filter((t) => isOpen(t) && i.math.schedule.tasks.get(t.id)?.overdue).sort((a, b) => dueDay(a).localeCompare(dueDay(b)) || a.id.localeCompare(b.id));
  for (const t of overdue.slice(0, OVERDUE_LINES)) {
    out.push({ kind: "overdue", text: `${t.title || t.id} is overdue${t.owner ? ` (${t.owner})` : ""}`, to: task(t.id), taskId: t.id });
  }
  if (overdue.length > OVERDUE_LINES) out.push({ kind: "overdue", text: `and ${overdue.length - OVERDUE_LINES} more overdue tasks`, to: `${base}/checklist` });

  const waiting = tasks.filter(awaitingApproval);
  const mine = waiting.filter((t) => i.me && sameName(t.approver, i.me));
  for (const t of mine) out.push({ kind: "approval", text: `${t.title || t.id} waits for your approval`, to: task(t.id), taskId: t.id });
  if (i.manager) {
    const others = waiting.filter((t) => !mine.includes(t));
    if (others.length) out.push({ kind: "approvals", text: `${plural(others.length, "task waits", "tasks wait")} for approval`, to: `${base}/checklist` });
  }

  // Tasks only, as the Baseline section counts them: milestones move with the work before them.
  const slipped = tasks.filter((t) => isOpen(t) && !t.milestone && (i.math.variance.get(t.id) ?? 0) > 0);
  if (slipped.length) {
    const days = i.math.progress.baselineVarianceDays ?? 0;
    const finish = days > 0 ? `, finish +${plural(days, "working day", "working days")}` : "";
    out.push({ kind: "slipped", text: `${plural(slipped.length, "task is", "tasks are")} behind the baseline${finish}`, to: `${base}/checklist` });
  }

  if (i.overBy > 0) out.push({ kind: "budget", text: `Heading ${money(i.overBy, i.currency)} over budget`, to: "#section-budget" });
  if (i.statusUpdateOverdue) out.push({ kind: "update", text: "A status update is due", to: `${base}/report` });
  if (i.openIssues > 0) out.push({ kind: "issues", text: `${plural(i.openIssues, "open issue", "open issues")} in the risk log`, to: `${base}/risks` });
  for (const f of i.math.check.findings) {
    if (f.severity !== "problem" || isSuppressed({ kind: "tip", text: f.message, taskIds: f.taskIds }, i.suppressions ?? [])) continue;
    out.push({ kind: "problem", text: f.message, to: "#section-check" });
  }
  return out;
}

export type ComingItem = {
  id: string;
  title: string;
  owner: string | null;
  start: string;
  end: string;
  milestone: boolean;
  critical: boolean;
  overdue: boolean;
  status: TaskStatus;
};

const plusDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Open tasks under way or starting within 14 days of today, earliest start first. */
export function comingUp(plan: Plan, math: Math, today: string, limit = 8): { items: ComingItem[]; more: number } {
  const horizon = plusDays(today, 14);
  const all: ComingItem[] = [];
  for (const t of allTasks(plan)) {
    const s = math.schedule.tasks.get(t.id);
    if (!isOpen(t) || !s || s.start > horizon || s.end < today) continue;
    all.push({ id: t.id, title: t.title || t.id, owner: t.owner ?? null, start: s.start, end: s.end, milestone: t.milestone, critical: s.critical, overdue: s.overdue, status: t.status });
  }
  all.sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id));
  return { items: all.slice(0, limit), more: Math.max(all.length - limit, 0) };
}
