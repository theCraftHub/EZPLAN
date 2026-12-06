/**
 * Permissions and money on screen (phone and desktop): the permission editor and custom roles,
 * "Who can see the budget" on the Share page, plans showing no money to people without access and
 * totals without rates to budget viewers, and company wages (CSV column, bulk "Set hourly rate"
 * with preview and undo, department rates) used by a plan's budget.
 */
import { expect, test, type Browser, type Page } from "@playwright/test";
import { openSection, signIn } from "./helpers";

type Who = "Ivan Petrov" | "Mei Chen";
async function as(browser: Browser, page: Page, who: Who) {
  const small = page.viewportSize()!.width < 600;
  const p = await (await browser.newContext({ viewport: page.viewportSize()!, isMobile: small, hasTouch: small })).newPage();
  await signIn(p, who);
  return p;
}
const isPhone = (page: Page) => (page.viewportSize()?.width ?? 1000) < 1024;
const live = (page: Page) => expect(page.getByRole("status").filter({ hasText: /^Live/ })).toBeVisible();
const EMAIL: Record<Who, string> = { "Ivan Petrov": "ivan@northfield.example", "Mei Chen": "mei@northfield.example" };

/** A company with Dana as Owner and these people joined. */
async function company(dana: Page, browser: Browser, name: string, people: { who: Who; role?: string; department?: string }[]) {
  const org = (await (await dana.request.post("/api/orgs", { data: { name, people: 10 } })).json()) as { id: string; workspaceId: string };
  const sent = (await (await dana.request.post(`/api/orgs/${org.id}/invites`, { data: { people: people.map((p) => ({ email: EMAIL[p.who], name: p.who, ...(p.role ? { role: p.role } : {}), ...(p.department ? { department: p.department } : {}) })) } })).json()) as { invited: { link: string }[] };
  const pages: Page[] = [];
  for (const [i, p] of people.entries()) {
    const page = await as(browser, dana, p.who);
    expect((await page.request.post(`/api/join/${sent.invited[i]!.link.split("/join/")[1]}/accept`, { data: {} })).status()).toBe(200);
    pages.push(page);
  }
  return { org, pages };
}

/** Opens someone's panel from the console's People list. */
async function openPerson(page: Page, orgId: string, name: string) {
  await page.goto(`/admin/org/${orgId}/people`);
  await page.getByRole("button", { name, exact: true }).filter({ visible: true }).first().click();
  return page.getByRole("dialog", { name });
}

