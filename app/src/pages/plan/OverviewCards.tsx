/** The Overview's parts: key numbers, Needs attention, Coming up, and the bodies of its collapsible sections. */
import { useEffect, useMemo, useState } from "react";
import { CalendarClock, CircleAlert, Hand, Megaphone, Ruler, ShieldAlert, TriangleAlert, Wallet } from "lucide-react";
import type { Op, PersonAvailability, Plan, WorkWeek } from "@rakuplan/shared";
import { api, ApiError, type ActivityItem, type UpdateState } from "../../lib/api";
import { plural, shortDate } from "../../lib/format";
import { Link } from "../../lib/router";
import { Button, Card, Notice, ProgressRing } from "../../ui/kit";
import { MilestoneMark, STATUS, StatusButton } from "../../ui/Status";
import { RagChip, UpdateOverdue } from "../../ui/StatusUpdate";
import type { usePlanMath } from "./math";
import type { AttentionItem, ComingItem } from "./overviewData";
import { useTeamData } from "./teamData";

type Math = NonNullable<ReturnType<typeof usePlanMath>>;

/** Progress, how the finish compares, what's overdue, open risks and the Plan Check score. */
export function Kpis({ plan, math, raidOpen, planId }: { plan: Plan; math: Math; raidOpen: { risks: number; issues: number }; planId: string }) {
  const { progress, schedule, check } = math;
  const v = progress.baselineVarianceDays;
  const forecast = progress.forecastFinish ?? schedule.finish;
  const item = "flex flex-col gap-1";
  return (
    <Card aria-label="Key numbers">
      <dl className="m-0 grid grid-cols-2 gap-4 sm:grid-cols-3 xl:grid-cols-6">
        <div className="col-span-2 flex items-center gap-3 sm:col-span-1"><ProgressRing percent={progress.percent} size={56} /><div className={item}><dt className="text-sm text-muted">Progress</dt><dd className="m-0 text-[15px] font-semibold">{progress.doneCount} of {plural(progress.countedTasks, "task")} done</dd></div></div>
        <div className={item}><dt className="flex items-center gap-1 text-sm text-muted"><CalendarClock aria-hidden size={15} /> Forecast finish</dt><dd className={`m-0 text-lg font-bold ${forecast > schedule.finish ? "text-warn" : ""}`}>{shortDate(forecast)}</dd>{forecast > schedule.finish && <dd className="m-0 text-xs text-ink-2">Planned {shortDate(schedule.finish)}</dd>}</div>
        <div className={item}><dt className="flex items-center gap-1 text-sm text-muted"><TriangleAlert aria-hidden size={15} /> Overdue</dt><dd className={`m-0 text-lg font-bold ${progress.overdueCount ? "text-warn" : ""}`}>{progress.overdueCount ? plural(progress.overdueCount, "task") : "Nothing"}</dd></div>
        <div className={item}><dt className="text-sm text-muted">Vs baseline</dt><dd className={`m-0 text-lg font-bold ${v && v > 0 ? "text-warn" : v && v < 0 ? "text-good" : ""}`}>{v === null ? "No baseline" : v === 0 ? "On time" : v > 0 ? `${v}d late` : `${-v}d early`}</dd></div>
        <div className={item}><dt className="text-sm text-muted">Open risks and issues</dt><dd className={`m-0 text-lg font-bold ${raidOpen.risks + raidOpen.issues ? "text-warn" : ""}`}><Link to={`/p/${planId}/risks`} className="inline-flex min-h-11 items-center underline decoration-1 underline-offset-4">{raidOpen.risks + raidOpen.issues ? `${raidOpen.risks} risk${raidOpen.risks === 1 ? "" : "s"}, ${raidOpen.issues} issue${raidOpen.issues === 1 ? "" : "s"}` : "None open"}</Link></dd></div>
        <div className={item}><dt className="text-sm text-muted">Plan Check</dt><dd className="m-0 text-lg font-bold">{check.score} / 100</dd></div>
      </dl>
      {(plan.goal || plan.doneWhen) && (
        <dl className="m-0 mt-4 grid gap-2 border-t border-line pt-4 text-[15px] md:grid-cols-2">
          {plan.goal && <div><dt className="text-sm text-muted">Goal</dt><dd className="m-0">{plan.goal}</dd></div>}
          {plan.doneWhen && <div><dt className="text-sm text-muted">Done when</dt><dd className="m-0">{plan.doneWhen}</dd></div>}
        </dl>
      )}
    </Card>
  );
}

