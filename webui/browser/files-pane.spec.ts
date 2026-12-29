import { expect, test } from "@playwright/test";
import { installArchiveCatalog } from "./archive-rows-fixture";

test("Files shares the action bar without shifting the panes and toggles the tree inline", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await installArchiveCatalog(page);
  await page.route("**/api/sessions/*/webui-thread*", route => route.fulfill({ json: { schemaVersion: 3, projection: "events", events: [] } }));
  await page.route("**/api/files", route => route.fulfill({ json: {
    shared_mode: true, projects: "/demo", workspace: "/workspace",
  } }));
  await page.route("**/api/files/projects/list?*", route => {
    const path = new URL(route.request().url()).searchParams.get("path");
    return route.fulfill({ json: {
      project_path: "/demo", path, entries: path === "guide"
        ? [{ path: "guide/notes.txt", name: "notes.txt", kind: "file" }]
        : [{ path: "guide", name: "guide", kind: "directory" }], truncated: false,
    } });
  });
  await page.route("**/api/files/workspace/list?*", route => route.fulfill({ json: {
    project_path: "/workspace", path: ".", entries: [{ path: "workspace.txt", name: "workspace.txt", kind: "file" }], truncated: false,
  } }));
  await page.route("**/api/files/projects/preview?*", route => route.fulfill({ json: {
    project_path: "/demo", path: "/demo/guide/notes.txt", display_path: "guide/notes.txt", kind: "text", content: "File contents", size: 13,
  } }));
  await page.goto("/#/chat/websocket%3Asample-0");
  const actions = page.getByTestId("topbar-thread-actions");
  const add = actions.getByRole("button", { name: "Add pane" });
  await add.click();
  await page.getByRole("menuitem", { name: "Files", exact: true }).click();
  const files = page.getByTestId("files-pane");
  const refresh = files.getByRole("button", { name: "Refresh" });
  const hide = files.getByRole("button", { name: "Hide file tree" });
  const show = files.getByRole("button", { name: "Show file tree" });
  const notes = files.getByRole("button", { name: "notes.txt", exact: true });
  const tabs = files.getByRole("tablist");
  await expect(notes).toBeVisible();
  await expect(add).toBeVisible();
  await expect(actions.getByRole("button", { name: "Close Files pane" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Minimize .* pane/ })).toHaveCount(0);
  const grid = page.getByTestId("pane-grid");
  const top = (await grid.boundingBox())!.y;
  const bar = page.getByTestId("topbar-left-capsule");
  const filesButton = bar.getByRole("button", { name: "Files", exact: true });
  const chatButton = bar.getByRole("button", { name: /^(Rename: )?Review the outline$/ });
  await expect(filesButton).toHaveAttribute("aria-current", "page");
  await expect(chatButton).toBeVisible();
  await expect(bar.getByRole("button", { name: "Field guide" })).toBeVisible();
  await chatButton.click();
  await expect(files).toHaveAttribute("data-active", "false");
  await expect(chatButton).toHaveAttribute("aria-current", "page");
  await expect(filesButton).not.toHaveAttribute("aria-current");
  expect((await grid.boundingBox())!.y).toBe(top);
  await filesButton.press("Enter");
  await expect(files).toHaveAttribute("data-active", "true");
  await expect(bar.locator('[aria-current="page"]')).toHaveText("Files");
  await notes.click();
  await expect(files.getByText("File contents")).toBeVisible();
  await expect(actions.getByRole("button", { name: "Maximize Files pane" })).toBeVisible();
  await expect(show).toBeHidden();
  expect((await refresh.boundingBox())!.y).toBe((await hide.boundingBox())!.y);
  expect(Math.abs((await hide.boundingBox())!.y - (await tabs.boundingBox())!.y)).toBeLessThan(5);
  await hide.click();
  await expect(notes).toBeHidden();
  await expect(show).toBeFocused();
  await show.click();
  await expect(notes).toBeVisible();
  await expect(tabs).toBeVisible();

  await actions.getByRole("button", { name: "Layout" }).click();
  await page.getByRole("menuitemradio", { name: "Rows" }).click();
  await expect(grid).toHaveAttribute("data-layout", "rows");
  expect((await refresh.boundingBox())!.y - (await files.boundingBox())!.y).toBeLessThan(10);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(actions.getByRole("button", { name: "Switch pane" })).toBeVisible();
  await expect(filesButton).toBeHidden();
  await notes.click();
  await expect(show).toBeVisible();
  await show.click();
  await expect(notes).toBeVisible();
  await expect(tabs).toBeHidden();
  await hide.click();
  await expect(tabs).toBeVisible();
  await expect(files.getByText("File contents")).toBeVisible();

  await page.setViewportSize({ width: 1440, height: 900 });
  await bar.getByTestId("topbar-detach-pane-websocket:sample-0").click();
  await expect(chatButton).toHaveCount(0);
  await expect(filesButton).toHaveAttribute("aria-current", "page");
  await expect(files.getByText("File contents")).toBeVisible();
  await bar.getByRole("button", { name: "Close Files pane" }).click();
  await expect(files).toHaveCount(0);
  await expect(filesButton).toHaveCount(0);
});

