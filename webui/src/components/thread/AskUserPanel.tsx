import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import { ArrowRight, ChevronLeft } from "@/icons";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/toast";
import { useClient } from "@/providers/ClientProvider";
import { useAskUser } from "@/hooks/useAskUser";
import type { AskUserSnapshot } from "@/lib/ask-user-store";
import type { AskUserAnswer, AskUserQuestion } from "../../../../packages/client-events/ask-user";
import { validateAskUserAnswers } from "../../../../packages/client-events/ask-user";
import { cn } from "@/lib/utils";

function answerFor(draft: AskUserSnapshot["draft"], questionId: string): AskUserAnswer | undefined {
  return draft.answers[questionId];
}

function isAnswered(draft: AskUserSnapshot["draft"], question: AskUserQuestion): boolean {
  const answer = answerFor(draft, question.id);
  if (!answer) return false;
  return "option_id" in answer ? true : answer.text.trim().length > 0;
}

/** Multi-step question card rendered at the bottom of the composer stack, in place of the composer while a prompt is pending. */
export function AskUserPanel({
  chatId, active, onPromptClosed,
}: {
  chatId: string | null | undefined;
  active: boolean;
  onPromptClosed?: () => void;
}) {
  const { t } = useTranslation("common");
  const { client } = useClient();
  const showToast = useToast();
  const snapshot = useAskUser(chatId);
  const pending = snapshot.state?.pending ?? null;
  const draft = snapshot.draft;

  const [step, setStep] = useState(0);
  const [confirmDismiss, setConfirmDismiss] = useState(false);
  const headingId = useId();
  const lastPromptIdRef = useRef<string | null>(null);
  // Custom text kept in state (not in the draft answer) so switching to a
  // preset option never erases what was typed; the draft only changes
  // which answer is selected.
  const [customTexts, setCustomTexts] = useState<Record<string, string>>({});
  const firstControlRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const setFirstControl = useCallback((node: HTMLInputElement | HTMLTextAreaElement | null) => {
    firstControlRef.current = node;
  }, []);

  const promptId = pending?.prompt_id ?? null;

  // Reset wizard state when a new prompt arrives; announce closure so the
  // composer can take focus back.
  useEffect(() => {
    if (promptId && promptId !== lastPromptIdRef.current) {
      lastPromptIdRef.current = promptId;
      setStep(0);
      setConfirmDismiss(false);
      setCustomTexts({});
    } else if (!promptId && lastPromptIdRef.current) {
      lastPromptIdRef.current = null;
      if (active) onPromptClosed?.();
    }
  }, [promptId, active, onPromptClosed]);

  useEffect(() => {
    if (!promptId || !active) return;
    firstControlRef.current?.focus({ preventScroll: true });
  }, [promptId, active, step]);

  const questions = pending ? pending.questions : [];
  const question: AskUserQuestion = questions[Math.min(step, Math.max(questions.length - 1, 0))] ?? {
    id: "", header: "", question: "", options: [],
  };
  const currentAnswer = answerFor(draft, question.id);
  const currentAnswered = isAnswered(draft, question);
  const lastStep = step >= questions.length - 1;
  const busy = draft.submitting;
  const hasEdits = Object.keys(draft.answers).length > 0;

  const setAnswer = useCallback((answer: AskUserAnswer) => {
    if (!chatId) return;
    client.askUser.setAnswer(chatId, answer);
  }, [client, chatId]);

  const selectOption = useCallback((optionId: string) => {
    setAnswer({ id: question.id, option_id: optionId });
  }, [question.id, setAnswer]);

  const customText = customTexts[question.id] ?? "";
  const customSelected = !!currentAnswer && "text" in currentAnswer;
  const customTextRef = useRef<HTMLTextAreaElement | null>(null);

  const selectCustom = useCallback(() => {
    setAnswer({ id: question.id, text: customText });
  }, [question.id, setAnswer, customText]);

  const updateCustomText = useCallback((value: string) => {
    setCustomTexts((previous) => ({ ...previous, [question.id]: value }));
    setAnswer({ id: question.id, text: value });
  }, [question.id, setAnswer]);

  const focusCustomText = useCallback(() => {
    if (!customSelected) selectCustom();
  }, [customSelected, selectCustom]);

  const advance = useCallback(() => {
    if (!currentAnswered || busy) return;
    if (!lastStep) setStep((value) => Math.min(value + 1, questions.length - 1));
  }, [busy, currentAnswered, lastStep, questions.length]);

  const submit = useCallback(async () => {
    if (busy || !pending || !chatId) return;
    const answers = questions.map((item) => draft.answers[item.id]).filter((item): item is AskUserAnswer => !!item);
    const check = validateAskUserAnswers(pending, answers);
    if (!check.ok) {
      client.askUser.setError(chatId, "askUser.answerRequired");
      return;
    }
    client.askUser.setSubmitting(chatId, true);
    try {
      await client.respondAskUser(chatId, pending.turn_id, pending.prompt_id, "submit", answers);
    } catch {
      client.askUser.setSubmitting(chatId, false);
      client.askUser.setError(chatId, "askUser.sendFailed");
      showToast?.({ tone: "error", message: t("askUser.sendFailed") });
    }
  }, [busy, chatId, client, draft, pending, questions, showToast, t]);

  const dismiss = useCallback(async () => {
    if (busy || !pending || !chatId) return;
    client.askUser.setSubmitting(chatId, true);
    try {
      await client.respondAskUser(chatId, pending.turn_id, pending.prompt_id, "dismiss");
    } catch {
      client.askUser.setSubmitting(chatId, false);
      client.askUser.setError(chatId, "askUser.dismissFailed");
      showToast?.({ tone: "error", message: t("askUser.dismissFailed") });
    }
  }, [busy, chatId, client, pending, showToast, t]);

  const requestDismiss = useCallback(() => {
    if (busy) return;
    if (hasEdits) setConfirmDismiss(true);
    else void dismiss();
  }, [busy, dismiss, hasEdits]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const inText = target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement && target.type !== "radio";
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      if (lastStep) void submit();
      else advance();
      return;
    }
    if (event.key === "Escape") {
      if (confirmDismiss) {
        event.preventDefault();
        setConfirmDismiss(false);
      } else {
        event.preventDefault();
        requestDismiss();
      }
      return;
    }
    if (inText || busy) return;
    if (/^[1-9]$/.test(event.key)) {
      const index = Number(event.key) - 1;
      const option = question.options[index];
      if (option) {
        event.preventDefault();
        selectOption(option.id);
        return;
      }
      if (question.options.length > 0 && index === question.options.length) {
        event.preventDefault();
        selectCustom();
      }
      return;
    }
    if (event.key === "Enter" && !target.closest("button")) {
      event.preventDefault();
      if (lastStep) void submit();
      else advance();
    }
  };

  if (!pending || !chatId) return null;

  const progressLabel = t("askUser.progress", { current: step + 1, total: questions.length });
  const groupName = `${pending.prompt_id}:${question.id}`;

  const renderOptionRow = (option: AskUserQuestion["options"][number], index: number) => {
    const checked = currentAnswer && "option_id" in currentAnswer && currentAnswer.option_id === option.id;
    const optionId = `${groupName}:${option.id}`;
    // The whole row is the label, so clicking anywhere on it — label text,
    // description, or padding — selects the option, matching the row hover.
    return (
      <label
        key={option.id}
        htmlFor={optionId}
        className={cn(
          "flex cursor-pointer items-start gap-3 rounded-control px-3 py-2.5 text-start transition-colors duration-150 has-focus-visible:ring-1 has-focus-visible:ring-inset has-focus-visible:ring-ring motion-reduce:transition-none",
          checked ? "bg-foreground/[0.05]" : "hover:bg-foreground/[0.055]",
          busy && "cursor-not-allowed opacity-60",
        )}
      >
        <input
          ref={index === 0 ? setFirstControl : undefined}
          id={optionId}
          type="radio"
          name={groupName}
          value={option.id}
          checked={checked}
          disabled={busy}
          onChange={() => selectOption(option.id)}
          className="mt-0.5 h-4 w-4 shrink-0 accent-foreground"
        />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="min-w-0 text-sm font-medium leading-snug [overflow-wrap:anywhere]">{option.label}</span>
            {option.recommended ? (
              <span className="shrink-0 text-xs text-muted-foreground">{t("askUser.recommended")}</span>
            ) : null}
          </span>
          {option.description ? (
            <span className="block pt-1.5 text-sm leading-snug text-muted-foreground [overflow-wrap:anywhere]">
              {option.description}
            </span>
          ) : null}
        </span>
      </label>
    );
  };

  const renderCustomRow = () => (
    // Borderless text box beside its radio, styled like a preset answer:
    // no background or outline of its own, only the row hover/selected
    // tint and the radio. Focusing it selects the custom answer, and
    // switching to a preset option leaves `customText` untouched, so
    // coming back restores both the text and the selection.
    <div
      onClick={() => {
        if (busy) return;
        focusCustomText();
        customTextRef.current?.focus({ preventScroll: true });
      }}
      className={cn(
        "flex flex-wrap items-start gap-x-3 gap-y-2 rounded-control px-3 py-2.5 text-start transition-colors duration-150 has-focus-visible:ring-1 has-focus-visible:ring-inset has-focus-visible:ring-ring motion-reduce:transition-none",
        customSelected ? "bg-foreground/[0.05]" : "hover:bg-foreground/[0.055]",
        busy && "cursor-not-allowed opacity-60",
      )}
    >
      <input
        type="radio"
        name={groupName}
        value="__custom__"
        checked={customSelected}
        disabled={busy}
        onChange={selectCustom}
        aria-label={t("askUser.customPlaceholder")}
        className="mt-1 h-4 w-4 shrink-0 accent-foreground"
      />
      <Textarea
        ref={customTextRef}
        value={customText}
        onChange={(event) => updateCustomText(event.target.value)}
        onFocus={focusCustomText}
        disabled={busy}
        rows={1}
        placeholder={t("askUser.customPlaceholder")}
        aria-label={t("askUser.customLabel")}
        className="min-h-0 min-w-[10rem] flex-1 resize-none border-transparent bg-transparent px-0 py-1 text-sm font-medium leading-snug shadow-none placeholder:text-muted-foreground focus-visible:bg-transparent focus-visible:outline-none focus-visible:ring-0"
      />
    </div>
  );

  const renderTextOnly = () => (
    <div>
      <label htmlFor={`${groupName}:text`} className="sr-only">{t("askUser.customLabel")}</label>
      <Textarea
        ref={setFirstControl}
        id={`${groupName}:text`}
        value={customText}
        onChange={(event) => updateCustomText(event.target.value)}
        disabled={busy}
        placeholder={t("askUser.customPlaceholder")}
        rows={3}
      />
    </div>
  );

  const errorKey = draft.error;

  return (
    // Bottom inset mirrors ThreadComposer's non-hero form (pb-0 sm:pb-1.5)
    // so the panel's bottom edge sits exactly where the composer surface's
    // does in the same dock; the dock's own padding-bottom applies to both.
    <section
      role="dialog"
      aria-modal="false"
      aria-labelledby={headingId}
      aria-label={t("askUser.panelLabel")}
      data-testid="ask-user-panel"
      onKeyDown={handleKeyDown}
      className="thread-composer-surface liquid-glass-surface mx-auto w-full max-w-[var(--composer-content-width,49.5rem)] rounded-panel border border-[var(--liquid-glass-edge)] p-4 sm:mb-1.5"
    >
      <p aria-live="polite" className="sr-only">{progressLabel}</p>
      <header className="mb-3 flex items-baseline justify-between gap-3">
        <h2 id={headingId} className="text-sm font-semibold leading-snug">
          {t("askUser.title")}
          {question.header ? <span className="ms-2 font-normal text-muted-foreground">{question.header}</span> : null}
        </h2>
        <span aria-hidden="true" className="shrink-0 text-xs text-muted-foreground">{progressLabel}</span>
      </header>

      <p className="mb-3 text-pretty text-[15px] leading-relaxed">{question.question}</p>

      <div role="radiogroup" aria-label={question.question} className="flex flex-col gap-2">
        {question.options.length > 0
          ? question.options.map(renderOptionRow)
          : renderTextOnly()}
        {question.options.length > 0 ? renderCustomRow() : null}
      </div>

      {errorKey ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {t(errorKey as "askUser.answerRequired" | "askUser.sendFailed" | "askUser.dismissFailed")}
        </p>
      ) : null}

      {confirmDismiss ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-control bg-destructive/[0.04] px-3 py-2.5">
          <p className="text-sm leading-snug">{t("askUser.dismissConfirm")}</p>
          <div className="flex gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setConfirmDismiss(false)}>
              {t("askUser.keepAnswering")}
            </Button>
            <Button type="button" variant="destructive" size="sm" disabled={busy} onClick={() => void dismiss()}>
              {t("askUser.dismissConfirmAction")}
            </Button>
          </div>
        </div>
      ) : (
        <footer className="mt-4 flex items-center justify-between gap-3">
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={requestDismiss}>
            {t("askUser.dismiss")}
          </Button>
          <span className="sr-only">{t("askUser.waiting")}</span>
          <div className="flex gap-2">
            {step > 0 ? (
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setStep((value) => Math.max(0, value - 1))}>
                <ChevronLeft className="h-4 w-4 rtl:rotate-180" aria-hidden />
                {t("askUser.back")}
              </Button>
            ) : null}
            {lastStep ? (
              <Button type="button" size="sm" disabled={!currentAnswered || busy} onClick={() => void submit()}>
                {t("askUser.submit")}
                <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
              </Button>
            ) : (
              <Button type="button" size="sm" disabled={!currentAnswered || busy} onClick={advance}>
                {t("askUser.next")}
                <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
              </Button>
            )}
          </div>
        </footer>
      )}
    </section>
  );
}