const ATTENTION_ICON: Record<AttentionItem["kind"], { Icon: typeof Hand; cls: string }> = {
  overdue: { Icon: TriangleAlert, cls: "text-warn" },
  approval: { Icon: Hand, cls: "text-primary" },
  approvals: { Icon: Hand, cls: "text-primary" },
  slipped: { Icon: Ruler, cls: "text-warn" },
  budget: { Icon: Wallet, cls: "text-warn" },
  update: { Icon: Megaphone, cls: "text-ink-2" },
  issues: { Icon: CircleAlert, cls: "text-bad" },
  problem: { Icon: ShieldAlert, cls: "text-bad" },
};

/** Real problems, most urgent first; each line goes to where you act on it. */
export function NeedsAttention({ items, onAnchor }: { items: AttentionItem[]; onAnchor: (hash: string) => void }) {
  const row = "flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-[15px] hover:bg-surface-2";
  return (
    <Card aria-label="Needs attention" className="flex flex-col gap-2">
      <h2 className="m-0 text-lg font-bold">Needs attention</h2>
      {items.length === 0 ? <p className="m-0 text-[15px] text-ink-2">All clear. Nothing needs you right now.</p> : (
        <ul className="-mx-2 m-0 flex list-none flex-col p-0">
          {items.map((it, i) => {
            const { Icon, cls } = ATTENTION_ICON[it.kind];
            const body = <><Icon aria-hidden size={18} className={`shrink-0 ${cls}`} /><span className="min-w-0">{it.text}</span></>;
            return (
              <li key={`${it.kind}:${i}`}>
                {it.to.startsWith("#") ? <button type="button" onClick={() => onAnchor(it.to)} className={row}>{body}</button> : <Link to={it.to} className={row}>{body}</Link>}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

/** Open work under way or starting in the next two weeks, earliest first. */
export function ComingUp({ coming, today, planId, canEdit, edit }: { coming: { items: ComingItem[]; more: number }; today: string; planId: string; canEdit: boolean; edit: (op: Op) => void }) {
  return (
    <Card aria-label="Coming up" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h2 className="m-0 text-lg font-bold">Coming up <span className="text-sm font-normal text-muted">next two weeks</span></h2>
        <Link to={`/p/${planId}/checklist`} className="inline-flex min-h-11 items-center text-sm font-semibold text-primary-ink">Full checklist</Link>
      </div>
      {coming.items.length === 0 ? <p className="m-0 text-[15px] text-ink-2">Nothing coming up in the next two weeks.</p> : (
        <ul className="m-0 flex list-none flex-col p-0">
          {coming.items.map((t) => {
            const when = t.milestone ? shortDate(t.end) : t.start < today ? "Under way" : shortDate(t.start);
            const meta = [t.owner, t.milestone ? null : `until ${shortDate(t.end)}`].filter(Boolean).join(" · ");
            const s = STATUS[t.status];
            return (
              <li key={t.id} className="flex items-center gap-3 border-t border-line py-2 first:border-t-0">
                <span className="w-16 shrink-0 text-sm font-semibold text-ink-2 sm:w-20">{when}</span>
                <div className="flex min-w-0 flex-1 flex-col">
                  <Link to={`/p/${planId}/checklist?task=${encodeURIComponent(t.id)}`} className="flex min-h-11 items-center gap-1.5 text-[15px] font-semibold">{t.milestone && <MilestoneMark />}<span className="min-w-0 break-words">{t.title}</span></Link>
                  <span className="flex flex-wrap items-center gap-x-1.5 text-sm text-muted">
                    {t.milestone && <span>Milestone</span>}
                    {meta && <span>{t.milestone ? `· ${meta}` : meta}</span>}
                    {t.overdue && <span className="rounded-full bg-bad-soft px-2 text-xs font-bold text-bad">overdue</span>}
                    {t.critical && <span className="rounded-full bg-warn-soft px-2 text-xs font-bold text-warn">critical</span>}
                  </span>
                </div>
                {canEdit ? (
                  <StatusButton status={t.status} title={t.title} onChange={(status) => edit({ kind: "setStatus", taskId: t.id, status })} />
                ) : (
                  <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-[13px] font-bold ring-1 ${s.cls}`}><s.Icon aria-hidden size={16} strokeWidth={2.5} />{s.label}</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {coming.more > 0 && <p className="m-0 text-sm text-muted">and {coming.more} more</p>}
    </Card>
  );
}

export function MilestonesBody({ plan, math }: { plan: Plan; math: Math }) {
  const list = plan.phases.flatMap((ph) => ph.tasks).filter((t) => t.milestone).map((t) => ({ t, date: math.schedule.tasks.get(t.id)?.end ?? math.schedule.finish, slip: math.variance.get(t.id) ?? 0 })).sort((a, b) => a.date.localeCompare(b.date));
  if (list.length === 0) return <p className="m-0 text-[15px] text-ink-2">This plan has no milestones.</p>;
  return (
    <ol className="m-0 flex list-none flex-wrap gap-x-6 gap-y-3 p-0">
      {list.map(({ t, date, slip }) => {
        const done = t.status === "done";
        return (
          <li key={t.id} className="flex min-w-40 items-start gap-2">
            <span aria-hidden className={`mt-1 h-3.5 w-3.5 shrink-0 rotate-45 rounded-[2px] ${done ? "bg-good" : slip > 0 ? "border-2 border-warn bg-surface" : "border-2 border-primary bg-surface"}`} />
            <span className="flex flex-col">
              <span className="text-[15px] font-semibold">{t.title}</span>
              <span className="text-sm text-ink-2">{shortDate(date)} · {done ? "Done" : slip > 0 ? `${slip}d later than the baseline` : "On track"}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export type WorkloadRow = { name: string; booked: number; available: number; over: boolean };

/** Hours booked on this plan over the next 10 working days, per person. */
export function useWorkload(plan: Plan, math: Math, people: Record<string, PersonAvailability>, workWeek: WorkWeek, today: string): WorkloadRow[] {
  const team = useTeamData(plan, math, people, workWeek, today);
  return useMemo(() => team.rows.map((r) => {
    const days = r.days.filter((d) => d.date >= today && d.workday).slice(0, 10);
    const booked = days.reduce((s, d) => s + d.booked, 0);
    const available = days.reduce((s, d) => s + d.available, 0);
    return { name: r.name, booked: Math.round(booked), available: Math.round(available), over: booked > available + 0.01 };
  }).filter((r) => r.booked > 0 || r.available > 0), [team, today]);
}

export function WorkloadBody({ rows }: { rows: WorkloadRow[] }) {
  return (
    <>
      <p className="m-0 text-sm text-ink-2">Hours booked on this plan over the next 10 working days.</p>
      {rows.length === 0 ? <p className="m-0 text-[15px] text-ink-2">No one has work booked yet.</p> : (
        <ul className="m-0 flex list-none flex-col gap-3 p-0">
          {rows.map((r) => (
            <li key={r.name} className="flex flex-col gap-1">
              <span className="flex items-baseline justify-between gap-2 text-[15px]"><strong>{r.name}</strong><span className={`text-sm ${r.over ? "font-bold text-warn" : "text-ink-2"}`}>{r.booked} of {r.available} h{r.over ? " · overbooked" : ""}</span></span>
              <span aria-hidden className="h-2 overflow-hidden rounded-full bg-line"><span className={`block h-full rounded-full ${r.over ? "bg-warn" : "bg-primary"}`} style={{ width: `${Math.min(100, r.available ? (r.booked / r.available) * 100 : 100)}%` }} /></span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** How far the finish moved since the baseline, and setting one (saved in History first, so it can be undone). */
export function Baseline({ plan, math, planId, canEdit }: { plan: Plan; math: Math; planId: string; canEdit: boolean }) {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [list, setList] = useState<Awaited<ReturnType<typeof api.baselines>> | null>(null);
  // Reload the list whenever the plan's baseline changes (here or on another device).
  useEffect(() => { api.baselines(planId).then(setList).catch(() => {}); }, [planId, plan.baselineSet, plan.baselineName]);
  const v = math.progress.baselineVarianceDays;
  // Tasks only (milestones move with the work that leads to them), and only work not yet finished.
  const slipped = [...math.variance].filter(([id, d]) => d > 0 && !math.byId.get(id)?.milestone && !["done", "skipped"].includes(math.byId.get(id)?.status ?? "")).length;
  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try { await f(); setList(await api.baselines(planId)); } catch (e) { setError(e instanceof ApiError ? e.message : "That didn't work. Try again."); } finally { setBusy(false); }
  };
  const save = () => run(async () => { await api.setBaseline(planId, name.trim() || undefined); setAdding(false); setName(""); });
  const items = list?.baselines ?? [];
  const full = list ? items.length >= list.limit : false;
  const field = "min-h-11 min-w-0 flex-1 rounded-xl border border-line bg-surface px-3 text-base font-normal";
  return (
    <>
      {plan.baselineSet && v !== null ? (
        <>
          <span className={`text-lg font-bold ${v > 0 ? "text-warn" : v < 0 ? "text-good" : ""}`}>{v === 0 ? "On the baseline" : v > 0 ? `${plural(v, "working day")} late` : `${plural(-v, "working day")} early`}</span>
          <span className="text-sm text-ink-2">Finish {shortDate(math.schedule.finish)} vs {plan.baselineName ? `"${plan.baselineName}"` : "the baseline"} set {shortDate(plan.baselineSet)}{slipped ? ` · ${plural(slipped, "task")} slipped` : ""}</span>
        </>
      ) : (
        <p className="m-0 text-[15px] text-ink-2">No baseline yet. Save one to keep today's planned dates and see how far each task slips from them.</p>
      )}
      {items.length > 1 && (
        <label className="flex flex-col gap-1.5 text-sm font-semibold">Compare to
          <select value={items.find((b) => b.active)?.id ?? ""} disabled={!canEdit || busy} onChange={(e) => void run(() => api.useBaseline(planId, e.target.value))} className={field}>
            {!items.some((b) => b.active) && <option value="">Choose a baseline</option>}
            {items.map((b) => <option key={b.id} value={b.id}>{b.name} ({shortDate(b.setOn)}{b.finish ? `, finish ${shortDate(b.finish)}` : ""})</option>)}
          </select>
        </label>
      )}
      {error && <Notice tone="bad">{error}</Notice>}
      {canEdit && (adding ? (
        <form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <label className="flex flex-col gap-1.5 text-sm font-semibold">Name for this baseline<input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder={`e.g. Signed contract (or Baseline ${items.length + 1})`} className={field} /></label>
          <p className="m-0 text-sm text-ink-2">Today's planned dates are saved under this name and the plan compares to them. {items.length ? "Your other baselines stay, so you can switch back." : ""} The current plan is saved in History first.</p>
          <div className="flex flex-wrap gap-2"><Button type="submit" disabled={busy}>Save baseline</Button><Button type="button" variant="secondary" onClick={() => setAdding(false)}>Cancel</Button></div>
        </form>
      ) : (
        <Button variant="secondary" className="self-start" disabled={busy || full} onClick={() => setAdding(true)}>{plan.baselineSet ? "Save a new baseline" : "Set baseline"}</Button>
      ))}
      {canEdit && full && !adding && <p className="m-0 text-sm text-muted">A plan keeps up to {list!.limit} baselines. Remove one below to save another.</p>}
      {items.length > 1 && (
        <details className="text-sm">
          <summary className="min-h-11 cursor-pointer py-2 font-semibold text-primary-ink">All baselines ({items.length} of {list!.limit})</summary>
          <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label="All baselines">
            {items.map((b) => (
              <li key={b.id} className="flex items-center gap-2 border-t border-line py-1.5">
                <span className="flex-1">{b.name} · set {shortDate(b.setOn)}{b.finish ? ` · finish ${shortDate(b.finish)}` : ""}{b.active ? " · compared to now" : ""}</span>
                {canEdit && !b.active && <button onClick={() => void run(() => api.removeBaseline(planId, b.id))} disabled={busy} className="min-h-11 rounded-lg px-2 font-semibold text-ink-2 underline" aria-label={`Remove the baseline ${b.name}`}>Remove</button>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

export function LatestUpdate({ planId, state }: { planId: string; state: UpdateState }) {
  return (
    <>
      <UpdateOverdue state={state} />
      {state.last ? (
        <>
          <span className="flex flex-wrap items-center gap-2"><RagChip rag={state.last.rag} short /><strong className="text-[15px]">{state.last.headline}</strong></span>
          <span className="text-sm text-muted">{new Date(state.last.at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</span>
        </>
      ) : (
        <p className="m-0 text-[15px] text-ink-2">No status update yet.</p>
      )}
      <Link to={`/p/${planId}/report`} className="inline-flex min-h-11 items-center self-start text-sm font-semibold text-primary-ink">{state.overdue || !state.last ? "Write and post an update" : "All updates"}</Link>
    </>
  );
}

const time = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

/** The last few lines of the plan's activity. */
export function RecentActivity({ items, planId }: { items: ActivityItem[] | null; planId: string }) {
  return (
    <>
      {items && items.length === 0 && <p className="m-0 text-[15px] text-ink-2">Nothing yet. Changes and comments show up here.</p>}
      {items && items.length > 0 && (
        <ul className="m-0 flex list-none flex-col p-0 text-[15px]">
          {items.slice(0, 5).map((i) => <li key={i.id} className="border-t border-line py-2 first:border-t-0">{i.summary} <span className="text-sm text-muted">· {time(i.at)}</span></li>)}
        </ul>
      )}
      <Link to={`/p/${planId}/activity`} className="inline-flex min-h-11 items-center self-start text-sm font-semibold text-primary-ink">All activity</Link>
    </>
  );
}
