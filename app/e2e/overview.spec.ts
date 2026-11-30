/** The Overview (Nov 30): key numbers, what needs you now, what's coming up, then sections you open. Same on phone and desktop. */
import { expect, test, type Page } from "@playwright/test";
import { addPlan, KITCHEN, openSection, signIn } from "./helpers";

const live = (page: Page) => expect(page.getByRole("status").filter({ hasText: /^Live/ })).toBeVisible();
const PREF = "/api/me/prefs/overview.sections";
const LABELS = ["Milestones", "Workload", "Budget", "Baseline", "Latest status update", "Plan Check", "Try a change", "Recent activity"];
const header = (page: Page, label: string) => page.getByRole("region", { name: label, exact: true }).getByRole("button", { name: label, exact: true });
const sectionOrder = (page: Page) => page.locator('main section[id^="section-"]').evaluateAll((els) => els.map((e) => e.id.replace("section-", "")));

// A kitchen with problems: one task past its due date, a done task waiting for Kim's approval, and extra work so Coming up overflows.
const PROBLEMS = KITCHEN
  .replace("title: Kitchen Remodel", "title: Problem Kitchen")
  .replace("done: 2027-01-04 by Jordan", "done: 2027-01-04 by Jordan approver: Kim")
  + `## P3: Extras
- [ ] T6: Pick tiles (1d) @Priya due: 2026-12-20
- [ ] T7: Pick paint (1d) @Priya
- [ ] T8: Pick handles (1d) @Priya
- [ ] T9: Pick lights (1d) @Priya
- [ ] T10: Pick sink (1d) @Priya
- [ ] T11: Pick tap (1d) @Priya
`;

test.afterEach(async ({ page }) => {
  await page.request.put(PREF, { data: { value: null } }).catch(() => {});
});

