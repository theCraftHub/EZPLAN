/**
 * The HTTP API, written once against the ports. Hono runs unchanged on Cloudflare Workers and Node.
 */
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { clientIp, hit, isTestAddress, ruleFor, TOO_MANY, type RateName } from "./security";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import {
  BRAND,
  checkPlan,
  DEFAULT_WORK_WEEK,
  exportPlan,
  hoursPerDay,
  importPlan,
  HOLIDAY_COUNTRIES,
  holidayDates,
  splitMasterText,
  crossRef,
  MASTER_KEY,
  allTasks as allTasksOf,
  levelPlan,
  MAX_PLAN_PEOPLE,
  parseAvailability,
  planPeople,
  progressOf,
  type PersonAvailability,
  type Plan,
  parseOp,
  type Actor,
  type OpEnvelope,
  type WorkWeek,
  peopleFor,
  peopleWithoutRates,
  planFor,
  ratesOf,
  touchesMoney,
  opWithoutMoney,
  wageTotalsOf,
  withCurrentCosts,
} from "@rakuplan/shared";
import { userFromTestHeader } from "./auth";
import { migrate } from "./migrations";
import { finishLogin, SignInError, startLogin, userForSignIn } from "./oidc";
import { loadRoom, moneyEpochOf, newRoomJson } from "./room";
import { EMAIL_RE, INVITE_DAYS, inviteProblem, maskEmail, PLAN_ROLES, strongest, type InviteRow, type PlanRole } from "./invites";
import { createSession, endAllSessions, endSession, randomToken, sha256, SESSION_COOKIE, SESSION_DAYS, userForSession } from "./sessions";
import type { Ports, RoomHost, User } from "./ports";
import { aiService, registerAiRoutes } from "./ai/routes";
import { registerAiAdminRoutes } from "./ai/admin";
import { isPlatformAdmin, registerSafetyRoutes } from "./safety";

import { canEdit, type Role } from "./roles";
import { recordActivity } from "./activity";
import { registerStatusUpdateRoutes, updateState } from "./statusUpdates";
import { registerPrefRoutes } from "./prefs";
import { raidOpen, registerRaidRoutes } from "./raid";
import { masterContext, registerMasterRoutes, scheduleOf } from "./masters";
import { audit, companyOf, isInsider, registerOrgRoutes } from "./orgs";
import { hasPermission, opensConsoleFor, permissionsOf, registerPermissionRoutes } from "./permissions";
import { registerOrgPeopleRoutes } from "./orgPeople";
import { companyRates, registerWageRoutes, withCompanyRates, type WageCache } from "./wages";
import { registerOffboardRoutes } from "./orgOffboard";
import { registerPlanRequestRoutes, type ImportWorkspace } from "./planRequests";
import { countEvent, recordError, registerOpsRoutes } from "./opsPage";
import { registerPublicShareRoute, registerShareRoutes } from "./shares";
import { runJobs, type JobDeps, type JobFilter } from "./jobs";
import { busyByName, registerCalendarRoutes, registerPublicCalendarRoute } from "./calendars";
import { registerTimeRoutes } from "./timeLogs";
import { moneyLevel, registerBudgetAccessRoutes } from "./budgetAccess";
import { NO_MONEY_WRITE } from "./live";
import { mailSettings, sendEmail } from "./mail";
import { registerCollabRoutes } from "./comments";
import { notify, registerNotificationRoutes, unreadCount, userForName } from "./notify";
import { registerSupportRoutes, supportOpen } from "./support";
import { registerInboundEmail, registerSafetyCaseRoutes } from "./safetyCases";

const ROLE_WORD: Record<string, string> = { editor: "an Editor", commenter: "a Commenter", viewer: "a Viewer" };
const suspendedMessage = "This account is suspended after a safety review. Contact support if you think this is a mistake.";
type Vars = { Variables: { user: User } };

const MAX_BODY_CHARS = 1_000_000;

