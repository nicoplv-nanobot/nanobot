import { expect, test } from "@playwright/test";

async function recordedResponses(page: import("@playwright/test").Page) {
  return page.evaluate(() => window.__askUserResponses ?? []);
}

test("answer flow steps through questions and submits ordered answers once", async ({ page }) => {
  await page.goto("/browser/fixture.html?case=ask-user");
  const panel = page.getByTestId("ask-user-panel");
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("heading", { name: /Asking a question/ })).toBeVisible();
  await expect(panel.getByText("What should the release notes cover?")).toBeVisible();
  await expect(panel.getByText("Keep the notes short and practical.")).toBeVisible();
  await expect(panel.getByRole("button", { name: "Details" })).toHaveCount(0);

  const next = panel.getByRole("button", { name: "Next" });
  await expect(next).toBeDisabled();
  await panel.getByLabel("User-facing changes").check();
  await expect(next).toBeEnabled();
  await next.click();

  await expect(panel.getByText("Who will read these notes?")).toBeVisible();
  await expect(panel.getByText("What should the release notes cover?")).toBeHidden();
  await panel.getByLabel("End users").check();
  await panel.getByRole("button", { name: "Submit" }).click();

  await expect(panel).toBeHidden();
  await expect.poll(() => recordedResponses(page)).toEqual([
    {
      chat_id: "ask-user-fixture",
      turn_id: "turn-fixture-1",
      prompt_id: "prompt-fixture-1",
      action: "submit",
      answers: [
        { id: "scope", option_id: "o1" },
        { id: "audience", option_id: "o2" },
      ],
    },
  ]);
});

test("custom text box is always visible, focuses to select, and survives switching options", async ({ page }) => {
  await page.goto("/browser/fixture.html?case=ask-user");
  const panel = page.getByTestId("ask-user-panel");
  await expect(panel).toBeVisible();

  const field = panel.getByLabel("Your answer");
  await expect(field).toBeVisible();
  await expect(field).toHaveAttribute("placeholder", "Type a custom answer...");
  await expect(panel.getByLabel("Type a custom answer...")).not.toBeChecked();

  await field.click();
  await expect(panel.getByLabel("Type a custom answer...")).toBeChecked();
  await field.fill("Only the highlights.");

  await panel.getByLabel("All changes").check();
  await expect(panel.getByLabel("Type a custom answer...")).not.toBeChecked();
  await expect(field).toHaveValue("Only the highlights.");

  await field.click();
  await expect(panel.getByLabel("Type a custom answer...")).toBeChecked();
  await expect(field).toHaveValue("Only the highlights.");
});

test("dismissing with edits asks for confirmation, then dismisses without answers", async ({ page }) => {
  await page.goto("/browser/fixture.html?case=ask-user");
  const panel = page.getByTestId("ask-user-panel");
  await expect(panel).toBeVisible();

  await panel.getByLabel("All changes").check();
  await panel.getByRole("button", { name: "Dismiss" }).click();
  await expect(panel.getByText("Discard your answers and dismiss this question?")).toBeVisible();
  await expect.poll(() => recordedResponses(page)).toEqual([]);

  await panel.getByRole("button", { name: "Dismiss anyway" }).click();
  await expect(panel).toBeHidden();
  await expect.poll(() => recordedResponses(page)).toEqual([
    {
      chat_id: "ask-user-fixture",
      turn_id: "turn-fixture-1",
      prompt_id: "prompt-fixture-1",
      action: "dismiss",
      answers: null,
    },
  ]);
});

test("panel stays within the viewport at desktop and mobile widths", async ({ page }) => {
  await page.goto("/browser/fixture.html?case=ask-user");
  const panel = page.getByTestId("ask-user-panel");
  await expect(panel).toBeVisible();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const bounds = (await panel.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width + 1);
    await expect(panel.getByLabel("User-facing changes")).toBeVisible();
  }
});
