import {
  scenario, connectSpy, createChatSpy, deleteChatSpy, setSidebarStateSpy, sendMessageSpy,
  statusHandlers, clickDeleteAction, getTopBar, getDrawerButton, findDrawerButton,
  mockFetchRoutes, requestMutationSpy, resetAppScenario,
} from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { TOAST_ACTION_MS } from "@/components/ui/toast";
import type { SidebarStatePayload } from "@/lib/types";
import App from "@/App";
import { fetchBootstrap } from "@/lib/bootstrap";
import { openOverview } from "./open-overview";

vi.mock("@/components/workbench/ProjectTerminalPane", () => ({
  default: ({ sessionKey }: { sessionKey: string | null }) => <div data-testid="project-terminal">{sessionKey}</div>,
}));

describe("App layout", () => {
  it.each([false, true])("offers Terminal only when the gateway makes it available (%s)", async (available) => {
    vi.mocked(fetchBootstrap).mockResolvedValue({
      token: "tok", api_token: "api-tok", ws_path: "/", runtime_capabilities: { project_terminal: true },
    });
    scenario.mockClientStatus = "open";
    scenario.mockSessions = [{
      key: "websocket:alpha", chatId: "alpha", channel: "websocket",
      createdAt: null, updatedAt: null, title: "Alpha", preview: "",
      workspaceScope: { project_path: available ? "/projects/alpha" : "/default-workspace", access_mode: "restricted" },
    }];
    const user = userEvent.setup();
    requestMutationSpy.mockImplementation(async (action) => action === "project.terminal.status" ? { available } : {});
    window.history.replaceState(null, "", "/#/chat/websocket%3Aalpha");
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Add pane" }));
    const menu = await screen.findByRole("menu");
    if (available) {
      expect(await within(menu).findByRole("menuitem", { name: "Terminal", exact: true })).toBeVisible();
    } else {
      expect(within(menu).queryByRole("menuitem", { name: "Terminal", exact: true })).not.toBeInTheDocument();
    }
    expect(requestMutationSpy).toHaveBeenCalledWith("project.terminal.status", {});
    expect(requestMutationSpy.mock.calls.some(([action]) => action === "project.terminal.open")).toBe(false);
  });
  it("opens Terminal from the shared Projects folder without a selected project", async () => {
    mockFetchRoutes({ "/api/files": { shared_mode: true, projects: "/projects", workspace: "/workspace" } });
    vi.mocked(fetchBootstrap).mockResolvedValue({
      token: "tok", api_token: "api-tok", ws_path: "/", runtime_capabilities: { project_terminal: true },
    });
    scenario.mockClientStatus = "open";
    scenario.mockSessions = [{
      key: "websocket:alpha", chatId: "alpha", channel: "websocket",
      createdAt: null, updatedAt: null, title: "Alpha", preview: "",
      workspaceScope: { project_path: "/workspace", access_mode: "restricted" },
    }];
    requestMutationSpy.mockImplementation(async (name, payload) => name === "project.terminal.status"
      ? { available: !payload?.session_key } : {});
    window.history.replaceState(null, "", "/#/chat/websocket%3Aalpha");
    const user = userEvent.setup();
    render(<App />);
    const addPane = async () => user.click(await screen.findByRole("button", { name: "Add pane" }));
    await addPane();
    await user.click(await screen.findByRole("menuitem", { name: "Files", exact: true }));
    const root = await screen.findByRole("combobox", { name: "Project files" });
    await user.selectOptions(root, within(root).getByRole("option", { name: "Projects", exact: true }));
    await addPane();
    await user.click(await screen.findByRole("menuitem", { name: "Terminal", exact: true }));
    expect(await screen.findByTestId("project-terminal")).toBeEmptyDOMElement();
    expect(requestMutationSpy).toHaveBeenCalledWith("project.terminal.status", {});
  });

  it("restores the Terminal alongside Files and chat after reload, unless closed", async () => {
    mockFetchRoutes({ "/api/files": { shared_mode: false } });
    vi.mocked(fetchBootstrap).mockResolvedValue({
      token: "tok", api_token: "api-tok", ws_path: "/", runtime_capabilities: { project_terminal: true },
    });
    scenario.mockClientStatus = "open";
    scenario.mockSessions = ["alpha", "beta"].map(chatId => ({
      key: `websocket:${chatId}`, chatId, channel: "websocket",
      createdAt: null, updatedAt: null, title: chatId, preview: "",
      workspaceScope: { project_path: `/projects/${chatId}`, access_mode: "restricted" },
    }));
    requestMutationSpy.mockImplementation(async (name) => name === "project.terminal.status" ? { available: true } : {});
    window.history.replaceState(null, "", "/#/chat/websocket%3Aalpha");
    const user = userEvent.setup();
    let app = render(<App />);

    const addPane = async () => user.click(await screen.findByRole("button", { name: "Add pane" }));
    await addPane();
    await user.click(await screen.findByRole("menuitem", { name: "Files", exact: true }));
    await waitFor(() => expect(window.location.hash).toMatch(/^#\/files\//));
    const project = await screen.findByRole("combobox", { name: "Project files" });
    await user.selectOptions(project, within(project).getByRole("option", { name: "/projects/beta" }));
    await addPane();
    await user.click(await screen.findByRole("menuitem", { name: "Terminal", exact: true }));

    expect(await screen.findByTestId("project-terminal")).toHaveTextContent("websocket:beta");
    const paneOrder = () => Array.from(screen.getByTestId("pane-grid").children, pane => pane.getAttribute("aria-label"));
    const initialOrder = paneOrder();
    expect(initialOrder).toHaveLength(3);
    await waitFor(() => expect(setSidebarStateSpy).toHaveBeenCalled());
    const savedSidebarState = setSidebarStateSpy.mock.lastCall![0];
    mockFetchRoutes({ "/api/files": { shared_mode: false }, "/api/webui/sidebar-state": savedSidebarState });

    app.unmount();
    app = render(<App />);
    expect(await screen.findByTestId("project-terminal")).toHaveTextContent("websocket:beta");
    expect(paneOrder()).toEqual(initialOrder);
    await user.click(screen.getByTestId("topbar-detach-pane-terminal:project"));
    expect(screen.queryByTestId("project-terminal")).not.toBeInTheDocument();

    app.unmount();
    render(<App />);
    await waitFor(() => expect(paneOrder()).toEqual(initialOrder.filter(pane => pane !== "Terminal")));
  });

  it.each(["new conversation", "focus change"] as const)("keeps the terminal in its layout position after a %s", async (action) => {
    vi.mocked(fetchBootstrap).mockResolvedValue({
      token: "tok", api_token: "api-tok", ws_path: "/", runtime_capabilities: { project_terminal: true },
    });
    scenario.mockClientStatus = "open";
    scenario.mockSessions = [{
      key: "websocket:alpha", chatId: "alpha", channel: "websocket",
      createdAt: null, updatedAt: null, title: "Alpha", preview: "",
      workspaceScope: { project_path: "/projects/alpha", access_mode: "restricted" },
    }];
    requestMutationSpy.mockImplementation(async (name) => name === "project.terminal.status" ? { available: true } : {});
    window.history.replaceState(null, "", "/#/chat/websocket%3Aalpha");
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Add pane" }));
    await user.click(await screen.findByRole("menuitem", { name: "Terminal", exact: true }));
    const grid = await screen.findByTestId("pane-grid");
    const paneOrder = () => Array.from(grid.children, pane => pane.getAttribute("aria-label"));
    await waitFor(() => expect(paneOrder()).toEqual(["Alpha", "Terminal"]));

    if (action === "new conversation") {
      await user.click(screen.getByRole("button", { name: "Add pane" }));
      await user.click(await screen.findByRole("menuitem", { name: "New conversation" }));
      await waitFor(() => expect(paneOrder()).toEqual(["Alpha", "Terminal", "New topic"]));
    } else {
      const alpha = screen.getByRole("region", { name: "Alpha" });
      const terminal = screen.getByRole("region", { name: "Terminal" });
      vi.spyOn(alpha, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 800));
      vi.spyOn(terminal, "getBoundingClientRect").mockReturnValue(new DOMRect(500, 0, 500, 800));
      const handle = screen.getByRole("button", { name: "Move Terminal pane" });
      fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 750, clientY: 790 });
      fireEvent.pointerMove(window, { buttons: 1, pointerId: 1, clientX: 250, clientY: 400 });
      fireEvent.pointerUp(window, { pointerId: 1, clientX: 250, clientY: 400 });
      expect(paneOrder()).toEqual(["Terminal", "Alpha"]);

      await user.click(within(alpha).getByRole("textbox", { name: "Message Alpha" }));
      expect(screen.queryByRole("button", { name: "Move Terminal pane" })).not.toBeInTheDocument();
      expect(paneOrder()).toEqual(["Terminal", "Alpha"]);
    }
  });

  it("manages workbench panes, mobile single-pane mode, view transitions, and group persistence", async () => {
    {
      scenario.mockSessions = [
        {
          key: "websocket:alpha",
          channel: "websocket",
          chatId: "alpha",
          createdAt: "2026-08-01T10:00:00Z",
          updatedAt: "2026-08-01T10:00:00Z",
          title: "Alpha tab",
          preview: "",
        },
        {
          key: "websocket:alpha-child",
          channel: "websocket",
          chatId: "alpha-child",
          createdAt: "2026-08-05T10:00:00Z",
          updatedAt: "2026-08-05T10:00:00Z",
          title: "Alpha child",
          preview: "",
        },
        {
          key: "websocket:beta",
          channel: "websocket",
          chatId: "beta",
          createdAt: "2026-08-04T10:00:00Z",
          updatedAt: "2026-08-04T10:00:00Z",
          title: "Beta tab",
          preview: "",
        },
      ];
      scenario.mockArchivedKeys = ["websocket:alpha-child"];
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string | URL | Request) => {
        if (String(url) === "/api/webui/sidebar-state") {
          return {
            ok: true,
            json: async () => ({
              workbench: {
                version: 1,
                tabs: {
                  "tab:websocket:alpha": {
                    explicit: true,
                    title: "Alpha tab",
                    paneKeys: ["websocket:alpha", "websocket:alpha-child"],
                    layout: "columns",
                  },
                  "tab:websocket:beta": {
                    explicit: false,
                    title: null,
                    paneKeys: ["websocket:beta"],
                    layout: "columns",
                  },
                },
              },
            }),
          };
        }
        return { ok: false, status: 404 };
      }));

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const overview = await screen.findByTestId("mission-control-view");
      const splitChip = (await within(overview).findAllByRole("button", { name: /Alpha tab/ }))[0];
      expect(splitChip).toBeInTheDocument();
      fireEvent.click(splitChip);
      const grid = await screen.findByTestId("pane-grid", {}, { timeout: 5_000 });
      expect(Array.from(grid.children).map((pane) => pane.getAttribute("aria-label")))
        .toEqual(["Alpha tab", "Alpha child"]);
    }

    await resetAppScenario();
    {
      vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
        matches: query.includes("max-width: 767px"),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })));
      scenario.mockSessions = [
        {
          key: "websocket:alpha",
          channel: "websocket",
          chatId: "alpha",
          createdAt: "2026-08-01T10:00:00Z",
          updatedAt: "2026-08-01T10:00:00Z",
          title: "Alpha tab",
          preview: "",
        },
        {
          key: "websocket:alpha-child",
          channel: "websocket",
          chatId: "alpha-child",
          createdAt: "2026-08-05T10:00:00Z",
          updatedAt: "2026-08-05T10:00:00Z",
          title: "Alpha child",
          preview: "",
        },
      ];
      window.history.replaceState(
        null,
        "",
        "/#/chat/websocket%3Aalpha-child",
      );
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string | URL | Request) => {
        if (String(url) === "/api/webui/sidebar-state") {
          return {
            ok: true,
            json: async () => ({
              workbench: {
                version: 1,
                tabs: {
                  "tab:websocket:alpha": {
                    explicit: true,
                    title: "Alpha tab",
                    paneKeys: ["websocket:alpha", "websocket:alpha-child"],
                    layout: "bsp",
                  },
                },
              },
            }),
          };
        }
        return { ok: false, status: 404 };
      }));

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const grid = await screen.findByTestId("pane-grid");
      await waitFor(() => expect(Array.from(grid.children).map(
        (pane) => pane.getAttribute("aria-label"),
      )).toEqual(["Alpha child"]));
      expect(screen.queryByRole("button", { name: "Layout" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Add pane" })).toBeVisible();

      const drawer = await openOverview();
      fireEvent.pointerDown(within(drawer).getByRole("button", {
        name: "Topic actions for Alpha child",
      }), { button: 0, ctrlKey: false });
      expect(await screen.findByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: "Create group" })).not.toBeInTheDocument();
    }

    for (const mobile of [false, true]) {
      await resetAppScenario();
      vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
        matches: mobile && query.includes("max-width: 767px"), media: query, onchange: null,
        addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
      })));
      scenario.mockSessions = ["alpha", "child", "other"].map(chatId => ({
        key: `websocket:${chatId}`, channel: "websocket", chatId,
        createdAt: null, updatedAt: null, title: `${chatId} topic`, preview: "",
      }));
      window.history.replaceState(null, "", "/#/chat/websocket%3Aalpha");
      mockFetchRoutes({ "/api/webui/sidebar-state": { workbench: { version: 1, tabs: {
        "tab:alpha": { explicit: true, title: "Group", paneKeys: ["websocket:alpha", "websocket:child"], layout: "columns" },
      } } } });
      render(<App />);
      await act(async () => { await import("@/components/thread/ThreadShell"); });
      await screen.findByTestId("workbench-pane-websocket:alpha");
      const descriptor = Object.getOwnPropertyDescriptor(document, "startViewTransition");
      const capture = vi.fn((update: () => void) => {
        update();
        return { ready: Promise.resolve(), finished: Promise.resolve(), skipTransition: vi.fn() };
      });
      Object.defineProperty(document, "startViewTransition", { configurable: true, value: capture });
      try {
        if (mobile) {
          fireEvent.click(within(getTopBar()).getByTestId("topbar-search-button"));
          const search = await screen.findByRole("dialog", { name: "Search" });
          const childOption = within(search).getByRole("button", { name: /child topic/ });
          await waitFor(() => expect(childOption).toBeEnabled());
          fireEvent.click(childOption);
          await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument());
        } else {
          const breadcrumb = within(getTopBar()).getByRole("navigation", { name: "Breadcrumb" });
          await userEvent.setup().click(within(breadcrumb).getByRole("button", { name: "child topic" }));
          await waitFor(() => expect(screen.getByRole("textbox", { name: "Message child topic" })).toHaveFocus());
        }
        await waitFor(() => expect(screen.getByTestId("workbench-pane-websocket:child")).toHaveAttribute("data-active", "true"));
        expect(capture).toHaveBeenCalledTimes(mobile ? 1 : 0);
        fireEvent.click(within(getTopBar()).getByTestId("topbar-search-button"));
        const dialog = await screen.findByRole("dialog", { name: "Search" });
        const otherOption = within(dialog).getByRole("button", { name: /other topic/ });
        await waitFor(() => expect(otherOption).toBeEnabled());
        fireEvent.click(otherOption);
        await screen.findByTestId("workbench-pane-websocket:other", undefined, { timeout: 3000 });
        expect(capture).toHaveBeenCalledTimes(mobile ? 2 : 1);
      } finally {
        if (descriptor) Object.defineProperty(document, "startViewTransition", descriptor);
        else Reflect.deleteProperty(document, "startViewTransition");
      }
    }

    await resetAppScenario();
    {
      scenario.mockSessions = [
        {
          key: "websocket:solo",
          channel: "websocket",
          chatId: "solo",
          createdAt: "2026-08-05T10:00:00Z",
          updatedAt: "2026-08-05T10:00:00Z",
          title: "Solo pane",
          preview: "",
        },
        {
          key: "websocket:other",
          channel: "websocket",
          chatId: "other",
          createdAt: "2026-08-04T10:00:00Z",
          updatedAt: "2026-08-04T10:00:00Z",
          title: "Other pane",
          preview: "",
        },
      ];
      let persistedState: SidebarStatePayload | null = null;
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string | URL | Request) => {
        if (String(url) === "/api/webui/sidebar-state") {
          return {
            ok: true,
            json: async () => persistedState ?? {},
          };
        }
        return { ok: false, status: 404 };
      }));
      setSidebarStateSpy.mockImplementation(async (state: SidebarStatePayload) => {
        persistedState = state;
        return state;
      });

      const firstRender = render(<App />);
      await screen.findByTestId("workspace-top-bar");
      act(() => {
        statusHandlers.forEach((handler) => handler("open"));
      });
      const firstDrawer = await openOverview();
      await findDrawerButton(firstDrawer, "Solo pane");
      setSidebarStateSpy.mockClear();

      fireEvent.pointerDown(within(firstDrawer).getByRole("button", {
        name: "Topic actions for Solo pane",
      }), { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Open in split" }));
      await waitFor(() => expect(setSidebarStateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          workbench: expect.objectContaining({
            tabs: expect.objectContaining({
              "tab:websocket:solo": expect.objectContaining({
                paneKeys: expect.arrayContaining(["websocket:solo", "websocket:chat-1"]),
              }),
            }),
          }),
        }),
      ));
      await waitFor(() => expect(persistedState?.workbench.tabs["tab:websocket:solo"])
        .toEqual(expect.objectContaining({
          paneKeys: expect.arrayContaining(["websocket:solo", "websocket:chat-1"]),
        })));

      firstRender.unmount();
      connectSpy.mockClear();

      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const overview = await openOverview();
      expect((await within(overview).findAllByRole("button", { name: /Solo pane/ })).length)
        .toBeGreaterThanOrEqual(1);
    }

    await resetAppScenario();
    {
      vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })));
      createChatSpy.mockResolvedValueOnce("chat-pane");
      scenario.mockSessions = [
        {
          key: "websocket:chat-alpha",
          channel: "websocket",
          chatId: "chat-alpha",
          createdAt: "2026-04-16T10:00:00Z",
          updatedAt: "2026-04-16T10:00:00Z",
          title: "Alpha",
          preview: "Alpha notes",
        },
        {
          key: "websocket:chat-beta",
          channel: "websocket",
          chatId: "chat-beta",
          createdAt: "2026-04-16T11:00:00Z",
          updatedAt: "2026-04-16T11:00:00Z",
          title: "Beta",
          preview: "Beta notes",
        },
      ];
      window.history.replaceState(
        null,
        "",
        "/#/chat/websocket%3Achat-alpha",
      );

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const grid = await screen.findByTestId("pane-grid");
      expect(Array.from(grid.children).map((pane) => pane.getAttribute("aria-label")))
        .toEqual(["Alpha"]);
      expect(screen.queryByRole("button", { name: "Layout" }))
        .not.toBeInTheDocument();
      const alphaInput = screen.getByRole("textbox", { name: "Message Alpha" });
      expect(screen.getByTestId("workbench-pane-websocket:chat-alpha")).toContainElement(alphaInput);
      fireEvent.change(alphaInput, { target: { value: "keep this Alpha draft" } });
      fireEvent.change(alphaInput.closest(".thread-composer-surface")!.querySelector('input[type="file"]')!, {
        target: { files: [new File(["notes"], "alpha-notes.txt", { type: "text/plain" })] },
      });
      expect(within(await screen.findByTestId("composer-chip")).getByRole("button", { name: "alpha-notes.txt" })).toBeVisible();

      fireEvent.pointerDown(screen.getByRole("button", { name: "Add pane" }), {
        button: 0,
        ctrlKey: false,
      });
      fireEvent.click(await screen.findByRole("menuitem", { name: "New conversation" }));
      expect(screen.queryByRole("dialog", { name: "Search" })).not.toBeInTheDocument();
      await waitFor(() => expect(createChatSpy).toHaveBeenCalledTimes(1));

      await waitFor(() => expect(grid.children).toHaveLength(2));
      expect(screen.getByRole("button", { name: "Layout" })).toBeInTheDocument();
      expect(window.location.hash).toBe("#/chat/websocket%3Achat-pane");
      expect(Array.from(grid.children).map((pane) => pane.getAttribute("aria-label")))
        .toEqual(["Alpha", "New topic"]);

      const addedPane = screen.getByTestId("workbench-pane-websocket:chat-pane");
      const paneInput = within(addedPane).getByRole("textbox", { name: "Message New topic" });
      expect(screen.getByRole("textbox", { name: "Message Alpha" })).toHaveValue("keep this Alpha draft");
      expect(paneInput).toHaveClass("min-h-[50px]");
      fireEvent.change(paneInput, { target: { value: "route this to the new pane" } });
      fireEvent.keyDown(paneInput, { key: "Enter" });
      await waitFor(() => expect(sendMessageSpy).toHaveBeenCalled());
      expect(sendMessageSpy.mock.calls.at(-1)?.[0]).toBe("chat-pane");

      fireEvent.pointerDown(screen.getByRole("button", { name: "Layout" }), {
        button: 0,
        ctrlKey: false,
      });
      fireEvent.click(screen.getByRole("menuitemradio", { name: "Rows" }));
      expect(grid).toHaveAttribute("data-layout", "rows");

      fireEvent.click(getDrawerButton(await openOverview(), "Beta"));
      await waitFor(() => {
        const nextGrid = screen.getByTestId("pane-grid");
        expect(Array.from(nextGrid.children).map((pane) => pane.getAttribute("aria-label")))
          .toEqual(["Beta"]);
        expect(nextGrid).toHaveAttribute("data-layout", "columns");
      });

      fireEvent.click(getDrawerButton(await openOverview(), "Alpha"));
      await waitFor(() => {
        const restoredGrid = screen.getByTestId("pane-grid");
        expect(Array.from(restoredGrid.children).map((pane) => pane.getAttribute("aria-label")))
          .toEqual(["Alpha", "New topic"]);
        expect(restoredGrid).toHaveAttribute("data-layout", "rows");
      });

      const breadcrumb = within(getTopBar()).getByRole("navigation", { name: "Breadcrumb" });
      fireEvent.click(within(breadcrumb).getByRole("button", { name: "Alpha" }));
      const restoredInput = await screen.findByRole("textbox", { name: "Message Alpha" });
      expect(restoredInput).toHaveValue("keep this Alpha draft");
      expect(within(await screen.findByTestId("composer-chip")).getByRole("button", { name: "alpha-notes.txt" })).toBeVisible();
    }

    await resetAppScenario();
    {
      scenario.mockSessions = [
        {
          key: "websocket:new-pane",
          channel: "websocket",
          chatId: "new-pane",
          createdAt: "2026-08-05T12:00:00Z",
          updatedAt: "2026-08-05T12:00:00Z",
          title: "New topic",
          preview: "",
        },
        {
          key: "websocket:unrelated",
          channel: "websocket",
          chatId: "unrelated",
          createdAt: "2026-08-05T11:00:00Z",
          updatedAt: "2026-08-05T11:00:00Z",
          title: "Unrelated",
          preview: "",
        },
        {
          key: "websocket:alpha",
          channel: "websocket",
          chatId: "alpha",
          createdAt: "2026-08-05T10:00:00Z",
          updatedAt: "2026-08-05T10:00:00Z",
          title: "Alpha",
          preview: "",
        },
      ];
      window.history.replaceState(null, "", "/#/chat/websocket%3Anew-pane");
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string | URL | Request) => {
        if (String(url) === "/api/webui/sidebar-state") {
          return {
            ok: true,
            json: async () => ({
              workbench: {
                version: 1,
                tabs: {
                  "tab:websocket:alpha": {
                    explicit: false,
                    title: "Research",
                    paneKeys: ["websocket:alpha", "websocket:new-pane"],
                    layoutPaneKeys: ["websocket:alpha", "websocket:new-pane"],
                    layout: "columns",
                    splitRatios: [],
                  },
                },
              },
            }),
          };
        }
        return { ok: false, status: 404 };
      }));

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      expect((await screen.findByTestId("pane-grid", {}, { timeout: 5_000 })).children).toHaveLength(2);
      const drawer = await openOverview();
      fireEvent.pointerDown(within(drawer).getByRole("button", {
        name: "Topic actions for New topic",
      }), { button: 0, ctrlKey: false });
      const deletePane = await screen.findByRole("menuitem", { name: "Delete" });
      vi.useFakeTimers();
      try {
        await clickDeleteAction(deletePane);
        await act(async () => { await vi.advanceTimersByTimeAsync(TOAST_ACTION_MS); });
      } finally {
        vi.useRealTimers();
      }
      expect(deleteChatSpy).toHaveBeenCalledWith("websocket:new-pane");
      fireEvent.click(getDrawerButton(drawer, "Alpha"));
      await waitFor(() => expect(window.location.hash).toBe("#/chat/websocket%3Aalpha"));
      expect((await screen.findByTestId("pane-grid")).children).toHaveLength(1);
      expect(screen.getByTestId("pane-grid").firstElementChild)
        .toHaveAttribute("aria-label", "Alpha");
    }
  }, 30_000);

  it("keeps independent chat drafts visible when a docked Files pane has focus", async () => {
    scenario.mockSessions = ["alpha", "beta"].map(chatId => ({
      key: `websocket:${chatId}`, channel: "websocket", chatId,
      createdAt: null, updatedAt: null, title: chatId, preview: "",
      workspaceScope: { project_path: "/workspace", access_mode: "restricted" },
    }));
    window.history.replaceState(null, "", "/#/chat/websocket%3Aalpha");
    mockFetchRoutes({
      "/api/files": { shared_mode: false },
      "/api/webui/sidebar-state": { workbench: { version: 1, tabs: {
        "tab:alpha": { paneKeys: ["websocket:alpha", "websocket:beta"], layout: "columns" },
      } } },
      ...Object.fromEntries(["alpha", "beta"].flatMap(chatId => [
        [`/api/sessions/websocket%3A${chatId}/file-list?path=.`, {
          project_path: "/workspace", path: ".", entries: [{ path: "test.txt", name: "test.txt", kind: "file" }], truncated: false,
        }],
        [`/api/sessions/websocket%3A${chatId}/file-preview?path=test.txt`, {
          project_path: "/workspace", path: "/workspace/test.txt", display_path: "test.txt", content: "Docked reader contents", kind: "text", language: "text", size: 22,
        }],
      ])),
    });
    render(<App />);
    const alpha = await screen.findByRole("textbox", { name: "Message alpha" });
    const beta = await screen.findByRole("textbox", { name: "Message beta" });
    fireEvent.change(alpha, { target: { value: "draft for alpha" } });
    fireEvent.change(beta, { target: { value: "draft for beta" } });
    fireEvent.pointerDown(screen.getByRole("button", { name: "Add pane" }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Files" }));
    await waitFor(() => expect(window.location.hash).toMatch(/^#\/files\//));
    await waitFor(() => expect(screen.getByTestId("pane-grid").children).toHaveLength(3));
    expect(screen.queryByTestId("side-panel-toggle")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message alpha" })).toHaveValue("draft for alpha");
    expect(screen.getByRole("textbox", { name: "Message beta" })).toHaveValue("draft for beta");
    const files = await screen.findByTestId("files-pane");
    const bar = within(screen.getByTestId("topbar-left-capsule"));
    const filesButton = bar.getByRole("button", { name: "Files" });
    expect(filesButton).toHaveAttribute("aria-current", "page");
    expect(bar.getByRole("button", { name: "alpha" })).toBeVisible();
    expect(bar.getByRole("button", { name: "beta" })).toBeVisible();
    expect(screen.queryByTestId("topbar-done-button")).not.toBeInTheDocument();
    fireEvent.keyDown(filesButton, { key: "F2" });
    expect(bar.queryByRole("textbox")).not.toBeInTheDocument();
    const actions = within(screen.getByTestId("topbar-thread-actions"));
    expect(actions.getByRole("button", { name: "Add pane" })).toBeVisible();
    expect(actions.getByRole("button", { name: "Close Files pane" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Minimize .* pane/ })).not.toBeInTheDocument();
    expect(within(files).queryByRole("button", { name: "Project files" })).not.toBeInTheDocument();
    const refresh = within(files).getByRole("button", { name: "Refresh" });
    const hideTree = within(files).getByRole("button", { name: "Hide file tree" });
    expect(refresh.nextElementSibling).toBe(hideTree);
    fireEvent.click(await within(files).findByRole("button", { name: "test.txt" }));
    const reader = await within(files).findByText("Docked reader contents");
    fireEvent.click(hideTree);
    const showTree = within(files).getByRole("button", { name: "Show file tree" });
    expect(showTree.parentElement).toContainElement(within(files).getByRole("tablist"));
    expect(files.querySelector(".files-pane-layout")).toHaveAttribute("data-tree-visible", "false");
    fireEvent.click(showTree);
    expect(files.querySelector(".files-pane-layout")).toHaveAttribute("data-tree-visible", "true");
    fireEvent.click(actions.getByRole("button", { name: "Maximize Files pane" }));
    fireEvent.click(actions.getByRole("button", { name: "Restore pane layout" }));
    fireEvent.pointerDown(alpha);
    await waitFor(() => expect(actions.getByRole("button", { name: "Maximize alpha pane" })).toBeVisible());
    expect(screen.queryByRole("button", { name: /Minimize .* pane/ })).not.toBeInTheDocument();
    fireEvent.pointerDown(reader);
    await waitFor(() => expect(actions.getByRole("button", { name: "Maximize Files pane" })).toBeVisible());
    expect(screen.getAllByRole("button", { name: "Add pane" })).toHaveLength(1);
    expect(reader).toBeInTheDocument();

    fireEvent.click(bar.getByRole("button", { name: "beta" }));
    await waitFor(() => expect(window.location.hash).toBe("#/chat/websocket%3Abeta"));
    expect(bar.getByRole("button", { name: "Rename: beta" })).toHaveAttribute("aria-current", "page");
    expect(filesButton).not.toHaveAttribute("aria-current");
    fireEvent.click(filesButton);
    await waitFor(() => expect(files).toHaveAttribute("data-active", "true"));
    expect(reader).toBeVisible();
    fireEvent.click(bar.getByRole("button", { name: "Close Files pane" }));
    await waitFor(() => expect(screen.queryByTestId("files-pane")).not.toBeInTheDocument());
    expect(bar.queryByRole("button", { name: "Files" })).not.toBeInTheDocument();
    expect(alpha).toHaveValue("draft for alpha");
    expect(beta).toHaveValue("draft for beta");
  });
});
