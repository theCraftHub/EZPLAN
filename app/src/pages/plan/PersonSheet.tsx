/** One person's availability for this plan: hours a week, working days, days off. */
import { useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { PersonAvailability, WorkWeek } from "@rakuplan/shared";
import { api } from "../../lib/api";
import { longDate } from "../../lib/format";
import { HoursPicker } from "../../ui/HoursPicker";
import { Button, Notice } from "../../ui/kit";
import { usePlanCtx } from "./PlanContext";

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function PersonSheet({ planId, name, initial, workWeek, isNew, title, onSaved, onClose }: { planId: string; name: string; initial: PersonAvailability | undefined; workWeek: WorkWeek; isNew?: boolean; title?: string; onSaved: (name: string, a: PersonAvailability) => void; onClose: () => void }) {
  const [who, setWho] = useState(name);
  const [hours, setHours] = useState(initial?.hoursPerWeek ?? workWeek.hoursPerWeek);
  const [days, setDays] = useState<number[]>(initial?.workdays ?? workWeek.workdays);
  const [off, setOff] = useState(initial?.timeOff ?? []);
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const ctx = usePlanCtx();
  // Hourly rates are wages: only people with wage access (or a personal plan's budget viewers) see them.
  const showRate = (ctx.money ?? "wages") === "wages";
  // Company plans: the rate comes from the company unless the plan uses its own ("Use this rate on this plan").
  const company = ctx.planRates !== undefined;
  const ownAtStart = !company || (ctx.planRates ?? []).some((n) => n.toLowerCase() === name.toLowerCase());
  const [own, setOwn] = useState(ownAtStart);
  const companyRate = company && !ownAtStart ? initial?.rate : undefined;
  const [rate, setRate] = useState(initial?.rate?.toString() ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const toggle = (d: number) => setDays(days.includes(d) ? days.filter((x) => x !== d) : [...days, d].sort());
  const save = async () => {
    const n = who.trim();
    if (!n) return setError("Enter a name.");
    if (!days.length) return setError("Pick at least one working day.");
    // Using the company's rate: no rate is sent, so the plan keeps none of its own. Without wages none is
    // sent either, and the server keeps what's there.
    const typed = rate.trim() === "" ? undefined : Number(rate.replace(/,/g, ""));
    const r = !showRate ? undefined : company && !own ? undefined : typed;
    if (r !== undefined && !(r >= 0 && r <= 100000)) return setError("Enter an hourly rate from 0 to 100,000, or leave it empty.");
    if (showRate && company && own && r === undefined) return setError("Enter the rate to use on this plan, or untick \u201cUse this rate on this plan\u201d.");
    const a: PersonAvailability = { hoursPerWeek: hours, ...(r !== undefined ? { rate: Math.round(r * 100) / 100 } : {}), ...(JSON.stringify(days) !== JSON.stringify(workWeek.workdays) ? { workdays: days } : {}), ...(off.length ? { timeOff: off } : {}) };
    setBusy(true);
    try {
      await api.setPerson(planId, n, a, showRate && company && own);
      if (showRate && company) ctx.setPlanRate?.(n, own);
      onSaved(n, company && !own && companyRate !== undefined ? { ...a, rate: companyRate } : a);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save. Try again.");
      setBusy(false);
    }
  };
  return (
    <Dialog.Root open onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-30 bg-black/40" />
        <Dialog.Content className="fixed inset-x-0 bottom-0 z-40 flex max-h-[92dvh] flex-col gap-4 overflow-y-auto rounded-t-3xl bg-surface p-5 pb-[calc(20px+env(safe-area-inset-bottom))] shadow-xl lg:inset-y-0 lg:right-0 lg:left-auto lg:max-h-none lg:w-[460px] lg:rounded-none">
          <div className="flex items-start gap-3">
            <Dialog.Title className="m-0 flex-1 text-xl font-bold">{title ?? (isNew ? "Add a person to this plan" : `${name}'s availability`)}</Dialog.Title>
            <Dialog.Close aria-label="Close" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-line"><X aria-hidden size={18} /></Dialog.Close>
          </div>
          <Dialog.Description className="m-0 text-sm text-ink-2">{isNew ? "They appear in the schedule at once, and you can give them tasks. Inviting them to sign in comes with team accounts." : "Dates across the plan update as soon as you save."}</Dialog.Description>
          {error && <Notice tone="bad">{error}</Notice>}
          {isNew && <label className="flex flex-col gap-1.5 text-sm font-semibold">Name<input autoFocus value={who} onChange={(e) => setWho(e.target.value)} placeholder="e.g. Sam" className="min-h-11 rounded-xl border border-line bg-surface px-3 text-base font-normal" /></label>}
          <HoursPicker label="Hours a week for this project" value={hours} fullTime={workWeek.hoursPerWeek} workdays={days.length || 5} onChange={setHours} />
          {showRate && !company && <label className="flex flex-col gap-1.5 text-sm font-semibold">Hourly rate (optional)<input inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} placeholder="e.g. 85" className="min-h-11 rounded-xl border border-line bg-surface px-3 text-base font-normal" /><span className="font-normal text-muted">Used to work out costs from estimates and logged time. People who can see this plan's budget see those costs, so the rate can be worked out from them.</span></label>}
          {showRate && company && (
            <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
              <legend className="mb-1 p-0 text-sm font-semibold">Hourly rate</legend>
              <p className="m-0 text-sm text-ink-2">{own ? "This plan uses its own rate for them." : companyRate !== undefined ? `From the company: ${companyRate.toFixed(2)} an hour.` : ownAtStart ? "After saving, the company's rate applies, if it has one." : "The company has no rate for them."}</p>
              <label className="flex min-h-11 items-center gap-3 text-[15px]"><input type="checkbox" className="h-5 w-5" checked={own} onChange={(e) => { setOwn(e.target.checked); if (e.target.checked && !rate) setRate(companyRate?.toString() ?? ""); }} /> Use this rate on this plan</label>
              {own && <label className="flex flex-col gap-1.5 text-sm font-semibold">Rate on this plan<input inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} placeholder="e.g. 85" className="min-h-11 rounded-xl border border-line bg-surface px-3 text-base font-normal" /><span className="font-normal text-muted">Stays the same when the company's rate changes. Untick to go back to the company's rate.</span></label>}
            </fieldset>
          )}
          <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
            <legend className="mb-2 p-0 text-sm font-semibold">Working days</legend>
            <div className="flex flex-wrap gap-1.5">
              {[1, 2, 3, 4, 5, 6, 0].map((d) => (
                <button key={d} type="button" aria-pressed={days.includes(d)} onClick={() => toggle(d)} className={`min-h-11 min-w-12 rounded-xl border px-2 text-sm font-semibold ${days.includes(d) ? "border-ink bg-ink text-ground" : "border-line bg-surface"}`}>{DAY_NAMES[d]}</button>
              ))}
            </div>
          </fieldset>
          <div className="flex flex-col gap-2">
            <span className="text-sm font-semibold">Days off</span>
            {off.length === 0 && <span className="text-sm text-muted">None planned.</span>}
            {off.map((o, i) => (
              <div key={i} className="flex items-center justify-between gap-2 rounded-xl bg-surface-2 px-3 py-2 text-sm">
                <span>{longDate(o.start)}{o.end !== o.start ? ` to ${longDate(o.end)}` : ""}{o.label ? ` · ${o.label}` : ""}</span>
                <button onClick={() => setOff(off.filter((_, j) => j !== i))} className="min-h-10 px-2 font-semibold text-primary-ink">Remove</button>
              </div>
            ))}
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex flex-col gap-1 text-sm">First day off<input type="date" value={start} onChange={(e) => { setStart(e.target.value); if (!end) setEnd(e.target.value); }} className="min-h-11 rounded-xl border border-line bg-surface px-2" /></label>
              <label className="flex flex-col gap-1 text-sm">Last day off<input type="date" value={end} min={start} onChange={(e) => setEnd(e.target.value)} className="min-h-11 rounded-xl border border-line bg-surface px-2" /></label>
              <Button variant="secondary" disabled={!start || !end || end < start} onClick={() => { setOff([...off, { start, end }]); setStart(""); setEnd(""); }}>Add days off</Button>
            </div>
          </div>
          <div className="mt-auto flex gap-2 border-t border-line pt-4">
            <Button onClick={() => void save()} disabled={busy}>{busy ? "Saving…" : isNew ? "Add to plan" : "Save"}</Button>
            <Button variant="secondary" onClick={onClose}>Cancel</Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
