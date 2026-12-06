/**
 * Company wages (money access, "Company wages"): one hourly rate per person on their company
 * profile, department default rates, set by CSV column (stored on the invite, applied on joining),
 * by bulk "Set hourly rate" (preview, apply, 24-hour undo) or by department. Only `finance.wages`
 * holders see or set any of it (not the Owner or Admins unless granted); everyone else gets no
 * `hourlyRate` field anywhere and 403 on writes. Company plans use the effective rate: the plan's
 * own rate, else the person's, else their department's. Audit entries never carry amounts. Written
 * once, run on both hosts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HostFactory, TestHost } from "./contract";
import { LiveClient } from "./live.contract";
import { PUBLIC_URL } from "./signin.contract";

const OWNER = "u-wo|Wes Owner|wes@wage.test"; // Owner: no wages
const PAY = "u-wp|Pat Payroll|pat@wage.test"; // Admin given finance.wages: invites with wages
const FIN = "u-wf|Fay Finance|fay@wage.test"; // Finance admin: wages, every budget, no inviting
const ADMIN = "u-wa|Abe Admin|abe@wage.test"; // Admin: no wages
const SAM = "u-ws|Sam Stone|sam@wage.test"; // Member in Support with their own rate
const TIA = "u-wt|Tia Tran|tia@wage.test"; // Member in Support without one (department rate)
const WIL = "u-ww|Wil Wong|wil@wage.test"; // Member in "Field  Ops" (written with two spaces)

const PLAN = "---\nrakuplan: 1\ntitle: Wage yard\ncurrency: USD\nstart: 2027-01-04\n---\n## P1: Work\n- [ ] T1: Dig (1d) @Sam\n- [ ] T2: Fill (1d) @Tia\n- [ ] T3: Rake (1d) @Uma\n- [ ] T4: Sweep (1d) @Vic\n- [ ] T5: Mow (1d) @Wil";

const isClient = (c: LiveClient | { status: number }): c is LiveClient => c instanceof LiveClient;
const hasRateField = (v: unknown): boolean => JSON.stringify(v).includes("hourlyRate");

export function wagesContract(hostName: string, factory: HostFactory) {
  describe(`Company wages: ${hostName}`, () => {
    let host: TestHost;
    let org = "", ws = "", plan = "";
    const sockets: LiveClient[] = [];
    const req = async (method: string, path: string, body: unknown, user?: string) => {
      const r = await host.fetch(path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, user);
      const text = await r.text();
      let json: Record<string, any> = {};
      try { json = JSON.parse(text); } catch { /* CSV */ }
      return { status: r.status, text, body: json };
    };
    const get = (path: string, user: string) => req("GET", path, undefined, user);
    const bulk = (body: Record<string, unknown>, user: string) => req("POST", `/api/orgs/${org}/people/bulk`, body, user);
    type Person = { id: string; name: string; email: string; kind: string; hourlyRate?: number | null };
    const people = async (user = FIN) => (await get(`/api/orgs/${org}/people`, user)).body.people as Person[];
    const join = async (link: string, user: string) => expect((await req("POST", `/api/join/${link.split("/join/")[1]}/accept`, {}, user)).status).toBe(200);
    const planPeople = async (user: string, id = plan) => (await get(`/api/plans/${id}`, user)).body.people as Record<string, { hoursPerWeek?: number; rate?: number }>;

    beforeAll(async () => {
      host = await factory.start({ testAuth: true });
      ({ id: org, workspaceId: ws } = (await req("POST", "/api/orgs", { name: "Wage Co", people: 1200 }, OWNER)).body as { id: string; workspaceId: string });
      const sent = await req("POST", `/api/orgs/${org}/invites`, { people: [
        { email: "pat@wage.test", name: "Pat Payroll", role: "admin" }, { email: "fay@wage.test", name: "Fay Finance", role: "finance_admin" }, { email: "abe@wage.test", name: "Abe Admin", role: "admin" },
        { email: "sam@wage.test", name: "Sam Stone", department: "Support" }, { email: "tia@wage.test", name: "Tia Tran", department: "Support" },
        { email: "wil@wage.test", name: "Wil Wong", department: "Field  Ops" },
      ] }, OWNER);
      expect(sent.status).toBe(201);
      for (const [i, inv] of (sent.body.invited as { link: string }[]).entries()) await join(inv.link, [PAY, FIN, ADMIN, SAM, TIA, WIL][i]!);
      // Finance permissions come only from people who may grant anything (the Owner here).
      expect((await req("PUT", `/api/orgs/${org}/people/u-wp/permissions`, { added: ["finance.wages", "finance.budgets"] }, OWNER)).status).toBe(200);
      plan = (await req("POST", "/api/plans", { workspaceId: ws, text: PLAN }, OWNER)).body.id;
    }, 120_000);
    afterAll(async () => {
      for (const s of sockets) s.close();
      await host?.stop();
    });

    it("only finance.wages holders see hourlyRate fields; everyone else gets none and 403 on writes", async () => {
      await host.sql!(`UPDATE org_members SET hourly_rate = 55 WHERE user_id = 'u-ws'`);
      expect((await people(FIN)).find((p) => p.name === "Sam Stone")!.hourlyRate).toBe(55);
      expect((await people(PAY)).find((p) => p.name === "Tia Tran")!.hourlyRate).toBeNull();
      expect((await get(`/api/orgs/${org}/people/u-ws`, FIN)).body.person.hourlyRate).toBe(55);
      for (const u of [OWNER, ADMIN]) {
        const list = await get(`/api/orgs/${org}/people`, u);
        expect(list.status).toBe(200);
        expect([u, hasRateField(list.body)]).toEqual([u, false]);
        expect([u, hasRateField((await get(`/api/orgs/${org}/people/u-ws`, u)).body)]).toEqual([u, false]);
        const depts = await get(`/api/orgs/${org}/departments`, u);
        expect(depts.status).toBe(200);
        expect(depts.body.departments).toContainEqual({ name: "Support", people: 2 });
        expect([u, hasRateField(depts.body)]).toEqual([u, false]);
        expect((await req("PUT", `/api/orgs/${org}/departments`, { departments: [{ name: "Support", hourlyRate: 40 }] }, u)).status).toBe(403);
        for (const dryRun of [true, false]) expect((await bulk({ action: "rate", rate: 30, ids: ["u-ws"], dryRun }, u)).status).toBe(403);
      }
      // Wages are company-wide: whoever holds them reaches everyone, the Owner included.
      const dry = await bulk({ action: "rate", rate: 30, ids: ["u-wo", "u-ws"], dryRun: true }, FIN);
      expect(dry.body.changes.map((c: { name: string; from: string; to: string }) => [c.name, c.from, c.to])).toEqual([["Wes Owner", "No rate", "30.00"], ["Sam Stone", "55.00", "30.00"]]);
      expect((await people(FIN)).find((p) => p.name === "Sam Stone")!.hourlyRate).toBe(55);
      // Bad amounts are refused.
      for (const rate of [-1, 100_001, "30", {}]) expect((await bulk({ action: "rate", rate, ids: ["u-ws"], dryRun: true }, FIN)).status).toBe(400);
      expect((await req("PUT", `/api/orgs/${org}/departments`, { departments: [{ name: "Support", hourlyRate: 100_001 }] }, FIN)).status).toBe(400);
      // Members without the console don't reach any of it.
      expect((await get(`/api/orgs/${org}/departments`, SAM)).status).toBe(404);
    });

    it("CSV preview of 1,000 rows keeps every rate; invite and join apply it; bad cells and uploaders without wages are row problems", async () => {
      const rows = Array.from({ length: 1000 }, (_, i) => ({ email: `p${i}@wage.test`, name: `Person ${i}`, hourlyRate: (i % 90) + 10.25 }));
      const dry = await req("POST", `/api/orgs/${org}/invites`, { people: rows, dryRun: true }, PAY);
      expect(dry.status).toBe(200);
      expect(dry.body.willInvite).toBe(1000);
      expect((dry.body.rows as { ok: boolean; hourlyRate: number }[]).every((r, i) => r.ok && r.hourlyRate === (i % 90) + 10.25)).toBe(true);
      // Someone without wages: the rest of each row can still be invited, without the wage.
      const theirs = await req("POST", `/api/orgs/${org}/invites`, { people: rows.slice(0, 3), dryRun: true }, ADMIN);
      expect(theirs.body.rows).toEqual(rows.slice(0, 3).map((r) => expect.objectContaining({ email: r.email, ok: true, problem: "Only people with wage access can set wages." })));
      expect(hasRateField(theirs.body)).toBe(false);
      // An unreadable or out-of-range wage is a row problem for wage holders (nothing is guessed).
      const bad = await req("POST", `/api/orgs/${org}/invites`, { people: [{ email: "x1@wage.test", wageText: "lots" }, { email: "x2@wage.test", hourlyRate: 100_001 }, { email: "x3@wage.test", hourlyRate: "12" }, { email: "x4@wage.test", hourlyRate: 0 }], dryRun: true }, PAY);
      expect(bad.body.rows.map((r: { ok: boolean; problem?: string }) => [r.ok, r.problem ?? null])).toEqual([
        [false, "Wage “lots” isn't an hourly rate from 0 to 100,000."], [false, "Wage “100001” isn't an hourly rate from 0 to 100,000."], [false, "Wage “12” isn't an hourly rate from 0 to 100,000."], [true, null],
      ]);

      const made = await req("POST", `/api/orgs/${org}/invites`, { people: [{ email: "uma@wage.test", name: "Uma Ude", hourlyRate: 31.5 }] }, PAY);
      expect(made.status).toBe(201);
      const plain = await req("POST", `/api/orgs/${org}/invites`, { people: [{ email: "vic@wage.test", name: "Vic Vance", hourlyRate: 77 }] }, ADMIN);
      expect(plain.status).toBe(201);
      // The invite carries it (wage holders see it; nobody else does).
      expect((await people(FIN)).find((p) => p.email === "uma@wage.test")).toMatchObject({ kind: "invite", hourlyRate: 31.5 });
      expect((await people(FIN)).find((p) => p.email === "vic@wage.test")).toMatchObject({ kind: "invite", hourlyRate: null });
      expect(hasRateField(await people(ADMIN))).toBe(false);
      await join(made.body.invited[0].link, "u-wu|Uma Ude|uma@wage.test");
      await join(plain.body.invited[0].link, "u-wv|Vic Vance|vic@wage.test");
      expect((await people(FIN)).find((p) => p.id === "u-wu")).toMatchObject({ kind: "person", hourlyRate: 31.5 });
      expect((await people(FIN)).find((p) => p.id === "u-wv")!.hourlyRate).toBeNull();
    });

    it("onboarding keeps wages only for wage holders and never shows them to others; a later save by someone else keeps them", async () => {
      const mine = await req("PUT", `/api/orgs/${org}/onboarding`, { people: [{ email: "o1@wage.test", hourlyRate: 44 }, { email: "o2@wage.test", hourlyRate: 45 }] }, PAY);
      expect(mine.body.onboarding.people).toEqual([{ email: "o1@wage.test", hourlyRate: 44 }, { email: "o2@wage.test", hourlyRate: 45 }]);
      // The Owner (no wages) edits the list: she never sees the wages, and can't set any, but they stay on the rows she keeps.
      expect(hasRateField((await get(`/api/orgs/${org}`, OWNER)).body)).toBe(false);
      const saved = await req("PUT", `/api/orgs/${org}/onboarding`, { people: [{ email: "O1@wage.test", name: "Olu One" }, { email: "o3@wage.test", hourlyRate: 99 }] }, OWNER);
      expect(saved.status).toBe(200);
      expect(hasRateField(saved.body)).toBe(false);
      expect(hasRateField((await get(`/api/orgs/${org}`, OWNER)).body)).toBe(false);
      expect((await get(`/api/orgs/${org}`, PAY)).body.onboarding.people).toEqual([{ email: "O1@wage.test", name: "Olu One", hourlyRate: 44 }, { email: "o3@wage.test" }]);
    });

    it("department rates: set by wage holders, filling only people without their own; a company plan's people get the effective rate; a plan's own rate wins", async () => {
      const put = await req("PUT", `/api/orgs/${org}/departments`, { departments: [{ name: "support", hourlyRate: 40 }, { name: "Yard", hourlyRate: 22.5 }, { name: " field   OPS ", hourlyRate: 50 }] }, FIN);
      expect(put.status).toBe(200);
      expect(put.body.departments).toEqual(expect.arrayContaining([{ name: "Support", hourlyRate: 40, people: 2 }, { name: "Yard", hourlyRate: 22.5, people: 0 }, { name: "Field Ops", hourlyRate: 50, people: 1 }]));
      expect(put.body.departments.filter((d: { name: string }) => /field/i.test(d.name))).toHaveLength(1);
      // Someone without wages sees only departments with people (not one that only has a rate).
      const names = ((await get(`/api/orgs/${org}/departments`, ADMIN)).body.departments as { name: string }[]).map((d) => d.name);
      expect(names).toContain("Field Ops");
      expect(names).not.toContain("Yard");
      expect((await get(`/api/orgs/${org}/departments`, FIN)).body.departments).toContainEqual({ name: "Support", hourlyRate: 40, people: 2 });
      // Sam has 55 of his own, Tia gets Support's 40, Uma her 31.50 from the invite, Vic none.
      const fin = await planPeople(FIN);
      expect(fin.Sam?.rate).toBe(55);
      expect(fin.Tia?.rate).toBe(40);
      expect(fin.Uma?.rate).toBe(31.5);
      expect(fin.Vic?.rate).toBeUndefined();
      expect(fin.Wil?.rate).toBe(50); // "Field  Ops" is Field Ops
      // The Owner sees the budget, not wages: the totals use the rates, the rates never arrive.
      const own = await get(`/api/plans/${plan}`, OWNER);
      expect(own.body.canSeeBudget).toBe(true);
      expect(Object.values(own.body.people as Record<string, { rate?: number }>).some((p) => p.rate !== undefined)).toBe(false);
      expect(own.body.wageTotals.planned).toBe((55 + 40 + 31.5 + 50) * 8);
      // A rate set on the plan (by someone who edits it and holds wages) wins over the company's.
      expect((await req("PUT", `/api/plans/${plan}/people/Tia`, { hoursPerWeek: 40, rate: 61 }, PAY)).status).toBe(200);
      expect((await planPeople(FIN)).Tia?.rate).toBe(61);
      expect((await req("PUT", `/api/plans/${plan}/people/Sam`, { hoursPerWeek: 40, rate: 1 }, OWNER)).status).toBe(403);
      // Saving availability with the company's rate as it came doesn't pin it to the plan.
      expect((await req("PUT", `/api/plans/${plan}/people/Uma`, { hoursPerWeek: 20, rate: 31.5 }, PAY)).status).toBe(200);
      expect((await host.sql!(`SELECT availability FROM plan_people WHERE plan_id = ? AND name_key = 'uma'`, [plan])).map((r) => JSON.parse(r.availability))).toEqual([{ hoursPerWeek: 20 }]);
      // A person linked to an account by the plan gets that account's rate whatever the plan calls them.
      await host.sql!(`INSERT INTO plan_people (plan_id, name_key, name, availability, updated_at, user_id) VALUES (?, 'vic', 'Vic', '{}', 0, 'u-wu')`, [plan]);
      expect((await planPeople(FIN)).Vic?.rate).toBe(31.5);
      // Clearing a department rate.
      expect((await req("PUT", `/api/orgs/${org}/departments`, { departments: [{ name: "Yard", hourlyRate: null }] }, FIN)).body.departments).toContainEqual({ name: "Yard", hourlyRate: null, people: 0 });
      // Personal plans have no company wages.
      const personal = (await req("POST", "/api/plans", { text: PLAN.replace("Wage yard", "My yard") }, SAM)).body.id as string;
      expect((await planPeople(SAM, personal)).Sam?.rate).toBeUndefined();
    });

    it("bulk Set hourly rate on 999 people: preview changes nothing, apply equals it, undo puts everyone back", async () => {
      await host.sql!(`INSERT INTO users (id, name, email, created_at) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 999) SELECT 'u-bulk-' || i, 'Bulk ' || i, 'bulk' || i || '@wage.test', 0 FROM n`);
      await host.sql!(`INSERT INTO org_members (org_id, user_id, role, status, department, workspaces, source, joined_at, last_active_at) SELECT ?, id, 'member', 'active', NULL, ?, 'invite', 0, 0 FROM users WHERE id LIKE 'u-bulk-%'`, [org, JSON.stringify([ws])]);
      await host.sql!(`UPDATE org_members SET hourly_rate = 12 WHERE user_id IN ('u-bulk-1', 'u-bulk-2')`);
      const ids = Array.from({ length: 999 }, (_, i) => `u-bulk-${i + 1}`);
      const started = Date.now();
      const dry = await bulk({ action: "rate", rate: 27.5, ids, dryRun: true }, FIN);
      expect(dry.status).toBe(200);
      expect(dry.body.changes).toHaveLength(999);
      expect(dry.body.changes[0]).toMatchObject({ name: "Bulk 1", from: "12.00", to: "27.50" });
      expect((await host.sql!(`SELECT COUNT(*) AS n FROM org_members WHERE hourly_rate = 27.5`))[0]!.n).toBe(0);
      const applied = await bulk({ action: "rate", rate: 27.5, ids, dryRun: false }, FIN);
      expect(applied.status).toBe(200);
      expect(applied.body.changes).toEqual(dry.body.changes);
      expect(applied.body.undoId).toBeTruthy();
      expect((await host.sql!(`SELECT COUNT(*) AS n FROM org_members WHERE hourly_rate = 27.5`))[0]!.n).toBe(999);
      // Undo: someone without wages can't; the wage holder puts everyone back as they were.
      expect((await req("POST", `/api/orgs/${org}/undo/${applied.body.undoId}`, {}, ADMIN)).status).toBe(403);
      const undo = await req("POST", `/api/orgs/${org}/undo/${applied.body.undoId}`, {}, FIN);
      expect(undo.body).toEqual({ ok: true, restored: 999 });
      expect(Date.now() - started).toBeLessThan(30_000);
      const after = await host.sql!(`SELECT user_id, hourly_rate FROM org_members WHERE user_id LIKE 'u-bulk-%' AND hourly_rate IS NOT NULL ORDER BY user_id`);
      expect(after.map((r) => [r.user_id, Number(r.hourly_rate)])).toEqual([["u-bulk-1", 12], ["u-bulk-2", 12]]);
      // Clearing a rate: null.
      const cleared = await bulk({ action: "rate", rate: null, ids: ["u-bulk-1", "u-bulk-3"] }, FIN);
      expect(cleared.body.changes.map((c: { name: string; to: string }) => [c.name, c.to])).toEqual([["Bulk 1", "No rate"]]);
      expect(cleared.body.skipped.map((s: { name: string; reason: string }) => [s.name, s.reason])).toEqual([["Bulk 3", "Has no rate."]]);
    }, 120_000);

    it("undo re-checks wages: someone who lost finance.wages can't undo their change", async () => {
      const applied = await bulk({ action: "rate", rate: 33, ids: ["u-bulk-5"] }, PAY);
      expect(applied.status).toBe(200);
      expect((await req("PUT", `/api/orgs/${org}/people/u-wp/permissions`, { added: ["finance.budgets"] }, OWNER)).status).toBe(200);
      expect((await req("POST", `/api/orgs/${org}/undo/${applied.body.undoId}`, {}, PAY)).status).toBe(403);
      expect(hasRateField(await people(PAY))).toBe(false);
      expect((await req("POST", `/api/orgs/${org}/undo/${applied.body.undoId}`, {}, FIN)).body).toEqual({ ok: true, restored: 1 });
    });

    it("wage changes call no plan room, however many plans; open connections with money reload on their next message", async () => {
      // A company with many plans.
      await host.sql!(`INSERT INTO plans (id, workspace_id, title, state, room, version, created_by, created_at, updated_at) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60) SELECT 'wage-many-' || i, workspace_id, title || ' ' || i, state, room, version, created_by, created_at, updated_at FROM plans, n WHERE plans.id = ?`, [plan]);
      const open = async (user: string) => {
        const c = await host.live!(`/api/plans/${plan}/live`, { user, origin: PUBLIC_URL });
        if (!isClient(c)) throw new Error(`refused: ${c.status}`);
        sockets.push(c);
        c.send({ t: "hello" });
        await c.next((m) => m.t === "welcome");
        return c;
      };
      const fin = await open(FIN), owner = await open(OWNER), admin = await open(ADMIN); // wages, budget, none
      await req("POST", "/api/test/room-calls", {}, FIN);
      expect((await bulk({ action: "rate", rate: 70, ids: ["u-wt", "u-ws"] }, FIN)).status).toBe(200);
      expect((await req("PUT", `/api/orgs/${org}/departments`, { departments: [{ name: "Support", hourlyRate: 41 }] }, FIN)).status).toBe(200);
      expect((await req("POST", "/api/test/room-calls", {}, FIN)).body).toEqual({});
      // The room's next message: connections with money end (and reload); without money they carry on.
      expect((await req("POST", `/api/plans/${plan}/ops`, { opId: "wage-next", clientId: "t", op: { kind: "setField", taskId: "T1", field: "notes", value: ["Bring spades"] } }, OWNER)).status).toBe(200);
      expect(await fin.closedBy).toBe(4003);
      expect(await owner.closedBy).toBe(4003);
      await admin.next((m) => m.t === "applied");
      expect(fin.received.some((m) => m.t === "applied")).toBe(false);
      // Reloading gives the new rates (wages) and totals (budget).
      expect((await planPeople(FIN)).Sam?.rate).toBe(70);
      expect((await planPeople(FIN)).Tia?.rate).toBe(61); // the plan's own rate still wins
      expect((await get(`/api/plans/${plan}`, OWNER)).body.wageTotals.planned).toBe((70 + 61 + 31.5 + 31.5 + 50) * 8); // Vic is linked to Uma's account
      // An edit that isn't about wages doesn't end anyone's connection.
      const again = await open(FIN);
      expect((await req("PUT", `/api/orgs/${org}/people/u-wa/permissions`, { added: ["finance.time"] }, OWNER)).status).toBe(200);
      expect((await req("POST", `/api/plans/${plan}/ops`, { opId: "wage-next-2", clientId: "t", op: { kind: "setField", taskId: "T1", field: "notes", value: ["Bring rakes"] } }, OWNER)).status).toBe(200);
      await again.next((m) => m.t === "applied");
    }, 60_000);

    it("the audit log says what changed for how many, never an amount", async () => {
      const items = (await get(`/api/orgs/${org}/audit`, OWNER)).body.items as { action: string; target: string; detail: Record<string, unknown> }[];
      const flat = (v: unknown): unknown[] => (v && typeof v === "object" ? Object.values(v).flatMap(flat) : [v]);
      const amounts = [27.5, 31.5, 55, 22.5, 40, 41, 70, 33, 10.25, 12, 61, 50, 44, 45];
      for (const i of items) {
        for (const v of [i.target, ...flat(i.detail)]) {
          const n = typeof v === "number" ? v : typeof v === "string" && /^\d+(\.\d+)?$/.test(v) ? Number(v) : null;
          expect([i.action, n !== null && amounts.includes(n)]).toEqual([i.action, false]);
        }
      }
      expect((await get(`/api/orgs/${org}/audit?format=csv`, OWNER)).text).not.toMatch(/27\.5|31\.5|22\.5|10\.25/);
      expect(items.find((i) => i.action === "people.rate" && i.target === "1 person")).toMatchObject({ detail: expect.objectContaining({ summary: "changed the hourly rate for 1 person" }) });
      expect(items.find((i) => i.action === "people.rate" && i.target === "999 people")!.detail.summary).toBe("changed the hourly rate for 999 people");
      expect(items.find((i) => i.action === "department.rate" && i.target === "Support")!.detail.summary).toBe("set the Support department rate");
      expect(items.find((i) => i.action === "department.rate" && i.target === "3 departments")!.detail).toMatchObject({ summary: "changed 3 department rates", set: expect.arrayContaining(["Support", "Yard", "Field Ops"]) });
      expect(items.find((i) => i.action === "department.rate" && i.target === "Yard" && i.detail.summary === "cleared the Yard department rate")).toBeTruthy();
      expect(items.find((i) => i.action === "people.invited" && JSON.stringify(i.detail).includes("uma@wage.test"))!.detail).toMatchObject({ wages: 1 });
    });

    it("offboarding one person in a company with wages: open connections with money reload on their next message", async () => {
      const c = await host.live!(`/api/plans/${plan}/live`, { user: FIN, origin: PUBLIC_URL });
      if (!isClient(c)) throw new Error(`refused: ${c.status}`);
      sockets.push(c);
      c.send({ t: "hello" });
      await c.next((m) => m.t === "welcome");
      // Wil leaves: his own rate no longer applies (his name stays on the plan's history).
      const off = await req("POST", `/api/orgs/${org}/offboard/u-ww`, { transferTo: "u-ws" }, OWNER);
      expect(off.status).toBe(200);
      expect((await req("POST", `/api/plans/${plan}/ops`, { opId: "wage-offboard", clientId: "t", op: { kind: "setField", taskId: "T1", field: "notes", value: ["Bring hoes"] } }, OWNER)).status).toBe(200);
      expect(await Promise.race([c.closedBy, new Promise((r) => setTimeout(() => r("still open"), 5000))])).toBe(4003);
    }, 60_000);

    it("screens: the plan says each person's money level, wage holders learn which rates are the plan's own and may pin the company's; managers get department names to grant", async () => {
      expect((await req("PUT", `/api/orgs/${org}/people/u-wp/permissions`, { added: ["finance.wages", "finance.budgets"] }, OWNER)).status).toBe(200);
      // "Use this rate on this plan" keeps a rate equal to the company's as the plan's own.
      expect((await req("PUT", `/api/plans/${plan}/people/Uma`, { hoursPerWeek: 20, rate: 31.5, pinRate: true }, PAY)).status).toBe(200);
      expect((await host.sql!(`SELECT availability FROM plan_people WHERE plan_id = ? AND name_key = 'uma'`, [plan])).map((r) => JSON.parse(r.availability))).toEqual([{ hoursPerWeek: 20, rate: 31.5 }]);
      const pay = (await get(`/api/plans/${plan}`, PAY)).body;
      expect([pay.money, [...pay.planRates].sort()]).toEqual(["wages", ["Tia", "Uma"]]);
      const own = (await get(`/api/plans/${plan}`, OWNER)).body;
      expect([own.money, own.planRates]).toEqual(["budget", undefined]);
      const admin = (await get(`/api/plans/${plan}`, ADMIN)).body;
      expect([admin.money, admin.canSeeBudget, admin.planRates]).toEqual(["none", false, undefined]);
      // Leaving the rate empty goes back to the company's.
      expect((await req("PUT", `/api/plans/${plan}/people/Uma`, { hoursPerWeek: 20 }, PAY)).status).toBe(200);
      expect((await get(`/api/plans/${plan}`, PAY)).body.people.Uma.rate).toBe(31.5);
      expect((await get(`/api/plans/${plan}`, PAY)).body.planRates).toEqual(["Tia"]);
      // The plan's maker manages budget access and gets the company's departments to choose from.
      const access = (await get(`/api/plans/${plan}/budget-access`, OWNER)).body;
      expect(access.canManage).toBe(true);
      expect(access.departments).toContain("Support");
      expect((await get(`/api/plans/${plan}/budget-access`, FIN)).body.departments).toContain("Support"); // finance.budgetAccess
    });
  });
}
