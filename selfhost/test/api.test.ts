import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiContract, TODAY, type HostFactory, type TestHost } from "../../server/test/contract";
import { testConfig, testHttp } from "../../server/test/hostConfig";
import { LiveClient, liveContract } from "../../server/test/live.contract";
import { sharingContract } from "../../server/test/sharing.contract";
import { aiContract } from "../../server/test/ai.contract";
import { aiAdminContract } from "../../server/test/aiAdmin.contract";
import { collabContract } from "../../server/test/collab.contract";
import { notifyContract } from "../../server/test/notify.contract";
import { supportContract } from "../../server/test/support.contract";
import { statusContract } from "../../server/test/status.contract";
import { mastersContract } from "../../server/test/masters.contract";
import { orgsContract } from "../../server/test/orgs.contract";
import { onboardingContract } from "../../server/test/onboarding.contract";
import { consoleContract } from "../../server/test/console.contract";
import { offboardContract } from "../../server/test/offboard.contract";
import { securityContract } from "../../server/test/security.contract";
import { portfolioContract } from "../../server/test/portfolio.contract";
import { approvalsContract } from "../../server/test/approvals.contract";
import { recurringContract } from "../../server/test/recurring.contract";
import { opsContract } from "../../server/test/ops.contract";
import { masterImportContract } from "../../server/test/masterImport.contract";
import { sharesContract } from "../../server/test/shares.contract";
import { jobsContract } from "../../server/test/jobs.contract";
import { calendarsContract } from "../../server/test/calendars.contract";
import { timeContract } from "../../server/test/time.contract";
import { baselinesContract } from "../../server/test/baselines.contract";
import { budgetAccessContract } from "../../server/test/budgetAccess.contract";
import { permissionsContract } from "../../server/test/permissions.contract";
import { planRequestsContract } from "../../server/test/planRequests.contract";
import { redactionContract } from "../../server/test/redaction.contract";
import { wagesContract } from "../../server/test/wages.contract";
import { accessReviewContract } from "../../server/test/accessReview.contract";
import { signInContract } from "../../server/test/signin.contract";
import { WebSocket } from "ws";
import { createSelfHost } from "../src/host";
import { startServer } from "../src/server";

const clock = { today: () => TODAY, now: () => Date.parse(`${TODAY}T12:00:00Z`) };

const factory: HostFactory = {
  async start({ testAuth, fake, testAi }): Promise<TestHost> {
    const dataDir = mkdtempSync(join(tmpdir(), "selfhost-"));
    const make = () => createSelfHost({ dataDir, clock, config: testConfig(fake), http: testHttp(fake), testAuth, ...(testAi ? { testAi } : {}) });
    let server = make();
    let http: ReturnType<typeof startServer> | null = null;
    const listening = async () => {
      if (!http) {
        http = startServer({ app: server.app, rooms: server.rooms, port: 0, hostname: "127.0.0.1" });
        await new Promise<void>((r) => (http!.server.listening ? r() : http!.server.once("listening", () => r())));
      }
      return http.port();
    };
    return {
      async live(path, { user, origin }) {
        const port = await listening();
        const headers: Record<string, string> = {};
        if (user) headers["x-test-user"] = user;
        if (origin) headers.origin = origin;
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
        return new Promise((resolve, reject) => {
          ws.once("unexpected-response", (_req, res) => resolve({ status: res.statusCode ?? 0 }));
          ws.once("error", reject);
          ws.once("open", () =>
            resolve(
              new LiveClient({
                send: (t) => ws.send(t),
                close: () => ws.close(),
                onMessage: (fn) => ws.on("message", (d) => fn(d.toString())),
                onClose: (fn) => ws.on("close", (code) => fn(code)),
              }),
            ),
          );
        });
      },
      async sql(statement, params = []) { return server.db.all(statement, params as Parameters<typeof server.db.run>[1]); },
      fetch(path, init = {}, user, cookie) {
        const headers = new Headers(init.headers);
        if (user) headers.set("x-test-user", user);
        if (cookie) headers.set("cookie", cookie);
        return Promise.resolve(server.app.fetch(new Request(`https://plans.test${path}`, { ...init, headers, redirect: "manual" })));
      },
      async restart() {
        await http?.close();
        http = null;
        server.close();
        server = make();
      },
      async stop() {
        await http?.close();
        server.close();
        rmSync(dataDir, { recursive: true, force: true });
      },
    };
  },
};

apiContract("self-hosted (Node + SQLite)", factory);
signInContract("self-hosted (Node + SQLite)", factory);
liveContract("self-hosted (Node + SQLite)", factory);
sharingContract("self-hosted (Node + SQLite)", factory);
aiContract("self-hosted (Node + SQLite)", factory);
aiAdminContract("self-hosted (Node + SQLite)", factory);
collabContract("self-hosted (Node + SQLite)", factory);
notifyContract("self-hosted (Node + SQLite)", factory);
supportContract("self-hosted (Node + SQLite)", factory);
statusContract("self-hosted (Node + SQLite)", factory);
mastersContract("self-hosted (Node + SQLite)", factory);
orgsContract("self-hosted (Node + SQLite)", factory);
onboardingContract("self-hosted (Node + SQLite)", factory);
consoleContract("self-hosted (Node + SQLite)", factory);
offboardContract("self-hosted (Node + SQLite)", factory);
securityContract("self-hosted (Node + SQLite)", factory);
portfolioContract("self-hosted (Node + SQLite)", factory);
approvalsContract("self-hosted (Node + SQLite)", factory);
recurringContract("self-hosted (Node + SQLite)", factory);
opsContract("self-hosted (Node + SQLite)", factory);
masterImportContract("self-hosted (Node + SQLite)", factory);
sharesContract("self-hosted (Node + SQLite)", factory);
jobsContract("self-hosted (Node + SQLite)", factory);
calendarsContract("self-hosted (Node + SQLite)", factory);
timeContract("self-hosted (Node + SQLite)", factory);
baselinesContract("self-hosted (Node + SQLite)", factory);
budgetAccessContract("self-hosted (Node + SQLite)", factory);
permissionsContract("self-hosted (Node + SQLite)", factory);
planRequestsContract("self-hosted (Node + SQLite)", factory);
redactionContract("self-hosted (Node + SQLite)", factory);
wagesContract("self-hosted (Node + SQLite)", factory);
accessReviewContract("self-hosted (Node + SQLite)", factory);
