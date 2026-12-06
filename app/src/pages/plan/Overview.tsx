/**
 * The plan's home, the same on every screen (Nov 30): key numbers, what needs you now, what's coming
 * up, buttons to set up what's missing, then sections each person opens, hides and orders.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronRight, Eye, EyeOff, SlidersHorizontal } from "lucide-react";
import { money, type Op, type PersonAvailability, type Plan, type WageTotals, type WorkWeek } from "@rakuplan/shared";
import { api, type AiState, type UpdateState } from "../../lib/api";
import { plural, shortDate } from "../../lib/format";
import { Link } from "../../lib/router";
import { Button, Card } from "../../ui/kit";
import { RAG_WORD } from "../../ui/StatusUpdate";
import { useActivity } from "./Activity";
import { BudgetCard, hasBudget, usePlanBudget } from "./Budget";
import type { usePlanMath } from "./math";
import { Baseline, ComingUp, Kpis, LatestUpdate, MilestonesBody, NeedsAttention, RecentActivity, useWorkload, WorkloadBody } from "./OverviewCards";
import { comingUp, needsAttention } from "./overviewData";
import { normalizeSections, sectionLabel, SECTIONS_PREF, type SectionId, type SectionPrefs } from "./overviewSections";
import { usePlanCtx } from "./PlanContext";
import { PlanCheck } from "./PlanCheck";
import { TryChange } from "./TryChange";

type Math = NonNullable<ReturnType<typeof usePlanMath>>;
type Props = { inMaster?: boolean; plan: Plan; math: Math; today: string; canEdit: boolean; edit: (op: Op) => void; planId: string; version: number; statusUpdate: UpdateState; people: Record<string, PersonAvailability>; workWeek: WorkWeek; raidOpen: { risks: number; issues: number }; wageTotals?: WageTotals | null };

/** The open sections plus these, none of them hidden. */
const reveal = (p: SectionPrefs, ids: SectionId[]): SectionPrefs => ({ ...p, hidden: p.hidden.filter((x) => !ids.includes(x)), open: [...p.open, ...ids.filter((x) => !p.open.includes(x))] });
/** A moment in time as the reader's own calendar day (YYYY-MM-DD). */
const localDay = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