test("same structure on every screen; problems first, each links to where you act; coming up is bounded", async ({ page }, info) => {
  await signIn(page, "Kim Park");
  await page.request.put(PREF, { data: { value: null } });
  const id = await addPlan(page, PROBLEMS.replace("Problem Kitchen", `Problem Kitchen ${info.project.name}`));
  await page.goto(`/p/${id}`);
  await live(page);

  const names = await page.locator("main section").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label") ?? document.getElementById(e.getAttribute("aria-labelledby") ?? "")?.textContent ?? ""));
  expect(names.filter((n) => ["Key numbers", "Needs attention", "Coming up"].includes(n))).toEqual(["Key numbers", "Needs attention", "Coming up"]);
  await expect(page.getByRole("region", { name: /widget$/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Customize" })).toBeVisible(); // on phones too
  await expect(page.getByRole("region", { name: "Key numbers" }).getByText("No baseline", { exact: true })).toBeVisible();
  await expect(header(page, "Workload")).toHaveAccessibleDescription(/Jordan/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no sideways scrolling").toBe(true);

  const attention = page.getByRole("region", { name: "Needs attention" });
  await expect(attention.getByRole("link", { name: "Pick tiles is overdue (Priya)" })).toBeVisible();
  await expect(attention.getByRole("link", { name: "Measure the kitchen waits for your approval" })).toBeVisible();

  const coming = page.getByRole("region", { name: "Coming up" });
  await expect(coming.getByRole("listitem")).toHaveCount(8);
  await expect(coming.getByText(/^and \d+ more$/)).toBeVisible();
  await expect(coming.getByRole("listitem").filter({ hasText: "Order placed" }).getByText("Milestone", { exact: true })).toBeVisible();
  await expect(coming.getByText("critical", { exact: true }).first()).toBeVisible();
  await expect(coming.getByRole("listitem").filter({ hasText: "Pick tiles" }).getByText("overdue", { exact: true })).toBeVisible();
  await expect(coming.getByRole("button", { name: /^Get three contractor quotes: Doing\. Mark as Done/ })).toBeVisible();
  if (process.env.SHOTS) {
    await page.screenshot({ path: `e2e/.results/shots/${info.project.name}-overview-problems.png`, fullPage: true });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(400); // let color transitions finish
    await page.screenshot({ path: `e2e/.results/shots/${info.project.name}-overview-problems-dark.png`, fullPage: true });
    await page.emulateMedia({ colorScheme: "light" });
  }

  await attention.getByRole("link", { name: "Measure the kitchen waits for your approval" }).click();
  await expect(page).toHaveURL(new RegExp(`/p/${id}/checklist\\?task=T1$`));
  await expect(page.getByRole("dialog").getByRole("heading", { name: "Measure the kitchen" })).toBeVisible();

  await page.goto(`/p/${id}`);
  await live(page);
  await page.getByRole("region", { name: "Coming up" }).getByRole("link", { name: "Full checklist" }).click();
  await expect(page).toHaveURL(new RegExp(`/p/${id}/checklist$`));
});

test("setup buttons for editors go to their section and go away once done; viewers see no setup or status buttons", async ({ page, browser }, info) => {
  await signIn(page);
  await page.request.put(PREF, { data: { value: null } });
  const id = await addPlan(page, KITCHEN.replace("title: Kitchen Remodel", `title: Setup Kitchen ${info.project.name}`));
  await page.goto(`/p/${id}`);
  await live(page);

  // Empty features say so instead of pretending to have content.
  await expect(header(page, "Budget")).toHaveAccessibleDescription("Not set up");
  await expect(header(page, "Baseline")).toHaveAccessibleDescription("Not set up");
  await expect(header(page, "Latest status update")).toHaveAccessibleDescription("None yet");

  const setup = page.getByRole("group", { name: "Get more from this plan" });
  await expect(setup.getByRole("button", { name: "Add costs" })).toBeVisible();
  await expect(setup.getByRole("link", { name: "Post an update" })).toBeVisible();
  await setup.getByRole("button", { name: "Set baseline" }).click();
  await expect(header(page, "Baseline")).toHaveAttribute("aria-expanded", "true");
  await expect(header(page, "Baseline")).toBeFocused();
  const baseline = page.getByRole("region", { name: "Baseline", exact: true });
  await expect(baseline).toBeInViewport();
  await baseline.getByRole("button", { name: "Set baseline" }).click();
  await baseline.getByRole("button", { name: "Save baseline" }).click();
  await expect(baseline.getByText("On the baseline")).toBeVisible();
  await expect(setup.getByRole("button", { name: "Set baseline" })).toHaveCount(0);
  await header(page, "Baseline").click(); // closed, it sums itself up
  await expect(header(page, "Baseline")).toHaveAccessibleDescription("On the baseline");

  await setup.getByRole("button", { name: "Add costs" }).click();
  await expect(header(page, "Budget")).toHaveAttribute("aria-expanded", "true");
  await expect(header(page, "Budget")).toBeFocused();
  await expect(page.getByRole("region", { name: "Budget", exact: true })).toBeInViewport();

  // A viewer: the same lists, nothing to press.
  const link = ((await (await page.request.post(`/api/plans/${id}/invites`, { data: { email: "kim@example.com", role: "viewer" } })).json()) as { link: string }).link;
  const ctx = await browser.newContext({ ...info.project.use });
  const kim = await ctx.newPage();
  await signIn(kim, "Kim Park");
  expect((await kim.request.post(`/api/invites/${link.split("/invite/")[1]}/accept`, { data: {} })).ok()).toBe(true);
  await kim.goto(`/p/${id}`);
  await live(kim);
  await expect(kim.getByRole("region", { name: "Needs attention" })).toBeVisible();
  await expect(kim.getByRole("region", { name: "Coming up" }).getByText("Get three contractor quotes")).toBeVisible();
  await expect(kim.getByRole("group", { name: "Get more from this plan" })).toHaveCount(0);
  await expect(kim.getByRole("button", { name: /Mark as/ })).toHaveCount(0);
  await ctx.close();
});

test("sections: closed by default, open and hidden and order remembered, a broken preference still shows everything", async ({ page }, info) => {
  await signIn(page);
  await page.request.put(PREF, { data: { value: { order: ["budget", "nope"], hidden: ["gone"], open: 7 } } });
  const id = await addPlan(page, KITCHEN.replace("title: Kitchen Remodel", `title: Sections Kitchen ${info.project.name}`));
  await page.goto(`/p/${id}`);
  await live(page);
  await expect.poll(() => sectionOrder(page)).toEqual(["budget", "milestones", "workload", "baseline", "update", "check", "whatif", "activity"]);

  await page.request.put(PREF, { data: { value: null } });
  await page.reload();
  await live(page);
  await expect.poll(() => sectionOrder(page)).toEqual(["milestones", "workload", "budget", "baseline", "update", "check", "whatif", "activity"]);
  for (const label of LABELS) await expect(header(page, label)).toHaveAttribute("aria-expanded", "false");
  await expect(header(page, "Milestones")).toHaveAccessibleDescription(/^Next: Order placed, Jan \d+$/);
  await expect(header(page, "Plan Check")).toHaveAccessibleDescription(/^\d+ \/ 100$/);
  await openSection(page, "Plan Check");
  await expect(header(page, "Plan Check")).toHaveAccessibleDescription(/^\d+ \/ 100$/); // the score stays in the header while open
  await header(page, "Plan Check").click();

  await openSection(page, "Budget");
  await expect(page.getByRole("region", { name: "Budget", exact: true }).getByText(/No costs yet/)).toBeVisible();
  await page.reload();
  await live(page);
  await expect(header(page, "Budget")).toHaveAttribute("aria-expanded", "true");

  await page.getByRole("button", { name: "Customize" }).click();
  await page.getByRole("button", { name: "Hide Recent activity" }).click();
  await page.getByRole("button", { name: "Move Workload up" }).click();
  await expect(page.getByRole("button", { name: "Move Workload up" })).toBeDisabled(); // first now
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByRole("region", { name: "Recent activity" })).toHaveCount(0);
  if (process.env.SHOTS) await page.screenshot({ path: `e2e/.results/shots/${info.project.name}-overview-kitchen.png`, fullPage: true });
  await page.reload();
  await live(page);
  await expect.poll(() => sectionOrder(page)).toEqual(["workload", "milestones", "budget", "baseline", "update", "check", "whatif"]);
  await expect(page.getByRole("region", { name: "Recent activity" })).toHaveCount(0);
});

test("a finished plan: all clear, nothing coming up, no errors", async ({ page }, info) => {
  await signIn(page);
  await page.request.put(PREF, { data: { value: null } });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const id = await addPlan(page, `---\nrakuplan: 1\ntitle: Finished ${info.project.name}\nstart: 2026-12-01\n---\n## P1: Work\n- [x] T1: Design (2d) @Kim done: 2026-12-02 by Kim\n- [x] T2: Build (3d) @Kim depends: T1 done: 2026-12-07 by Kim\n- [x] M1: Handed over (milestone) depends: T2 done: 2026-12-07 by Kim\n`);
  await page.goto(`/p/${id}`);
  await live(page);
  await expect(page.getByRole("region", { name: "Needs attention" }).getByText("All clear. Nothing needs you right now.")).toBeVisible();
  await expect(page.getByRole("region", { name: "Coming up" }).getByText("Nothing coming up in the next two weeks.")).toBeVisible();
  await expect(header(page, "Milestones")).toHaveAccessibleDescription("None");
  for (const label of LABELS) await expect(header(page, label)).toBeVisible();
  expect(errors).toEqual([]);
});

test("if the saved sections can't load, changes stay on the page and nothing overwrites them", async ({ page }, info) => {
  await signIn(page);
  await page.request.put(PREF, { data: { value: { order: ["activity"], hidden: ["workload"], open: [] } } });
  const writes: string[] = [];
  await page.route("**/api/me/prefs/overview.sections", (route) => {
    if (route.request().method() === "GET") return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Down" }) });
    writes.push(route.request().method());
    return route.continue();
  });
  const id = await addPlan(page, KITCHEN.replace("title: Kitchen Remodel", `title: Pref Down Kitchen ${info.project.name}`));
  await page.goto(`/p/${id}`);
  await live(page);
  await openSection(page, "Milestones");
  await page.getByRole("group", { name: "Get more from this plan" }).getByRole("button", { name: "Add costs" }).click();
  await expect(header(page, "Budget")).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByText("Couldn't load your saved sections. Changes here won't be kept.")).toBeVisible();
  await page.waitForTimeout(300);
  expect(writes).toEqual([]);
  await page.unroute("**/api/me/prefs/overview.sections");
  const saved = (await (await page.request.get(PREF)).json()) as { value: unknown };
  expect(saved.value).toEqual({ order: ["activity"], hidden: ["workload"], open: [] });
});

test("Set baseline pressed before the saved sections arrive still opens, scrolls to and focuses Baseline, and keeps the saved order", async ({ page }, info) => {
  await signIn(page);
  await page.request.put(PREF, { data: { value: { order: ["activity"], hidden: [], open: [] } } });
  await page.route("**/api/me/prefs/overview.sections", async (route) => {
    if (route.request().method() === "GET") await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  const id = await addPlan(page, KITCHEN.replace("title: Kitchen Remodel", `title: Early Kitchen ${info.project.name}`));
  await page.goto(`/p/${id}`);
  await page.getByRole("group", { name: "Get more from this plan" }).getByRole("button", { name: "Set baseline" }).click();
  await expect(header(page, "Baseline")).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("region", { name: "Baseline", exact: true })).toBeInViewport();
  await expect(header(page, "Baseline")).toBeFocused();
  expect((await sectionOrder(page))[0]).toBe("activity");
  await expect.poll(async () => ((await (await page.request.get(PREF)).json()) as { value: { order: string[]; open: string[] } }).value).toMatchObject({ order: expect.arrayContaining(["activity"]), open: ["baseline"] });
  expect((((await (await page.request.get(PREF)).json()) as { value: { order: string[] } }).value.order)[0]).toBe("activity");
  await page.unroute("**/api/me/prefs/overview.sections");
});

test("quick clicks are saved in order, and Reset order restores the default", async ({ page }, info) => {
  await signIn(page);
  await page.request.put(PREF, { data: { value: null } });
  const id = await addPlan(page, KITCHEN.replace("title: Kitchen Remodel", `title: Quick Kitchen ${info.project.name}`));
  await page.goto(`/p/${id}`);
  await live(page);
  const labels = ["Milestones", "Workload", "Budget"];
  for (const l of labels) await header(page, l).click(); // three clicks, no waiting
  for (const l of labels) await expect(header(page, l)).toHaveAttribute("aria-expanded", "true");
  await page.waitForTimeout(500);
  if (process.env.SHOTS) await page.screenshot({ path: `e2e/.results/shots/${info.project.name}-overview-open.png`, fullPage: true });
  await page.reload();
  await live(page);
  for (const l of labels) await expect(header(page, l)).toHaveAttribute("aria-expanded", "true");
  for (const l of ["Baseline", "Plan Check"]) await expect(header(page, l)).toHaveAttribute("aria-expanded", "false");

  await page.getByRole("button", { name: "Customize" }).click();
  await page.getByRole("button", { name: "Hide Recent activity" }).click();
  await page.getByRole("button", { name: "Move Workload up" }).click();
  await expect(page.getByRole("region", { name: "Recent activity" })).toHaveCount(0);
  await page.getByRole("button", { name: "Reset order and show all" }).click();
  await expect(page.getByRole("region", { name: "Recent activity" })).toBeVisible();
  await expect.poll(() => sectionOrder(page)).toEqual(["milestones", "workload", "budget", "baseline", "update", "check", "whatif", "activity"]);
});
