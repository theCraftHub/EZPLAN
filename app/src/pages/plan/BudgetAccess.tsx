/**
 * "Who can see the budget" on the plan's Share page (money access): who always sees it, then people
 * from the plan and, on company plans, whole departments added by its managers (and people who
 * manage budget access). Hidden from everyone else. Everyone not listed gets no money at all.
 */
import { useEffect, useId, useRef, useState } from "react";
import { Wallet, X } from "lucide-react";
import { api, ApiError, type BudgetAccess as Access, type Sharing } from "../../lib/api";
import { Button, Card, Notice } from "../../ui/kit";
import { usePlanCtx } from "./PlanContext";

/** When each plan's list was last saved: saving reconnects the plan's open screens, this one too. */
const savedAt = new Map<string, number>();
const field = "min-h-11 rounded-xl border border-line bg-surface px-3 text-base font-normal";

export function BudgetAccess({ planId, members }: { planId: string; members: Sharing["members"] }) {
  const [data, setData] = useState<Access | null>(null);
  const [users, setUsers] = useState<{ id: string; name: string }[]>([]);
  const [departments, setDepartments] = useState<string[]>([]);
  const [dept, setDept] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(() => Date.now() - (savedAt.get(planId) ?? 0) < 15_000);
  const [busy, setBusy] = useState(false);
  const take = (a: Access) => { setData(a); setUsers(a.grants.users); setDepartments(a.grants.departments); };
  const savedRef = useRef<HTMLSpanElement>(null);
  // People without budget access can't manage it: no call at all.
  const noMoney = usePlanCtx().money === "none";
  useEffect(() => { if (!noMoney) api.budgetAccess(planId).then(take).catch(() => setData(null)); }, [planId, noMoney]);
  // Saving reconnects the page: the "Saved." note takes focus when it comes back.
  useEffect(() => { if (saved && data) savedRef.current?.focus(); }, [saved, !!data]); // eslint-disable-line react-hooks/exhaustive-deps
  if (noMoney || !data?.canManage) return null;

  const changed = JSON.stringify([users.map((u) => u.id).sort(), departments.map((d) => d.toLowerCase()).sort()]) !== JSON.stringify([data.grants.users.map((u) => u.id).sort(), data.grants.departments.map((d) => d.toLowerCase()).sort()]);
  const addable = members.filter((m) => !users.some((u) => u.id === m.userId) && !data.always.includes(m.name));
  const deptsLeft = (data.departments ?? []).filter((d) => !departments.some((x) => x.toLowerCase() === d.toLowerCase()));
  const save = () => {
    setBusy(true); setError(""); setSaved(false);
    api.setBudgetAccess(planId, users.map((u) => u.id), departments)
      .then((a) => { savedAt.set(planId, Date.now()); take(a); setSaved(true); })
      .catch((e) => setError(e instanceof ApiError ? e.message : "Couldn't save who can see the budget."))
      .finally(() => setBusy(false));
  };
  const chip = (label: string, onRemove: () => void) => (
    <li key={label} className="flex min-h-11 items-center justify-between gap-2 border-t border-line py-1 first:border-t-0">
      <span className="text-[15px]">{label}</span>
      <Button variant="ghost" aria-label={`Remove ${label}`} onClick={() => { onRemove(); setSaved(false); }}><X aria-hidden size={18} /></Button>
    </li>
  );
  return (
    <Card aria-label="Who can see the budget" className="flex flex-col gap-3 lg:col-span-2">
      <h2 className="m-0 flex items-center gap-2 text-lg font-bold"><Wallet aria-hidden size={20} /> Who can see the budget</h2>
      <p className="m-0 text-[15px] text-ink-2">Costs, budget totals and hourly rates. Everyone else on the plan works with dates and hours only, and gets no money from the server.</p>
      <div className="flex flex-col gap-1">
        <h3 className="m-0 text-base font-bold">Always</h3>
        <ul aria-label="Always see the budget" className="m-0 flex list-none flex-wrap gap-2 p-0">
          {data.always.map((a) => <li key={a} className="rounded-full bg-surface-2 px-3 py-1 text-sm font-semibold ring-1 ring-line">{a}</li>)}
        </ul>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <section aria-label="People added" className="flex flex-col gap-2">
          <h3 className="m-0 text-base font-bold">People</h3>
          {users.length ? <ul className="m-0 flex list-none flex-col p-0">{users.map((u) => chip(u.name, () => setUsers(users.filter((x) => x.id !== u.id))))}</ul> : <p className="m-0 text-sm text-muted">Nobody added.</p>}
          {addable.length > 0 && <PersonSearch people={addable} onPick={(m) => { setUsers([...users, { id: m.userId, name: m.name }]); setSaved(false); }} />}
        </section>
        {data.departments && (
          <section aria-label="Departments added" className="flex flex-col gap-2">
            <h3 className="m-0 text-base font-bold">Departments</h3>
            {departments.length ? <ul className="m-0 flex list-none flex-col p-0">{departments.map((d) => chip(`${d} department`, () => setDepartments(departments.filter((x) => x !== d))))}</ul> : <p className="m-0 text-sm text-muted">No department added.</p>}
            {deptsLeft.length > 0 ? (
              <div className="flex flex-wrap items-end gap-2">
                <label className="flex min-w-0 flex-1 basis-44 flex-col gap-1.5 text-sm font-semibold">Add a department
                  <select value={dept} onChange={(e) => setDept(e.target.value)} className={field}>
                    <option value="">Choose</option>
                    {deptsLeft.map((d) => <option key={d} value={d}>{d}</option>)}
                  </select>
                </label>
                <Button variant="secondary" disabled={!dept} onClick={() => { setDepartments([...departments, dept]); setDept(""); setSaved(false); }}>Add department</Button>
              </div>
            ) : !data.departments.length && <p className="m-0 text-sm text-muted">Nobody in the company has a department yet.</p>}
            <p className="m-0 text-sm text-ink-2">Everyone in a department added here sees the budget, including people who join it later.</p>
          </section>
        )}
      </div>
      {error && <Notice tone="bad">{error}</Notice>}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={save} disabled={!changed || busy}>{busy ? "Saving…" : "Save who can see the budget"}</Button>
        {saved && !changed && <span ref={savedRef} tabIndex={-1} role="status" className="text-sm font-semibold text-good outline-none">Saved.</span>}
      </div>
    </Card>
  );
}

