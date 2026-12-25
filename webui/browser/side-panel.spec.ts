import { expect, test, type Page } from "@playwright/test";

async function mockThread(page: Page) {
  await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
  await page.route("**/api/commands", route => route.fulfill({ json: { commands: [] } }));
  await page.route("**/api/sessions/*/webui-thread?*", route => route.fulfill({ json: {
    schemaVersion: 3, projection: "events", events: [{ event: "message", projection_id: "file", chat_id: "loading-preview", text: "See [notes.txt](notes.txt)." }],
  } }));
  await page.route("**/file-preview?*", route => {
    const query = new URL(route.request().url()).searchParams;
    return route.fulfill({ json: query.has("probe") ? { available: true } : query.has("metadata")
      ? { path: "/workspace/notes.txt", relative_path: "notes.txt" }
      : { path: "/workspace/notes.txt", display_path: "notes.txt", project_path: "/workspace", kind: "text", language: "text", content: "File contents", size: 13, truncated: false } });
  });
}

test("side panel opens empty without fetching, opens files, and hides without closing tabs", async ({ page }) => {
  const contentFetches: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/file-preview") && !url.searchParams.has("probe") && !url.searchParams.has("metadata")) {
      contentFetches.push(request.url());
    }
  });
  await mockThread(page);
  await page.goto("/browser/fixture.html?case=thread-loading");
  await expect(page.getByRole("button", { name: "notes.txt" })).toBeVisible({ timeout: 30_000 });

  const toggle = page.getByTestId("side-panel-toggle");
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("preview-pane")).toBeHidden();

  await page.getByRole("button", { name: "Show side panel" }).click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const panel = page.getByTestId("preview-pane");
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Files" })).toBeVisible();
  await expect(panel.getByTestId("preview-empty")).toHaveText("No open files");
  await expect(panel.getByRole("tablist")).toBeHidden();
  expect(contentFetches).toEqual([]);

  await page.getByRole("button", { name: "Hide side panel" }).click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(panel).toBeHidden();

  await page.getByRole("button", { name: "notes.txt" }).click();
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("tab", { name: "notes.txt" })).toHaveAttribute("aria-selected", "true");
  await expect(panel).toContainText("File contents");
  expect(contentFetches).toHaveLength(1);

  await page.getByRole("button", { name: "Hide side panel" }).click();
  await expect(panel).toBeHidden();
  await page.getByRole("button", { name: "Show side panel" }).click();
  await expect(panel.getByRole("tab", { name: "notes.txt" })).toHaveAttribute("aria-selected", "true");
  await expect(panel).toContainText("File contents");
  expect(contentFetches).toHaveLength(1);

  await page.getByRole("tab", { name: "notes.txt" }).focus();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

test("closing the last tab keeps the panel open with the empty state", async ({ page }) => {
  await mockThread(page);
  await page.goto("/browser/fixture.html?case=thread-loading");
  await page.getByRole("button", { name: "notes.txt" }).click();
  const panel = page.getByTestId("preview-pane");
  await expect(panel.getByRole("tab", { name: "notes.txt" })).toBeVisible();
  await panel.getByRole("button", { name: "Close notes.txt" }).click();
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Files" })).toBeVisible();
  await expect(panel.getByTestId("preview-empty")).toHaveText("No open files");
  await expect(panel.getByRole("tablist")).toBeHidden();
  await expect(page.getByTestId("side-panel-toggle")).toHaveAttribute("aria-expanded", "true");
});

test("Close all from the tab context menu clears tabs but keeps the panel open", async ({ page }) => {
  await mockThread(page);
  await page.goto("/browser/fixture.html?case=thread-loading");
  await page.getByRole("button", { name: "notes.txt" }).click();
  const panel = page.getByTestId("preview-pane");
  await expect(panel.getByRole("tab", { name: "notes.txt" })).toBeVisible();
  await panel.getByRole("tab", { name: "notes.txt" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Close all" }).click();
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId("preview-empty")).toHaveText("No open files");
  await expect(page.getByTestId("side-panel-toggle")).toHaveAttribute("aria-expanded", "true");
});

test("narrow overlay keeps the toolbar toggle reachable and Escape hides it", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockThread(page);
  await page.goto("/browser/fixture.html?case=thread-loading");
  const toggle = page.getByTestId("side-panel-toggle");
  await page.getByRole("button", { name: "Show side panel" }).click();
  await expect(toggle).toBeVisible();
  const panel = page.getByTestId("preview-pane");
  await expect(panel.getByTestId("preview-empty")).toHaveText("No open files");
  await expect(toggle).toBeVisible();
  await page.getByTestId("preview-empty").focus();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

test("side panel empty state and file view render in dark theme", async ({ page }) => {
  await mockThread(page);
  await page.goto("/browser/fixture.html?case=thread-loading&dark");
  await page.getByRole("button", { name: "Show side panel" }).click();
  const panel = page.getByTestId("preview-pane");
  await expect(panel.getByRole("heading", { name: "Files" })).toBeVisible();
  await expect(panel.getByTestId("preview-empty")).toHaveText("No open files");
  await page.getByRole("button", { name: "notes.txt" }).click();
  await expect(panel.getByRole("tab", { name: "notes.txt" })).toHaveAttribute("aria-selected", "true");
  await expect(panel).toContainText("File contents");
});