export function Overview(p: Props) {
  const { plan, math, today, canEdit, edit, planId, version, statusUpdate, people, workWeek, raidOpen, inMaster, wageTotals } = p;
  const { me, manager, tick, money: level } = usePlanCtx();
  // Without budget access there's no money anywhere: no Budget section, "Add costs" or over-budget line.
  const noMoney = level === "none";
  const budget = usePlanBudget(plan, planId, people, workWeek, wageTotals);
  const workload = useWorkload(plan, math, people, workWeek, today);
  const activity = useActivity(planId, version + tick).items;
  // Problems the person chose not to see again stay out of Needs attention too. Plan Check reports each change here.
  const [suppressions, setSuppressions] = useState<AiState["suppressions"]>([]);
  useEffect(() => { void api.ai(planId).then((a) => setSuppressions(a.suppressions)).catch(() => {}); }, [planId]);
  const attention = useMemo(
    () => needsAttention({ plan, math, planId, me, manager, statusUpdateOverdue: statusUpdate.overdue, openIssues: raidOpen.issues, overBy: noMoney ? 0 : budget.overBy, currency: budget.currency, suppressions }),
    [plan, math, planId, me, manager, statusUpdate.overdue, raidOpen.issues, budget.overBy, budget.currency, suppressions, noMoney],
  );
  const coming = useMemo(() => comingUp(plan, math, today), [plan, math, today]);

  // Each person's sections: order, hidden, open. Sections wait for the saved choice so nothing jumps.
  // Nothing is written until that choice has loaded; if it can't load, changes stay on this page only,
  // so a bad connection never replaces what the person saved.
  const [prefs, setPrefs] = useState<SectionPrefs | null>(null);
  const savable = useRef(false);
  const [loadFailed, setLoadFailed] = useState(false);
  // Saves go one after another, so the server always ends with the last thing the screen showed.
  const writes = useRef<Promise<unknown>>(Promise.resolve());
  const write = (value: SectionPrefs) => { writes.current = writes.current.then(() => api.setPref(SECTIONS_PREF, value)).catch(() => {}); };
  const early = useRef<SectionId[]>([]); // sections asked for (setup buttons, Needs attention) before the choice loaded
  const [customizing, setCustomizing] = useState(false);
  const [target, setTarget] = useState<SectionId | null>(null);
  useEffect(() => {
    let on = true;
    const loaded = (value: SectionPrefs, ok: boolean) => {
      if (!on) return;
      savable.current = ok;
      setLoadFailed(!ok);
      const asked = early.current;
      early.current = [];
      const next = asked.length ? reveal(value, asked) : value;
      setPrefs(next);
      if (asked.length && ok) write(next);
    };
    api.getPref(SECTIONS_PREF).then((r) => loaded(normalizeSections(r.value), true)).catch(() => loaded(normalizeSections(null), false));
    return () => { on = false; };
  }, []);
  // Scroll to (and focus) a section once it's on the page.
  useEffect(() => {
    if (!target) return;
    const el = document.getElementById(`section-${target}`);
    if (!el) return;
    el.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" });
    el.querySelector<HTMLButtonElement>("h2 button")?.focus({ preventScroll: true });
    setTarget(null);
  }, [target, prefs]);
  const saved = prefs ?? normalizeSections(null);
  const shown = noMoney ? { ...saved, order: saved.order.filter((x) => x !== "budget") } : saved;
  // The Budget section keeps its place in the saved order even while it's not shown.
  const save = (n: SectionPrefs) => {
    const order = [...n.order];
    if (noMoney && !order.includes("budget") && saved.order.includes("budget")) order.splice(Math.min(saved.order.indexOf("budget"), order.length), 0, "budget");
    const next = { ...n, order };
    setPrefs(next);
    if (savable.current) write(next);
  };
  const toggle = (id: SectionId) => save({ ...shown, open: shown.open.includes(id) ? shown.open.filter((x) => x !== id) : [...shown.open, id] });
  /** Opens a section (showing it if hidden), then scrolls to it and focuses its header: for setup buttons and Needs attention lines. */
  const goTo = (id: SectionId) => {
    if (prefs) save(reveal(prefs, [id]));
    else if (!early.current.includes(id)) early.current.push(id);
    setTarget(id);
  };
  const move = (id: SectionId, by: number) => {
    const order = shown.order.filter((x) => x !== id);
    order.splice(Math.max(0, Math.min(order.length, shown.order.indexOf(id) + by)), 0, id);
    save({ ...shown, order });
  };

  // One line per section while it's closed.
  const v = math.progress.baselineVarianceDays;
  const busiest = [...workload].sort((a, b) => b.booked - a.booked)[0];
  const last = statusUpdate.last;
  const summary: Record<SectionId, string> = {
    milestones: math.nextMilestone ? `Next: ${math.nextMilestone.task.title}, ${shortDate(math.nextMilestone.date)}` : "None",
    workload: busiest && busiest.booked > 0 ? `${busiest.name} ${busiest.booked} of ${busiest.available} h` : "No work booked",
    budget: !budget.hasMoney ? (budget.loggedHours > 0 ? `${budget.loggedHours} h logged` : "Not set up") : hasBudget(budget) ? `${money(budget.actual, budget.currency)} of ${money(budget.planned, budget.currency)}` : "Not set up",
    baseline: !plan.baselineSet || v === null ? "Not set up" : v === 0 ? "On the baseline" : v > 0 ? `${plural(v, "working day")} late` : `${plural(-v, "working day")} early`,
    update: last ? `${RAG_WORD[last.rag].split(":")[0]} · ${shortDate(localDay(last.at))}` : "None yet",
    check: `${math.check.score} / 100`,
    whatif: inMaster ? "Try changes from the master plan" : "See what a change would do",
    activity: activity === null ? "Loading" : activity[0]?.summary ?? "Nothing yet",
  };
  const body = (id: SectionId): ReactNode => {
    switch (id) {
      case "milestones": return <MilestonesBody plan={plan} math={math} />;
      case "workload": return <WorkloadBody rows={workload} />;
      case "budget": return <BudgetCard b={budget} planId={planId} rates={level !== "budget"} />;
      case "baseline": return <Baseline plan={plan} math={math} planId={planId} canEdit={canEdit} />;
      case "update": return <LatestUpdate planId={planId} state={statusUpdate} />;
      case "check": return <PlanCheck planId={planId} onSuppressions={setSuppressions} plan={plan} math={math} canEdit={canEdit} edit={edit} />;
      case "whatif": return inMaster
        ? <p className="m-0 text-sm text-ink-2">This plan is part of a master plan, so its dates depend on the others. Try changes from the master plan's Overview.</p>
        : <TryChange plan={plan} planId={planId} people={people} workWeek={workWeek} today={today} canEdit={canEdit} edit={edit} />;
      case "activity": return <RecentActivity items={activity} planId={planId} />;
    }
  };

  const setup = canEdit ? [
    !plan.baselineSet && <Button key="baseline" variant="secondary" onClick={() => goTo("baseline")}>Set baseline</Button>,
    !noMoney && !hasBudget(budget) && <Button key="costs" variant="secondary" onClick={() => goTo("budget")}>Add costs</Button>,
    !last && <Link key="update" to={`/p/${planId}/report`} className="inline-flex min-h-11 items-center rounded-xl border border-line bg-surface px-4 text-[15px] font-semibold text-ink hover:bg-surface-2">Post an update</Link>,
  ].filter(Boolean) : [];
  const visible = shown.order.filter((id) => !shown.hidden.includes(id));

  return (
    <div className="flex flex-col gap-4">
      <Kpis plan={plan} math={math} raidOpen={raidOpen} planId={planId} />
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-2 lg:items-start">
        <NeedsAttention items={attention} onAnchor={(hash) => goTo(hash.replace("#section-", "") as SectionId)} />
        <ComingUp coming={coming} today={today} planId={planId} canEdit={canEdit} edit={edit} />
      </div>
      {setup.length > 0 && (
        <div role="group" aria-labelledby="overview-setup" className="flex flex-wrap items-center gap-2">
          <span id="overview-setup" className="text-sm font-semibold text-ink-2">Get more from this plan</span>
          {setup}
        </div>
      )}

      <div className="mt-2 flex items-center justify-between gap-2">
        <h2 className="m-0 text-base font-bold text-ink-2">More about this plan</h2>
        <Button variant={customizing ? "primary" : "ghost"} disabled={!prefs} aria-expanded={customizing} aria-controls="overview-customize" onClick={() => setCustomizing(!customizing)}>
          <SlidersHorizontal aria-hidden size={18} /> {customizing ? "Done" : "Customize"}
        </Button>
      </div>
      {customizing && (
        <div id="overview-customize">
          <Card aria-label="Customize sections" className="flex flex-col gap-2">
            <p className="m-0 text-sm text-ink-2">Hide sections you don't use and move the others up or down. Saved for you only, on every device.</p>
            <ul className="m-0 flex list-none flex-col p-0">
              {shown.order.map((id, i) => {
                const label = sectionLabel(id);
                const hidden = shown.hidden.includes(id);
                const icon = "flex h-11 w-11 items-center justify-center rounded-lg ring-1 ring-line disabled:opacity-40";
                return (
                  <li key={id} className="flex items-center gap-2 border-t border-line py-1.5 first:border-t-0">
                    <span className={`min-w-0 flex-1 text-[15px] font-semibold ${hidden ? "text-muted" : ""}`}>{label}{hidden ? " (hidden)" : ""}</span>
                    <button type="button" aria-label={`Move ${label} up`} disabled={i === 0} onClick={() => move(id, -1)} className={icon}><ArrowUp aria-hidden size={16} /></button>
                    <button type="button" aria-label={`Move ${label} down`} disabled={i === shown.order.length - 1} onClick={() => move(id, 1)} className={icon}><ArrowDown aria-hidden size={16} /></button>
                    <button type="button" aria-label={hidden ? `Show ${label}` : `Hide ${label}`} onClick={() => save({ ...shown, hidden: hidden ? shown.hidden.filter((x) => x !== id) : [...shown.hidden, id] })} className={icon}>{hidden ? <Eye aria-hidden size={16} /> : <EyeOff aria-hidden size={16} />}</button>
                  </li>
                );
              })}
            </ul>
            <Button variant="secondary" className="self-start" onClick={() => save({ ...normalizeSections(null), open: shown.open })}>Reset order and show all</Button>
          </Card>
        </div>
      )}
      {loadFailed && <p role="status" className="m-0 text-sm text-ink-2">Couldn't load your saved sections. Changes here won't be kept.</p>}
      {prefs && (visible.length === 0
        ? <p className="m-0 text-[15px] text-ink-2">All sections are hidden. Use Customize to show them again.</p>
        : (
          <div className="gap-3 lg:columns-2 lg:gap-x-3 [&>*]:mb-3">
            {visible.map((id) => <Section key={id} id={id} label={sectionLabel(id)} summary={summary[id]} keep={id === "check"} open={shown.open.includes(id)} onToggle={() => toggle(id)}>{body(id)}</Section>)}
          </div>
        ))}
    </div>
  );
}

