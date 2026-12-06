/**
 * Company wages in the admin console (money access, "Company wages"), for `finance.wages` holders
 * only: the department rates panel (each department, how many people, its default hourly rate) and
 * the hourly rate field of the bulk "Set hourly rate". Amounts are never sent to anyone else.
 */
import { useEffect, useState } from "react";
import { readAmount } from "@rakuplan/shared";
import { api, ApiError, type Department, type OrgDetail } from "../../lib/api";
import { plural } from "../../lib/format";
import { Button, Card, Notice, Spinner } from "../../ui/kit";

const input = "min-h-11 rounded-xl border border-line bg-surface px-3 text-base font-normal";
const MAX = 100_000;

/** An hourly rate as typed: a number from 0 to 100,000; null when empty; "bad" when it can't be read. */
export function typedRate(text: string): number | null | "bad" {
  if (!text.trim()) return null;
  const n = readAmount(text, { hourly: true });
  return typeof n === "number" && n >= 0 && n <= MAX ? Math.round(n * 100) / 100 : "bad";
}

/** How a rate reads in lists (wage holders only). */
export const rateText = (r: number | null | undefined) => (r === null || r === undefined ? "None" : r.toFixed(2));

/** The hourly rate for bulk "Set hourly rate": empty clears it. */
export function RateField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const bad = typedRate(value) === "bad";
  return (
    <div className="flex flex-col gap-1.5">
      <label className="flex flex-col gap-1.5 text-sm font-semibold">Hourly rate
        <input inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} placeholder="Empty clears it" aria-invalid={bad} aria-describedby={bad ? "bulk-rate-error" : undefined} className={`${input} w-40`} />
      </label>
      {bad && <span id="bulk-rate-error" className="text-sm text-bad">Enter an amount from 0 to 100,000.</span>}
    </div>
  );
}

export function DepartmentRates({ org, onSaved }: { org: OrgDetail; onSaved: () => void }) {
  const [list, setList] = useState<Department[] | null>(null);
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const [busy, setBusy] = useState(false);
  const take = (d: Department[]) => { setList(d); setTyped(Object.fromEntries(d.map((x) => [x.name, x.hourlyRate === null || x.hourlyRate === undefined ? "" : String(x.hourlyRate)]))); };
  // Only wage holders load it; it loads again when wage access arrives (for example given to yourself).
  useEffect(() => {
    if (!org.can.wages) { setList(null); return; }
    api.departments(org.id).then((r) => take(r.departments)).catch((e) => setError(e instanceof ApiError ? e.message : "Couldn't load departments."));
  }, [org.id, org.can.wages]);
  if (!org.can.wages) return null;
  const changes = (list ?? []).filter((d) => { const t = typedRate(typed[d.name] ?? ""); return t !== "bad" && t !== (d.hourlyRate ?? null); });
  const bad = (list ?? []).some((d) => typedRate(typed[d.name] ?? "") === "bad");
  const save = () => {
    setBusy(true); setError(""); setSaved("");
    api.setDepartmentRates(org.id, changes.map((d) => ({ name: d.name, hourlyRate: typedRate(typed[d.name] ?? "") as number | null })))
      .then((r) => { take(r.departments); setSaved(`Saved ${plural(changes.length, "department rate")}. Plans use it for people without a rate of their own.`); onSaved(); })
      .catch((e) => setError(e instanceof ApiError ? e.message : "Couldn't save the rates."))
      .finally(() => setBusy(false));
  };
  return (
    <Card aria-label="Department rates" className="flex flex-col gap-3">
      <h2 className="m-0 text-lg font-bold">Department rates</h2>
      <p className="m-0 text-sm text-ink-2">A department's hourly rate is used on company plans for its people who have no rate of their own. Only people with wage access see these.</p>
      {!list && !error && <Spinner />}
      {list && list.length === 0 && <p className="m-0 text-[15px] text-muted">Nobody has a department yet. Set departments on People first.</p>}
      {list && list.length > 0 && (
        <ul className="m-0 flex list-none flex-col p-0">
          {list.map((d) => (
            <li key={d.name} className="flex flex-wrap items-center gap-3 border-t border-line py-2 first:border-t-0">
              <span className="flex min-w-0 flex-1 flex-col"><strong className="text-[15px]">{d.name}</strong><span className="text-sm text-ink-2">{plural(d.people, "person", "people")}</span></span>
              <label className="flex items-center gap-2 text-sm font-semibold"><span className="sr-only">Hourly rate for {d.name}</span>
                <input aria-label={`Hourly rate for ${d.name}`} inputMode="decimal" value={typed[d.name] ?? ""} onChange={(e) => { setTyped({ ...typed, [d.name]: e.target.value }); setSaved(""); }} placeholder="No rate" aria-invalid={typedRate(typed[d.name] ?? "") === "bad"} className={`${input} w-32 text-right`} />
                <span className="font-normal text-ink-2">an hour</span>
              </label>
            </li>
          ))}
        </ul>
      )}
      {bad && <Notice tone="warn">Rates are amounts from 0 to 100,000 an hour, or empty for none.</Notice>}
      {error && <Notice tone="bad">{error}</Notice>}
      {saved && <p role="status" className="m-0 text-sm font-semibold text-good">{saved}</p>}
      {list && list.length > 0 && <Button className="self-start" disabled={busy || bad || changes.length === 0} onClick={save}>{busy ? "Saving…" : changes.length ? `Save ${plural(changes.length, "department rate")}` : "Save department rates"}</Button>}
    </Card>
  );
}
