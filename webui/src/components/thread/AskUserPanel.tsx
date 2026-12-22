import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import { ArrowRight, ChevronLeft, Info } from "@/icons";
import { Button } from "@/components/ui/button";
import { DisclosureContent } from "@/components/ui/disclosure";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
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

function remainingLabel(t: (key: string, values?: Record<string, unknown>) => string, expiresAtMs: number, now: number): string | null {
  const seconds = Math.floor((expiresAtMs - now) / 1000);
  if (seconds <= 0) return null;
  const time = seconds >= 60
    ? t("askUser.durationMinutes", { count: Math.floor(seconds / 60) })
    : t("askUser.durationSeconds", { count: seconds });
  return t("askUser.expiresIn", { time });
}

/** Multi-step question card rendered in the composer stack above the composer. */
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
  const [openDescriptionId, setOpenDescriptionId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const headingId = useId();
  const lastPromptIdRef = useRef<string | null>(null);
  const customTextRef = useRef(new Map<string, string>());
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
      setOpenDescriptionId(null);
      customTextRef.current.clear();
    } else if (!promptId && lastPromptIdRef.current) {
      lastPromptIdRef.current = null;
      if (active) onPromptClosed?.();
    }
  }, [promptId, active, onPromptClosed]);

  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [pending]);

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
  const expires = pending ? remainingLabel(t, pending.expires_at_ms, now) : null;
  const hasEdits = Object.keys(draft.answers).length > 0;

  const setAnswer = useCallback((answer: AskUserAnswer) => {
    if (!chatId) return;
    client.askUser.setAnswer(chatId, answer);
  }, [client, chatId]);

  const selectOption = useCallback((optionId: string) => {
    setAnswer({ id: question.id, option_id: optionId });
  }, [question.id, setAnswer]);

  const selectCustom = useCallback(() => {
    setAnswer({ id: question.id, text: customTextRef.current.get(question.id) ?? "" });
  }, [question.id, setAnswer]);

  const updateCustomText = useCallback((value: string) => {
    customTextRef.current.set(question.id, value);
    setAnswer({ id: question.id, text: value });
  }, [question.id, setAnswer]);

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
      if (openDescriptionId) {
        event.preventDefault();
        setOpenDescriptionId(null);
      } else if (confirmDismiss) {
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
    const descriptionId = `${groupName}:${option.id}:desc`;
    const descriptionOpen = openDescriptionId === descriptionId;
    const optionId = `${groupName}:${option.id}`;
    return (
      <div
        key={option.id}
        className={cn(
          "relative flex items-start gap-3 rounded-control border px-3 py-2.5 text-start transition-colors duration-150 motion-reduce:transition-none",
          checked
            ? "border-primary/60 bg-primary/[0.06] ring-1 ring-primary/40"
            : "border-border/70 hover:border-border hover:bg-foreground/[0.03]",
          busy && "cursor-not-allowed opacity-60",
        )}
      >
        <label htmlFor={optionId} className="flex min-w-0 flex-1 cursor-pointer items-start gap-3 text-start">
          <input
            ref={index === 0 ? setFirstControl : undefined}
            id={optionId}
            type="radio"
            name={groupName}
            value={option.id}
            checked={checked}
            disabled={busy}
            onChange={() => selectOption(option.id)}
            className="mt-0.5 h-4 w-4 shrink-0 accent-primary"
          />
          <span className="min-w-0 flex-1">
            <span className="flex items-baseline gap-2">
              <span aria-hidden className="w-4 shrink-0 text-xs tabular-nums text-muted-foreground">{index + 1}</span>
              <span className="text-sm font-medium leading-snug">{option.label}</span>
              {option.recommended ? (
                <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium leading-none text-primary">
                  {t("askUser.recommended")}
                </span>
              ) : null}
            </span>
          </span>
        </label>
        {option.description ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={t("askUser.details")}
                aria-expanded={descriptionOpen}
                aria-controls={descriptionId}
                disabled={busy}
                className="mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={(event) => {
                  event.preventDefault();
                  setOpenDescriptionId(descriptionOpen ? null : descriptionId);
                }}
              >
                <Info className="h-4 w-4" aria-hidden />
              </button>
            </TooltipTrigger>
            <TooltipContent>{option.description}</TooltipContent>
          </Tooltip>
        ) : null}
        {option.description ? (
          <DisclosureContent id={descriptionId} open={descriptionOpen} className="basis-full px-3 pt-1.5 text-sm leading-snug text-muted-foreground">
            {option.description}
          </DisclosureContent>
        ) : null}
      </div>
    );
  };

  const renderCustomRow = () => {
    const customSelected = !!currentAnswer && "text" in currentAnswer;
    const customIndex = question.options.length + 1;
    return (
      <div className="relative">
        <label
          className={cn(
            "flex cursor-pointer items-start gap-3 rounded-control border px-3 py-2.5 text-start transition-colors duration-150 motion-reduce:transition-none",
            customSelected
              ? "border-primary/60 bg-primary/[0.06] ring-1 ring-primary/40"
              : "border-border/70 hover:border-border hover:bg-foreground/[0.03]",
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
            className="mt-0.5 h-4 w-4 shrink-0 accent-primary"
          />
          <span aria-hidden className="w-4 shrink-0 text-xs tabular-nums text-muted-foreground">{customIndex}</span>
          <span className="text-sm font-medium leading-snug">{t("askUser.somethingElse")}</span>
        </label>
        {customSelected ? (
          <Textarea
            value={customTextRef.current.get(question.id) ?? (currentAnswer && "text" in currentAnswer ? currentAnswer.text : "")}
            onChange={(event) => updateCustomText(event.target.value)}
            disabled={busy}
            placeholder={t("askUser.customPlaceholder")}
            aria-label={t("askUser.customLabel")}
            className="mt-2"
          />
        ) : null}
      </div>
    );
  };

  const renderTextOnly = () => (
    <div>
      <label htmlFor={`${groupName}:text`} className="sr-only">{t("askUser.customLabel")}</label>
      <Textarea
        ref={setFirstControl}
        id={`${groupName}:text`}
        value={currentAnswer && "text" in currentAnswer ? currentAnswer.text : ""}
        onChange={(event) => updateCustomText(event.target.value)}
        disabled={busy}
        placeholder={t("askUser.customPlaceholder")}
        rows={3}
      />
    </div>
  );

  const errorKey = draft.error;

  return (
    <section
      role="dialog"
      aria-modal="false"
      aria-labelledby={headingId}
      aria-label={t("askUser.panelLabel")}
      data-testid="ask-user-panel"
      onKeyDown={handleKeyDown}
      className="mx-auto mb-3 w-full max-w-[var(--composer-content-width,49.5rem)] rounded-panel border border-border bg-background/90 p-4 shadow-sm"
    >
      <p aria-live="polite" className="sr-only">{progressLabel}</p>
      <header className="mb-3 flex items-baseline justify-between gap-3">
        <h2 id={headingId} className="text-sm font-semibold leading-snug">
          {t("askUser.title")}
          {question.header ? <span className="ms-2 font-normal text-muted-foreground">{question.header}</span> : null}
        </h2>
        <div className="flex shrink-0 items-baseline gap-3 text-xs text-muted-foreground">
          {expires ? <span>{expires}</span> : null}
          <span aria-hidden="true">{progressLabel}</span>
        </div>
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
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-control border border-destructive/30 bg-destructive/[0.04] px-3 py-2.5">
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