test("the desktop pane bar follows layout order and switches between independent explorers", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await installArchiveCatalog(page);
  await page.route("**/api/sessions/*/webui-thread*", route => route.fulfill({ json: { schemaVersion: 3, projection: "events", events: [] } }));
  await page.route("**/file-list?*", route => route.fulfill({ json: { project_path: "/demo/guide", path: ".", entries: [], truncated: false } }));
  await page.goto("/#/chat/websocket%3Asample-0");
  const actions = page.getByTestId("topbar-thread-actions");
  for (const name of ["Files", "Open another Files pane"]) {
    await actions.getByRole("button", { name: "Add pane" }).click();
    await page.getByRole("menuitem", { name, exact: true }).click();
  }
  const bar = page.getByTestId("topbar-left-capsule");
  const explorers = bar.getByRole("button", { name: /^Files \d$/ });
  await expect(explorers).toHaveText(["Files 1", "Files 2"]);
  await expect(explorers.last()).toHaveAttribute("aria-current", "page");
  await page.getByRole("button", { name: "Move Files 2 pane" }).press("ArrowLeft");
  await expect(explorers).toHaveText(["Files 2", "Files 1"]);
  await explorers.last().click();
  await actions.getByRole("button", { name: "Maximize Files 1 pane" }).click();
  await expect(page.getByTestId("files-pane").first()).toBeHidden();
  await explorers.first().click();
  await expect(page.getByTestId("files-pane").first()).toHaveAttribute("data-active", "true");
  await expect(explorers.first()).toHaveAttribute("aria-current", "page");
  await bar.getByRole("button", { name: "Close Files 1 pane" }).click();
  await expect(page.getByTestId("files-pane")).toHaveCount(1);
  await expect(bar.getByRole("button", { name: "Files", exact: true })).toHaveAttribute("aria-current", "page");

  await actions.getByRole("button", { name: "Add pane" }).click();
  await page.getByRole("menuitem", { name: "Open another Files pane" }).click();
  await actions.getByRole("button", { name: "Add pane" }).click();
  await page.getByRole("menuitem", { name: /^Check the illustrations/ }).click();
  await page.setViewportSize({ width: 768, height: 900 });
  await expect(bar.getByRole("button", { name: "Rename: Check the illustrations" })).toBeVisible();
  await expect(explorers).toHaveCount(2);
  for (const explorer of await explorers.all()) {
    await expect(explorer).toBeInViewport({ ratio: 1 });
    expect(await explorer.evaluate(button => button.scrollWidth <= button.clientWidth)).toBe(true);
  }
});

test("Files starts in Workspace for default and out-of-root sessions, and never offers Temp", async ({ page }) => {
  await installArchiveCatalog(page);
  await page.route("**/api/sessions/*/webui-thread*", route => route.fulfill({ json: { schemaVersion: 3, projection: "events", events: [] } }));
  await page.route("**/api/files", route => route.fulfill({ json: {
    shared_mode: true, projects: "/approved-projects", workspace: "/demo/cover",
  } }));
  await page.route("**/api/files/*/list?*", route => {
    const root = new URL(route.request().url()).pathname.split("/")[3];
    return route.fulfill({ json: {
      project_path: root === "workspace" ? "/demo/cover" : "/approved-projects", path: ".",
      entries: [{ path: `${root}.txt`, name: `${root}.txt`, kind: "file" }], truncated: false,
    } });
  });
  for (const id of ["sample-4", "sample-0"]) {
    await page.goto(`/#/chat/websocket%3A${id}`);
    await page.getByTestId("topbar-thread-actions").getByRole("button", { name: "Add pane" }).click();
    await page.getByRole("menuitem", { name: "Files", exact: true }).click();
    const files = page.getByTestId("files-pane").filter({ visible: true });
    const roots = files.getByRole("combobox", { name: "Project files" });
    await expect(files.getByRole("button", { name: "workspace.txt" })).toBeVisible();
    await expect(roots.getByRole("option")).toHaveText(["Projects", "Workspace"]);
    await roots.selectOption({ label: "Projects" });
    await expect(files.getByRole("button", { name: "projects.txt" })).toBeVisible();
    await roots.selectOption({ label: "Workspace" });
    await expect(files.getByRole("button", { name: "workspace.txt" })).toBeVisible();
  }
});
