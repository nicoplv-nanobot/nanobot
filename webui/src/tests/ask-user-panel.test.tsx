import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AskUserPanel } from "@/components/thread/AskUserPanel";
import type { AskUserStore } from "@/lib/ask-user-store";
import { ToastProvider } from "@/components/ui/toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { AskUserState } from "../../../packages/client-events/ask-user";

const harness = vi.hoisted(() => ({
  store: null as AskUserStore | null,
  respond: null as ReturnType<typeof vi.fn> | null,
}));

vi.mock("@/providers/ClientProvider", async () => {
  const { AskUserStore } = await import("@/lib/ask-user-store");
  const store = new AskUserStore();
  const respond = vi.fn();
  harness.store = store;
  harness.respond = respond;
  return {
    useClient: () => ({
      client: { askUser: store, respondAskUser: respond },
      token: "test",
    }),
  };
});

const mocks = {
  get store(): AskUserStore {
    if (!harness.store) throw new Error("AskUserPanel mock not initialized");
    return harness.store;
  },
  get respondAskUser(): ReturnType<typeof vi.fn> {
    if (!harness.respond) throw new Error("AskUserPanel mock not initialized");
    return harness.respond;
  },
};

const CHAT_ID = "chat-ask-user";
const PROMPT_ID = "prompt-1";
const TURN_ID = "turn-1";

function pendingState(revision = 1): AskUserState {
  return {
    chat_id: CHAT_ID,
    revision,
    pending: {
      prompt_id: PROMPT_ID,
      turn_id: TURN_ID,
      questions: [
        {
          id: "scope",
          header: "Scope",
          question: "What should the release notes cover?",
          options: [
            { id: "o1", label: "User-facing changes", description: "Keep the notes short.", recommended: true },
            { id: "o2", label: "All changes", description: null, recommended: false },
          ],
        },
        {
          id: "audience",
          header: "Audience",
          question: "Who will read these notes?",
          options: [],
        },
      ],
    },
  };
}

function renderPanel() {
  return render(
    <ToastProvider scopeKey={CHAT_ID}>
      <TooltipProvider>
        <AskUserPanel chatId={CHAT_ID} active onPromptClosed={vi.fn()} />
      </TooltipProvider>
    </ToastProvider>,
  );
}

function seedPending() {
  act(() => { mocks.store.applyAttach(pendingState()); });
}

beforeEach(() => {
  mocks.store.clear();
  mocks.respondAskUser.mockReset();
  mocks.respondAskUser.mockResolvedValue({ accepted: true, prompt_id: PROMPT_ID, outcome: "answered" });
});

afterEach(cleanup);

