import { expect, type Page } from "@playwright/test";

/** Signs in through the real flow: our sign-in page → the test sign-in service → back to the app. */
export async function signIn(page: Page, who: "Alex Rivera" | "Sam Okoye" | "Kim Park" | "Pat Lee" | "Dana Reyes" | "Ivan Petrov" | "Mei Chen" = "Alex Rivera", path = "/") {
  await page.goto(path);
  await page.getByRole("link", { name: "Sign in with Test ID" }).click();
  await page.getByRole("link", { name: `Continue as ${who}` }).click();
  await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
}

/** Adds a plan through the API as the signed-in person (same as pasting it on the New plan screen). */
export async function addPlan(page: Page, text: string): Promise<string> {
  const res = await page.request.post("/api/plans", { data: { text } });
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

export const KITCHEN = `---
rakuplan: 1
title: Kitchen Remodel
goal: New kitchen ready by spring.
start: 2027-01-04
team: Jordan, Priya
---
## P1: Plan and order
- [x] T1: Measure the kitchen (1d) @Jordan done: 2027-01-04 by Jordan
- [/] T2: Get three contractor quotes (3d) @Priya depends: T1
- [ ] T3: Order cabinets (2d) @Jordan depends: T2
- [ ] M1: Order placed (milestone) depends: T3
## P2: Build
- [ ] T4: Remove old cabinets (2d) @Jordan depends: M1
- [ ] T5: Install new cabinets (4d) @Jordan depends: T4
- [ ] M2: Kitchen ready (milestone) depends: T5
`;

/** Opens a plan view: the tab on desktop, or the view picker ("Plan view: …" button, then the menu item) on smaller screens. */
export async function openView(page: Page, label: string) {
  // CSS locators, not page-wide role queries: on a 2,000-task checklist a role query alone takes over a second.
  const tabs = page.locator('nav[aria-label="Plan views"]:visible');
  if (await tabs.count()) return tabs.first().getByRole("link", { name: label, exact: true }).click();
  await page.locator('button[aria-label^="Plan view:"]:visible').first().click();
  await page.getByRole("menu").getByRole("menuitem", { name: label, exact: true }).click();
}

/** The plan view shown now: the current tab on desktop, the picker's name on smaller screens. */
export async function expectView(page: Page, label: string) {
  const tabs = page.locator('nav[aria-label="Plan views"]:visible');
  if (await tabs.count()) return expect(tabs.first().getByRole("link", { name: label, exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("button", { name: `Plan view: ${label}` }).first()).toBeVisible();
}

/** Uses a plan action: the visible link or button with that name if there is one, otherwise the item in "More plan actions". */
export async function planAction(page: Page, name: string) {
  const actions = page.getByRole("group", { name: "Plan actions" });
  const more = actions.getByRole("button", { name: "More plan actions" }).filter({ visible: true }).first();
  await more.waitFor();
  const direct = actions.getByRole("link", { name, exact: true }).or(actions.getByRole("button", { name, exact: true })).filter({ visible: true });
  if (await direct.count()) return direct.first().click();
  await more.click();
  await page.getByRole("menu").getByRole("menuitem", { name, exact: true }).click();
}

/** Opens an Overview section (Budget, Baseline, Plan Check, ...) by its header button, if it isn't open already. */
export async function openSection(page: Page, label: string) {
  const button = page.getByRole("region", { name: label, exact: true }).getByRole("button", { name: label, exact: true });
  await button.waitFor();
  if ((await button.getAttribute("aria-expanded")) === "false") await button.click();
  await expect(button).toHaveAttribute("aria-expanded", "true");
}
