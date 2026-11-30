/** Business setup, step 5: the chosen way opens directly, and saving the plan returns to Go live. */
import { expect, test } from "@playwright/test";
import { KITCHEN, signIn } from "./helpers";

test("first plan from setup: no second choice, back to setup, save returns to Go live", async ({ page }, info) => {
  const tag = `${info.project.name}${Date.now() % 100000}`;
  await signIn(page, "Mei Chen");
  const made = await page.request.post("/api/orgs", { data: { name: `Setup Test ${tag}`, industry: "Construction", people: 5 } });
  expect(made.status(), await made.text()).toBeLessThan(300);
  const org = ((await made.json()) as { id: string }).id;
  await page.request.put(`/api/orgs/${org}/onboarding`, { data: { step: "first" } });

  // Use my AI assistant: opens on the copy-our-prompt step, inside setup.
  await page.goto(`/business/${org}/first`);
  await expect(page.getByRole("heading", { name: "Make your first plan (2 minutes)" })).toBeVisible();
  await page.getByRole("radio", { name: /Use my AI assistant/ }).check();
  await page.getByRole("button", { name: "Open" }).click();
  await expect(page.getByText("Business setup · Step 5 of 6: First plan")).toBeVisible();
  await expect(page.getByRole("button", { name: "I have the reply" })).toBeVisible();
  await expect(page.getByText("I'm starting fresh")).toHaveCount(0);
  await page.getByRole("link", { name: "Back to setup" }).click();
  await expect(page.getByRole("heading", { name: "Make your first plan (2 minutes)" })).toBeVisible();

  // Paste or open a plan: opens on the paste step; saving goes back to Go live with that plan.
  await page.getByRole("radio", { name: /Paste or open a plan/ }).check();
  await page.getByRole("button", { name: "Open" }).click();
  await expect(page.getByText("I'm starting fresh")).toHaveCount(0);
  await page.getByLabel(/Paste your assistant's whole reply/).fill(KITCHEN);
  await page.getByRole("button", { name: "Check my plan" }).click();
  await page.getByRole("button", { name: "Save plan" }).click();
  await expect(page).toHaveURL(new RegExp(`/business/${org}/live$`));
  await expect(page.getByText(/First plan: Kitchen Remodel/)).toBeVisible();
});

test("a company made in this visit shows up in Settings without reloading", async ({ page }, info) => {
  const company = `Same Visit ${info.project.name}${Date.now() % 100000}`;
  await signIn(page, "Sam Okoye");
  await page.goto("/business/start");
  await page.getByLabel("Company name").fill(company);
  await page.getByLabel("Industry").selectOption("Construction");
  await page.getByLabel("People who will use it").fill("3");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("Step 2 of 6: Domain")).toBeVisible();
  await page.getByRole("link", { name: "Settings" }).filter({ visible: true }).first().click();
  await expect(page.getByRole("region", { name: "Admin console" }).getByRole("link", { name: company })).toBeVisible();
});