describe("AskUserPanel", () => {
  it("renders the first question, blocks Next until answered, and steps through", async () => {
    const user = userEvent.setup();
    const view = renderPanel();
    seedPending();

    expect(screen.getByText("Asking a question")).toBeInTheDocument();
    expect(screen.getAllByText("1 of 2")).toHaveLength(2);
    expect(screen.getByText("What should the release notes cover?")).toBeInTheDocument();
    expect(screen.getByText("Recommended")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();

    await user.click(screen.getByLabelText(/User-facing changes/));
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Next" }));

    expect(screen.getAllByText("2 of 2")).toHaveLength(2);
    expect(screen.getByText("Who will read these notes?")).toBeInTheDocument();
    expect(screen.queryByText("What should the release notes cover?")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByText("What should the release notes cover?")).toBeInTheDocument();
    expect(screen.getByLabelText(/User-facing changes/)).toBeChecked();
    view.unmount();
  });

  it("keeps the same bottom inset as the composer surface", () => {
    renderPanel();
    seedPending();

    const panel = screen.getByTestId("ask-user-panel");
    // Mirrors ThreadComposer's non-hero form padding (pb-0 sm:pb-1.5), so
    // the panel and composer bottoms align in the composer dock.
    expect(panel.classList.contains("sm:mb-1.5")).toBe(true);
    expect(panel.classList.contains("mb-3")).toBe(false);
  });

  it("submits every answer once, in question order", async () => {
    const user = userEvent.setup();
    renderPanel();
    seedPending();

    await user.click(screen.getByLabelText(/All changes/));
    await user.click(screen.getByRole("button", { name: "Next" }));
    const field = screen.getByLabelText("Your answer");
    await user.type(field, "People upgrading from the previous release.");
    await user.click(screen.getByRole("button", { name: "Submit" }));

    await waitFor(() => {
      expect(mocks.respondAskUser).toHaveBeenCalledTimes(1);
    });
    expect(mocks.respondAskUser).toHaveBeenCalledWith(
      CHAT_ID, TURN_ID, PROMPT_ID, "submit",
      [
        { id: "scope", option_id: "o2" },
        { id: "audience", text: "People upgrading from the previous release." },
      ],
    );
  });

  it("shows a borderless custom text box with the custom-answer placeholder, and focusing it selects it", async () => {
    const user = userEvent.setup();
    renderPanel();
    seedPending();

    const field = screen.getByLabelText("Your answer");
    expect(field).toBeInTheDocument();
    expect(field).toHaveAttribute("placeholder", "Type a custom answer...");
    expect(field.className).toContain("border-transparent");
    expect(field.className).toContain("bg-transparent");
    const customRadio = screen.getByLabelText("Type a custom answer...");
    expect(customRadio).not.toBeChecked();

    await user.click(field);
    expect(customRadio).toBeChecked();
    await user.type(field, "Just the highlights.");
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();
  });

  it("keeps the custom text when another option is chosen, and reselects it on refocus", async () => {
    const user = userEvent.setup();
    renderPanel();
    seedPending();

    const field = screen.getByLabelText("Your answer");
    const customRadio = screen.getByLabelText("Type a custom answer...");
    await user.type(field, "Just the highlights.");
    expect(customRadio).toBeChecked();

    await user.click(screen.getByLabelText(/All changes/));
    expect(customRadio).not.toBeChecked();
    expect(field).toHaveValue("Just the highlights.");
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();

    await user.click(field);
    expect(customRadio).toBeChecked();
    expect(field).toHaveValue("Just the highlights.");
  });

  it("shows option descriptions immediately, without a details button or numbers", async () => {
    renderPanel();
    seedPending();

    expect(screen.queryByRole("button", { name: "Details" })).not.toBeInTheDocument();
    expect(screen.getByText("Keep the notes short.")).toBeInTheDocument();
    expect(screen.queryByText(/^1$/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^2$/)).not.toBeInTheDocument();
  });

  it("selects an option by clicking its description", async () => {
    const user = userEvent.setup();
    renderPanel();
    seedPending();

    await user.click(screen.getByText("Keep the notes short."));
    expect(screen.getByLabelText(/User-facing changes/)).toBeChecked();
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();
  });

  it("selects the custom answer by clicking the custom row", async () => {
    const user = userEvent.setup();
    renderPanel();
    seedPending();

    const customRadio = screen.getByLabelText("Type a custom answer...");
    const row = customRadio.closest("div");
    expect(row).not.toBeNull();
    await user.click(row as HTMLElement);
    expect(customRadio).toBeChecked();
    expect(document.activeElement).toBe(screen.getByLabelText("Your answer"));
  });

  it("selects an option with a digit key", async () => {
    const user = userEvent.setup();
    renderPanel();
    seedPending();

    const firstRadio = screen.getByLabelText(/User-facing changes/);
    firstRadio.focus();
    await user.keyboard("2");
    expect(screen.getByLabelText(/All changes/)).toBeChecked();
  });

  it("confirms dismissal when edits exist, then dismisses without answers", async () => {
    const user = userEvent.setup();
    renderPanel();
    seedPending();

    await user.click(screen.getByLabelText(/User-facing changes/));
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.getByText("Discard your answers and dismiss this question?")).toBeInTheDocument();
    expect(mocks.respondAskUser).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Dismiss anyway" }));
    await waitFor(() => {
      expect(mocks.respondAskUser).toHaveBeenCalledWith(CHAT_ID, TURN_ID, PROMPT_ID, "dismiss");
    });
  });

  it("keeps edits and shows an inline error when submission fails", async () => {
    const user = userEvent.setup();
    mocks.respondAskUser.mockRejectedValueOnce(new Error("offline"));
    renderPanel();
    seedPending();

    await user.click(screen.getByLabelText(/User-facing changes/));
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.type(screen.getByLabelText("Your answer"), "Maintainers.");
    await user.click(screen.getByRole("button", { name: "Submit" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    expect(screen.getByText("Could not send your answers. Check your connection and try again.")).toBeInTheDocument();
    expect(screen.getByLabelText("Your answer")).toHaveValue("Maintainers.");
  });

  it("renders nothing when no prompt is pending", () => {
    renderPanel();
    expect(screen.queryByTestId("ask-user-panel")).not.toBeInTheDocument();
  });

  it("unmounts when the prompt closes", () => {
    const view = renderPanel();
    seedPending();
    expect(screen.getByTestId("ask-user-panel")).toBeInTheDocument();
    act(() => {
      mocks.store.applyLive({ chat_id: CHAT_ID, revision: 2, pending: null, closed_prompt_id: PROMPT_ID, outcome: "answered" });
    });
    expect(screen.queryByTestId("ask-user-panel")).not.toBeInTheDocument();
    view.unmount();
  });
});
