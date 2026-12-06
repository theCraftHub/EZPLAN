/**
 * Company wages (money access, "Company wages"): one hourly rate per person on their company
 * profile (`org_members.hourly_rate`, carried by invites until the person joins) and default rates
 * per department (`org_departments`). Only `finance.wages` holders see or set any of it; nobody else
 * receives an `hourlyRate` field. Plans in a company workspace use the effective rate for each of
 * their people: the plan's own rate (an override, set by wage holders), else the person's, else
 * their department's, else none. Plan people are matched to company members by the account the plan
 * links them to, else by name as busy times are (`sameName`: the full name or the first name), but
 * only when that name points at one member: a wrong wage is worse than none.
 *
 * Changing wages is audited (never with amounts) and marks the company's wages as changed
 * (`organizations.wages_seq`, part of every company plan's money epoch, room.ts). No plan room is
 * called: each open connection with money access is ended on its room's next message (live.ts) and
 * reloads with the new rates. One write however many plans the company has.
 */
import type { Hono } from "hono";
import { MAX_HOURLY_RATE, planPeople, sameName, type PersonAvailability, type Plan } from "@rakuplan/shared";
import type { Clock, Db, SqlStatement, User } from "./ports";
import { audit } from "./orgs";
import { consoleOf, hasPermission } from "./permissions";

/** A rate as stored and sent: 0 to 100,000, rounded to cents; null when it isn't one. */
export function rateOf(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_HOURLY_RATE ? Math.round(v * 100) / 100 : null;
}

/** A stored rate (SQLite REAL; null for none). */
export const storedRate = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** A department's key everywhere (rates, members, invites): trimmed, inner spaces collapsed, lowercase. */
export const deptKey = (name: string) => name.replace(/\s+/g, " ").trim().toLowerCase();

/** After a wage write and its audit row: company plans' open connections with money reload (see the top). */
export async function wagesChanged(db: Db, orgId: string): Promise<void> {
  await db.run(`UPDATE organizations SET wages_seq = (SELECT COALESCE(MAX(seq), 0) FROM audit_log WHERE org_id = ?) WHERE id = ?`, [orgId, orgId]);
}

/** How a rate reads in previews (wage holders only). */
export const rateWord = (r: number | null) => (r === null ? "No rate" : r.toFixed(2));

/** Whether the company has any wage set (people or departments): plans skip the matching otherwise. */
export async function hasWages(db: Db, orgId: string): Promise<boolean> {
  return !!(await db.first(`SELECT 1 AS x FROM org_members WHERE org_id = ? AND hourly_rate IS NOT NULL UNION ALL SELECT 1 AS x FROM org_departments WHERE org_id = ? AND hourly_rate IS NOT NULL LIMIT 1`, [orgId, orgId]));
}

type Member = { user_id: string; name: string; hourly_rate: number | null; department: string | null };

/** The one company member a plan's name means: the linked account, else a unique `sameName` match (a full-name match first). */
function memberFor(name: string, linkedTo: string | undefined, members: Member[]): Member | null {
  if (linkedTo) return members.find((m) => m.user_id === linkedTo) ?? null;
  const full = members.filter((m) => m.name.trim().toLowerCase() === name.trim().toLowerCase());
  if (full.length) return full.length === 1 ? full[0]! : null;
  const first = members.filter((m) => sameName(name, m.name));
  return first.length === 1 ? first[0]! : null;
}

/** A company's members and department rates, read once per request for every plan of it (`cache`). */
type OrgWages = { members: Member[]; depts: Map<string, number> } | null;
export type WageCache = Map<string, Promise<OrgWages>>;

async function orgWages(db: Db, org: string): Promise<OrgWages> {
  if (!(await hasWages(db, org))) return null;
  const members = await db.all<Member>(`SELECT om.user_id, u.name, om.hourly_rate, om.department FROM org_members om JOIN users u ON u.id = om.user_id WHERE om.org_id = ? AND om.status = 'active'`, [org]);
  const depts = new Map((await db.all<{ name_key: string; hourly_rate: number }>(`SELECT name_key, hourly_rate FROM org_departments WHERE org_id = ? AND hourly_rate IS NOT NULL`, [org])).map((d) => [d.name_key, Number(d.hourly_rate)]));
  return { members, depts };
}

