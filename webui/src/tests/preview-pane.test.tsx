import { useRef, useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PreviewPane } from "@/components/PreviewPane";
import { useFilePreviewResize } from "@/hooks/useFilePreviewResize";
import { FilePreviewStore, useFilePreviewState } from "@/hooks/useFilePreviewState";

describe("preview tabs", () => {
  it("reuses a gateway-resolved file without merging same-named files or sessions", () => {
    const store = new FilePreviewStore();
    store.open("a", "reports/REPORT.md");
    store.resolveFile("a", "reports/REPORT.md", "/workspace/reports/REPORT.md");
    store.open("a", "/workspace/reports/./details.md");
    store.resolveFile("a", "/workspace/reports/./details.md", "/workspace/reports/details.md");
    store.update("a", { width: 620 });
    store.open("a", "/workspace/reports/./REPORT.md");
    store.resolveFile("a", "/workspace/reports/./REPORT.md", "/workspace/reports/REPORT.md");
    expect(store.get("a").tabs.map(tab => tab.value)).toEqual([
      "reports/REPORT.md", "/workspace/reports/./details.md",
    ]);
    expect(store.get("a")).toMatchObject({ activeId: "file:reports/REPORT.md", width: 620 });
    store.open("a", "archive/REPORT.md");
    store.resolveFile("a", "archive/REPORT.md", "/workspace/archive/REPORT.md");
    store.open("b", "reports/REPORT.md");
    store.resolveFile("b", "reports/REPORT.md", "/workspace/reports/REPORT.md");
    expect(store.get("a").tabs).toHaveLength(3);
    expect(store.get("b").tabs).toHaveLength(1);
  });

  it("deduplicates targets, keeps selection and width per session, and closes neighboring tabs", () => {
    const store = new FilePreviewStore();
    const storage = vi.spyOn(Storage.prototype, "setItem");
    store.open("a", "chart.png");
    store.open("a", "index.html");
    store.open("a", "data.json");
    store.update("a", { width: 620 });
    store.open("a", "index.html");
    expect(store.get("a").tabs).toHaveLength(3);
    expect(store.get("a").activeId).toBe("file:index.html");
    store.closeTab("a", "file:chart.png");
    expect(store.get("a").activeId).toBe("file:index.html");
    store.closeTab("a", "file:index.html");
    expect(store.get("a").activeId).toBe("file:data.json");
    store.select("a", "missing");
    store.closeTab("a", "missing");
    expect(store.get("a").activeId).toBe("file:data.json");
    store.open("b", "other.txt");
    expect(store.get("a").width).toBe(620);
    store.closeTab("a", "file:data.json");
    expect(store.get("a")).toMatchObject({ tabs: [], activeId: null, width: 620 });
    expect(store.get("b").tabs).toHaveLength(1);
    store.open("a", "chart.png");
    store.close("a");
    expect(store.get("a")).toMatchObject({ tabs: [], activeId: null, width: 620 });
    store.delete("b");
    store.clear();
    expect(store.get("a").tabs).toEqual([]);
    expect(store.get("b").tabs).toEqual([]);
    expect(storage).not.toHaveBeenCalled();
    storage.mockRestore();
  });

  it("keeps one shell, supports keyboard tabs and close buttons, and never reloads the same tab", async () => {
    const store = new FilePreviewStore();
    store.open("a", "chart.png");
    store.open("a", "index.html");
    store.open("a", "data.json");
    function View() {
      const { state, selectTab, closeTab, closeAll } = useFilePreviewState("a", store);
      return state.visible ? <PreviewPane tabs={state.tabs} activeId={state.activeId} width={544}
        isClosing={false} onSelect={selectTab} onCloseTab={closeTab} onCloseAll={closeAll} onResizeStart={() => {}}>
        <p>{state.activeId}</p>
      </PreviewPane> : null;
    }
    render(<View />);
    const shell = screen.getByTestId("preview-pane");
    const highlight = screen.getByTestId("preview-tabs-selection-highlight");
    expect(highlight).toHaveAttribute("data-active-id", "file:data.json");
    expect(highlight).toHaveClass("sidebar-selection-highlight", "bg-[var(--control-active-fill)]");
    await waitFor(() => expect(shell.style.getPropertyValue("--file-preview-slot-width")).toBe("544px"));
    fireEvent.click(screen.getByRole("tab", { name: "chart.png" }));
    expect(screen.getByTestId("preview-pane")).toBe(shell);
    expect(screen.getByTestId("preview-tabs-selection-highlight")).toBe(highlight);
    expect(highlight).toHaveAttribute("data-active-id", "file:chart.png");
    expect(shell.style.getPropertyValue("--file-preview-slot-width")).toBe("544px");
    expect(screen.getByRole("tabpanel")).toHaveTextContent("file:chart.png");
    fireEvent.keyDown(screen.getByRole("tab", { name: "chart.png" }), { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "index.html" })).toHaveFocus();
    expect(screen.getByRole("tab", { name: "index.html" })).toHaveAttribute("aria-selected", "true");
    act(() => store.open("a", "index.html"));
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    fireEvent.keyDown(screen.getByRole("tab", { name: "index.html" }), { key: "Delete" });
    expect(screen.queryByRole("tab", { name: "index.html" })).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "data.json" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Close chart.png" }));
    expect(screen.getByRole("tab", { name: "data.json" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("button", { name: "Close preview pane" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close all" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close data.json" }));
    // Closing the last tab shows the empty state instead of hiding the panel.
    expect(screen.getByTestId("preview-pane")).toBeInTheDocument();
    expect(screen.getByText("No open files")).toBeInTheDocument();
    expect(screen.queryByRole("tabpanel")).not.toBeInTheDocument();
  });

  it("starts hidden, can open empty, and hides without clearing tabs, selection, or width", () => {
    const store = new FilePreviewStore();
    expect(store.get("a")).toMatchObject({ visible: false, tabs: [], activeId: null, width: 544 });
    store.show("a");
    expect(store.get("a")).toMatchObject({ visible: true, tabs: [], activeId: null });
    store.hide("a");
    expect(store.get("a")).toMatchObject({ visible: false });

    store.open("a", "one.md");
    store.open("a", "two.md");
    store.update("a", { width: 620 });
    expect(store.get("a")).toMatchObject({ visible: true, activeId: "file:two.md" });
    store.hide("a");
    expect(store.get("a")).toMatchObject({
      visible: false,
      tabs: [{ id: "file:one.md", value: "one.md" }, { id: "file:two.md", value: "two.md" }],
      activeId: "file:two.md",
      width: 620,
    });
    // Reopening the already-selected tab still reveals the panel.
    store.open("a", "two.md");
    expect(store.get("a")).toMatchObject({ visible: true, activeId: "file:two.md", tabs: [{ id: "file:one.md", value: "one.md" }, { id: "file:two.md", value: "two.md" }] });
    store.hide("a");
    store.show("a");
    expect(store.get("a")).toMatchObject({ visible: true, activeId: "file:two.md" });
  });

  it("keeps visibility on closeTab, clears only tabs on closeAll, and isolates sessions", () => {
    const store = new FilePreviewStore();
    store.open("a", "one.md");
    store.open("a", "two.md");
    store.update("a", { width: 620 });
    store.closeTab("a", "file:two.md");
    expect(store.get("a")).toMatchObject({
      visible: true,
      tabs: [{ id: "file:one.md", value: "one.md" }],
      activeId: "file:one.md",
      width: 620,
    });
    // Closing the last tab leaves an open, empty panel with its width intact.
    store.closeTab("a", "file:one.md");
    expect(store.get("a")).toMatchObject({ visible: true, tabs: [], activeId: null, width: 620 });

    store.show("b");
    store.open("b", "other.md");
    expect(store.get("a")).toMatchObject({ visible: true, tabs: [] });
    expect(store.get("b")).toMatchObject({ visible: true, tabs: [{ id: "file:other.md", value: "other.md" }] });
    store.closeAll("b");
    expect(store.get("b")).toMatchObject({ visible: true, tabs: [], activeId: null });
    store.hide("b");
    store.closeAll("a");
    expect(store.get("a")).toMatchObject({ visible: true, tabs: [], activeId: null });
    store.close("a");
    expect(store.get("a")).toMatchObject({ visible: true, tabs: [], activeId: null });
    expect(store.get("b")).toMatchObject({ visible: false, tabs: [], activeId: null });
  });

  it("renders an empty panel with a Files heading and no tablist when no tab is active", () => {
    const { rerender } = render(
      <PreviewPane tabs={[]} activeId={null} width={544} isClosing={false} onSelect={() => {}} onCloseTab={() => {}} onCloseAll={() => {}} onResizeStart={() => {}}>
        {null}
      </PreviewPane>,
    );
    expect(screen.getByTestId("preview-pane")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Files" })).toBeInTheDocument();
    expect(screen.getByText("No open files")).toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByRole("tabpanel")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close all" })).not.toBeInTheDocument();

    rerender(
      <PreviewPane tabs={[{ id: "file:one.md", value: "one.md" }]} activeId="file:one.md" width={544} isClosing={false} onSelect={() => {}} onCloseTab={() => {}} onCloseAll={() => {}} onResizeStart={() => {}}>
        <p>One</p>
      </PreviewPane>,
    );
    expect(screen.getByRole("tabpanel")).toHaveTextContent("One");
    expect(screen.queryByText("No open files")).not.toBeInTheDocument();
  });

  it("reveals the whole active tab including its close button after the tab strip resizes", () => {
    let resize: (() => void) | undefined;
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resize = callback; }
      observe = observe;
      disconnect = disconnect;
    });
    try {
      const tab = { id: "file:chart.png", value: "chart.png" };
      const view = render(<PreviewPane tabs={[tab]} activeId={tab.id} width={544} isClosing={false}
        onSelect={() => {}} onCloseTab={() => {}} onCloseAll={() => {}} onResizeStart={() => {}}>
        <p>Preview</p>
      </PreviewPane>);
      const wholeTab = screen.getByRole("tab", { name: "chart.png" }).parentElement!;
      const reveal = vi.fn();
      wholeTab.scrollIntoView = reveal;
      expect(wholeTab).toContainElement(screen.getByRole("button", { name: "Close chart.png" }));
      expect(observe).toHaveBeenCalledWith(screen.getByRole("tablist"));
      act(() => resize?.());
      expect(reveal).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
      view.unmount();
      expect(disconnect).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("moves focus into narrow overlay previews and shows the empty state on last tab close", () => {
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: 640, configurable: true });
    try {
      const store = new FilePreviewStore();
      function Harness() {
        const { state, openFile, selectTab, closeTab, closeAll, hidePreview } = useFilePreviewState("a", store);
        return (
          <div>
            <button type="button" onClick={() => openFile("notes.md")}>Open notes.md</button>
            <button type="button" onClick={hidePreview}>Hide panel</button>
            {state.visible ? (
              <PreviewPane
                tabs={state.tabs}
                activeId={state.activeId}
                width={544}
                isClosing={false}
                onSelect={selectTab}
                onCloseTab={closeTab}
                onCloseAll={closeAll}
                onResizeStart={() => {}}
              >
                <p>Preview body</p>
              </PreviewPane>
            ) : null}
          </div>
        );
      }

      render(<Harness />);
      const trigger = screen.getByRole("button", { name: "Open notes.md" });
      trigger.focus();
      fireEvent.click(trigger);

      expect(screen.getByRole("tab", { name: "notes.md" })).toHaveFocus();

      fireEvent.click(screen.getByRole("button", { name: "Close notes.md" }));
      expect(screen.getByTestId("preview-pane")).toBeInTheDocument();
      expect(screen.getByText("No open files")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Hide panel" }));
      expect(screen.queryByTestId("preview-pane")).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
    } finally {
      Object.defineProperty(window, "innerWidth", { value: originalInnerWidth, configurable: true });
    }
  });

  it("defers focus restoration until narrow overlay close animation ends and opener becomes visible again", () => {
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: 640, configurable: true });
    try {
      function NarrowAnimatedHarness({ phase }: { phase: "closed" | "open" | "closing" }) {
        const covered = phase !== "closed";
        return (
          <div>
            <div style={{ visibility: covered ? "hidden" : "visible" }}>
              <button type="button">Open report.md</button>
            </div>
            {covered ? (
              <PreviewPane
                tabs={[{ id: "file:report.md", value: "report.md" }]}
                activeId="file:report.md"
                width={544}
                isClosing={phase === "closing"}
                onSelect={() => {}}
                onCloseTab={() => {}}
                onCloseAll={() => {}}
                onResizeStart={() => {}}
              >
                <p>Report body</p>
              </PreviewPane>
            ) : null}
          </div>
        );
      }

      const { rerender } = render(<NarrowAnimatedHarness phase="closed" />);
      const trigger = screen.getByRole("button", { name: "Open report.md" });
      trigger.focus();
      expect(trigger).toHaveFocus();

      rerender(<NarrowAnimatedHarness phase="open" />);
      expect(screen.getByRole("tab", { name: "report.md" })).toHaveFocus();

      rerender(<NarrowAnimatedHarness phase="closing" />);
      expect(trigger).not.toHaveFocus();

      rerender(<NarrowAnimatedHarness phase="closed" />);
      expect(screen.queryByTestId("preview-pane")).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
    } finally {
      Object.defineProperty(window, "innerWidth", { value: originalInnerWidth, configurable: true });
    }
  });

  it("supports WAI-ARIA keyboard resizing and ignores non-primary or mismatched pointers", () => {
    function ResizableHarness() {
      const shellRef = useRef<HTMLDivElement>(null);
      const [storedWidth, setStoredWidth] = useState(500);
      const { width, panelRef, startResize } = useFilePreviewResize(shellRef, true, storedWidth, setStoredWidth);
      return (
        <div ref={shellRef} data-testid="shell">
          <PreviewPane
            tabs={[{ id: "file:app.ts", value: "app.ts" }]}
            activeId="file:app.ts"
            width={width}
            isClosing={false}
            onSelect={() => {}}
            onCloseTab={() => {}}
            onCloseAll={() => {}}
            panelRef={panelRef}
            onResizeStart={startResize}
          >
            <p>Code</p>
          </PreviewPane>
        </div>
      );
    }

    render(<ResizableHarness />);
    const shell = screen.getByTestId("shell");
    shell.getBoundingClientRect = () => new DOMRect(0, 0, 1280, 800);
    fireEvent(window, new Event("resize"));

    const separator = screen.getByRole("separator", { name: "Resize file preview" });
    expect(separator).toHaveAttribute("aria-orientation", "vertical");
    expect(separator).toHaveAttribute("aria-valuemin", "360");
    expect(separator).toHaveAttribute("aria-valuemax", "860");
    expect(separator).toHaveAttribute("aria-valuenow", "500");

    fireEvent.keyDown(separator, { key: "ArrowLeft" });
    expect(separator).toHaveAttribute("aria-valuenow", "524");
    fireEvent.keyDown(separator, { key: "ArrowRight" });
    expect(separator).toHaveAttribute("aria-valuenow", "500");
    fireEvent.keyDown(separator, { key: "Home" });
    expect(separator).toHaveAttribute("aria-valuenow", "360");
    fireEvent.keyDown(separator, { key: "End" });
    expect(separator).toHaveAttribute("aria-valuenow", "860");

    fireEvent.pointerDown(separator, { button: 2, pointerId: 10, clientX: 700 });
    expect(document.body.style.cursor).not.toBe("col-resize");
    fireEvent.pointerMove(window, { pointerId: 10, clientX: 600 });
    expect(separator).toHaveAttribute("aria-valuenow", "860");

    fireEvent.pointerDown(separator, { button: 0, pointerId: 1, clientX: 780 });
    expect(document.body.style.cursor).toBe("col-resize");
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 500 });
    fireEvent.pointerUp(window, { pointerId: 2, clientX: 500 });
    expect(document.body.style.cursor).toBe("col-resize");
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 680 });
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 680 });
    expect(document.body.style.cursor).toBe("");
    expect(separator).toHaveAttribute("aria-valuenow", "600");
  });
});
