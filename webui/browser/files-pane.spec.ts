import { expect, test } from "@playwright/test";
import { installArchiveCatalog } from "./archive-rows-fixture";

test("Files shares the action bar without shifting the panes and toggles the tree inline", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await installArchiveCatalog(page);
  await page.route("**/api/sessions/*/webui-thread*", route => route.fulfill({ json: { schemaVersion: 3, projection: "events", events: [] } }));
  await page.route("**/file-list?*", route => route.fulfill({ json: {
    project_path: "/demo/guide", path: ".", entries: [{ path: "notes.txt", name: "notes.txt", kind: "file" }], truncated: false,
  } }));
  await page.route("**/file-preview?*", route => route.fulfill({ json: {
    project_path: "/demo/guide", path: "/demo/guide/notes.txt", display_path: "notes.txt", kind: "text", content: "File contents", size: 13,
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
  await page.getByTestId("workbench-pane-websocket:sample-0").getByRole("textbox").click();
  await expect(files).toHaveAttribute("data-active", "false");
  expect((await grid.boundingBox())!.y).toBe(top);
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
  await notes.click();
  await expect(show).toBeVisible();
  await show.click();
  await expect(notes).toBeVisible();
  await expect(tabs).toBeHidden();
  await hide.click();
  await expect(tabs).toBeVisible();
  await expect(files.getByText("File contents")).toBeVisible();
});
