/** Plan requests: a Member asks for a company plan; the Owner previews it and approves one, turns another down; phone and desktop. */
import { expect, test, type Browser, type Page } from "@playwright/test";
import { KITCHEN, signIn } from "./helpers";

async function as(browser: Browser, page: Page, who: "Mei Chen") {
  const small = page.viewportSize()!.width < 600;
  const p = await (await browser.newContext({ viewport: page.viewportSize()!, isMobile: small, hasTouch: small })).newPage();
  await signIn(p, who);
  return p;
}

test("plan requests: ask instead of save, approve from Home, turn down from the console with a reason", async ({ page: dana, browser }, info) => {
  const shot = async (p: Page, name: string) => { if (process.env.SHOTS) await p.screenshot({ path: `e2e/.results/shots/${info.project.name}-requests-${name}.png`, fullPage: true }); };
  const tag = `${info.project.name}${Date.now() % 100000}`;
  await signIn(dana, "Dana Reyes");
  const org = (await (await dana.request.post("/api/orgs", { data: { name: `Oak ${tag}`, people: 5 } })).json()) as { id: string; workspaceId: string };
  const sent = (await (await dana.request.post(`/api/orgs/${org.id}/invites`, { data: { people: [{ email: "mei@northfield.example", name: "Mei Chen" }] } })).json()) as { invited: { link: string }[] };
  const mei = await as(browser, dana, "Mei Chen");
  expect((await mei.request.post(`/api/join/${sent.invited[0]!.link.split("/join/")[1]}/accept`, { data: {} })).status()).toBe(200);

  // Mei makes the plan as usual; in the company workspace the last step sends it for approval.
  const title = `Shed ${tag}`;
  await mei.goto("/new");
  await mei.getByRole("button", { name: /I already have a reply or a plan file/ }).click();
  await mei.getByLabel(/Paste your assistant's whole reply/).fill(KITCHEN.replace("title: Kitchen Remodel", `title: ${title}`));
  await mei.getByRole("button", { name: "Check my plan" }).click();
  await expect(mei.getByRole("heading", { name: title })).toBeVisible();
  await expect(mei.getByRole("button", { name: "Save plan" })).toBeVisible(); // her own workspace first
  await mei.getByLabel("Add it to").selectOption({ label: `Oak ${tag} (needs approval)` });
  await expect(mei.getByRole("heading", { name: "Request a plan" })).toBeVisible();
  await expect(mei.getByRole("button", { name: "Save plan" })).toHaveCount(0);
  await mei.getByLabel("Note for the approver (optional)").fill("For the garden tools");
  await shot(mei, "1-ask");
  await mei.getByRole("button", { name: "Send for approval" }).click();
  await expect(mei.getByRole("region", { name: "Sent for approval" })).toContainText(`${title} is waiting for an approver in Oak ${tag}`);
  await mei.getByRole("link", { name: "Back to Home" }).click();
  const yours = mei.getByRole("region", { name: "Your requests" });
  await expect(yours.getByRole("link", { name: new RegExp(title) })).toContainText("Waiting");
  await shot(mei, "2-home");

  // Dana sees it on Home, opens the preview and approves: the plan is made, Mei's.
  await dana.goto("/");
  const queue = dana.getByRole("region", { name: "Plan requests" });
  await queue.getByRole("link", { name: new RegExp(title) }).click();
  await expect(dana.getByRole("heading", { name: "Plan request" })).toBeVisible();
  await expect(dana.getByText("Note: For the garden tools")).toBeVisible();
  await expect(dana.getByLabel("Your plan").getByRole("heading", { name: title })).toBeVisible();
  await expect(dana.getByText("2 phases · 5 tasks · 1 already done · 2 milestones")).toBeVisible();
  await shot(dana, "3-preview");
  await dana.getByRole("button", { name: "Approve" }).click();
  await expect(dana.getByText(/^Approved by Dana Reyes/)).toBeVisible();
  await dana.getByRole("link", { name: "Open the plan" }).click();
  await expect(dana).toHaveURL(/\/p\/[\w-]+$/);
  const planId = dana.url().split("/p/")[1]!;
  const notes = (await (await mei.request.get("/api/notifications")).json()) as { items: { text: string; link: string }[] };
  expect(notes.items).toContainEqual(expect.objectContaining({ text: `Dana Reyes approved your plan request: ${title}`, link: `/p/${planId}` }));
  expect(((await (await mei.request.get(`/api/plans/${planId}`)).json()) as { role: string }).role).toBe("editor");

  // A second request, turned down from the admin console with a reason Mei sees.
  const other = `Fence ${tag}`;
  expect((await mei.request.post(`/api/workspaces/${org.workspaceId}/plan-requests`, { data: { text: KITCHEN.replace("title: Kitchen Remodel", `title: ${other}`), title: other } })).status()).toBe(201);
  await dana.goto(`/admin/org/${org.id}/requests`);
  await expect(dana.getByRole("heading", { name: "Plan requests" })).toBeVisible();
  await shot(dana, "4-console");
  await dana.getByRole("link", { name: new RegExp(other) }).click();
  await dana.getByRole("button", { name: "Turn down" }).click();
  await dana.getByLabel(/Reason/).fill("Next year");
  await dana.getByRole("button", { name: "Turn down" }).click();
  await expect(dana.getByText("Turned down by Dana Reyes", { exact: false })).toBeVisible();
  await mei.goto("/");
  await mei.getByRole("region", { name: "Your requests" }).getByRole("link", { name: new RegExp(other) }).click();
  await expect(mei.getByText(/Reason: Next year/)).toBeVisible();
  await expect(mei.getByRole("button", { name: "Approve" })).toHaveCount(0);
  await shot(mei, "5-denied");
});