/**
 * Type to find someone on the plan (name or email), then pick them: a combobox with a list of
 * matches. Arrow keys move through the matches, Enter adds, Escape closes.
 */
function PersonSearch({ people, onPick }: { people: Sharing["members"]; onPick: (m: Sharing["members"][number]) => void }) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const id = useId();
  const k = q.trim().toLowerCase();
  const matches = people.filter((m) => !k || `${m.name} ${m.email}`.toLowerCase().includes(k)).slice(0, 8);
  const pick = (m: Sharing["members"][number]) => { onPick(m); setQ(""); setOpen(false); setActive(0); };
  return (
    <div className="relative flex flex-col gap-1.5">
      <label htmlFor={`${id}-input`} className="text-sm font-semibold">Add someone on the plan</label>
      <input
        id={`${id}-input`} role="combobox" aria-autocomplete="list" aria-expanded={open && matches.length > 0} aria-controls={`${id}-list`}
        aria-activedescendant={open && matches[active] ? `${id}-${matches[active].userId}` : undefined}
        value={q} placeholder="Type a name or email" autoComplete="off" className={field}
        onChange={(e) => { setQ(e.target.value); setOpen(true); setActive(0); }}
        onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") { e.preventDefault(); setOpen(true); setActive((a) => Math.min(a + 1, matches.length - 1)); }
          else if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
          else if (e.key === "Enter" && open && matches[active]) { e.preventDefault(); pick(matches[active]); }
          else if (e.key === "Escape") setOpen(false);
        }}
      />
      {open && (
        <ul id={`${id}-list`} role="listbox" aria-label="People on the plan" className="absolute top-full z-20 m-0 mt-1 flex max-h-72 w-full list-none flex-col overflow-auto rounded-xl bg-surface p-1 shadow-lg ring-1 ring-line">
          {matches.length === 0 && <li className="px-3 py-2 text-sm text-muted">No one on the plan matches.</li>}
          {matches.map((m, i) => (
            <li key={m.userId} id={`${id}-${m.userId}`} role="option" aria-selected={i === active} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(m)}
              className={`flex min-h-11 cursor-pointer flex-col justify-center rounded-lg px-3 py-1 ${i === active ? "bg-primary-soft text-primary-ink" : "hover:bg-surface-2"}`}>
              <span className="text-[15px] font-semibold">{m.name}</span><span className="truncate text-xs text-muted">{m.email}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