async function addPlan(page: Page, workspaceId: string, text: string) {
  const res = await page.request.post("/api/plans", { data: { text, workspaceId } });
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function personSheet(page: Page, id: string, name: string) {
  await page.goto(`/p/${id}/team`);
  await live(page);
  if (isPhone(page)) {
    await page.getByRole("radio", { name: "By person" }).click();
    await page.getByRole("radio", { name }).click();
    await page.getByRole("button", { name: `Edit ${name}'s availability` }).click();
  } else {
    await page.getByRole("region", { name: "Team schedule grid" }).getByRole("button", { name: new RegExp(`^${name}`) }).click();
  }
  return page.getByRole("dialog", { name: `${name}'s availability` });
}

/** The Overview with its sections loaded. */
async function overview(page: Page, id: string) {
  await page.goto(`/p/${id}`);
  await live(page);
  await expect(page.getByRole("region", { name: "Milestones", exact: true })).toBeVisible();
}

test("permissions: an Admin adds a plan permission but can't give Finance; the Owner makes Payroll clerk, gives it, and changes it with an affects preview", async ({ page: dana, browser }, info) => {
  const shot = async (p: Page, name: string, dark = false) => {
    if (!process.env.SHOTS) return;
    if (dark) await p.emulateMedia({ colorScheme: "dark" });
    await p.screenshot({ path: `e2e/.results/shots/${info.project.name}-money-${name}${dark ? "-dark" : ""}.png`, fullPage: true });
    if (dark) await p.emulateMedia({ colorScheme: "light" });
  };
  const tag = `${info.project.name}${Date.now() % 100000}`;
  await signIn(dana, "Dana Reyes");
  const { org, pages } = await company(dana, browser, `Elm ${tag}`, [{ who: "Ivan Petrov", role: "admin" }, { who: "Mei Chen" }]);
  const ivan = pages[0]!;

  // Ivan (Admin) gives Mei "Approve or deny plan requests"; Finance is shown but not his to give.
  // He can't change the Owner at all: the panel says why and offers nothing.
  const owner = await openPerson(ivan, org.id, "Dana Reyes");
  await expect(owner.getByRole("region", { name: "Permissions" })).toContainText("You can't change their permissions. Only an Owner can change an Owner.");
  await expect(owner.getByRole("switch")).toHaveCount(0);
  await shot(ivan, "0-person-locked");
  await owner.getByRole("button", { name: "Close" }).click();
  const panel = await openPerson(ivan, org.id, "Mei Chen");
  const perms = panel.getByRole("region", { name: "Permissions" });
  await expect(perms.getByRole("group", { name: "Plans" }).getByText("From role").first()).toBeVisible();
  await expect(perms.getByRole("switch", { name: "See and set wages and department rates" })).toHaveCount(0);
  await expect(perms.getByRole("group", { name: "Finance" })).toContainText("Only people who can give any permission can give this.");
  // Roles he can't give are in the picker but can't be chosen.
  await expect(perms.getByRole("option", { name: "Finance admin (you can't give this)" })).toHaveAttribute("disabled", "");
  await expect(perms.getByRole("option", { name: "Member", exact: true })).not.toHaveAttribute("disabled");
  await perms.getByRole("switch", { name: "Approve or deny plan requests" }).check();
  await perms.getByRole("button", { name: "Preview changes" }).click();
  await expect(perms.getByRole("status", { name: "Preview of the change" })).toContainText("Gives: “Approve or deny plan requests”");
  await perms.getByRole("group", { name: "Finance" }).scrollIntoViewIfNeeded();
  await shot(ivan, "1-person-permissions");
  await shot(ivan, "1-person-permissions", true);
  await perms.getByRole("button", { name: "Save permissions" }).click();
  await expect(perms.getByText("Permissions saved.")).toBeVisible();
  await expect(perms.getByRole("group", { name: "Plans" }).getByText("Added", { exact: true })).toBeVisible();
  const mei = async () => ((await (await dana.request.get(`/api/orgs/${org.id}/people`)).json()) as { people: { name: string; added: string[]; customRole: string | null }[] }).people.find((p) => p.name === "Mei Chen")!;
  expect((await mei()).added).toEqual(["plans.approve"]);

  // Dana (Owner) makes a custom role with only wages.
  await dana.goto(`/admin/org/${org.id}/roles`);
  await expect(dana.getByRole("region", { name: "Built-in roles" })).toContainText("Finance admin");
  await dana.getByRole("button", { name: "New role" }).click();
  const form = dana.getByRole("form", { name: "New role" });
  await form.getByLabel("Role name").fill("Payroll clerk");
  await form.getByRole("checkbox", { name: "See and set wages and department rates" }).check();
  await form.getByRole("button", { name: "Preview" }).click();
  await expect(form.getByRole("status")).toContainText("A new role: nobody has it yet.");
  await form.getByRole("button", { name: "Save role" }).click();
  await expect(dana.getByText("Made Payroll clerk.")).toBeVisible();

  // ...and gives it to Mei from her panel.
  const p2 = await openPerson(dana, org.id, "Mei Chen");
  const perms2 = p2.getByRole("region", { name: "Permissions" });
  await perms2.getByLabel("Role", { exact: true }).selectOption({ label: "Payroll clerk" });
  await perms2.getByRole("button", { name: "Preview changes" }).click();
  await expect(perms2.getByRole("status", { name: "Preview of the change" })).toContainText("Gives: “See and set wages and department rates”");
  await perms2.getByRole("button", { name: "Save permissions" }).click();
  await expect(perms2.getByText("Permissions saved.")).toBeVisible();
  expect((await mei()).customRole).toBe("Payroll clerk");

  // Changing the role shows who it affects first.
  await dana.goto(`/admin/org/${org.id}/roles`);
  await expect(dana.getByRole("list", { name: "Custom roles list" })).toContainText("1 person");
  await dana.getByRole("button", { name: "Edit Payroll clerk" }).click();
  const edit = dana.getByRole("form", { name: "Edit Payroll clerk" });
  await edit.getByRole("checkbox", { name: "See every company budget" }).check();
  await edit.getByRole("button", { name: "Preview" }).click();
  await expect(edit.getByRole("status")).toContainText("This changes 1 person with this role.");
  await expect(edit.getByRole("status")).toContainText("Gives: “See every company budget”");
  await shot(dana, "2-roles");
  await edit.getByRole("button", { name: "Save role" }).click();
  await expect(dana.getByText("Saved Payroll clerk for 1 person.")).toBeVisible();
});

test("budget access: people without it see no money anywhere; the plan's manager grants the Finance department, whose people then see the budget", async ({ page: dana, browser }, info) => {
  const shot = async (p: Page, name: string, dark = false) => {
    if (!process.env.SHOTS) return;
    if (dark) await p.emulateMedia({ colorScheme: "dark" });
    await p.screenshot({ path: `e2e/.results/shots/${info.project.name}-money-${name}${dark ? "-dark" : ""}.png`, fullPage: true });
    if (dark) await p.emulateMedia({ colorScheme: "light" });
  };
  const tag = `${info.project.name}${Date.now() % 100000}`;
  await signIn(dana, "Dana Reyes");
  // Ivan reads every plan (Auditor, a viewer) and is in Finance; Mei edits (Member) in Field.
  const { org, pages } = await company(dana, browser, `Ash ${tag}`, [{ who: "Ivan Petrov", role: "auditor", department: "Finance" }, { who: "Mei Chen", department: "Field" }]);
  const [ivan, mei] = pages as [Page, Page];
  const id = await addPlan(dana, org.workspaceId, `---\nrakuplan: 1\ntitle: Tiling ${tag}\nstart: 2027-01-04\ncurrency: USD\n---\n## P1: Work\n- [ ] T1: Buy tiles (1d) @Mei cost: 987654\n- [ ] T2: Lay tiles (1d) @Sam depends: T1`);

  for (const p of [mei, ivan]) {
    // Overview: no Budget section, no "Add costs".
    await overview(p, id);
    await expect(p.getByRole("region", { name: "Budget", exact: true })).toHaveCount(0);
    await expect(p.getByRole("button", { name: "Add costs" })).toHaveCount(0);
    await expect(p.getByText(/\$/)).toHaveCount(0);
    // The server sends no money either.
    const raw = await (await p.request.get(`/api/plans/${id}`)).text();
    expect(raw).not.toContain("987654");
    expect(raw).not.toMatch(/"rate"/);
  }
  await shot(mei, "3-overview-no-access");
  // Mei (editor): the task sheet logs hours only; no cost fields.
  await mei.goto(`/p/${id}/checklist`);
  await live(mei);
  await mei.getByRole("button", { name: /^Buy tiles(?!:)/ }).first().click();
  const sheet = mei.getByRole("dialog");
  await expect(sheet.getByRole("region", { name: "Time", exact: true })).toBeVisible();
  await expect(sheet.getByRole("region", { name: "Time and cost" })).toHaveCount(0);
  await expect(sheet.getByLabel(/Planned cost|Actual cost/)).toHaveCount(0);
  await sheet.getByLabel("Hours").fill("2");
  await sheet.getByRole("button", { name: "Log time" }).click();
  await expect(sheet.getByRole("status").filter({ hasText: "h logged" })).toHaveText("2 h logged of 8 h estimated.");
  await mei.keyboard.press("Escape");
  // No hourly rate in the person sheet.
  const person = await personSheet(mei, id, "Sam");
  await expect(person.getByText(/Hourly rate/)).toHaveCount(0);
  await person.getByRole("button", { name: "Cancel" }).click();
  // No Cost column in the Grid (desktop only).
  if (!isPhone(mei)) {
    await mei.goto(`/p/${id}/grid`);
    await live(mei);
    await expect(mei.getByRole("columnheader", { name: "Vs baseline" })).toBeVisible();
    await expect(mei.getByRole("columnheader", { name: /Cost/ })).toHaveCount(0);
  }
  // The status report has no Budget section.
  await mei.goto(`/p/${id}/report`);
  await mei.getByRole("button", { name: "Write the report" }).click();
  await expect(mei.getByLabel("Headline")).toBeVisible();
  await expect(mei.getByLabel("Budget", { exact: true })).toHaveCount(0);

  // Dana, the plan's maker, adds the Finance department.
  await dana.goto(`/p/${id}/share`);
  const who = dana.getByRole("region", { name: "Who can see the budget" });
  await expect(who.getByRole("list", { name: "Always see the budget" })).toContainText("Plan managers");
  await expect(who.getByRole("list", { name: "Always see the budget" })).toContainText("Dana Reyes");
  await who.getByLabel("Add a department").selectOption("Finance");
  await who.getByRole("button", { name: "Add department" }).click();
  await shot(dana, "4-share-budget");
  await shot(dana, "4-share-budget", true);
  await who.getByRole("button", { name: "Save who can see the budget" }).click();
  await expect(who.getByRole("status")).toHaveText("Saved.");
  await expect(who.getByRole("region", { name: "Departments added" })).toContainText("Finance department");

  // Ivan (Finance) now sees the budget: totals, no rates (he has no wage access).
  await overview(ivan, id);
  await openSection(ivan, "Budget");
  await expect(ivan.getByRole("region", { name: "Budget", exact: true }).locator("dd").first()).toHaveText("$987,654");
  expect(await (await ivan.request.get(`/api/plans/${id}`)).text()).not.toMatch(/"rate"/);
  // Mei (Field) still doesn't; she can't open the list either.
  await overview(mei, id);
  await expect(mei.getByRole("region", { name: "Budget", exact: true })).toHaveCount(0);
  await mei.goto(`/p/${id}/share`);
  await expect(mei.getByRole("region", { name: "People with access" })).toBeVisible();
  await expect(mei.getByRole("region", { name: "Who can see the budget" })).toHaveCount(0);
});

test("wages: the Owner takes wage access, invites from a CSV with wages, sets hourly rates in bulk with undo and a department rate; the plan's budget uses them", async ({ page: dana, browser }, info) => {
  const shot = async (p: Page, name: string, dark = false) => {
    if (!process.env.SHOTS) return;
    if (dark) await p.emulateMedia({ colorScheme: "dark" });
    await p.screenshot({ path: `e2e/.results/shots/${info.project.name}-money-${name}${dark ? "-dark" : ""}.png`, fullPage: true });
    if (dark) await p.emulateMedia({ colorScheme: "light" });
  };
  const tag = `${info.project.name}${Date.now() % 100000}`;
  await signIn(dana, "Dana Reyes");
  const org = (await (await dana.request.post("/api/orgs", { data: { name: `Oak ${tag}`, people: 10 } })).json()) as { id: string; workspaceId: string };

  // Wages are private even from the Owner, until she gives herself wage access (audited).
  await dana.goto(`/admin/org/${org.id}/people`);
  await expect(dana.getByRole("columnheader", { name: "Wage" })).toHaveCount(0);
  const panel = await openPerson(dana, org.id, "Dana Reyes");
  const perms = panel.getByRole("region", { name: "Permissions" });
  await perms.getByRole("switch", { name: "See and set wages and department rates" }).check();
  await perms.getByRole("button", { name: "Preview changes" }).click();
  await perms.getByRole("button", { name: "Save permissions" }).click();
  await expect(perms.getByText("Permissions saved.")).toBeVisible();
  await panel.getByRole("button", { name: "Close" }).click();

  // A list with a Wage column: wages show per row; a wage that can't be read is a problem to fix.
  await dana.goto(`/admin/org/${org.id}/add`);
  await dana.getByLabel(/Paste names and emails/).fill(`Name,Email,Department,Wage\nIvan Petrov,${EMAIL["Ivan Petrov"]},Field,30\nMei Chen,${EMAIL["Mei Chen"]},Office,12.345\nLee Park,lee@northfield.example,Field,$28`);
  await dana.getByRole("button", { name: "Check the list" }).click();
  const rows = dana.getByRole("list", { name: "People to invite" });
  await expect(rows.getByRole("listitem", { name: "Ivan Petrov" })).toContainText("✓ Ready · Field · Wage 30.00 an hour");
  await expect(rows.getByRole("listitem", { name: "Lee Park" })).toContainText("Wage 28.00 an hour");
  await expect(rows.getByRole("listitem", { name: "Mei Chen" })).toContainText("Write this as 12.35 or 12345.");
  await shot(dana, "5-csv-wages");
  await rows.getByRole("listitem", { name: "Mei Chen" }).getByLabel("Hourly rate").fill("");
  await dana.getByRole("button", { name: "Check again" }).click();
  await expect(rows.getByRole("listitem", { name: "Mei Chen" })).toContainText("✓ Ready · Office");
  await dana.getByRole("button", { name: "Invite 3 people" }).click();
  const links = dana.getByRole("list", { name: "Invite links" });
  const joined: Page[] = [];
  for (const who of ["Ivan Petrov", "Mei Chen"] as const) {
    const label = (await links.getByRole("listitem").filter({ hasText: EMAIL[who] }).getByRole("button").getAttribute("aria-label"))!;
    const p = await as(browser, dana, who);
    expect((await p.request.post(`/api/join/${label.split("/join/")[1]}/accept`, { data: {} })).status()).toBe(200);
    joined.push(p);
  }
  const mei = joined[1]!;

  // People: the Wage column; bulk "Set hourly rate" for everyone in Field, previewed, applied, undone.
  await dana.goto(`/admin/org/${org.id}/people`);
  const wage = (name: string) => (isPhone(dana) ? dana.getByRole("list", { name: "People" }).getByRole("listitem").filter({ hasText: name }) : dana.getByRole("row").filter({ hasText: name }));
  await expect(wage("Ivan Petrov")).toContainText("30.00");
  await dana.getByRole("group", { name: "Filter" }).getByRole("button", { name: "Field" }).click();
  await dana.getByLabel("Select everyone shown").check();
  await dana.getByLabel("Change", { exact: true }).selectOption({ label: "Set hourly rate" });
  await dana.getByLabel("Hourly rate", { exact: true }).fill("45");
  await dana.getByRole("button", { name: "Preview", exact: true }).click();
  const preview = dana.getByRole("region", { name: "Preview" });
  await expect(preview.getByRole("status")).toContainText("2 people will change.");
  await expect(preview.getByRole("list", { name: "Will change" })).toContainText("Ivan Petrov: 30.00 → 45.00");
  await expect(preview.getByRole("list", { name: "Will change" })).toContainText("Lee Park: 28.00 → 45.00");
  await shot(dana, "6-bulk-rate");
  await shot(dana, "6-bulk-rate", true);
  await preview.getByRole("button", { name: "Set hourly rate 2 people" }).click();
  await expect(dana.getByText("Changed 2 people.")).toBeVisible();
  await expect(wage("Ivan Petrov")).toContainText("45.00");
  await dana.getByRole("button", { name: "Undo" }).click();
  await expect(wage("Ivan Petrov")).toContainText("30.00");

  // Department rates: Office (Mei, no rate of her own) gets 20 an hour.
  const depts = dana.getByRole("region", { name: "Department rates" });
  await expect(depts).toContainText("Office");
  await depts.getByLabel("Hourly rate for Office").fill("20");
  await depts.getByRole("button", { name: "Save 1 department rate" }).click();
  await expect(depts.getByRole("status")).toContainText("Saved 1 department rate.");
  await shot(dana, "7-department-rates");

  // A company plan: Ivan 30/h and Mei 20/h (her department) for a day each.
  const id = await addPlan(dana, org.workspaceId, `---\nrakuplan: 1\ntitle: Fence ${tag}\nstart: 2027-01-04\ncurrency: USD\n---\n## P1: Work\n- [ ] T1: Posts (1d) @Ivan\n- [ ] T2: Rails (1d) @Mei depends: T1`);
  await overview(dana, id);
  await openSection(dana, "Budget");
  await expect(dana.getByRole("region", { name: "Budget", exact: true }).locator("dd").first()).toHaveText("$400");
  await shot(dana, "8-overview-wages");
  // The plan can keep the company's rate as its own.
  const sheet = await personSheet(dana, id, "Ivan");
  await expect(sheet.getByText("From the company: 30.00 an hour.")).toBeVisible();
  await sheet.getByRole("checkbox", { name: "Use this rate on this plan" }).check();
  await expect(sheet.getByRole("textbox", { name: /^Rate on this plan/ })).toHaveValue("30");
  await sheet.getByRole("button", { name: "Save" }).click();
  await expect(sheet).toBeHidden();
  expect(((await (await dana.request.get(`/api/plans/${id}`)).json()) as { planRates: string[] }).planRates).toEqual(["Ivan"]);

  // Mei, given the budget by name, sees the totals but no rates.
  await dana.goto(`/p/${id}/share`);
  const who = dana.getByRole("region", { name: "Who can see the budget" });
  const search = who.getByRole("combobox", { name: "Add someone on the plan" });
  await search.fill("mei");
  await expect(who.getByRole("listbox", { name: "People on the plan" }).getByRole("option")).toHaveCount(1);
  await shot(dana, "4b-share-search");
  await search.press("Enter");
  await expect(who.getByRole("region", { name: "People added" })).toContainText("Mei Chen");
  await who.getByRole("button", { name: "Save who can see the budget" }).click();
  await expect(who.getByRole("status")).toHaveText("Saved.");
  await overview(mei, id);
  await openSection(mei, "Budget");
  await expect(mei.getByRole("region", { name: "Budget", exact: true }).locator("dd").first()).toHaveText("$400");
  await shot(mei, "9-overview-budget-level");
  expect(await (await mei.request.get(`/api/plans/${id}`)).text()).not.toMatch(/"rate"/);
  const hers = await personSheet(mei, id, "Ivan");
  await expect(hers.getByText(/Hourly rate|Use this rate/)).toHaveCount(0);
});

test("a Department admin: someone outside their department is locked with the reason; inside it, only department-scoped switches and roles they can give", async ({ page: dana, browser }, info) => {
  const shot = async (p: Page, name: string) => { if (process.env.SHOTS) await p.screenshot({ path: `e2e/.results/shots/${info.project.name}-money-${name}.png`, fullPage: true }); };
  const tag = `${info.project.name}${Date.now() % 100000}`;
  await signIn(dana, "Dana Reyes");
  const org = (await (await dana.request.post("/api/orgs", { data: { name: `Yew ${tag}`, people: 10 } })).json()) as { id: string; workspaceId: string };
  const yard = ((await (await dana.request.post(`/api/orgs/${org.id}/workspaces`, { data: { name: "Yard" } })).json()) as { id: string }).id;
  const sent = (await (await dana.request.post(`/api/orgs/${org.id}/invites`, { data: { people: [
    { email: EMAIL["Ivan Petrov"], name: "Ivan Petrov", role: "dept_admin", workspaceId: org.workspaceId },
    { email: EMAIL["Mei Chen"], name: "Mei Chen", workspaceId: yard },
  ] } })).json()) as { invited: { link: string }[] };
  const pages: Page[] = [];
  for (const [i, who] of (["Ivan Petrov", "Mei Chen"] as const).entries()) {
    const p = await as(browser, dana, who);
    expect((await p.request.post(`/api/join/${sent.invited[i]!.link.split("/join/")[1]}/accept`, { data: {} })).status()).toBe(200);
    pages.push(p);
  }
  const ivan = pages[0]!;
  // Mei works in Yard, outside Ivan's department: read-only, with the server's reason.
  let panel = await openPerson(ivan, org.id, "Mei Chen");
  await expect(panel.getByRole("region", { name: "Permissions" })).toContainText("Outside your department's workspaces.");
  await expect(panel.getByRole("switch")).toHaveCount(0);
  await expect(panel.getByLabel("Role", { exact: true })).toBeDisabled();
  await shot(ivan, "10-dept-locked");
  // Moved into his department: department-scoped switches only, and only roles he can give.
  const meiId = ((await (await dana.request.get(`/api/orgs/${org.id}/people`)).json()) as { people: { id: string; name: string }[] }).people.find((p) => p.name === "Mei Chen")!.id;
  expect((await dana.request.post(`/api/orgs/${org.id}/people/bulk`, { data: { action: "workspace", ids: [meiId], value: org.workspaceId } })).status()).toBe(200);
  panel = await openPerson(ivan, org.id, "Mei Chen");
  const perms = panel.getByRole("region", { name: "Permissions" });
  await expect(perms.getByRole("switch", { name: "Create master plans" })).toBeVisible();
  await expect(perms.getByRole("switch", { name: "Read the audit log" })).toHaveCount(0);
  await expect(perms.getByRole("switch", { name: "See every company budget" })).toHaveCount(0);
  await expect(perms.getByRole("option", { name: "Admin (you can't give this)", exact: true })).toHaveAttribute("disabled", "");
  await expect(perms.getByRole("option", { name: "Guest", exact: true })).not.toHaveAttribute("disabled");
});