export function createApp(ports: Ports) {
  const { db, clock } = ports;
  // Tests only: every call to the live rooms is counted (on the Worker each is a request to a
  // Durable Object, so tests can check that large changes make one call, not one per person).
  const roomCalls: Record<string, number> = {};
  const rooms: RoomHost = ports.testAuth ? countedRooms(ports.rooms, roomCalls) : ports.rooms;
  // Migrations run once per process (self-hosted) or per isolate (cloud) before the first request.
  let ready: Promise<unknown> | null = null;
  const ensureReady = () => (ready ??= migrate(db, clock.now()).catch((e) => ((ready = null), Promise.reject(e))));

  const app = new Hono<Vars>();

  const { config } = ports;
  const siteOrigin = new URL(config.publicUrl).origin;
  // Test sign-in lets anyone be anyone: refuse to start with it on a real address.
  if (ports.testAuth && !isTestAddress(config.publicUrl)) throw new Error(`TEST_AUTH is on, but ${siteOrigin} isn't a local or test address. Turn TEST_AUTH off.`);
  const limited = async (c: Context, name: RateName, subject: string) => {
    const wait = await hit(db, clock.now(), name, subject, config.rateLimits);
    if (wait === null) return null;
    await countEvent(db, clock.now(), `rate:${name}`);
    return c.json({ error: TOO_MANY }, 429, { "retry-after": String(wait) });
  };

  // Every API answer: never cached (it's private), never sniffed as another type. Requests over
  // 5 MB are refused before they're read (plan text has its own 1,000,000-character limit).
  app.use("/api/*", async (c, next) => {
    await next();
    if (c.res.status === 101) return;
    try {
      if (!c.res.headers.has("cache-control")) c.res.headers.set("cache-control", "no-store");
      c.res.headers.set("x-content-type-options", "nosniff");
    } catch { /* some responses (WebSocket upgrades) can't be changed */ }
  });
  app.use("/api/*", bodyLimit({ maxSize: 5 * 1024 * 1024, onError: (c) => c.json({ error: "This request is too large." }, 413) }));
  app.use("/auth/*", async (c, next) => {
    if (c.req.path === "/auth/login" || c.req.path === "/auth/callback") {
      await ensureReady();
      const r = await limited(c, "signIn", clientIp(c.req.raw));
      if (r) return r;
    }
    await next();
  });

  app.get("/api/health", async (c) => {
    await ensureReady();
    return c.json({ ok: true });
  });

  /**
   * Changes must come from our own site (blocks cross-site request forgery): a different Origin is
   * refused; with no Origin, only JSON requests are accepted (a plain form on another site can't send JSON).
   */
  const sameSite = (c: Context) => {
    if (c.req.method === "GET" || c.req.method === "HEAD") return true;
    const origin = c.req.header("origin");
    if (origin) return origin === siteOrigin;
    return (c.req.header("content-type") ?? "").startsWith("application/json");
  };

  const setSessionCookie = (c: Context, token: string) =>
    setCookie(c, SESSION_COOKIE, token, { path: "/", httpOnly: true, secure: config.secureCookies, sameSite: "Lax", maxAge: SESSION_DAYS * 86_400 });

  // ---------------------------------------------------------------- sign-in

  app.get("/auth/providers", async (c) => c.json({ providers: config.providers.map((p) => ({ id: p.id, label: p.label })) }));

  app.get("/auth/login", async (c) => {
    await ensureReady();
    try {
      return c.redirect(await startLogin(db, ports.http, clock, config, c.req.query("provider") ?? "", c.req.query("returnTo")), 302);
    } catch (e) {
      if (e instanceof SignInError) return c.json({ error: e.message }, 400);
      throw e;
    }
  });

  app.get("/auth/callback", async (c) => {
    await ensureReady();
    try {
      const signedIn = await finishLogin(db, ports.http, clock, config, new URL(c.req.url).searchParams);
      const user = await userForSignIn(db, clock, signedIn);
      if (await db.first(`SELECT 1 AS x FROM users WHERE id = ? AND suspended_at IS NOT NULL`, [user.id])) return c.json({ error: suspendedMessage }, 403);
      await ensureWorkspace(user);
      setSessionCookie(c, await createSession(db, clock, user.id, c.req.header("user-agent") ?? null));
      return c.redirect(signedIn.returnTo, 302);
    } catch (e) {
      if (e instanceof SignInError) return c.json({ error: e.message }, 400);
      throw e;
    }
  });

  app.post("/auth/logout", async (c) => {
    if (!sameSite(c)) return c.json({ error: "This request didn't come from this site." }, 403);
    await endSession(db, getCookie(c, SESSION_COOKIE));
    deleteCookie(c, SESSION_COOKIE, { path: "/", secure: config.secureCookies });
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- the API needs a signed-in person

  // Replies by email come from the email provider, not a signed-in person.
  registerInboundEmail(app as unknown as Hono, { db, clock, config, ...(ports.mail ? { mail: ports.mail } : {}) }, ensureReady);

  // Share links are read without signing in (registered before the sign-in check below).
  const shareDeps = {
    db, clock, siteOrigin, access,
    notFound: { error: "This plan doesn't exist or you don't have access to it." },
    people: (planId: string) => loadPeople(planId),
    workWeek: async (planId: string) => parseWorkWeek((await db.first<{ work_week: string }>(`SELECT w.work_week FROM plans p JOIN workspaces w ON w.id = p.workspace_id WHERE p.id = ?`, [planId]))?.work_week ?? "{}"),
    limited: async (c: Context, _subject: string) => { await ensureReady(); return limited(c, "shareView", clientIp(c.req.raw)); },
  };
  registerPublicShareRoute(app as unknown as Hono, shareDeps);
  const calendarDeps = {
    db, clock, http: ports.http, siteOrigin, access,
    notFound: { error: "This plan doesn't exist or you don't have access to it." },
    plan: (planId: string, today: string) => planWithSchedule(planId, today),
    limited: async (c: Context) => { await ensureReady(); return limited(c, "shareView", clientIp(c.req.raw)); },
    downloadProblem: async (planId: string, userId: string) => {
      const a = await access(planId, userId);
      return a ? (await downloadRule(a.workspace_id, userId)).problem : null;
    },
  };
  registerPublicCalendarRoute(app as unknown as Hono, calendarDeps);

  app.use("/api/*", async (c, next) => {
    await ensureReady();
    if (!sameSite(c)) return c.json({ error: "This request didn't come from this site." }, 403);
    let user = await userForSession(db, clock, getCookie(c, SESSION_COOKIE));
    if (!user && ports.testAuth) {
      user = userFromTestHeader(c.req.raw);
      if (user) await ensureTestUser(user);
      if (user && (await db.first(`SELECT 1 AS x FROM users WHERE id = ? AND suspended_at IS NOT NULL`, [user.id]))) return c.json({ error: suspendedMessage }, 403);
    }
    if (!user) return c.json({ error: "Sign in to continue." }, 401);
    c.set("user", user);
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const r = (await limited(c, "write", user.id)) ?? (ruleFor(c.req.method, c.req.path) ? await limited(c, ruleFor(c.req.method, c.req.path)!, user.id) : null);
      if (r) return r;
    }
    await next();
  });

  app.post("/api/logout-everywhere", async (c) => {
    const ended = await endAllSessions(db, c.get("user").id);
    deleteCookie(c, SESSION_COOKIE, { path: "/", secure: config.secureCookies });
    return c.json({ ok: true, ended });
  });

  /** Every account has a private workspace; the first sign-in creates it. */
  async function ensureWorkspace(user: { id: string; name: string }) {
    const has = await db.first(`SELECT 1 AS x FROM members WHERE user_id = ? LIMIT 1`, [user.id]);
    if (has) return;
    const workspaceId = crypto.randomUUID();
    await db.batch([
      { sql: `INSERT INTO workspaces (id, name, work_week, created_at) VALUES (?, ?, ?, ?)`, params: [workspaceId, `${user.name}'s workspace`, JSON.stringify(config.defaultWorkWeek), clock.now()] },
      { sql: `INSERT INTO members (workspace_id, user_id, role) VALUES (?, ?, 'manager')`, params: [workspaceId, user.id] },
    ]);
  }

  /** TESTS ONLY: people from the x-test-user header are saved on first sight. */
  async function ensureTestUser(user: User) {
    if (!(await db.first(`SELECT id FROM users WHERE id = ?`, [user.id]))) {
      await db.run(`INSERT INTO users (id, name, email, created_at) VALUES (?, ?, ?, ?)`, [user.id, user.name, user.email, clock.now()]);
    }
    await ensureWorkspace(user);
  }

  /**
   * The plan and the person's role, or null when they can't see it. People reach a plan through
   * its workspace or by being invited to the plan; the stronger role wins. Only workspace managers
   * and editors share the plan with others (people invited to one plan can't invite more).
   */
  async function access(planId: string, userId: string) {
    const row = await db.first<{ workspace_id: string; org_id: string | null; ws_role: Role | null; plan_role: PlanRole | null; work_week: string; title: string; version: number; state: string; created_by: string }>(
      `SELECT p.workspace_id, w.org_id, m.role AS ws_role, pm.role AS plan_role, w.work_week, p.title, p.version, p.state, p.created_by FROM plans p
       JOIN workspaces w ON w.id = p.workspace_id
       LEFT JOIN members m ON m.workspace_id = p.workspace_id AND m.user_id = ?
       LEFT JOIN plan_members pm ON pm.plan_id = p.id AND pm.user_id = ? AND (pm.expires_at IS NULL OR pm.expires_at > ?)
       WHERE p.id = ? AND (m.user_id IS NOT NULL OR pm.user_id IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM org_members om WHERE om.org_id = w.org_id AND om.user_id = ? AND om.status != 'active')`,
      [userId, userId, clock.now(), planId, userId],
    );
    if (!row) return null;
    const ownRole = strongest<Role>(row.ws_role, row.plan_role)!;
    // An archived plan is read-only for everyone until it's restored.
    const archived = row.state === "archived";
    return { ...row, role: archived ? ("viewer" as Role) : ownRole, ownRole, archived, canShare: !archived && (row.ws_role === "manager" || row.ws_role === "editor") };
  }
  /**
   * Whether this person may download a plan's files (the plan file, its calendar) from this workspace:
   * on company plans they need `share.download` (people from outside the company don't hold company
   * permissions and are let through), and under Strict rules `plans.manageAll` too.
   */
  async function downloadRule(workspaceId: string, userId: string) {
    const company = await companyOf(db, workspaceId);
    if (!company) return { company, problem: null };
    const mine = await permissionsOf(db, company.orgId, userId);
    const here = { workspaces: [workspaceId] };
    if (mine && !hasPermission(mine, "share.download", here)) return { company, problem: "Your role can't download plan files." };
    if (company.rules.exports === "admins" && !hasPermission(mine, "plans.manageAll", here)) return { company, problem: `${company.name} only lets Owners and Admins download plan files.` };
    return { company, problem: null };
  }
  // Someone else's plan answers exactly like a missing one, so IDs can't be probed.
  const notFound = { error: "This plan doesn't exist or you don't have access to it." };
  const heldMessage = "This plan is waiting for a safety review. AI features, sharing and exports are paused until then; everything else works.";
  const isHeld = async (planId: string) => (await db.first<{ state: string }>(`SELECT state FROM plans WHERE id = ?`, [planId]))?.state === "review";

  const aiDeps = {
    db,
    clock,
    config,
    ai: ports.ai,
    access,
    loadRoom: (planId: string) => loadRoom(db, planId),
    loadPeople: (planId: string) => loadPeople(planId),
    moneyLevel: (planId: string, userId: string) => moneyLevel(db, planId, userId),
    workWeekOf: async (wsId: string) => parseWorkWeek((await db.first<{ work_week: string }>(`SELECT work_week FROM workspaces WHERE id = ?`, [wsId]))?.work_week ?? "{}"),
  };
  const ai = aiService(aiDeps);
  registerAiRoutes(app, aiDeps, ai);
  registerAiAdminRoutes(app, { db, clock, config }, ai);
  registerSafetyRoutes(app, { db, clock, config });
  registerNotificationRoutes(app, { db, clock });
  registerSupportRoutes(app, { db, clock, config, access, ...(ports.mail ? { mail: ports.mail } : {}) });
  registerStatusUpdateRoutes(app, { db, clock, access, notFound, moneyLevel: aiDeps.moneyLevel });
  registerPrefRoutes(app, { db, clock });
  registerRaidRoutes(app, { db, clock, access, notFound });
  registerMasterRoutes(app, { db, clock, access, notFound, workWeekOf: aiDeps.workWeekOf, moneyLevel: aiDeps.moneyLevel });
  // Company emails (invites, reminders) go through the outbox like every email (sent once a mailer is set up).
  const orgEmail = async (to: string, subject: string, text: string) => {
    const settings = mailSettings(config, BRAND.name);
    await sendEmail(db, clock, settings, ports.mail, { to, subject, text, replyTo: settings.from, headers: {} }, null, null);
  };
  registerOrgRoutes(app, { db, clock, http: ports.http, siteOrigin, notFound, email: orgEmail });
  registerOrgPeopleRoutes(app, { db, clock, siteOrigin, notFound, email: orgEmail });
  registerWageRoutes(app, { db, clock, notFound });
  registerOffboardRoutes(app, { db, clock, rooms, notFound });
  registerOpsRoutes(app, { db, clock, config, mailOn: !!ports.mail });
  registerShareRoutes(app, shareDeps);

  // Scheduled jobs (digests, reminders, weekly summaries): run by each host every 15 minutes.
  const jobDeps: JobDeps = { db, clock, http: ports.http, email: orgEmail, plan: (planId, today) => planWithSchedule(planId, today) };
  registerCalendarRoutes(app, calendarDeps);
  registerTimeRoutes(app, { db, clock, notFound, access });
  registerBudgetAccessRoutes(app, { db, clock, notFound, access, reconnectAll: (planId) => reconnectAll(planId) });
  registerPermissionRoutes(app, { db, clock, notFound });
  const runScheduled = async (at?: number, only?: JobFilter) => { await ensureReady(); return runJobs(jobDeps, at ?? clock.now(), only); };
  // Tests only: run the jobs now, as if at a given time.
  if (ports.testAuth) app.post("/api/test/run-jobs", async (c) => { const b = await c.req.json<{ at?: number }>().catch(() => ({}) as { at?: number }); return c.json(await runScheduled(typeof b.at === "number" ? b.at : undefined)); });

  // Following a plan: a summary each Monday (in the app, and by email once sending is set up).
  app.get("/api/plans/:id/follow", async (c) => {
    const user = c.get("user");
    if (!(await access(c.req.param("id"), user.id))) return c.json(notFound, 404);
    return c.json({ following: !!(await db.first(`SELECT 1 AS x FROM plan_follows WHERE plan_id = ? AND user_id = ?`, [c.req.param("id"), user.id])) });
  });
  app.put("/api/plans/:id/follow", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    if (!(await access(id, user.id))) return c.json(notFound, 404);
    const b = await c.req.json<{ following?: unknown }>().catch(() => null);
    if (b?.following === true) await db.run(`INSERT INTO plan_follows (plan_id, user_id, created_at) VALUES (?, ?, ?) ON CONFLICT (plan_id, user_id) DO NOTHING`, [id, user.id, clock.now()]);
    else await db.run(`DELETE FROM plan_follows WHERE plan_id = ? AND user_id = ?`, [id, user.id]);
    return c.json({ following: b?.following === true });
  });
  // Tests only: a route that fails, so error logging can be tested end to end.
  if (ports.testAuth) app.post("/api/test/room-calls", (c) => { const out = { ...roomCalls }; for (const k of Object.keys(roomCalls)) delete roomCalls[k]; return c.json(out); });
  if (ports.testAuth) app.get("/api/test/fail", () => { throw new Error("Test failure for ana@example.com with token abcdefghijklmnopqrstuvwxyz123456"); });
  registerSafetyCaseRoutes(app, { db, clock, config, ...(ports.mail ? { mail: ports.mail } : {}) });
  registerCollabRoutes(app, {
    db, clock, rooms, access, notFound,
    // Mentions first; then the task's owner (when their name is linked to an account) hears about it once.
    onComment: async ({ planId, taskId, taskTitle, taskOwner, author, mentions }) => {
      const title = (await db.first<{ title: string }>(`SELECT title FROM plans WHERE id = ?`, [planId]))?.title ?? "a plan";
      const link = `/p/${planId}/checklist?task=${encodeURIComponent(taskId)}`;
      for (const userId of mentions) await notify(db, clock.now(), { userId, planId, kind: "mention", text: `${author.name} mentioned you on ${taskTitle} (${title})`, link }, author.id);
      const owner = await userForName(db, planId, taskOwner);
      if (owner && !mentions.includes(owner)) await notify(db, clock.now(), { userId: owner, planId, kind: "comment", text: `${author.name} commented on your task ${taskTitle} (${title})`, link }, author.id);
    },
  });

  app.get("/api/me", async (c) => {
    const user = c.get("user");
    const workspaces = await db.all(`SELECT w.id, w.name, m.role, w.work_week, w.org_id FROM workspaces w JOIN members m ON m.workspace_id = w.id WHERE m.user_id = ? ORDER BY w.created_at`, [user.id]);
    const platformAdmin = isPlatformAdmin(config, user);
    // "Last active" for company admins (Licenses reclaims seats unused for 60 days); at most hourly.
    const now = clock.now();
    await db.run(`UPDATE org_members SET last_active_at = ? WHERE user_id = ? AND status = 'active' AND (last_active_at IS NULL OR last_active_at < ?)`, [now, user.id, now - 3_600_000]);
    const orgs = [];
    for (const o of await db.all<{ id: string; name: string }>(`SELECT o.id, o.name FROM organizations o JOIN org_members m ON m.org_id = o.id WHERE m.user_id = ? AND m.status = 'active' ORDER BY o.name`, [user.id])) {
      const p = await permissionsOf(db, o.id, user.id);
      if (p) orgs.push({ ...o, role: p.role, console: opensConsoleFor(p) });
    }
    // What the person may do in each company workspace (the New plan screen and Home follow it; the server checks again).
    const perms = new Map<string, Awaited<ReturnType<typeof permissionsOf>>>();
    const canIn = async (w: { id: string; role: string; org_id: string | null }) => {
      if (!w.org_id) return { create: w.role !== "viewer", request: false, approve: false };
      if (!perms.has(w.org_id)) perms.set(w.org_id, await permissionsOf(db, w.org_id, user.id));
      const p = perms.get(w.org_id), scope = { workspaces: [w.id] };
      return { create: w.role !== "viewer" && hasPermission(p, "plans.create", scope), request: hasPermission(p, "plans.request", scope), approve: hasPermission(p, "plans.approve", scope) };
    };
    const withCan = [];
    for (const w of workspaces as { id: string; role: string; org_id: string | null; work_week: unknown }[]) withCan.push({ ...w, work_week: JSON.parse(String(w.work_week)), can: await canIn(w) });
    const safetyOpen = platformAdmin ? Number((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM safety_holds WHERE status = 'held'`))?.n ?? 0) : 0;
    return c.json({ user, platformAdmin, safetyOpen, supportOpen: platformAdmin ? await supportOpen(db) : 0, unread: await unreadCount(db, user.id), orgs, workspaces: withCan });
  });

  /** Availability saved for a plan, by name (what the scheduler and Plan Check use). */
  /** A plan with its schedule as of a day (jobs, calendar feeds). */
  async function planWithSchedule(planId: string, today: string) {
    const room = await loadRoom(db, planId);
    if (!room) return null;
    const ws = await db.first<{ work_week: string }>(`SELECT w.work_week FROM plans p JOIN workspaces w ON w.id = p.workspace_id WHERE p.id = ?`, [planId]);
    const schedule = await scheduleOf(db, planId, room.plan, { workWeek: parseWorkWeek(ws?.work_week ?? "{}"), today, people: await loadPeople(planId) }, levelPlan);
    return { plan: room.plan, schedule };
  }

  /** Time logged on a plan, for budgets (hours by task). */
  async function timeEntries(planId: string) {
    return (await db.all<{ task_id: string; minutes: number }>(`SELECT task_id, minutes FROM time_logs WHERE plan_id = ?`, [planId])).map((r) => ({ taskId: r.task_id, minutes: Number(r.minutes) }));
  }

  /** A live connection's money level, with the epoch read first (a move after it gets checked again). */
  async function liveMoney(planId: string, userId: string, a: Parameters<typeof moneyLevel>[3]) {
    const epoch = await moneyEpochOf(db, planId);
    return { level: await moneyLevel(db, planId, userId, a), epoch };
  }

  /** Ends everyone's live connections to a plan (one call to its room); they reconnect with their access as it is now. */
  async function reconnectAll(planId: string) {
    await rooms.kickAll(planId);
  }

  /**
   * A plan's people with their availability, as every path that sends or uses them gets it (then
   * redacted per reader). Company plans: anyone without a rate on the plan gets the company's
   * (theirs, else their department's; wages.ts).
   */
  async function loadPeople(planId: string, cache?: WageCache): Promise<Record<string, PersonAvailability>> {
    const rows = await db.all<{ name: string; availability: string }>(`SELECT name, availability FROM plan_people WHERE plan_id = ?`, [planId]);
    let people: Record<string, PersonAvailability> = Object.fromEntries(rows.map((r) => [r.name, JSON.parse(r.availability) as PersonAvailability]));
    let room: Awaited<ReturnType<typeof loadRoom>> | undefined;
    const roomOnce = async () => (room === undefined ? (room = await loadRoom(db, planId)) : room);
    people = await withCompanyRates(db, planId, people, async () => (await roomOnce())?.plan ?? null, cache);
    // Busy hours from people's own connected calendars count as taken (step N3).
    if (await db.first(`SELECT 1 AS x FROM calendar_sources LIMIT 1`)) {
      const r = await roomOnce();
      const names = [...new Set([...Object.keys(people), ...(r ? planPeople(r.plan) : [])])];
      for (const [name, busy] of Object.entries(await busyByName(db, planId, names))) people[name] = { ...(people[name] ?? {}), busy };
    }
    return people;
  }

  /**
   * Reads and checks a pasted or uploaded plan (shared by preview and save). Nothing is stored.
   * `o.forSave`: the workspace must take new plans from this person (checked before any parsing or
   * moderation is spent). The preview only checks; viewers who may ask for plans preview too.
   */
  async function readImport(c: Context, user: User, o: { forSave?: boolean } = {}) {
    const body = await c.req.json<{ text?: unknown; fileName?: unknown; workspaceId?: unknown; people?: unknown }>().catch(() => null);
    if (!body || typeof body.text !== "string") return { error: c.json({ error: "Send the plan as text." }, 400) };
    if (body.text.length > MAX_BODY_CHARS) return { error: c.json({ error: "This text is too long (over 1,000,000 characters)." }, 413) };
    const workspace = await db.first<ImportWorkspace & { role: Role }>(
      typeof body.workspaceId === "string"
        ? `SELECT m.workspace_id, m.role, w.work_week, w.org_id FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? AND m.workspace_id = ?`
        : `SELECT m.workspace_id, m.role, w.work_week, w.org_id FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? ORDER BY w.created_at LIMIT 1`,
      typeof body.workspaceId === "string" ? [user.id, body.workspaceId] : [user.id],
    );
    if (!workspace) return { error: c.json({ error: "That workspace doesn't exist or you aren't in it." }, 404) };
    if (o.forSave || !workspace.org_id) {
      if (workspace.role === "viewer") return { error: c.json({ error: "Viewers can't add plans to this workspace." }, 403) };
      const problem = o.forSave ? await companyPlanProblem(user.id, workspace.org_id, workspace.workspace_id, "plans.create") : null;
      if (problem) return { error: c.json({ error: problem }, 403) };
    } else if (workspace.role === "viewer" && !hasPermission(await permissionsOf(db, workspace.org_id, user.id), "plans.request", { workspaces: [workspace.workspace_id] })) {
      return { error: c.json({ error: "Viewers can't add plans to this workspace." }, 403) };
    }
    // Availability typed on the preview screen: names to { hours a week, working days, days off }.
    let people: Record<string, PersonAvailability> = {};
    if (body.people !== undefined) {
      const entries = body.people && typeof body.people === "object" ? Object.entries(body.people as Record<string, unknown>) : null;
      if (!entries || entries.length > MAX_PLAN_PEOPLE) return { error: c.json({ error: "The availability list isn't valid." }, 400) };
      for (const [name, value] of entries) {
        const a = parseAvailability(value);
        if (!a || !name.trim() || name.length > 80) return { error: c.json({ error: `The availability for "${name.slice(0, 80)}" isn't valid. Hours a week must be 1 to 60.` }, 400) };
        people[name.trim()] = a;
      }
    }
    const r = await checkImport(user, workspace, body.text, typeof body.fileName === "string" ? body.fileName : undefined, people);
    return "error" in r ? { error: c.json(r.error, 422) } : r;
  }

  /** Checks plan text as `user` would add it to `workspace` (import checks, moderation). Nothing is stored. */
  async function checkImport(user: User, workspace: ImportWorkspace, text: string, fileName?: string, people: Record<string, PersonAvailability> = {}) {
    const members = await db.all<{ name: string }>(`SELECT u.name FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ?`, [workspace.workspace_id]);
    const moderate = ai.moderator(user, workspace.workspace_id);
    const preview = await importPlan(
      { source: fileName !== undefined ? "upload" : "paste", text, ...(fileName !== undefined ? { fileName } : {}) },
      { importerName: user.name, editablePlanIds: new Set(), memberNames: members.map((m) => m.name), today: clock.today(), ...(moderate ? { moderate } : {}) },
    );
    if (!preview.ok || !preview.plan) return { error: { error: preview.notices[0] ?? "This plan couldn't be read.", notices: preview.notices, parseIssues: preview.parseIssues, moderation: preview.moderation } };
    return { workspace, preview, plan: preview.plan, people, workWeek: parseWorkWeek(workspace.work_week) };
  }
  type CheckedImport = Exclude<Awaited<ReturnType<typeof checkImport>>, { error: unknown }>;

  /** What the preview screen shows: the plan as it would be saved, its Plan Check and finish date. */
  function previewOf(r: CheckedImport) {
    const today = clock.today();
    const schedule = levelPlan(r.plan, { workWeek: r.workWeek, today, people: r.people });
    return {
      plan: r.plan,
      people: planPeople(r.plan),
      workWeek: r.workWeek,
      finish: schedule.finish,
      check: checkPlan(r.plan, { schedule, workWeek: r.workWeek, today, people: r.people, level: true }),
      notices: r.preview.notices,
      parseIssues: r.preview.parseIssues,
      moderation: r.preview.moderation.verdict,
      suggestedPeople: r.preview.suggestedPeople,
      sensitiveFlags: r.preview.sensitiveFlags,
    };
  }

  /** Saves a checked plan with `user` as its maker (held for review when moderation says so). */
  async function savePlan(user: User, r: CheckedImport) {
    // Hourly rates are wages: in a company workspace only `finance.wages` holders set them.
    if (r.workspace.org_id && !hasPermission(await permissionsOf(db, r.workspace.org_id, user.id), "finance.wages")) r = { ...r, people: peopleWithoutRates(r.people) };
    const id = crypto.randomUUID();
    const now = clock.now();
    const plan = { ...r.plan, id };
    const state = r.preview.moderation.verdict === "review" ? "review" : "active";
    await db.batch([
      { sql: `INSERT INTO plans (id, workspace_id, title, state, room, version, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`, params: [id, r.workspace.workspace_id, plan.title, state, newRoomJson(plan), user.id, now, now] },
      { sql: `INSERT INTO plan_versions (plan_id, version, reason, snapshot, created_by, created_at) VALUES (?, 0, 'import', ?, ?, ?)`, params: [id, JSON.stringify(plan), user.id, now] },
      ...Object.entries(r.people).map(([name, a]) => ({ sql: `INSERT INTO plan_people (plan_id, name_key, name, availability, updated_at) VALUES (?, ?, ?, ?, ?)`, params: [id, name.toLowerCase(), name, JSON.stringify(a), now] })),
    ]);
    if (state === "review") await ai.hold(id, user, "moderation", r.preview.moderation.category ?? null, body0(plan));
    return { id, state };
  }

  /** Why `user` may not add plans of this kind to a company workspace directly, or null (personal workspaces: always null). */
  async function companyPlanProblem(userId: string, orgId: string | null | undefined, workspaceId: string, key: "plans.create" | "plans.master"): Promise<string | null> {
    if (!orgId) return null;
    const p = await permissionsOf(db, orgId, userId);
    if (hasPermission(p, key, { workspaces: [workspaceId] })) return null;
    if (key === "plans.master") return "Your role can't make master plans in this company workspace.";
    return hasPermission(p, "plans.request", { workspaces: [workspaceId] }) ? "Your role can't make plans in this company workspace directly. Ask for this plan instead." : "Your role can't make plans in this company workspace.";
  }

  // The preview screen: the plan as it would be saved, its Plan Check and finish date with the
  // availability typed so far. Nothing is stored.
  app.post("/api/plans/preview", async (c) => {
    const r = await readImport(c, c.get("user"));
    if ("error" in r) return r.error;
    return c.json(previewOf(r));
  });

  registerPlanRequestRoutes(app, { db, clock, check: checkImport, previewOf, save: savePlan });

  // A whole master plan from one text (`# Plan: Title` sections): each part goes through the same
  // import checks as a single plan; with dryRun, only the check.
  app.post("/api/masters/import", async (c) => {
    const user = c.get("user");
    const body = await c.req.json<{ text?: unknown; workspaceId?: unknown; dryRun?: unknown }>().catch(() => null);
    if (!body || typeof body.text !== "string") return c.json({ error: "Send the master plan as text." }, 400);
    if (body.text.length > MAX_BODY_CHARS) return c.json({ error: "This text is too long (over 1,000,000 characters)." }, 413);
    const split = splitMasterText(body.text, BRAND.formatKey);
    if (!split) return c.json({ error: "This isn't a master plan: it has no \"# Plan:\" headings." }, 400);
    if (split.plans.length > 30) return c.json({ error: "A master plan can hold up to 30 plans." }, 400);
    const workspace = await db.first<{ workspace_id: string; role: Role; org_id: string | null }>(
      typeof body.workspaceId === "string"
        ? `SELECT m.workspace_id, m.role, w.org_id FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? AND m.workspace_id = ?`
        : `SELECT m.workspace_id, m.role, w.org_id FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? ORDER BY w.created_at LIMIT 1`,
      typeof body.workspaceId === "string" ? [user.id, body.workspaceId] : [user.id],
    );
    if (!workspace) return c.json({ error: "That workspace doesn't exist or you aren't in it." }, 404);
    if (workspace.role === "viewer") return c.json({ error: "Viewers can't add plans to this workspace." }, 403);
    const masterProblem = await companyPlanProblem(user.id, workspace.org_id, workspace.workspace_id, "plans.master");
    if (masterProblem) return c.json({ error: masterProblem }, 403);
    const members = (await db.all<{ name: string }>(`SELECT u.name FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ?`, [workspace.workspace_id])).map((m) => m.name);
    const moderate = ai.moderator(user, workspace.workspace_id);
    const check = async (text: string) => importPlan({ source: "paste", text }, { importerName: user.name, editablePlanIds: new Set(), memberNames: members, today: clock.today(), ...(moderate ? { moderate } : {}) });
    const parts = [{ title: split.title, key: MASTER_KEY, text: split.master }, ...split.plans];
    const previews = [];
    for (const p of parts) {
      const preview = await check(p.text);
      if (!preview.ok || !preview.plan) return c.json({ error: `${p.key === MASTER_KEY ? "The whole-building part" : `"${p.title}"`}: ${preview.notices[0] ?? "couldn't be read."}` }, 422);
      previews.push({ ...p, preview, plan: preview.plan });
    }
    // Links to plans that aren't in the text.
    const keys = new Set(parts.map((p) => p.key));
    const warnings = [...new Set(previews.flatMap((p) => allTasksOf(p.plan).flatMap((t) => t.depends.map((d) => crossRef(d.id)).filter((x): x is NonNullable<typeof x> => !!x && !keys.has(x.key)).map((x) => `${p.title} waits on "${x.key}/${x.id}", but there's no plan with the key "${x.key}". Keys: ${[...keys].join(", ")}.`))))];
    if (body.dryRun === true) {
      return c.json({ dryRun: true, title: split.title, plans: previews.map((p) => ({ title: p.key === MASTER_KEY ? "Whole building" : p.title, key: p.key, tasks: allTasksOf(p.plan).length, notices: p.preview.notices })), warnings });
    }
    const now = clock.now();
    const masterId = crypto.randomUUID();
    const ids: string[] = [];
    for (const p of previews) {
      const id = p.key === MASTER_KEY ? masterId : crypto.randomUUID();
      const plan = { ...p.plan, id };
      const state = p.preview.moderation.verdict === "review" ? "review" : "active";
      await db.batch([
        { sql: `INSERT INTO plans (id, workspace_id, title, state, room, version, created_by, created_at, updated_at, kind, master_id, plan_key) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`, params: [id, workspace.workspace_id, plan.title, state, newRoomJson(plan), user.id, now, now, p.key === MASTER_KEY ? "master" : "plan", p.key === MASTER_KEY ? null : masterId, p.key === MASTER_KEY ? null : p.key] },
        { sql: `INSERT INTO plan_versions (plan_id, version, reason, snapshot, created_by, created_at) VALUES (?, 0, 'import', ?, ?, ?)`, params: [id, JSON.stringify(plan), user.id, now] },
      ]);
      if (state === "review") await ai.hold(id, user, "moderation", p.preview.moderation.category ?? null, body0(p.plan));
      ids.push(id);
    }
    await recordActivity(db, masterId, user, { kind: "plan", summary: `${user.name} made the master plan with ${split.plans.length === 1 ? "1 plan" : `${split.plans.length} plans`}` }, now);
    return c.json({ id: masterId, plans: ids.slice(1) }, 201);
  });

  app.post("/api/plans", async (c) => {
    const user = c.get("user");
    const r = await readImport(c, user, { forSave: true });
    if ("error" in r) return r.error;
    const { id, state } = await savePlan(user, r);
    return c.json({ id, state, notices: r.preview.notices, parseIssues: r.preview.parseIssues, check: r.preview.check }, 201);
  });

  // One person's availability on a plan (hours a week, working days, days off). Editors and managers.
  app.put("/api/plans/:id/people/:name", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const name = decodeURIComponent(c.req.param("name")).trim();
    const a = await access(id, user.id);
    if (!a) return c.json(notFound, 404);
    if (!canEdit(a.role)) return c.json({ error: "You can view this plan but not change it." }, 403);
    // "Use this rate on this plan" (pinRate): keep it as the plan's own rate even when it equals the company's.
    const { pinRate: pin, ...body } = ((await c.req.json().catch(() => null)) ?? { bad: true }) as Record<string, unknown>;
    const pinRate = pin === true;
    const availability = parseAvailability(body);
    if (!availability || !name || name.length > 80) return c.json({ error: "This availability isn't valid. Hours a week must be 1 to 60." }, 400);
    // Hourly rates are wages: on company plans `finance.wages` (with budget access), on personal plans budget access.
    const level = await moneyLevel(db, id, user.id, a);
    if (level !== "wages") {
      if (availability.rate !== undefined) return c.json({ error: a.org_id ? "Only people who can see wages can set hourly rates." : "Only people who can see this plan's budget can set hourly rates." }, 403);
      // They never received the rate, so saving their changes keeps it.
      const was = await db.first<{ availability: string }>(`SELECT availability FROM plan_people WHERE plan_id = ? AND name_key = ?`, [id, name.toLowerCase()]);
      const rate = was ? (JSON.parse(was.availability) as PersonAvailability).rate : undefined;
      if (rate !== undefined) availability.rate = rate;
    } else if (availability.rate !== undefined && a.org_id && !pinRate) {
      // The company's rate sent back as it came (saving hours) stays the company's, not a plan rate.
      const was = await db.first<{ availability: string }>(`SELECT availability FROM plan_people WHERE plan_id = ? AND name_key = ?`, [id, name.toLowerCase()]);
      if ((was ? (JSON.parse(was.availability) as PersonAvailability).rate : undefined) === undefined && (await companyRates(db, id, [name])).get(name) === availability.rate) delete availability.rate;
    }
    const count = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM plan_people WHERE plan_id = ? AND name_key != ?`, [id, name.toLowerCase()]);
    if (Number(count?.n ?? 0) >= MAX_PLAN_PEOPLE) return c.json({ error: `A plan can list up to ${MAX_PLAN_PEOPLE} people.` }, 400);
    await db.run(
      `INSERT INTO plan_people (plan_id, name_key, name, availability, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (plan_id, name_key) DO UPDATE SET name = excluded.name, availability = excluded.availability, updated_at = excluded.updated_at`,
      [id, name.toLowerCase(), name, JSON.stringify(availability), clock.now()],
    );
    // Everyone with the plan open sees the new dates at once.
    await rooms.notify(id, { t: "people", people: await loadPeople(id) });
    return c.json({ name, availability: peopleFor({ [name]: availability }, level)[name] });
  });

  // The workspace's standard work week ("Full time"). Managers only. With dryRun, nothing is saved
  // and the answer lists how each plan's finish date would move (the preview shown before saving).
  app.put("/api/workspaces/:id/work-week", async (c) => {
    const user = c.get("user");
    const wsId = c.req.param("id");
    const m = await db.first<{ role: Role; work_week: string }>(`SELECT m.role, w.work_week FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? AND m.workspace_id = ?`, [user.id, wsId]);
    if (!m) return c.json({ error: "That workspace doesn't exist or you aren't in it." }, 404);
    if (m.role !== "manager") return c.json({ error: "Only workspace managers can change the work week." }, 403);
    const body = await c.req.json<{ hoursPerWeek?: unknown; workdays?: unknown; holidayCountry?: unknown; dryRun?: unknown }>().catch(() => null);
    const hours = Number(body?.hoursPerWeek);
    const days = Array.isArray(body?.workdays) ? [...new Set((body!.workdays as unknown[]).map(Number))].sort() : [];
    if (!(hours >= 1 && hours <= 60) || Math.round(hours * 2) !== hours * 2 || days.length < 1 || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
      return c.json({ error: "Use 1 to 60 hours a week (whole or half hours) and at least one working day." }, 400);
    }
    if (body?.holidayCountry !== undefined && body.holidayCountry !== null && !(typeof body.holidayCountry === "string" && HOLIDAY_COUNTRIES[body.holidayCountry])) return c.json({ error: "Choose a country from the list, or none." }, 400);
    const country = body?.holidayCountry === undefined ? (JSON.parse(m.work_week || "{}") as Partial<WorkWeek>).holidayCountry : (body.holidayCountry as string | null) ?? undefined;
    const next: WorkWeek = withHolidays({ hoursPerWeek: hours, workdays: days }, country);
    const before = parseWorkWeek(m.work_week);
    const today = clock.today();
    const plans = await db.all<{ id: string }>(`SELECT id FROM plans WHERE workspace_id = ? AND state != 'archived' ORDER BY updated_at DESC LIMIT 200`, [wsId]);
    const impact = [];
    const wages: WageCache = new Map(); // the company's wages read once for all its plans
    for (const p of plans) {
      const room = await loadRoom(db, p.id);
      if (!room) continue;
      const people = await loadPeople(p.id, wages);
      const was = levelPlan(room.plan, { workWeek: before, today, people }).finish;
      const will = levelPlan(room.plan, { workWeek: next, today, people }).finish;
      impact.push({ planId: p.id, title: room.plan.title, before: was, after: will });
    }
    // Only the country is stored; the dates are worked out when read.
    if (body?.dryRun !== true) await db.run(`UPDATE workspaces SET work_week = ? WHERE id = ?`, [JSON.stringify({ hoursPerWeek: next.hoursPerWeek, workdays: next.workdays, ...(next.holidayCountry ? { holidayCountry: next.holidayCountry } : {}) }), wsId]);
    return c.json({ workWeek: next, saved: body?.dryRun !== true, impact });
  });

  app.get("/api/plans", async (c) => {
    const user = c.get("user");
    const rows = await db.all<{ id: string; title: string; state: string; version: number; workspace_id: string; updated_at: number; archived_at: number | null; created_by: string; work_week: string; shared: number; kind: string; master_id: string | null; plans: number }>(
      `SELECT p.id, p.title, p.state, p.version, p.workspace_id, p.updated_at, p.archived_at, p.created_by, w.work_week, p.kind, p.master_id, (SELECT COUNT(*) FROM plans s WHERE s.master_id = p.id) AS plans, CASE WHEN m.user_id IS NULL THEN 1 ELSE 0 END AS shared FROM plans p
       JOIN workspaces w ON w.id = p.workspace_id
       LEFT JOIN members m ON m.workspace_id = p.workspace_id AND m.user_id = ?
       LEFT JOIN plan_members pm ON pm.plan_id = p.id AND pm.user_id = ? AND (pm.expires_at IS NULL OR pm.expires_at > ?)
       WHERE m.user_id IS NOT NULL OR pm.user_id IS NOT NULL
       ORDER BY p.updated_at DESC`,
      [user.id, user.id, clock.now()],
    );
    const today = clock.today();
    const wages: WageCache = new Map(); // each company's wages read once for all its plans
    // Home shows each plan's progress, health, finish and next milestone, computed by the same engine.
    const plans = await Promise.all(
      rows.map(async ({ work_week, shared, kind, master_id, plans: inside, archived_at, created_by, ...p }) => {
        const room = await loadRoom(db, p.id);
        if (!room) return { ...p, summary: null };
        const workWeek = parseWorkWeek(work_week);
        const schedule = await scheduleOf(db, p.id, room.plan, { workWeek, today, people: await loadPeople(p.id, wages) }, levelPlan);
        const progress = progressOf(room.plan, schedule, { workWeek, today });
        const next = room.plan.phases
          .flatMap((ph) => ph.tasks)
          .filter((t) => t.milestone && t.status !== "done" && t.status !== "skipped")
          .map((t) => ({ title: t.title, date: schedule.tasks.get(t.id)?.end ?? schedule.finish }))
          .sort((a, b) => (a.date < b.date ? -1 : 1))[0];
        return {
          ...p,
          shared: Number(shared) === 1,
          ...(kind === "master" ? { master: { plans: Number(inside) } } : {}),
          ...(master_id ? { masterId: master_id } : {}),
          title: room.plan.title,
          summary: { percent: progress.percent, doneCount: progress.doneCount, countedTasks: progress.countedTasks, overdueCount: progress.overdueCount, finish: schedule.finish, health: progress.suggestedHealth, nextMilestone: next ?? null, baselineVarianceDays: progress.baselineVarianceDays, start: room.plan.start ?? schedule.projectStart, checkScore: checkPlan(room.plan, { schedule, workWeek, today, level: true }).score, ...finishedStats(room.plan) },
          archivedAt: archived_at === null ? null : Number(archived_at),
          canArchive: created_by === user.id || (await db.first<{ role: string }>(`SELECT role FROM members WHERE workspace_id = ? AND user_id = ?`, [p.workspace_id, user.id]))?.role === "manager",
          statusUpdate: await updateState(db, clock.now(), p.id),
        };
      }),
    );
    return c.json({ plans });
  });

  /** For finished plans: when the last task was done, how long it took, against the baseline, and on-time tasks. */
  function finishedStats(plan: Plan) {
    const tasks = plan.phases.flatMap((ph) => ph.tasks);
    const done = tasks.filter((t) => t.status === "done" && t.done);
    if (!done.length) return {};
    const day = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;
    const finishedOn = done.map((t) => t.done!.date).sort().at(-1)!;
    const starts = tasks.map((t) => t.planned?.start).filter((d): d is string => !!d).sort();
    const ends = tasks.map((t) => t.planned?.end).filter((d): d is string => !!d).sort();
    const begun = plan.start ?? starts[0] ?? done.map((t) => t.done!.date).sort()[0]!;
    const judged = done.filter((t) => t.planned?.end || t.due);
    return {
      finishedOn,
      tookDays: Math.max(1, day(finishedOn) - day(begun) + 1),
      plannedDays: starts.length && ends.length ? Math.max(1, day(ends.at(-1)!) - day(starts[0]!) + 1) : null,
      onTimePercent: judged.length ? Math.round((100 * judged.filter((t) => t.done!.date <= (t.planned?.end ?? t.due)!).length) / judged.length) : null,
    };
  }

  // Archive or restore a plan: its workspace's managers and the person who made it. Archived plans
  // are read-only for everyone; open screens reconnect with the new role.
  app.put("/api/plans/:id/state", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const a = await access(id, user.id);
    if (!a) return c.json(notFound, 404);
    if (a.ws_role !== "manager" && a.created_by !== user.id) return c.json({ error: "Only the plan's maker or a manager of its workspace can archive it." }, 403);
    const b = await c.req.json<{ state?: unknown }>().catch(() => null);
    const state = b?.state === "archived" || b?.state === "active" ? b.state : null;
    if (!state) return c.json({ error: "Choose archived or active." }, 400);
    const now = clock.now();
    if (a.state === "review") return c.json({ error: heldMessage }, 423);
    await db.run(`UPDATE plans SET state = ?, archived_at = ? WHERE id = ?`, [state, state === "archived" ? now : null, id]);
    await recordActivity(db, id, user, { kind: "sharing", summary: `${user.name} ${state === "archived" ? "archived" : "restored"} the plan` }, now);
    const company = await companyOf(db, a.workspace_id);
    if (company) await audit(db, now, company.orgId, { id: user.id, name: user.name }, state === "archived" ? "plan.archived" : "plan.restored", a.title, { planId: id });
    await rooms.kickAll(id);
    return c.json({ state });
  });

  app.get("/api/plans/:id", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const a = await access(id, user.id);
    if (!a) return c.json(notFound, 404);
    const room = await loadRoom(db, id);
    if (!room) return c.json(notFound, 404);
    const workWeek = parseWorkWeek(a.work_week);
    const today = clock.today();
    const people = await loadPeople(id);
    const schedule = await scheduleOf(db, id, room.plan, { workWeek, today, people }, levelPlan);
    const check = checkPlan(room.plan, { schedule, workWeek, today, people, level: true });
    // Money by access (shared/src/redact.ts): without budget access none; without wages no rates, and
    // wage-based cost only as plan and phase totals.
    const money = await moneyLevel(db, id, user.id, a);
    const wageTotals = money === "budget" ? wageTotalsOf(room.plan, { rates: ratesOf(people), time: await timeEntries(id), workWeek }) : null;
    return c.json({
      master: await masterContext(db, id, user.id, access, (planId) => moneyLevel(db, planId, user.id)),
      id,
      version: room.seq,
      role: a.role,
      state: a.state,
      canArchive: a.ws_role === "manager" || a.created_by === user.id,
      // Whether they see the plan's money (costs, totals, rates); see budgetAccess.ts.
      canSeeBudget: money !== "none",
      money,
      // Wage holders on company plans: the people whose rate is the plan's own (not the company's).
      ...(money === "wages" && a.org_id ? { planRates: (await db.all<{ name: string; availability: string }>(`SELECT name, availability FROM plan_people WHERE plan_id = ?`, [id])).filter((r) => (JSON.parse(r.availability) as PersonAvailability).rate !== undefined).map((r) => r.name) } : {}),
      plan: planFor(room.plan, money),
      people: peopleFor(people, money),
      ...(money === "budget" ? { wageTotals } : {}),
      workWeek,
      // The app recomputes dates as edits arrive; it uses the server's day, not the device's clock.
      today,
      restoredForReview: room.restoredForReview,
      statusUpdate: await updateState(db, clock.now(), id),
      raidOpen: await raidOpen(db, id),
      schedule: {
        projectStart: schedule.projectStart,
        finish: schedule.finish,
        criticalPath: schedule.criticalPath,
        tasks: Object.fromEntries([...schedule.tasks].map(([tid, t]) => [tid, { start: t.start, end: t.end, critical: t.critical }])),
      },
      check,
    });
  });

  app.post("/api/plans/:id/ops", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const a = await access(id, user.id);
    if (!a) return c.json(notFound, 404);
    const body = await c.req.json<{ opId?: unknown; clientId?: unknown; op?: unknown }>().catch(() => null);
    const op = body ? parseOp(body.op) : null;
    // Approving needs only a voice on the plan (commenters can be approvers); everything else needs edit rights.
    if (op?.kind === "approve" ? a.role === "viewer" : !canEdit(a.role)) return c.json({ error: "You can view this plan but not change it." }, 403);
    const idOk = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 64;
    if (!body || !op || !idOk(body.opId) || !idOk(body.clientId)) return c.json({ error: "This edit isn't valid. Send { opId, clientId, op } with a supported change." }, 400);
    if (touchesMoney(op) && (await moneyLevel(db, id, user.id, a)) === "none") return c.json({ error: NO_MONEY_WRITE }, 403);
    const envelope: OpEnvelope = { opId: body.opId, clientId: body.clientId, op };
    // "Done by" always comes from the signed-in person, never from the request.
    const actor: Actor = { userId: user.id, name: user.name, ...(a.role === "manager" ? { approveAny: true } : {}) };
    const result = await rooms.apply(id, envelope, actor);
    if (result.status === "missing") return c.json(notFound, 404);
    if (result.status === "denied") return c.json({ error: result.error }, 403);
    return c.json(result);
  });

  /** Saves the plan as it is now, so a bulk change can be undone from Version history. */
  async function saveVersion(planId: string, reason: string, userId: string): Promise<number | null> {
    const room = await loadRoom(db, planId);
    if (!room) return null;
    const last = await db.first<{ v: number | null }>(`SELECT MAX(version) AS v FROM plan_versions WHERE plan_id = ?`, [planId]);
    const v = Number(last?.v ?? -1) + 1;
    await db.run(`INSERT INTO plan_versions (plan_id, version, reason, snapshot, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)`, [planId, v, reason, JSON.stringify(room.plan), userId, clock.now()]);
    return v;
  }

  // "Update with my AI": the changes the person accepted in the preview, applied in one go after
  // saving a version. Each one is an ordinary edit, checked like any other.
  app.post("/api/plans/:id/update", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const a = await access(id, user.id);
    if (!a) return c.json(notFound, 404);
    if (!canEdit(a.role)) return c.json({ error: "You can view this plan but not change it." }, 403);
    const body = await c.req.json<{ ops?: unknown }>().catch(() => null);
    const raw = Array.isArray(body?.ops) ? body!.ops : null;
    if (!raw || raw.length === 0 || raw.length > 1000) return c.json({ error: "Send the accepted changes as a list (1 to 1,000)." }, 400);
    const ops = raw.map(parseOp);
    const bad = ops.findIndex((op) => !op);
    if (bad >= 0) return c.json({ error: `Change ${bad + 1} isn't a valid edit.` }, 400);
    // Someone without budget access never changes costs: cost changes in the update are left out, and
    // tasks it adds are added without a cost.
    const noMoney = ops.some((op) => touchesMoney(op!)) && (await moneyLevel(db, id, user.id, a)) === "none";
    const kept = noMoney ? ops.filter((op) => !(op!.kind === "setField" && op!.field === "cost")).map((op) => opWithoutMoney(op!)) : ops;
    const saved = await saveVersion(id, "Before an update from an AI assistant", user.id);
    const batch = crypto.randomUUID().slice(0, 8);
    let version = (await loadRoom(db, id))?.seq ?? 0;
    for (const [i, op] of kept.entries()) {
      const r = await rooms.apply(id, { opId: `update-${batch}-${i}`, clientId: "update", op: op! }, { userId: user.id, name: user.name });
      if (r.status === "missing") return c.json(notFound, 404);
    if (r.status === "denied") return c.json({ error: r.error }, 403);
      version = r.version;
    }
    await recordActivity(db, id, user, { kind: "update", summary: `${user.name} applied ${kept.length === 1 ? "1 change" : `${kept.length} changes`} from an AI assistant` }, clock.now());
    return c.json({ version, applied: kept.length, ...(kept.length < ops.length ? { skipped: ops.length - kept.length } : {}), savedVersion: saved });
  });

  app.get("/api/plans/:id/versions", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const a = await access(id, user.id);
    if (!a) return c.json(notFound, 404);
    const money = await moneyLevel(db, id, user.id, a);
    const rows = await db.all<{ version: number; reason: string; snapshot: string; created_at: number; name: string | null }>(
      `SELECT v.version, v.reason, v.snapshot, v.created_at, u.name FROM plan_versions v LEFT JOIN users u ON u.id = v.created_by WHERE v.plan_id = ? ORDER BY v.version DESC LIMIT 100`,
      [id],
    );
    return c.json({
      versions: rows.map((r) => {
        const plan = planFor(JSON.parse(r.snapshot) as Plan, money);
        const tasks = plan.phases.flatMap((p) => p.tasks).filter((t) => !t.milestone);
        return { version: Number(r.version), reason: r.reason, createdAt: Number(r.created_at), by: r.name ?? "Someone", title: plan.title, tasks: tasks.length, done: tasks.filter((t) => t.status === "done").length, plan };
      }),
    });
  });

  // Restoring brings back the exact earlier plan; the current one is saved first, so this can be undone too.
  app.post("/api/plans/:id/versions/:v/restore", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const a = await access(id, user.id);
    if (!a) return c.json(notFound, 404);
    if (!canEdit(a.role)) return c.json({ error: "You can view this plan but not change it." }, 403);
    const v = Number(c.req.param("v"));
    const row = await db.first<{ snapshot: string }>(`SELECT snapshot FROM plan_versions WHERE plan_id = ? AND version = ?`, [id, Number.isInteger(v) ? v : -1]);
    if (!row) return c.json({ error: "That version doesn't exist." }, 404);
    const saved = await saveVersion(id, `Before restoring version ${v}`, user.id);
    let plan: Plan = { ...(JSON.parse(row.snapshot) as Plan), id };
    // A restore by someone without budget access brings back everything except costs, which keep
    // their current values (they never saw them, so they can't mean to change them).
    if ((await moneyLevel(db, id, user.id, a)) === "none") {
      const now = await loadRoom(db, id);
      if (now) plan = withCurrentCosts(plan, [...allTasksOf(now.plan), ...Object.values(now.trash).map((x) => x.task)]);
    }
    const r = await rooms.apply(id, { opId: `restore-${crypto.randomUUID().slice(0, 8)}`, clientId: "restore", op: { kind: "replacePlan", plan } }, { userId: user.id, name: user.name });
    if (r.status === "missing") return c.json(notFound, 404);
    if (r.status === "denied") return c.json({ error: r.error }, 403);
    await recordActivity(db, id, user, { kind: "replace", summary: `${user.name} restored version ${v} of the plan` }, clock.now());
    return c.json({ version: r.version, savedVersion: saved });
  });

  // Baselines (step N5c): up to five named sets of planned dates per plan, kept here; the one the
  // plan compares to is copied into every task's planned dates (and the file's baseline_set/name).
  // "Save" works the dates out with the same engine (never trusting the browser) and saves a version
  // first; every open device gets the change live.
  const BASELINE_LIMIT = 5;
  type BaselineRow = { id: string; name: string; set_on: string; dates: string; created_at: number };
  const baselineRows = async (planId: string, plan: Plan) => {
    let rows = await db.all<BaselineRow>(`SELECT id, name, set_on, dates, created_at FROM baselines WHERE plan_id = ? ORDER BY created_at, rowid`, [planId]);
    // Plans with a baseline from before names existed: keep it as the first named one.
    if (!rows.length && plan.baselineSet) {
      const dates = Object.fromEntries(allTasksOf(plan).filter((t) => t.planned).map((t) => [t.id, t.planned!]));
      await db.run(`INSERT INTO baselines (id, plan_id, name, set_on, dates, created_by, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)`, [crypto.randomUUID(), planId, plan.baselineName ?? "Baseline", plan.baselineSet, JSON.stringify(dates), clock.now()]);
      rows = await db.all<BaselineRow>(`SELECT id, name, set_on, dates, created_at FROM baselines WHERE plan_id = ? ORDER BY created_at, rowid`, [planId]);
    }
    return rows;
  };
  const isActive = (r: BaselineRow, plan: Plan) => !!plan.baselineSet && r.set_on === plan.baselineSet && r.name === (plan.baselineName ?? "Baseline");
  const cleanName = (v: unknown) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) : "");

  app.get("/api/plans/:id/baselines", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const a = await access(id, user.id);
    if (!a) return c.json(notFound, 404);
    const room = await loadRoom(db, id);
    if (!room) return c.json(notFound, 404);
    const rows = await baselineRows(id, room.plan);
    return c.json({
      limit: BASELINE_LIMIT,
      canEdit: canEdit(a.role),
      baselines: rows.map((r) => {
        const dates = Object.values(JSON.parse(r.dates) as Record<string, { end: string }>).map((d) => d.end);
        return { id: r.id, name: r.name, setOn: r.set_on, finish: dates.length ? dates.reduce((x, y) => (x > y ? x : y)) : null, active: isActive(r, room.plan) };
      }),
    });
  });

  app.post("/api/plans/:id/baseline", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const a = await access(id, user.id);
    if (!a) return c.json(notFound, 404);
    if (!canEdit(a.role)) return c.json({ error: "You can view this plan but not change it." }, 403);
    const room = await loadRoom(db, id);
    if (!room) return c.json(notFound, 404);
    const b = await c.req.json<{ name?: unknown }>().catch(() => ({}) as { name?: unknown });
    const rows = await baselineRows(id, room.plan);
    if (rows.length >= BASELINE_LIMIT) return c.json({ error: `A plan keeps up to ${BASELINE_LIMIT} baselines. Remove one you no longer need first.` }, 400);
    let name = cleanName(b?.name) || `Baseline ${rows.length + 1}`;
    for (let n = 2; rows.some((r) => r.name.toLowerCase() === name.toLowerCase()); n++) name = `${cleanName(b?.name) || "Baseline"} (${n})`;
    const today = clock.today();
    const schedule = await scheduleOf(db, id, room.plan, { workWeek: parseWorkWeek(a.work_week), today, people: await loadPeople(id) }, levelPlan);
    const dates = Object.fromEntries([...schedule.tasks].map(([tid, t]) => [tid, { start: t.start, end: t.end }]));
    const saved = await saveVersion(id, room.plan.baselineSet ? `Before the new baseline "${name}" (was "${room.plan.baselineName ?? "Baseline"}" from ${room.plan.baselineSet})` : "Before setting the baseline", user.id);
    const baselineId = crypto.randomUUID();
    await db.run(`INSERT INTO baselines (id, plan_id, name, set_on, dates, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, [baselineId, id, name, today, JSON.stringify(dates), user.id, clock.now()]);
    const r = await rooms.apply(id, { opId: `baseline-${crypto.randomUUID().slice(0, 8)}`, clientId: "baseline", op: { kind: "setBaseline", on: today, dates, name } }, { userId: user.id, name: user.name });
    if (r.status === "missing") return c.json(notFound, 404);
    if (r.status === "denied") { await db.run(`DELETE FROM baselines WHERE id = ?`, [baselineId]); return c.json({ error: r.error }, 403); }
    return c.json({ id: baselineId, name, version: r.version, baselineSet: today, finish: schedule.finish, savedVersion: saved });
  });

  app.post("/api/plans/:id/baselines/:bid/use", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const a = await access(id, user.id);
    if (!a) return c.json(notFound, 404);
    if (!canEdit(a.role)) return c.json({ error: "You can view this plan but not change it." }, 403);
    const room = await loadRoom(db, id);
    if (!room) return c.json(notFound, 404);
    const row = (await baselineRows(id, room.plan)).find((r) => r.id === c.req.param("bid"));
    if (!row) return c.json({ error: "That baseline isn't on this plan any more." }, 404);
    if (isActive(row, room.plan)) return c.json({ ok: true });
    const r = await rooms.apply(id, { opId: `baseline-${crypto.randomUUID().slice(0, 8)}`, clientId: "baseline", op: { kind: "setBaseline", on: row.set_on, dates: JSON.parse(row.dates) as Record<string, { start: string; end: string }>, name: row.name, switched: true } }, { userId: user.id, name: user.name });
    if (r.status === "missing") return c.json(notFound, 404);
    if (r.status === "denied") return c.json({ error: r.error }, 403);
    return c.json({ ok: true, version: r.version });
  });

  app.delete("/api/plans/:id/baselines/:bid", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const a = await access(id, user.id);
    if (!a) return c.json(notFound, 404);
    if (!canEdit(a.role) || a.archived) return c.json({ error: "You can view this plan but not change it." }, 403);
    const room = await loadRoom(db, id);
    if (!room) return c.json(notFound, 404);
    const row = (await baselineRows(id, room.plan)).find((r) => r.id === c.req.param("bid"));
    if (!row) return c.json({ error: "That baseline is already gone." }, 404);
    if (isActive(row, room.plan)) return c.json({ error: "The plan compares to this one. Compare to another baseline first." }, 400);
    await db.run(`DELETE FROM baselines WHERE id = ? AND plan_id = ?`, [row.id, id]);
    await recordActivity(db, id, user, { kind: "baseline", summary: `${user.name} removed the baseline "${row.name}"` }, clock.now());
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- sharing a plan

  app.get("/api/plans/:id/sharing", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const a = await access(id, user.id);
    if (!a) return c.json(notFound, 404);
    const ws = await db.all<{ id: string; name: string; email: string; role: Role }>(`SELECT u.id, u.name, u.email, m.role FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ?`, [a.workspace_id]);
    const invited = await db.all<{ id: string; name: string; email: string; role: PlanRole }>(`SELECT u.id, u.name, u.email, pm.role FROM plan_members pm JOIN users u ON u.id = pm.user_id WHERE pm.plan_id = ? AND (pm.expires_at IS NULL OR pm.expires_at > ?)`, [id, clock.now()]);
    const members = [...ws.map((m) => ({ userId: m.id, name: m.name, email: m.email, role: m.role, via: "workspace" as const })), ...invited.filter((p) => !ws.some((w) => w.id === p.id)).map((m) => ({ userId: m.id, name: m.name, email: m.email, role: m.role, via: "invite" as const }))];
    const invites = a.canShare
      ? (await db.all<{ id: string; email: string; role: PlanRole; person_name: string | null; expires_at: number }>(`SELECT id, email, role, person_name, expires_at FROM invites WHERE plan_id = ? AND accepted_by IS NULL AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC`, [id, clock.now()])).map((i) => ({ id: i.id, email: i.email, role: i.role, personName: i.person_name, expiresAt: Number(i.expires_at) }))
      : [];
    return c.json({ canShare: a.canShare, members, invites });
  });

  app.post("/api/plans/:id/invites", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const a = await access(id, user.id);
    if (!a) return c.json(notFound, 404);
    if (!a.canShare) return c.json({ error: "Only people in this plan's workspace can invite others." }, 403);
    if (await isHeld(id)) return c.json({ error: heldMessage }, 423);
    const body = await c.req.json<{ email?: unknown; role?: unknown; personName?: unknown }>().catch(() => null);
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    const role = body?.role as PlanRole;
    const personName = typeof body?.personName === "string" && body.personName.trim() ? body.personName.trim().slice(0, 80) : null;
    if (!EMAIL_RE.test(email) || email.length > 254) return c.json({ error: "Enter a full email address, like name@example.com." }, 400);
    if (!PLAN_ROLES.includes(role)) return c.json({ error: "Choose Editor, Commenter or Viewer." }, 400);
    const already = await db.first(
      `SELECT 1 AS x FROM users u WHERE lower(u.email) = ? AND (EXISTS (SELECT 1 FROM members m WHERE m.user_id = u.id AND m.workspace_id = ?) OR EXISTS (SELECT 1 FROM plan_members pm WHERE pm.user_id = u.id AND pm.plan_id = ?))`,
      [email, a.workspace_id, id],
    );
    if (already) return c.json({ error: "That person already has access to this plan." }, 409);
    // A company plan follows the company's rules for inviting people from outside it.
    const company = await companyOf(db, a.workspace_id);
    if (company && !(await isInsider(db, company.orgId, email))) {
      const mine = await permissionsOf(db, company.orgId, user.id);
      const here = { workspaces: [a.workspace_id] };
      const wide = hasPermission(mine, "plans.manageAll", here);
      if (mine && !hasPermission(mine, "share.outside", here)) return c.json({ error: "Your role can't invite people from outside the company." }, 403);
      if (company.rules.outsideInvites === "admins" && !wide) return c.json({ error: `${company.name} only lets Owners and Admins invite people from outside the company.` }, 403);
      if (company.rules.outsideInvites === "managers" && a.ws_role !== "manager" && !wide) return c.json({ error: `${company.name} only lets managers invite people from outside the company.` }, 403);
    }
    const token = randomToken();
    const inviteId = crypto.randomUUID();
    const expiresAt = clock.now() + INVITE_DAYS * 86_400_000;
    await db.run(`INSERT INTO invites (id, token_hash, plan_id, email, role, person_name, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [inviteId, await sha256(token), id, email, role, personName, user.id, clock.now(), expiresAt]);
    // The link is shown once, to the person inviting; only its hash is stored.
    // Someone who already has an account also gets a notice; it opens the invite by its id (the
    // secret link is never stored), and only the invited address can accept it.
    const invitee = await db.first<{ id: string }>(`SELECT id FROM users WHERE lower(email) = ?`, [email.toLowerCase()]);
    if (invitee) await notify(db, clock.now(), { userId: invitee.id, planId: id, kind: "invited", text: `${user.name} invited you to ${a.title} as ${ROLE_WORD[role]}`, link: `/invite/id/${inviteId}` }, user.id);
    return c.json({ id: inviteId, link: `${siteOrigin}/invite/${token}`, expiresAt }, 201);
  });

  app.delete("/api/plans/:id/invites/:inviteId", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const a = await access(id, user.id);
    if (!a) return c.json(notFound, 404);
    if (!a.canShare) return c.json({ error: "Only people in this plan's workspace can manage invites." }, 403);
    const r = await db.run(`UPDATE invites SET revoked_at = ? WHERE id = ? AND plan_id = ? AND accepted_by IS NULL`, [clock.now(), c.req.param("inviteId"), id]);
    return r.changes ? c.json({ ok: true }) : c.json({ error: "That invite doesn't exist or was already used." }, 404);
  });

  app.put("/api/plans/:id/members/:userId", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const a = await access(id, user.id);
    if (!a) return c.json(notFound, 404);
    if (!a.canShare) return c.json({ error: "Only people in this plan's workspace can change roles." }, 403);
    const role = ((await c.req.json<{ role?: unknown }>().catch(() => null))?.role ?? "") as PlanRole;
    if (!PLAN_ROLES.includes(role)) return c.json({ error: "Choose Editor, Commenter or Viewer." }, 400);
    const target = c.req.param("userId");
    const r = await db.run(`UPDATE plan_members SET role = ? WHERE plan_id = ? AND user_id = ?`, [role, id, target]);
    if (!r.changes) return c.json({ error: "Only people invited to this plan can be changed here." }, 404);
    await recordActivity(db, id, user, { kind: "sharing", summary: `${user.name} made ${await nameOf(target)} ${ROLE_WORD[role]}` }, clock.now());
    await rooms.kick(id, target); // they reconnect with the new role
    return c.json({ ok: true });
  });

  app.delete("/api/plans/:id/members/:userId", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const a = await access(id, user.id);
    if (!a) return c.json(notFound, 404);
    if (!a.canShare) return c.json({ error: "Only people in this plan's workspace can remove others." }, 403);
    const target = c.req.param("userId");
    const r = await db.run(`DELETE FROM plan_members WHERE plan_id = ? AND user_id = ?`, [id, target]);
    if (!r.changes) return c.json({ error: "Only people invited to this plan can be removed here." }, 404);
    await db.run(`UPDATE plan_people SET user_id = NULL WHERE plan_id = ? AND user_id = ?`, [id, target]);
    // Their personal budget grant goes with them: invited back, they don't see the budget again unasked.
    await db.run(`DELETE FROM budget_grants WHERE plan_id = ? AND kind = 'user' AND value = ?`, [id, target]);
    await recordActivity(db, id, user, { kind: "sharing", summary: `${user.name} removed ${await nameOf(target)} from the plan` }, clock.now());
    await rooms.kick(id, target); // open connections end at once
    return c.json({ ok: true });
  });

  const nameOf = async (userId: string) => (await db.first<{ name: string }>(`SELECT name FROM users WHERE id = ?`, [userId]))?.name ?? "someone";

  /** An invite by its link secret, or by its id from a notification (the signed-in person is checked against it either way). */
  async function inviteFor(token: string, byId = false) {
    if (!token || token.length > 100) return null;
    return db.first<InviteRow & { plan_title: string; inviter: string | null }>(
      `SELECT i.*, p.title AS plan_title, u.name AS inviter FROM invites i JOIN plans p ON p.id = i.plan_id LEFT JOIN users u ON u.id = i.created_by WHERE ${byId ? "i.id" : "i.token_hash"} = ?`,
      [byId ? token : await sha256(token)],
    );
  }
  const noInvite = { error: "This invite link isn't valid. Ask for a new one." };

  app.get("/api/invites/:token", async (c) => {
    const user = c.get("user");
    const inv = await inviteFor(c.req.param("token"), c.req.query("by") === "id");
    if (!inv) return c.json(noInvite, 404);
    const problem = inviteProblem(inv, clock.now(), user.email, user.id);
    return c.json({ planTitle: problem ? null : inv.plan_title, inviter: inv.inviter ?? "Someone", role: inv.role, email: maskEmail(inv.email), problem, accepted: inv.accepted_by === user.id, planId: inv.accepted_by === user.id ? inv.plan_id : null });
  });

  app.post("/api/invites/:token/accept", async (c) => {
    const user = c.get("user");
    const inv = await inviteFor(c.req.param("token"), c.req.query("by") === "id");
    if (!inv) return c.json(noInvite, 404);
    const problem = inviteProblem(inv, clock.now(), user.email, user.id);
    if (problem) return c.json({ error: problem }, 403);
    if (!inv.accepted_by) {
      // In a company plan, people from outside the company keep access only as long as its rules say.
      const ws = await db.first<{ workspace_id: string }>(`SELECT workspace_id FROM plans WHERE id = ?`, [inv.plan_id]);
      const company = ws ? await companyOf(db, ws.workspace_id) : null;
      const ends = company?.rules.guestDays && !(await isInsider(db, company.orgId, user.email)) ? clock.now() + company.rules.guestDays * 86_400_000 : null;
      await db.batch([
        { sql: `INSERT INTO plan_members (plan_id, user_id, role, added_by, added_at, expires_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (plan_id, user_id) DO UPDATE SET role = excluded.role, expires_at = excluded.expires_at`, params: [inv.plan_id, user.id, inv.role, inv.created_by, clock.now(), ends] },
        { sql: `UPDATE invites SET accepted_by = ?, accepted_at = ? WHERE id = ?`, params: [user.id, clock.now(), inv.id] },
        // The name the inviter used on the plan (e.g. "Sam") now means this account.
        ...(inv.person_name ? [{ sql: `UPDATE plan_people SET user_id = ? WHERE plan_id = ? AND name_key = ?`, params: [user.id, inv.plan_id, inv.person_name.toLowerCase()] }] : []),
      ]);
      await recordActivity(db, inv.plan_id, user, { kind: "sharing", summary: `${user.name} joined the plan as ${ROLE_WORD[inv.role]}` }, clock.now());
    }
    return c.json({ planId: inv.plan_id });
  });

  app.get("/api/plans/:id/trash", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    if (!(await access(id, user.id))) return c.json(notFound, 404);
    const room = await loadRoom(db, id);
    if (!room) return c.json(notFound, 404);
    const items = Object.entries(room.trash).map(([taskId, x]) => ({ taskId, title: x.task.title, phaseId: x.phaseId, deletedAt: x.deletedAt, by: x.by }));
    return c.json({ items: items.sort((p, q) => q.deletedAt.localeCompare(p.deletedAt)) });
  });

  // Live editing. WebSockets are GET requests, so check the origin here too (blocks other sites
  // from opening a connection with someone's cookie).
  app.get("/api/plans/:id/live", async (c) => {
    const origin = c.req.header("origin");
    if (origin && origin !== siteOrigin) return c.json({ error: "This request didn't come from this site." }, 403);
    if ((c.req.header("upgrade") ?? "").toLowerCase() !== "websocket") return c.json({ error: "Connect with a WebSocket." }, 426);
    const user = c.get("user");
    const id = c.req.param("id");
    const a = await access(id, user.id);
    if (!a) return c.json(notFound, 404);
    return rooms.connect(c.req.raw, id, { userId: user.id, name: user.name, ...(a.role === "manager" ? { approveAny: true } : {}) }, a.role, await liveMoney(id, user.id, a));
  });

  app.get("/api/plans/:id/export", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const a = await access(id, user.id);
    if (!a) return c.json(notFound, 404);
    if (await isHeld(id)) return c.json({ error: heldMessage }, 423);
    const room = await loadRoom(db, id);
    if (!room) return c.json(notFound, 404);
    // Company plans: Strict rules keep downloads to Owners and Admins; every download is logged.
    const { company, problem } = await downloadRule(a.workspace_id, user.id);
    if (problem) return c.json({ error: problem }, 403);
    if (company) await audit(db, clock.now(), company.orgId, { id: user.id, name: user.name }, "plan.exported", room.plan.title, { planId: id });
    const text = exportPlan(planFor(room.plan, await moneyLevel(db, id, user.id, a)), { hoursPerDay: hoursPerDay(parseWorkWeek(a.work_week)) });
    const name = (room.plan.title.replace(/[^\w .-]+/g, "").trim() || "plan").slice(0, 80);
    return c.body(text, 200, {
      "content-type": "text/markdown; charset=utf-8",
      "content-disposition": `attachment; filename="${name}${BRAND.fileExtensions[0]}"`,
    });
  });

  app.notFound((c) => c.json({ error: "Not found." }, 404));
  app.onError(async (err, c) => {
    console.error(err);
    await recordError(db, clock.now(), c.req.method, c.req.routePath || "?", err);
    return c.json({ error: "Something went wrong on our side. Try again." }, 500);
  });

  return Object.assign(app, { runScheduled });
}

