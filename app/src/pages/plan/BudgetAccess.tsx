/**
 * "Who can see the budget" on the plan's Share page (money access): who always sees it, then people
 * from the plan and, on company plans, whole departments added by its managers (and people who
 * manage budget access). Hidden from everyone else. Everyone not listed gets no money at all.
 */
import { useEffect, useState } from "react";
import { Wallet, X } from "lucide-react";
import { api, ApiError, type BudgetAccess as Access, type Sharing } from "../../lib/api";
import { Button, Card, Notice } from "../../ui/kit";

/** When each plan's list was last saved: saving reconnects the plan's open screens, this one too. */
const savedAt = new Map<string, number>();
const field = "min-h-11 rounded-xl border border-line bg-surface px-3 text-base font-normal";

export function BudgetAccess({ planId, members }: { planId: string; members: Sharing["members"] }) {
  const [data, setData] = useState<Access | null>(null);
  const [users, setUsers] = useState<{ id: string; name: string }[]>([]);
  const [departments, setDepartments] = useState<string[]>([]);
  const [person, setPerson] = useState("");
  const [dept, setDept] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(() => Date.now() - (savedAt.get(planId) ?? 0) < 15_000);
  const [busy, setBusy] = useState(false);
  const take = (a: Access) => { setData(a); setUsers(a.grants.users); setDepartments(a.grants.departments); };
  useEffect(() => { api.budgetAccess(planId).then(take).catch(() => setData(null)); }, [planId]);
  if (!data?.canManage) return null;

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
          {addable.length > 0 && (
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex min-w-0 flex-1 basis-44 flex-col gap-1.5 text-sm font-semibold">Add someone on the plan
                <select value={person} onChange={(e) => setPerson(e.target.value)} className={field}>
                  <option value="">Choose</option>
                  {addable.map((m) => <option key={m.userId} value={m.userId}>{m.name}</option>)}
                </select>
              </label>
              <Button variant="secondary" disabled={!person} onClick={() => { const m = members.find((x) => x.userId === person); if (m) setUsers([...users, { id: m.userId, name: m.name }]); setPerson(""); setSaved(false); }}>Add person</Button>
            </div>
          )}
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
        {saved && !changed && <span role="status" className="text-sm font-semibold text-good">Saved.</span>}
      </div>
    </Card>
  );
}