/** A collapsible section: its header names it and, while closed, sums it up in one line. */
function Section({ id, label, summary, keep = false, open, onToggle, children }: { id: SectionId; label: string; summary: string; keep?: boolean; open: boolean; onToggle: () => void; children: ReactNode }) {
  const name = `section-${id}-label`;
  const sum = !open || keep; // Plan Check keeps its score in the header while open
  return (
    <section id={`section-${id}`} aria-labelledby={name} className={`min-w-0 scroll-mt-24 rounded-2xl bg-surface shadow-[0_1px_2px_rgba(15,23,42,0.06)] ring-1 ring-line/60 break-inside-avoid`}>
      <h2 className="m-0 text-base">
        <button type="button" aria-expanded={open} aria-controls={`section-${id}-body`} aria-labelledby={name} aria-describedby={sum ? `section-${id}-summary` : undefined} onClick={onToggle} className="flex min-h-14 w-full items-center gap-3 rounded-2xl px-4 py-2.5 text-left hover:bg-surface-2">
          <ChevronRight aria-hidden size={18} className={`shrink-0 text-muted motion-safe:transition-transform ${open ? "rotate-90" : ""}`} />
          <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <span id={name} className="text-lg font-bold">{label}</span>
            {sum && <span id={`section-${id}-summary`} className="min-w-0 max-w-full truncate text-sm font-normal text-ink-2">{summary}</span>}
          </span>
        </button>
      </h2>
      <div id={`section-${id}-body`} hidden={!open} className="flex flex-col gap-3 px-4 pb-4">{open && children}</div>
    </section>
  );
}