/** What working out a company plan's rates needs; null for personal plans and companies without wages. */
async function wageContext(db: Db, planId: string, cache?: WageCache) {
  const org = (await db.first<{ org_id: string | null }>(`SELECT w.org_id FROM plans p JOIN workspaces w ON w.id = p.workspace_id WHERE p.id = ?`, [planId]))?.org_id;
  if (!org) return null;
  let got = cache?.get(org);
  if (!got) { got = orgWages(db, org); cache?.set(org, got); }
  const w = await got;
  if (!w) return null;
  const linked = new Map((await db.all<{ name_key: string; user_id: string }>(`SELECT name_key, user_id FROM plan_people WHERE plan_id = ? AND user_id IS NOT NULL`, [planId])).map((r) => [r.name_key, r.user_id]));
  return { ...w, linked };
}

function ratesFor(ctx: NonNullable<Awaited<ReturnType<typeof wageContext>>>, names: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const name of names) {
    const m = memberFor(name, ctx.linked.get(name.toLowerCase()), ctx.members);
    if (!m) continue;
    const rate = storedRate(m.hourly_rate) ?? (m.department ? ctx.depts.get(deptKey(m.department)) : undefined);
    if (rate !== undefined && rate !== null) out.set(name, rate);
  }
  return out;
}

/** The company rates (the person's own, else their department's) for a company plan's people, by the name the plan uses. */
export async function companyRates(db: Db, planId: string, names: string[]): Promise<Map<string, number>> {
  const ctx = names.length ? await wageContext(db, planId) : null;
  return ctx ? ratesFor(ctx, names) : new Map();
}

/**
 * A plan's people with each one's effective rate: the plan's own rate wins; anyone without one gets
 * the company's (company plans only). `plan` (or a function loading it, called only when the company
 * has wages) adds the people it names who have no availability saved.
 */
export async function withCompanyRates(db: Db, planId: string, people: Record<string, PersonAvailability>, plan?: Plan | null | (() => Promise<Plan | null>), cache?: WageCache): Promise<Record<string, PersonAvailability>> {
  const ctx = await wageContext(db, planId, cache);
  if (!ctx) return people;
  const p = typeof plan === "function" ? await plan() : plan;
  const names = new Map<string, string>();
  for (const n of [...Object.keys(people), ...(p ? planPeople(p) : [])]) if (!names.has(n.toLowerCase())) names.set(n.toLowerCase(), n);
  const rates = ratesFor(ctx, [...names.values()].filter((n) => people[n]?.rate === undefined));
  if (!rates.size) return people;
  const out = { ...people };
  for (const [name, rate] of rates) out[name] = { ...(out[name] ?? {}), rate };
  return out;
}

// ---------------------------------------------------------------- department rates

export interface WageDeps { db: Db; clock: Clock; notFound: { error: string } }

/**
 * Departments people are in, with how many active people; wage holders also get each one's rate and
 * departments given a rate that nobody is in yet (others only see departments with people).
 */
async function departmentsOf(db: Db, orgId: string, withRates: boolean) {
  const counts = await db.all<{ department: string; n: number }>(`SELECT department, COUNT(*) AS n FROM org_members WHERE org_id = ? AND status = 'active' AND department IS NOT NULL AND trim(department) != '' GROUP BY department`, [orgId]);
  const rows = new Map((await db.all<{ name_key: string; name: string; hourly_rate: number | null }>(`SELECT name_key, name, hourly_rate FROM org_departments WHERE org_id = ?`, [orgId])).map((r) => [r.name_key, r]));
  const out = new Map<string, { name: string; hourlyRate: number | null; people: number }>();
  for (const c of counts) {
    const key = deptKey(c.department);
    const e = out.get(key) ?? { name: c.department.replace(/\s+/g, " ").trim(), hourlyRate: storedRate(rows.get(key)?.hourly_rate), people: 0 };
    e.people += Number(c.n);
    out.set(key, e);
  }
  if (withRates) for (const [key, r] of rows) if (!out.has(key)) out.set(key, { name: r.name, hourlyRate: storedRate(r.hourly_rate), people: 0 });
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name)).map((e) => (withRates ? e : { name: e.name, people: e.people }));
}

