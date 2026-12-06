/**
 * Money never reaches people without budget access (Review Focus 1 and 2). A company plan with a
 * sentinel task cost (987654) and a sentinel hourly rate (123457) for Rita, whose task makes a
 * wage-based cost. Four kinds of reader:
 *  - no budget access (a plan viewer, a plan editor, a company Admin who manages the workspace):
 *    no cost, no rate, no wage-based amount anywhere;
 *  - budget access without `finance.wages`: costs set on tasks, wage-based cost only as plan and
 *    phase totals, never the rate;
 *  - `finance.wages` holders with budget access: everything.
 * Every path that sends plan data is read, and every live message captured. Written once, run on
 * both hosts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ServerMessage } from "@rakuplan/shared";
import type { HostFactory, TestHost } from "./contract";
import { LiveClient } from "./live.contract";
import { PUBLIC_URL } from "./signin.contract";

const OWNER = "u-ro|Rae Owner|rae@redact.test"; // the plan's maker; adds finance.wages to herself
const FIN = "u-rf|Finn Finance|finn@redact.test"; // Finance Admin: plan viewer, every budget, wages
const ADMIN = "u-ra|Ada Admin|ada@redact.test"; // company Admin: manages the workspace, no budget
const BUD = "u-rb|Bo Budget|bo@outside.test"; // plan editor, granted the budget, no wages
const VIEW = "u-rv|Vi Viewer|vi@outside.test"; // plan viewer, no budget
const EDIT = "u-re|Ed Editor|ed@outside.test"; // plan editor, no budget
const MEM = "u-rm|Mia Member|mia@redact.test"; // company Member in Field Ops (budget through her department, later)

const COST = /987,?654/;
const RATE = /123,?457/;
// Rita: 123457 an hour, 3 days of 8 hours planned (2962968), 2 hours logged (246914).
const WAGE_PLANNED = /2,?962,?968/;
const WAGE_ACTUAL = /246,?914/;

const PLAN = "---\nrakuplan: 1\ntitle: Sentinel fit-out\ncurrency: USD\nstart: 2027-01-04\n---\n## P1: Supply\n- [ ] T1: Buy panels (2d) cost: 987654\n- [ ] T2: Fit panels (3d) @Rita\n## P2: Close\n- [ ] T3: Clean up (1d)";

type Level = "none" | "budget" | "wages";
const isClient = (c: LiveClient | { status: number }): c is LiveClient => c instanceof LiveClient;

export function redactionContract(hostName: string, factory: HostFactory) {
  describe(`Money redaction: ${hostName}`, () => {
    let host: TestHost;
    let org = "", ws = "", plan = "", master = "", shareUrl = "";
    const sockets: LiveClient[] = [];
    const req = async (method: string, path: string, body: unknown, user?: string) => {
      const r = await host.fetch(path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, user);
      const text = await r.text();
      let json: Record<string, any> = {};
      try { json = JSON.parse(text); } catch { /* CSV, plan files */ }
      return { status: r.status, text, body: json };
    };
    const get = (path: string, user?: string) => req("GET", path, undefined, user);
    const op = (o: unknown, user: string, id = plan) => req("POST", `/api/plans/${id}/ops`, { opId: crypto.randomUUID().slice(0, 12), clientId: "test", op: o }, user);
    const acceptPlanInvite = async (id: string, email: string, role: string, user: string) => {
      const link = (await req("POST", `/api/plans/${id}/invites`, { email, role }, OWNER)).body.link as string;
      expect((await req("POST", `/api/invites/${link.split("/invite/")[1]}/accept`, {}, user)).status).toBe(200);
    };
    const connect = async (user: string) => {
      const c = await host.live!(`/api/plans/${plan}/live`, { user, origin: PUBLIC_URL });
      if (!isClient(c)) throw new Error(`refused: ${c.status}`);
      sockets.push(c);
      return c;
    };
    const t1 = async () => ((await get(`/api/plans/${plan}`, OWNER)).body.plan.phases[0].tasks as { id: string; title: string; cost?: unknown }[]).find((t) => t.id === "T1")!;

    /** Every path that sends this plan's (or another plan's) data, as this person reads it. */
    const everything = async (user: string, id = plan) => {
      const out: { path: string; text: string }[] = [];
      const add = async (path: string, r: Promise<{ status: number; text: string }>) => {
        const x = await r;
        if (x.status < 400) out.push({ path, text: x.text });
      };
      await add("detail", get(`/api/plans/${id}`, user));
      await add("versions", get(`/api/plans/${id}/versions`, user));
      await add("export", get(`/api/plans/${id}/export`, user));
      await add("master", get(`/api/masters/${master}`, user));
      await add("master activity", get(`/api/masters/${master}/activity`, user));
      await add("report", req("POST", `/api/plans/${id}/report`, {}, user));
      await add("ai report", req("POST", `/api/plans/${id}/report`, { ai: true }, user));
      await add("status updates", get(`/api/plans/${id}/status-updates`, user));
      await add("time", get(`/api/plans/${id}/time`, user));
      await add("time csv", get(`/api/plans/${id}/time.csv`, user));
      await add("plans", get(`/api/plans`, user));
      await add("activity", get(`/api/plans/${id}/activity`, user));
      await add("trash", get(`/api/plans/${id}/trash`, user));
      await add("ai", get(`/api/plans/${id}/ai`, user));
      await add("calendar", get(`/api/plans/${id}/calendar.ics`, user));
      await add("notifications", get(`/api/notifications`, user));
      const feed = (await req("POST", "/api/me/calendar-feed", {}, user)).body.url as string | undefined;
      if (feed) await add("calendar feed", get(new URL(feed).pathname));
      return out;
    };
    const expectNone = (texts: { path: string; text: string }[]) => {
      for (const { path, text } of texts) {
        for (const re of [COST, RATE, WAGE_PLANNED, WAGE_ACTUAL]) expect(`${path}: ${re.test(text) ? text.match(re)![0] : "clean"}`).toBe(`${path}: clean`);
      }
    };

    beforeAll(async () => {
      host = await factory.start({ testAuth: true, testAi: true });
      ({ id: org, workspaceId: ws } = (await req("POST", "/api/orgs", { name: "Redact Co", people: 10 }, OWNER)).body as { id: string; workspaceId: string });
      const sent = await req("POST", `/api/orgs/${org}/invites`, { people: [{ email: "finn@redact.test", role: "finance_admin" }, { email: "ada@redact.test", role: "admin" }, { email: "mia@redact.test", role: "member", department: "Field Ops" }] }, OWNER);
      for (const [i, inv] of (sent.body.invited as { link: string }[]).entries()) expect((await req("POST", `/api/join/${inv.link.split("/join/")[1]}/accept`, {}, [FIN, ADMIN, MEM][i]!)).status).toBe(200);
      // The Owner gives herself wages (she may grant anything).
      expect((await req("PUT", `/api/orgs/${org}/people/u-ro/permissions`, { added: ["finance.wages"] }, OWNER)).status).toBe(200);
      plan = (await req("POST", "/api/plans", { workspaceId: ws, text: PLAN }, OWNER)).body.id;
      await acceptPlanInvite(plan, "bo@outside.test", "editor", BUD);
      await acceptPlanInvite(plan, "vi@outside.test", "viewer", VIEW);
      await acceptPlanInvite(plan, "ed@outside.test", "editor", EDIT);
      expect((await req("PUT", `/api/plans/${plan}/budget-access`, { grants: { users: ["u-rb"], departments: [] } }, OWNER)).status).toBe(200);
      // Wages holders set rates. The sentinel is above the 100,000 limit, so it's stored directly: it can't appear anywhere by chance.
      expect((await req("PUT", `/api/plans/${plan}/people/Rita`, { hoursPerWeek: 40, rate: 75 }, OWNER)).status).toBe(200);
      await host.sql!(`UPDATE plan_people SET availability = ? WHERE plan_id = ? AND name_key = 'rita'`, [JSON.stringify({ hoursPerWeek: 40, rate: 123457 }), plan]);
      expect((await req("POST", `/api/plans/${plan}/time`, { taskId: "T2", date: "2027-01-04", hours: 2, person: "Rita" }, OWNER)).status).toBe(201);
      // A status update posted from the Owner's report, with its Budget section.
      const rep = (await req("POST", `/api/plans/${plan}/report`, {}, OWNER)).body;
      expect(rep.text.sections.map((s: { title: string }) => s.title)).toContain("Budget");
      expect((await req("POST", `/api/plans/${plan}/status-updates`, { rag: "green", headline: rep.text.headline, sections: rep.text.sections, source: "template" }, OWNER)).status).toBe(201);
      master = (await req("POST", "/api/masters", { title: "Sentinel campus", planIds: [plan] }, OWNER)).body.id;
      shareUrl = (await req("POST", `/api/plans/${plan}/shares`, { days: 7 }, OWNER)).body.url;
    }, 120_000);
    afterAll(async () => {
      for (const s of sockets) s.close();
      await host?.stop();
    });

    it("the readers see what their access says (canSeeBudget)", async () => {
      const levels: [string, boolean][] = [[OWNER, true], [FIN, true], [BUD, true], [ADMIN, false], [VIEW, false], [EDIT, false]];
      for (const [u, sees] of levels) expect([u, (await get(`/api/plans/${plan}`, u)).body.canSeeBudget]).toEqual([u, sees]);
    });

    it("no budget access: no cost, rate or wage-based amount on any path", async () => {
      for (const u of [VIEW, EDIT, ADMIN]) {
        const texts = await everything(u);
        expect(texts.map((t) => t.path)).toContain("detail");
        expectNone(texts);
      }
      // The Admin manages the workspace, so they also read the master plan.
      expect((await everything(ADMIN)).map((t) => t.path)).toContain("master");
      // The status update is there, without its Budget section.
      const ups = (await get(`/api/plans/${plan}/status-updates`, VIEW)).body.items as { sections: { title: string }[] }[];
      expect(ups).toHaveLength(1);
      expect(ups[0]!.sections.map((s) => s.title)).not.toContain("Budget");
      expect((await req("POST", `/api/plans/${plan}/report`, {}, VIEW)).body.facts.budget).toBeUndefined();
    });

    it("public share links never include money", async () => {
      const r = await get(`/api/share/${shareUrl.split("/s/")[1]}`);
      expect(r.status).toBe(200);
      expectNone([{ path: "share", text: r.text }]);
    });

    it("budget access without wages: task costs, wage-based cost only as totals, never a rate", async () => {
      const texts = await everything(BUD);
      for (const { path, text } of texts) expect(`${path}: ${RATE.test(text)}`).toBe(`${path}: false`);
      const detail = (await get(`/api/plans/${plan}`, BUD)).body;
      expect(JSON.stringify(detail.plan)).toMatch(COST);
      expect(detail.wageTotals).toEqual({ planned: 2962968, actual: 246914, forecast: 2962968, byPhase: { P1: { planned: 2962968, actual: 246914 } } });
      // Only those totals: no wage-based amount anywhere else in the answer.
      expect(JSON.stringify({ ...detail, wageTotals: null, master: null })).not.toMatch(WAGE_PLANNED);
      // The master view (for live dates) carries the same totals on this plan's own part.
      expect(JSON.stringify(detail.master.view.people)).not.toMatch(RATE);
      expect((detail.master.view.parts as { wageTotals?: unknown }[]).filter((p) => p.wageTotals)).toEqual([expect.objectContaining({ wageTotals: detail.wageTotals })]);
      expect(detail.people.Rita).toEqual({ hoursPerWeek: 40 });
      expect((await req("POST", `/api/plans/${plan}/report`, {}, BUD)).body.facts.budget).toMatchObject({ planned: 987654 + 2962968 });
    });

    it("wages holders with budget access see everything", async () => {
      for (const u of [OWNER, FIN]) {
        const detail = await get(`/api/plans/${plan}`, u);
        expect(detail.text).toMatch(COST);
        expect(detail.body.people.Rita.rate).toBe(123457);
        expect(detail.body.wageTotals ?? null).toBeNull(); // they work it out from the rates
        expect((await get(`/api/plans/${plan}/versions`, u)).text).toMatch(COST);
        expect((await get(`/api/masters/${master}`, u)).text).toMatch(RATE);
      }
      expect((await get(`/api/plans/${plan}/export`, OWNER)).text).toMatch(COST);
      expect((await get(`/api/plans/${plan}/status-updates`, FIN)).body.items[0].sections.map((s: { title: string }) => s.title)).toContain("Budget");
    });

    it("live: welcome, a manager's cost edit, catch-up and people changes reach each reader at their level", async () => {
      // An edit first, so "since" below is a real version (0 always gets the whole plan).
      expect((await op({ kind: "setField", taskId: "T3", field: "notes", value: ["Mind the dust"] }, OWNER)).status).toBe(200);
      const before = (await get(`/api/plans/${plan}`, OWNER)).body.version as number;
      const readers: [string, Level][] = [[OWNER, "wages"], [FIN, "wages"], [BUD, "budget"], [ADMIN, "none"], [VIEW, "none"], [EDIT, "none"]];
      const open: [string, Level, LiveClient][] = [];
      for (const [u, level] of readers) {
        const c = await connect(u);
        c.send({ t: "hello" });
        const w = await c.next<Extract<ServerMessage, { t: "welcome" }>>((m) => m.t === "welcome");
        expect("plan" in w).toBe(true);
        expect([u, COST.test(JSON.stringify(w))]).toEqual([u, level !== "none"]);
        open.push([u, level, c]);
      }
      // A manager's cost edit, live and over HTTP.
      const [, , owner] = open[0]!;
      owner.send({ t: "edit", opId: "cost-live", clientId: "owner", op: { kind: "setField", taskId: "T1", field: "cost", value: { planned: 987654, actual: 4242 } } });
      expect(await owner.next((m) => m.t === "ack" && m.opId === "cost-live")).toMatchObject({ status: "applied" });
      expect((await op({ kind: "addTask", phaseId: "P2", task: { id: "T9", title: "Extra", status: "todo", milestone: false, depends: [], notes: [], tags: [], subtasks: [], extra: {}, cost: { planned: 987654 } } }, OWNER)).status).toBe(200);
      for (const [u, level, c] of open) {
        const a = await c.next<Extract<ServerMessage, { t: "applied" }>>((m) => m.t === "applied" && m.version === before + 1);
        expect(a.applied.effective).toMatchObject({ kind: "setField", taskId: "T1", field: "cost" });
        expect([u, COST.test(JSON.stringify(a))]).toEqual([u, level !== "none"]);
        if (level === "none") expect("value" in a.applied.effective).toBe(false);
        const added = await c.next<Extract<ServerMessage, { t: "applied" }>>((m) => m.t === "applied" && m.version === before + 2);
        expect([u, COST.test(JSON.stringify(added))]).toEqual([u, level !== "none"]);
      }
      // People changes (everyone's availability is sent again): rates only for wages.
      expect((await req("PUT", `/api/plans/${plan}/people/Sam`, { hoursPerWeek: 20, rate: 50 }, OWNER)).status).toBe(200);
      for (const [u, level, c] of open) {
        const p = await c.next<Extract<ServerMessage, { t: "people" }>>((m) => m.t === "people");
        expect([u, RATE.test(JSON.stringify(p))]).toEqual([u, level === "wages"]);
      }
      // Catching up after missing the edits: the missed edits, at their level.
      for (const [u, level] of readers) {
        const c = await connect(u);
        c.send({ t: "hello", since: before });
        const w = await c.next<Extract<ServerMessage, { t: "welcome" }>>((m) => m.t === "welcome");
        expect("missed" in w && w.missed.length).toBe(2);
        expect([u, COST.test(JSON.stringify(w))]).toEqual([u, level !== "none"]);
      }
      // Nothing any no-access connection received carried money.
      for (const [u, level, c] of open) if (level === "none") expectNone([{ path: `live ${u}`, text: JSON.stringify(c.received) }]);
      for (const [u, level, c] of open) if (level === "budget") expect([u, RATE.test(JSON.stringify(c.received))]).toEqual([u, false]);
    });

    it("people without budget access can't write money: cost edits (HTTP and live) and rates", async () => {
      for (const u of [EDIT, ADMIN]) {
        const r = await op({ kind: "setField", taskId: "T1", field: "cost", value: { planned: 1 } }, u);
        expect(r.status).toBe(403);
        expect(r.body.error).toMatch(/budget/i);
        const add = await op({ kind: "addTask", phaseId: "P1", task: { id: "T8", title: "Sneaky", status: "todo", milestone: false, depends: [], notes: [], tags: [], subtasks: [], extra: {}, cost: { planned: 5 } } }, u);
        expect(add.status).toBe(403);
      }
      const live = await connect(EDIT);
      live.send({ t: "edit", opId: "cost-no", clientId: "ed", op: { kind: "setField", taskId: "T1", field: "cost", value: { planned: 1 } } });
      const ack = await live.next<Extract<ServerMessage, { t: "ack" }>>((m) => m.t === "ack" && m.opId === "cost-no");
      expect(ack.status).toBe("rejected");
      expect(ack.error).toMatch(/budget/i);
      expect((await t1()).cost).toEqual({ planned: 987654, actual: 4242 });
      // Rates: wages only on company plans (a budget viewer without wages can't either).
      for (const u of [EDIT, ADMIN, BUD]) {
        const r = await req("PUT", `/api/plans/${plan}/people/Rita`, { hoursPerWeek: 40, rate: 1 }, u);
        expect([u, r.status]).toEqual([u, 403]);
      }
      // Budget viewers enter costs set on tasks.
      expect((await op({ kind: "setField", taskId: "T3", field: "cost", value: { planned: 300 } }, BUD)).status).toBe(200);
    });

    it("edits, a restore and an AI update by someone without access keep every cost", async () => {
      // Hours changed by an editor without access: Rita keeps her rate.
      const hours = await req("PUT", `/api/plans/${plan}/people/Rita`, { hoursPerWeek: 30 }, EDIT);
      expect(hours.status).toBe(200);
      expect(hours.text).not.toMatch(RATE);
      expect((await get(`/api/plans/${plan}`, OWNER)).body.people.Rita).toMatchObject({ hoursPerWeek: 30, rate: 123457 });

      expect((await op({ kind: "setField", taskId: "T1", field: "title", value: "Buy panels today" }, EDIT)).status).toBe(200);
      expect((await op({ kind: "setStatus", taskId: "T1", status: "progress" }, EDIT)).status).toBe(200);
      expect((await t1()).cost).toEqual({ planned: 987654, actual: 4242 });

      // Version 0 (the import) has T1 at 987654 planned only, and no T3 cost; restoring keeps today's costs.
      const restored = await req("POST", `/api/plans/${plan}/versions/0/restore`, {}, EDIT);
      expect(restored.status).toBe(200);
      expectNone([{ path: "restore", text: restored.text }]);
      const after = (await get(`/api/plans/${plan}`, OWNER)).body.plan;
      const tasks = after.phases.flatMap((p: { tasks: unknown[] }) => p.tasks) as { id: string; title: string; status: string; cost?: unknown }[];
      expect(tasks.find((t) => t.id === "T1")).toMatchObject({ title: "Buy panels", status: "todo", cost: { planned: 987654, actual: 4242 } });
      expect(tasks.find((t) => t.id === "T3")!.cost).toEqual({ planned: 300 });

      // "Update with my AI": the changes apply; a cost change in them is left out.
      // A task it adds is added, without the cost.
      const newTask = { id: "T7", title: "Seal joints", status: "todo", milestone: false, depends: [], notes: [], tags: [], subtasks: [], extra: {}, cost: { planned: 77 } };
      const up = await req("POST", `/api/plans/${plan}/update`, { ops: [{ kind: "setField", taskId: "T1", field: "title", value: "Buy panels soon" }, { kind: "setField", taskId: "T1", field: "cost", value: null }, { kind: "addTask", phaseId: "P1", task: newTask }] }, EDIT);
      expect(up.status).toBe(200);
      expect(up.body).toMatchObject({ applied: 2, skipped: 1 });
      expect(await t1()).toMatchObject({ title: "Buy panels soon", cost: { planned: 987654, actual: 4242 } });
      const t7 = ((await get(`/api/plans/${plan}`, OWNER)).body.plan.phases[0].tasks as { id: string; cost?: unknown }[]).find((t) => t.id === "T7")!;
      expect(t7).toBeTruthy();
      expect(t7.cost).toBeUndefined();
      // And still nothing for them anywhere afterwards (History now holds more versions).
      expectNone(await everything(EDIT));
    });

    it("AI Plan Check prompts carry no money", async () => {
      const held = (await req("POST", "/api/plans", { workspaceId: ws, text: PLAN.replace("Sentinel fit-out", "Sentinel [refuse]") }, OWNER)).body.id as string;
      const link = (await req("POST", `/api/plans/${held}/invites`, { email: "ed@outside.test", role: "editor" }, OWNER)).body.link as string;
      expect((await req("POST", `/api/invites/${link.split("/invite/")[1]}/accept`, {}, EDIT)).status).toBe(200);
      // Outside people don't use the company's AI (no ai.use): the Owner runs it.
      expect((await req("POST", `/api/plans/${held}/ai/check`, {}, EDIT)).status).toBe(403);
      expect((await req("POST", `/api/plans/${held}/ai/check`, {}, OWNER)).status).toBe(423);
      const rows = await host.sql!(`SELECT excerpt FROM safety_holds WHERE plan_id = ?`, [held]);
      expect(rows.length).toBe(1);
      expect(rows[0]!.excerpt).toContain("Buy panels");
      expect(rows[0]!.excerpt).not.toMatch(COST);
    });

    it("taking someone off the budget ends their open connection; they reconnect without money", async () => {
      const c = await connect(BUD);
      c.send({ t: "hello" });
      expect(JSON.stringify(await c.next((m) => m.t === "welcome"))).toMatch(COST);
      // A large workspace: ending everyone's connections is one call to the room, not one per member.
      await host.sql!(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1100) INSERT INTO users (id, name, email, created_at) SELECT 'u-many-' || i, 'Many ' || i, 'many' || i || '@redact.test', 0 FROM n`);
      await host.sql!(`INSERT INTO members (workspace_id, user_id, role) SELECT ?, id, 'viewer' FROM users WHERE id LIKE 'u-many-%'`, [ws]);
      await req("POST", "/api/test/room-calls", {}, OWNER); // start counting from here
      expect((await req("PUT", `/api/plans/${plan}/budget-access`, { grants: { users: [], departments: [] } }, OWNER)).status).toBe(200);
      expect((await req("POST", "/api/test/room-calls", {}, OWNER)).body).toEqual({ kickAll: 1 });
      expect(await c.closedBy).toBe(4003);
      const again = await connect(BUD);
      again.send({ t: "hello" });
      expect(JSON.stringify(await again.next((m) => m.t === "welcome"))).not.toMatch(COST);
      expectNone(await everything(BUD));
    });

    it("trash: a deleted task's cost isn't shown", async () => {
      expect((await op({ kind: "addTask", phaseId: "P2", task: { id: "T6", title: "Skip", status: "todo", milestone: false, depends: [], notes: [], tags: [], subtasks: [], extra: {}, cost: { planned: 987654 } } }, OWNER)).status).toBe(200);
      expect((await op({ kind: "deleteTask", taskId: "T6" }, OWNER)).status).toBe(200);
      const trash = await get(`/api/plans/${plan}/trash`, EDIT);
      expect(trash.body.items.map((i: { taskId: string }) => i.taskId)).toContain("T6");
      expectNone([{ path: "trash", text: trash.text }]);
    });

    it("a department grant: budget level in the master (part totals, no rate); moving department ends live money", async () => {
      expect((await req("PUT", `/api/plans/${plan}/budget-access`, { grants: { users: [], departments: ["Field Ops"] } }, OWNER)).status).toBe(200);
      expect((await get(`/api/plans/${plan}`, MEM)).body.canSeeBudget).toBe(true);
      const m = await get(`/api/masters/${master}`, MEM);
      expect(m.status).toBe(200);
      expect(m.text).not.toMatch(RATE);
      const part = (m.body.parts as { planId: string; plan: unknown; wageTotals?: { planned: number } }[]).find((p) => p.planId === plan)!;
      expect(JSON.stringify(part.plan)).toMatch(COST);
      expect(part.wageTotals?.planned).toBe(2962968);
      // The plan page's master view carries the same totals for its own part.
      const view = (await get(`/api/plans/${plan}`, MEM)).body.master.view as { parts: { key: string; wageTotals?: { planned: number } }[] };
      expect(view.parts.some((p) => p.wageTotals?.planned === 2962968)).toBe(true);
      // Finance (wages on every part) gets the rates and no totals.
      const f = await get(`/api/masters/${master}`, FIN);
      expect(f.text).toMatch(RATE);
      expect((f.body.parts as { wageTotals?: unknown }[]).every((p) => !p.wageTotals)).toBe(true);

      const c = await connect(MEM);
      c.send({ t: "hello" });
      expect(JSON.stringify(await c.next((x) => x.t === "welcome"))).toMatch(COST);
      expect((await req("POST", `/api/orgs/${org}/people/bulk`, { action: "department", ids: ["u-rm"], value: "Office" }, OWNER)).status).toBe(200);
      // The next edit in the room: her connection ends instead of getting it.
      expect((await op({ kind: "setField", taskId: "T1", field: "cost", value: { planned: 987654, actual: 5151 } }, OWNER)).status).toBe(200);
      expect(await c.closedBy).toBe(4003);
      expect(c.received.some((x) => x.t === "applied" && JSON.stringify(x).includes("5151"))).toBe(false);
      const again = await connect(MEM);
      again.send({ t: "hello" });
      expect(JSON.stringify(await again.next((x) => x.t === "welcome"))).not.toMatch(COST);
    });

    it("changing a plan's owner ends the former owner's live money", async () => {
      const own = (await req("POST", "/api/plans", { workspaceId: ws, text: PLAN.replace("Sentinel fit-out", "Admin depot") }, ADMIN)).body.id as string;
      const c = await host.live!(`/api/plans/${own}/live`, { user: ADMIN, origin: PUBLIC_URL });
      if (!isClient(c)) throw new Error("refused");
      sockets.push(c);
      c.send({ t: "hello" });
      expect(JSON.stringify(await c.next((x) => x.t === "welcome"))).toMatch(COST);
      // Only orphaned plans get a new owner: she becomes a Guest who keeps the plan (invited to it), so it's orphaned.
      await host.sql!(`INSERT INTO plan_members (plan_id, user_id, role, added_by, added_at) VALUES (?, 'u-ra', 'editor', 'u-ro', 0)`, [own]);
      expect((await req("POST", `/api/orgs/${org}/people/bulk`, { action: "role", ids: ["u-ra"], value: "guest" }, OWNER)).status).toBe(200);
      expect((await req("POST", `/api/orgs/${org}/plans/${own}/owner`, { userId: "u-ro" }, OWNER)).status).toBe(200);
      expect(await c.closedBy).toBe(4003);
      expect((await get(`/api/plans/${own}`, ADMIN)).body.canSeeBudget).toBe(false);
      expect((await op({ kind: "setField", taskId: "T1", field: "cost", value: { planned: 1 } }, ADMIN, own)).status).toBe(403);
      expect((await req("POST", `/api/orgs/${org}/people/bulk`, { action: "role", ids: ["u-ra"], value: "admin" }, OWNER)).status).toBe(200);
    });

    it("a company import by someone without wages keeps no hourly rates", async () => {
      const made = await req("POST", "/api/plans", { workspaceId: ws, text: PLAN.replace("Sentinel fit-out", "Rates import"), people: { Rita: { hoursPerWeek: 40, rate: 50 } } }, ADMIN);
      expect(made.status).toBe(201);
      const rows = await host.sql!(`SELECT availability FROM plan_people WHERE plan_id = ?`, [made.body.id]);
      expect(rows.map((r) => JSON.parse(r.availability))).toEqual([{ hoursPerWeek: 40 }]);
      const byOwner = await req("POST", "/api/plans", { workspaceId: ws, text: PLAN.replace("Sentinel fit-out", "Rates import 2"), people: { Rita: { hoursPerWeek: 40, rate: 50 } } }, OWNER);
      expect((await host.sql!(`SELECT availability FROM plan_people WHERE plan_id = ?`, [byOwner.body.id])).map((r) => JSON.parse(r.availability))).toEqual([{ hoursPerWeek: 40, rate: 50 }]);
    });

    it("plan requests: approvers see costs only with finance.budgets; the request keeps them", async () => {
      const asked = await req("POST", `/api/workspaces/${ws}/plan-requests`, { text: PLAN.replace("Sentinel fit-out", "Requested depot") }, MEM);
      expect(asked.status).toBe(201);
      const rid = asked.body.id as string;
      const admin = await get(`/api/plan-requests/${rid}/preview`, ADMIN);
      expect(admin.status).toBe(200);
      expectNone([{ path: "preview", text: admin.text }, { path: "request", text: (await get(`/api/plan-requests/${rid}`, ADMIN)).text }, { path: "requests", text: (await get(`/api/orgs/${org}/plan-requests`, ADMIN)).text }]);
      expect((await get(`/api/plan-requests/${rid}/preview`, OWNER)).text).toMatch(COST);
      expect((await get(`/api/plan-requests/${rid}/preview`, MEM)).text).toMatch(COST); // the requester's own text
      const ok = await req("POST", `/api/plan-requests/${rid}`, { decision: "approve" }, ADMIN);
      expect(ok.status).toBe(200);
      expect((await get(`/api/plans/${ok.body.planId}`, OWNER)).text).toMatch(COST);
    });

    it("the AI never receives money for a report, even from a wages holder", async () => {
      // A refused report is held for review with the exact facts the AI was given.
      const id = (await req("POST", "/api/plans", { workspaceId: ws, text: PLAN.replace("Sentinel fit-out", "Payload [refuse]") }, OWNER)).body.id as string;
      await host.sql!(`INSERT INTO plan_people (plan_id, name_key, name, availability, updated_at) VALUES (?, 'rita', 'Rita', ?, 0)`, [id, JSON.stringify({ hoursPerWeek: 40, rate: 123457 })]);
      expect((await req("POST", `/api/plans/${id}/time`, { taskId: "T2", date: "2027-01-04", hours: 2, person: "Rita" }, OWNER)).status).toBe(201);
      expect((await req("POST", `/api/plans/${id}/report`, {}, OWNER)).body.facts.budget).toBeTruthy(); // the facts have money...
      expect((await req("POST", `/api/plans/${id}/report`, { ai: true }, OWNER)).status).toBe(423);
      const rows = await host.sql!(`SELECT excerpt FROM safety_holds WHERE plan_id = ? AND feature = 'report'`, [id]);
      expect(rows).toHaveLength(1);
      const sent = rows[0]!.excerpt as string;
      expect(sent.length).toBeLessThan(600); // the whole payload, not cut short
      expect(JSON.parse(sent).planTitle).toBe("Payload [refuse]");
      expectNone([{ path: "ai facts", text: sent }]); // ...the AI's don't
      expect(sent).not.toMatch(/budget/i);
    });

    it("AI report wording with money outside the Budget section falls back to the plain version", async () => {
      const id = (await req("POST", "/api/plans", { workspaceId: ws, text: PLAN.replace("Sentinel fit-out", "Spend [spend]").replace("cost: 987654", "cost: 900/350") }, OWNER)).body.id as string;
      const r = await req("POST", `/api/plans/${id}/report`, { ai: true }, OWNER);
      expect(r.status).toBe(200);
      expect(r.body.source).toBe("template");
      // Budget figures written in any convention outside Budget fall back too; other numbers don't.
      await host.sql!(`INSERT INTO ai_allowances (workspace_id, user_id, monthly_checks, monthly_reports, set_by, set_at) VALUES (?, 'u-ro', 50, 50, 'u-ro', 0)`, [ws]);
      const euro = (say: string) => PLAN.replace("Sentinel fit-out", `Euro [say:${say}]`).replace("currency: USD", "currency: EUR").replace("cost: 987654", "cost: 98765/1200");
      for (const say of ["Spent 1.200 so far", "Planned 98.765 in all", "Spent 1 200 so far", "Spent 1'200 so far", "Spent €1.200,00 so far"]) {
        const pid = (await req("POST", "/api/plans", { workspaceId: ws, text: euro(say) }, OWNER)).body.id as string;
        const rr = await req("POST", `/api/plans/${pid}/report`, { ai: true }, OWNER);
        expect([say, rr.status, rr.body.source]).toEqual([say, 200, "template"]);
      }
      const fine = (await req("POST", "/api/plans", { workspaceId: ws, text: euro("3 tasks left") }, OWNER)).body.id as string;
      const ok = await req("POST", `/api/plans/${fine}/report`, { ai: true }, OWNER);
      expect(ok.body.source).toBe("ai");
      expect(JSON.stringify(ok.body.text)).toContain("3 tasks left");
      // The AI words everything but the budget; the Budget section is the plain one, added for those who see it.
      const sections = ok.body.text.sections as { title: string; text: string }[];
      expect(sections.at(-1)!.title).toBe("Budget");
      expect(sections.filter((x) => x.title === "Budget")).toHaveLength(1);
      // Without the marker the AI wording is used.
      const plain = (await req("POST", "/api/plans", { workspaceId: ws, text: PLAN.replace("Sentinel fit-out", "Spend calmly").replace("cost: 987654", "cost: 900/350") }, OWNER)).body.id as string;
      expect((await req("POST", `/api/plans/${plain}/report`, { ai: true }, OWNER)).body.source).toBe("ai");
    });

    it("company wages: a member's and a department's rate reach only wage holders, on plans and on every company route", async () => {
      // Sentinel rates set directly (above the 100,000 limit): Mia's own, and Field Ops' default.
      await host.sql!(`UPDATE org_members SET hourly_rate = 123457 WHERE org_id = ? AND user_id = 'u-rm'`, [org]);
      await host.sql!(`INSERT INTO org_departments (org_id, name_key, name, hourly_rate, updated_by, updated_at) VALUES (?, 'field ops', 'Field Ops', 123457, 'u-rf', 0)`, [org]);
      const scan = (await req("POST", "/api/plans", { workspaceId: ws, text: "---\nrakuplan: 1\ntitle: Wage scan\ncurrency: USD\nstart: 2027-01-04\n---\n## P1: Work\n- [ ] T1: Count stock (2d) @Mia" }, OWNER)).body.id as string;
      // A wages holder gets the company rate on the plan; the Owner here holds wages too.
      expect((await get(`/api/plans/${scan}`, FIN)).body.people.Mia.rate).toBe(123457);
      expect((await get(`/api/orgs/${org}/departments`, FIN)).body.departments).toContainEqual(expect.objectContaining({ name: "Field Ops", hourlyRate: 123457 }));
      // The Admin (console, manages the workspace, no wages) and Mia herself (her plan's editor).
      const orgRoutes = async (user: string) => {
        const out: { path: string; text: string }[] = [];
        const add = async (path: string, r: Promise<{ status: number; text: string }>) => { const x = await r; if (x.status < 400) out.push({ path, text: x.text }); };
        await add("org", get(`/api/orgs/${org}`, user));
        await add("org people", get(`/api/orgs/${org}/people`, user));
        await add("org person", get(`/api/orgs/${org}/people/u-rm`, user));
        await add("departments", get(`/api/orgs/${org}/departments`, user));
        await add("audit", get(`/api/orgs/${org}/audit`, user));
        await add("audit csv", get(`/api/orgs/${org}/audit?format=csv`, user));
        await add("bulk preview", req("POST", `/api/orgs/${org}/people/bulk`, { action: "department", ids: ["u-rm"], value: "Yard", dryRun: true }, user));
        await add("invite preview", req("POST", `/api/orgs/${org}/invites`, { people: [{ email: "new@redact.test", hourlyRate: 123457 }], dryRun: true }, user));
        await add("me", get(`/api/me`, user));
        await add("orgs", get(`/api/orgs`, user));
        return out;
      };
      for (const u of [ADMIN, MEM]) {
        const plans = await everything(u, scan);
        if (u === ADMIN) expect(plans.map((t) => t.path)).toContain("detail");
        const routes = await orgRoutes(u);
        expectNone([...plans, ...routes]);
        // Not even an empty rate field.
        for (const t of routes) expect([t.path, t.text.includes("hourlyRate")]).toEqual([t.path, false]);
      }
      expect((await orgRoutes(ADMIN)).map((t) => t.path)).toEqual(expect.arrayContaining(["org people", "departments", "bulk preview", "invite preview"]));
      // Live: the welcome and a people message (everyone's availability, Mia's company rate merged in) at their level.
      const live: [string, LiveClient][] = [];
      for (const u of [ADMIN, MEM, OWNER]) {
        const c = await host.live!(`/api/plans/${scan}/live`, { user: u, origin: PUBLIC_URL });
        if (!isClient(c)) throw new Error(`refused: ${c.status}`);
        sockets.push(c);
        c.send({ t: "hello" });
        await c.next((m) => m.t === "welcome");
        live.push([u, c]);
      }
      expect((await req("PUT", `/api/plans/${scan}/people/Zed`, { hoursPerWeek: 20 }, OWNER)).status).toBe(200);
      for (const [u, c] of live) {
        const p = await c.next<Extract<ServerMessage, { t: "people" }>>((m) => m.t === "people");
        expect([u, "Mia" in p.people]).toEqual([u, true]);
        if (u === OWNER) expect(p.people.Mia!.rate).toBe(123457);
        else expectNone([{ path: `live ${u}`, text: JSON.stringify(c.received) }]);
      }
      for (const u of [ADMIN, MEM]) expect([u, (await req("PUT", `/api/orgs/${org}/departments`, { departments: [{ name: "Field Ops", hourlyRate: 1 }] }, u)).status >= 400]).toEqual([u, true]);
    });
  });
}