/** TESTS ONLY: the rooms with every call counted by method. */
function countedRooms(inner: RoomHost, calls: Record<string, number>): RoomHost {
  const count = (k: string) => { calls[k] = (calls[k] ?? 0) + 1; };
  return {
    apply: (...a) => (count("apply"), inner.apply(...a)),
    connect: (...a) => (count("connect"), inner.connect(...a)),
    notify: (...a) => (count("notify"), inner.notify(...a)),
    kick: (...a) => (count("kick"), inner.kick(...a)),
    kickAll: (...a) => (count("kickAll"), inner.kickAll(...a)),
  };
}

/** A short excerpt of a plan for the safety review queue (only what's needed to judge it). */
function body0(plan: Plan): string {
  return [plan.title, plan.goal ?? "", ...plan.phases.flatMap((p) => [p.title, ...p.tasks.map((t) => t.title)])].join("\n").slice(0, 600);
}

function parseWorkWeek(json: string): WorkWeek {
  try {
    const w = JSON.parse(json) as Partial<WorkWeek>;
    const base: WorkWeek = { hoursPerWeek: Number(w.hoursPerWeek) || DEFAULT_WORK_WEEK.hoursPerWeek, workdays: Array.isArray(w.workdays) && w.workdays.length ? w.workdays.map(Number) : DEFAULT_WORK_WEEK.workdays };
    return withHolidays(base, typeof w.holidayCountry === "string" ? w.holidayCountry : undefined);
  } catch {
    return DEFAULT_WORK_WEEK;
  }
}

/** A work week with its country's public holidays filled in (last year to three years ahead). */
function withHolidays(week: WorkWeek, country: string | undefined): WorkWeek {
  if (!country || !HOLIDAY_COUNTRIES[country]) return { hoursPerWeek: week.hoursPerWeek, workdays: week.workdays };
  const y = new Date().getUTCFullYear();
  return { hoursPerWeek: week.hoursPerWeek, workdays: week.workdays, holidayCountry: country, holidays: holidayDates(country, y - 1, y + 3) };
}