export function registerWageRoutes(app: Hono<{ Variables: { user: User } }>, d: WageDeps) {
  const { db, clock } = d;

  // Departments with how many people are in each; their default rates only for wage holders.
  app.get("/api/orgs/:id/departments", async (c) => {
    const x = await consoleOf(db, c.req.param("id"), c.get("user").id);
    if (!x) return c.json(d.notFound, 404);
    return c.json({ departments: await departmentsOf(db, x.org.id, hasPermission(x.p, "finance.wages")) });
  });

  // Set or clear department rates: { departments: [{ name, hourlyRate: number | null }] }. Wage holders only.
  app.put("/api/orgs/:id/departments", async (c) => {
    const user = c.get("user");
    const x = await consoleOf(db, c.req.param("id"), user.id);
    if (!x) return c.json(d.notFound, 404);
    if (!hasPermission(x.p, "finance.wages")) return c.json({ error: "Only people with wage access can set department rates." }, 403);
    const b = await c.req.json<{ departments?: unknown }>().catch(() => null);
    const list = Array.isArray(b?.departments) ? (b!.departments as { name?: unknown; hourlyRate?: unknown }[]) : null;
    if (!list || !list.length || list.length > 500) return c.json({ error: "Send the departments to change." }, 400);
    const changes = new Map<string, { name: string; rate: number | null }>();
    for (const r of list) {
      const name = typeof r?.name === "string" ? r.name.replace(/\s+/g, " ").trim().slice(0, 60) : "";
      const rate = r?.hourlyRate === null ? null : rateOf(r?.hourlyRate);
      if (!name) return c.json({ error: "Each department needs a name." }, 400);
      if (r.hourlyRate !== null && rate === null) return c.json({ error: `The ${name} rate must be an hourly amount from 0 to 100,000, or empty.` }, 400);
      changes.set(deptKey(name), { name, rate }); // the last one for a department wins
    }
    const now = clock.now();
    const before = new Map((await db.all<{ name_key: string; name: string; hourly_rate: number | null }>(`SELECT name_key, name, hourly_rate FROM org_departments WHERE org_id = ?`, [x.org.id])).map((r) => [r.name_key, r]));
    // People's spelling of the department wins for its name.
    const spelled = new Map((await db.all<{ department: string }>(`SELECT DISTINCT department FROM org_members WHERE org_id = ? AND department IS NOT NULL`, [x.org.id])).map((r) => [deptKey(r.department), r.department.replace(/\s+/g, " ").trim()]));
    const writes: SqlStatement[] = [];
    const set: string[] = [], cleared: string[] = [];
    for (const [key, ch] of changes) {
      const was = before.get(key);
      if ((was ? storedRate(was.hourly_rate) : null) === ch.rate) continue;
      const name = spelled.get(key) ?? was?.name ?? ch.name;
      writes.push({ sql: `INSERT INTO org_departments (org_id, name_key, name, hourly_rate, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (org_id, name_key) DO UPDATE SET name = excluded.name, hourly_rate = excluded.hourly_rate, updated_by = excluded.updated_by, updated_at = excluded.updated_at`, params: [x.org.id, key, name, ch.rate, user.id, now] });
      (ch.rate === null ? cleared : set).push(name);
    }
    if (writes.length) {
      await db.batch(writes);
      // One audit row for the whole change (never the amounts), like a bulk change of people.
      const all = [...set, ...cleared];
      const summary = all.length === 1 ? `${set.length ? "set" : "cleared"} the ${all[0]} department rate` : `changed ${all.length} department rates`;
      await audit(db, now, x.org.id, { id: user.id, name: user.name }, "department.rate", all.length === 1 ? all[0]! : `${all.length} departments`, { summary, ...(all.length > 1 ? { set, cleared } : {}) });
      await wagesChanged(db, x.org.id);
    }
    return c.json({ departments: await departmentsOf(db, x.org.id, true) });
  });
}
