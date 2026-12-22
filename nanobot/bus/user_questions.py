"""Waiting-question broker for the ``ask_user`` tool.

The broker owns the single live prompt per session generation, its
deadline and the future the tool awaits. It knows nothing about
WebSockets or channels: delivery adapters register listeners and
answer validation happens here so every adapter gets the same rules.
"""

from __future__ import annotations

import asyncio
import contextlib
import re
import time
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from loguru import logger

ASK_USER_TIMEOUT_S = 30 * 60.0
MAX_QUESTIONS = 3
MIN_OPTIONS = 2
MAX_OPTIONS = 4
MAX_HEADER_CHARS = 40
MAX_QUESTION_CHARS = 500
MAX_OPTION_LABEL_CHARS = 100
MAX_OPTION_DESCRIPTION_CHARS = 300
MAX_ANSWER_TEXT_CHARS = 2000
MAX_PENDING_PROMPTS = 64
_RECEIPT_TTL_S = 300.0
_QUESTION_ID_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
_OPTION_FIELDS = frozenset({"label", "description", "recommended"})
_QUESTION_FIELDS = frozenset({"id", "header", "question", "options"})
_ANSWER_FIELDS = frozenset({"id", "option_id", "text"})

OpenListener = Callable[["PendingAskUser"], Awaitable[None]]
CloseListener = Callable[["PendingAskUser", str], Awaitable[None]]
DeliveryCheck = Callable[[str], bool]


@dataclass(frozen=True)
class AskUserOption:
    id: str
    label: str
    description: str | None
    recommended: bool


@dataclass(frozen=True)
class AskUserQuestion:
    id: str
    header: str | None
    question: str
    options: tuple[AskUserOption, ...]


@dataclass(frozen=True)
class PendingAskUser:
    prompt_id: str
    turn_id: str
    session_key: str
    generation: str
    chat_id: str
    questions: tuple[AskUserQuestion, ...]
    expires_at_ms: int
    deadline: float = field(compare=False, repr=False)
    future: asyncio.Future[dict[str, Any]] = field(compare=False, repr=False)


@dataclass(frozen=True)
class AskUserRespondResult:
    kind: str  # "accepted" | "invalid" | "not_found" | "conflict" | "expired"
    outcome: str | None = None
    field_error: str | None = None


def _is_text(value: Any, *, max_chars: int) -> bool:
    return isinstance(value, str) and bool(value.strip()) and len(value) <= max_chars


def validate_ask_user_request(raw: Any) -> tuple[tuple[AskUserQuestion, ...] | None, str | None]:
    """Validate model-supplied ``ask_user`` arguments.

    Returns ``(questions, None)`` with server-assigned option IDs, or
    ``(None, error)``. Rejects unknown fields, blank strings, duplicate
    IDs/labels and multiple recommendations.
    """

    if not isinstance(raw, dict):
        return None, "questions must be an object with a questions array"
    if set(raw) != {"questions"}:
        return None, "ask_user accepts only the questions field"
    raw_questions = raw.get("questions")
    if not isinstance(raw_questions, list) or not 1 <= len(raw_questions) <= MAX_QUESTIONS:
        return None, f"questions must contain 1 to {MAX_QUESTIONS} questions"
    seen_ids: set[str] = set()
    questions: list[AskUserQuestion] = []
    for index, raw_question in enumerate(raw_questions):
        where = f"questions[{index}]"
        if not isinstance(raw_question, dict):
            return None, f"{where} must be an object"
        unknown = set(raw_question) - _QUESTION_FIELDS
        if unknown:
            return None, f"{where} has unknown fields: {', '.join(sorted(unknown))}"
        qid = raw_question.get("id")
        if not isinstance(qid, str) or _QUESTION_ID_RE.fullmatch(qid) is None:
            return None, f"{where}.id must match ^[a-z][a-z0-9_]{{0,31}}$"
        if qid in seen_ids:
            return None, f"duplicate question id: {qid}"
        seen_ids.add(qid)
        header = raw_question.get("header")
        if header is not None and not _is_text(header, max_chars=MAX_HEADER_CHARS):
            return None, f"{where}.header must be nonblank and at most {MAX_HEADER_CHARS} characters"
        question = raw_question.get("question")
        if not _is_text(question, max_chars=MAX_QUESTION_CHARS):
            return None, f"{where}.question must be nonblank and at most {MAX_QUESTION_CHARS} characters"
        raw_options = raw_question.get("options")
        options: tuple[AskUserOption, ...] = ()
        if raw_options is not None:
            if not isinstance(raw_options, list) or not MIN_OPTIONS <= len(raw_options) <= MAX_OPTIONS:
                return None, f"{where}.options must contain {MIN_OPTIONS} to {MAX_OPTIONS} options"
            seen_labels: set[str] = set()
            parsed: list[AskUserOption] = []
            recommended_count = 0
            for opt_index, raw_option in enumerate(raw_options):
                owhere = f"{where}.options[{opt_index}]"
                if not isinstance(raw_option, dict):
                    return None, f"{owhere} must be an object"
                unknown_opt = set(raw_option) - _OPTION_FIELDS
                if unknown_opt:
                    return None, f"{owhere} has unknown fields: {', '.join(sorted(unknown_opt))}"
                label = raw_option.get("label")
                if not _is_text(label, max_chars=MAX_OPTION_LABEL_CHARS):
                    return None, f"{owhere}.label must be nonblank and at most {MAX_OPTION_LABEL_CHARS} characters"
                normalized = label.strip().casefold()
                if normalized in seen_labels:
                    return None, f"{where} has duplicate option labels"
                seen_labels.add(normalized)
                description = raw_option.get("description")
                if description is not None and not _is_text(description, max_chars=MAX_OPTION_DESCRIPTION_CHARS):
                    return None, (
                        f"{owhere}.description must be nonblank and at most "
                        f"{MAX_OPTION_DESCRIPTION_CHARS} characters"
                    )
                recommended = raw_option.get("recommended", False)
                if not isinstance(recommended, bool):
                    return None, f"{owhere}.recommended must be a boolean"
                if recommended:
                    recommended_count += 1
                parsed.append(AskUserOption(
                    id=f"o{len(parsed) + 1}",
                    label=label,
                    description=description,
                    recommended=recommended,
                ))
            if recommended_count > 1:
                return None, f"{where} may recommend at most one option"
            options = tuple(parsed)
        questions.append(AskUserQuestion(id=qid, header=header, question=question, options=options))
    return tuple(questions), None


def _validate_answers(
    pending: PendingAskUser,
    raw_answers: Any,
) -> tuple[tuple[dict[str, Any], ...] | None, str | None]:
    if not isinstance(raw_answers, list):
        return None, "answers must be an array"
    expected = {question.id: question for question in pending.questions}
    if len(raw_answers) != len(expected):
        return None, "answers must contain exactly one answer per question"
    seen: set[str] = set()
    resolved: list[dict[str, Any]] = []
    for raw_answer in raw_answers:
        if not isinstance(raw_answer, dict):
            return None, "each answer must be an object"
        unknown = set(raw_answer) - _ANSWER_FIELDS
        if unknown:
            return None, f"answer has unknown fields: {', '.join(sorted(unknown))}"
        qid = raw_answer.get("id")
        if not isinstance(qid, str) or qid not in expected:
            return None, "answer id does not match a question"
        if qid in seen:
            return None, f"duplicate answer for question: {qid}"
        seen.add(qid)
        has_option = "option_id" in raw_answer
        has_text = "text" in raw_answer
        if has_option == has_text:
            return None, f"answer for {qid} needs exactly one of option_id or text"
        if has_option:
            option_id = raw_answer["option_id"]
            option = next(
                (opt for opt in expected[qid].options if opt.id == option_id),
                None,
            )
            if option is None:
                return None, f"unknown option_id for question: {qid}"
            resolved.append({"id": qid, "kind": "option", "label": option.label})
        else:
            text = raw_answer["text"]
            if not _is_text(text, max_chars=MAX_ANSWER_TEXT_CHARS):
                return None, (
                    f"text answer for {qid} must be nonblank and at most "
                    f"{MAX_ANSWER_TEXT_CHARS} characters"
                )
            resolved.append({"id": qid, "kind": "text", "text": text})
    return tuple(resolved), None


def _public_pending(pending: PendingAskUser) -> dict[str, Any]:
    return {
        "prompt_id": pending.prompt_id,
        "turn_id": pending.turn_id,
        "expires_at_ms": pending.expires_at_ms,
        "questions": [
            {
                "id": question.id,
                "header": question.header,
                "question": question.question,
                "options": [
                    {
                        "id": option.id,
                        "label": option.label,
                        "description": option.description,
                        "recommended": option.recommended,
                    }
                    for option in question.options
                ],
            }
            for question in pending.questions
        ],
    }


class UserQuestionBroker:
    """Gateway-scoped registry of live ``ask_user`` prompts."""

    def __init__(self, *, timeout_s: float = ASK_USER_TIMEOUT_S) -> None:
        self._timeout_s = timeout_s
        self._pending: dict[str, PendingAskUser] = {}
        self._by_session: dict[tuple[str, str], str] = {}
        self._receipts: dict[str, tuple[str, float]] = {}
        self._open_listeners: list[OpenListener] = []
        self._close_listeners: list[CloseListener] = []
        self._delivery_check: DeliveryCheck | None = None
        self._timeout_tasks: set[asyncio.Task[None]] = set()

    def register_open_listener(self, listener: OpenListener) -> Callable[[], None]:
        self._open_listeners.append(listener)

        def _unregister() -> None:
            with contextlib.suppress(ValueError):
                self._open_listeners.remove(listener)

        return _unregister

    def register_close_listener(self, listener: CloseListener) -> Callable[[], None]:
        self._close_listeners.append(listener)

        def _unregister() -> None:
            with contextlib.suppress(ValueError):
                self._close_listeners.remove(listener)

        return _unregister

    def set_delivery_check(self, check: DeliveryCheck | None) -> None:
        self._delivery_check = check

    def has_delivery(self, chat_id: str) -> bool:
        return self._delivery_check(chat_id) if self._delivery_check is not None else False

    def pending_for(self, prompt_id: str) -> PendingAskUser | None:
        return self._pending.get(prompt_id)

    @staticmethod
    def public_snapshot(pending: PendingAskUser) -> dict[str, Any]:
        return _public_pending(pending)

    def snapshot_for(self, session_key: str, generation: str | None) -> dict[str, Any] | None:
        if generation is None:
            return None
        prompt_id = self._by_session.get((session_key, generation))
        pending = self._pending.get(prompt_id) if prompt_id else None
        return _public_pending(pending) if pending is not None else None

    async def open(
        self,
        *,
        questions: tuple[AskUserQuestion, ...],
        session_key: str,
        generation: str,
        turn_id: str,
        chat_id: str,
        now: float | None = None,
    ) -> tuple[PendingAskUser | None, str | None]:
        if (session_key, generation) in self._by_session:
            return None, "A question is already waiting for this chat"
        if len(self._pending) >= MAX_PENDING_PROMPTS:
            return None, "Too many pending questions"
        started = time.monotonic() if now is None else now
        loop = asyncio.get_running_loop()
        pending = PendingAskUser(
            prompt_id=uuid.uuid4().hex,
            turn_id=turn_id,
            session_key=session_key,
            generation=generation,
            chat_id=chat_id,
            questions=questions,
            expires_at_ms=int((time.time() + self._timeout_s) * 1000),
            deadline=loop.time() + self._timeout_s,
            future=loop.create_future(),
        )
        # Register before publishing so fast answers cannot be lost.
        self._pending[pending.prompt_id] = pending
        self._by_session[(session_key, generation)] = pending.prompt_id
        task = loop.create_task(self._expire_after(pending))
        self._timeout_tasks.add(task)
        task.add_done_callback(self._timeout_tasks.discard)
        await self._notify_open(pending)
        return pending, None

    async def _expire_after(self, pending: PendingAskUser) -> None:
        try:
            await asyncio.sleep(max(0.0, pending.deadline - asyncio.get_running_loop().time()))
        except asyncio.CancelledError:
            return
        await self._close(pending, {"status": "timed_out"}, outcome="timed_out")

    async def respond(
        self,
        prompt_id: str,
        *,
        action: str,
        answers: Any,
        chat_id: str,
        turn_id: str,
        session_key: str,
        generation: str,
    ) -> AskUserRespondResult:
        pending = self._pending.get(prompt_id)
        if pending is None:
            if prompt_id in self._receipts:
                return AskUserRespondResult(kind="conflict")
            return AskUserRespondResult(kind="not_found")
        if (
            pending.chat_id != chat_id
            or pending.turn_id != turn_id
            or pending.session_key != session_key
            or pending.generation != generation
        ):
            return AskUserRespondResult(kind="not_found")
        if asyncio.get_running_loop().time() >= pending.deadline:
            await self._close(pending, {"status": "timed_out"}, outcome="timed_out")
            return AskUserRespondResult(kind="expired")
        if action == "dismiss":
            if answers is not None:
                return AskUserRespondResult(kind="invalid", field_error="dismiss takes no answers")
            await self._close(pending, {"status": "dismissed"}, outcome="dismissed")
            return AskUserRespondResult(kind="accepted", outcome="dismissed")
        if action != "submit":
            return AskUserRespondResult(kind="invalid", field_error="action must be submit or dismiss")
        resolved, error = _validate_answers(pending, answers)
        if error is not None or resolved is None:
            return AskUserRespondResult(kind="invalid", field_error=error)
        await self._close(
            pending,
            {"status": "answered", "answers": [dict(answer) for answer in resolved]},
            outcome="answered",
        )
        return AskUserRespondResult(kind="accepted", outcome="answered")

    async def cancel(self, prompt_id: str, *, outcome: str = "cancelled") -> bool:
        pending = self._pending.get(prompt_id)
        if pending is None:
            return False
        if not pending.future.done():
            pending.future.cancel()
        await self._close(pending, {"status": outcome}, outcome=outcome, resolve=False)
        return True

    async def _close(
        self,
        pending: PendingAskUser,
        result: dict[str, Any],
        *,
        outcome: str,
        resolve: bool = True,
    ) -> None:
        if self._pending.pop(pending.prompt_id, None) is not pending:
            return
        if self._by_session.get((pending.session_key, pending.generation)) == pending.prompt_id:
            self._by_session.pop((pending.session_key, pending.generation), None)
        self._receipts[pending.prompt_id] = (outcome, time.monotonic())
        self._prune_receipts()
        if resolve and not pending.future.done():
            pending.future.set_result(result)
        await self._notify_close(pending, outcome)

    def _prune_receipts(self) -> None:
        now = time.monotonic()
        for prompt_id, (_, recorded) in tuple(self._receipts.items()):
            if now - recorded >= _RECEIPT_TTL_S:
                self._receipts.pop(prompt_id, None)
        while len(self._receipts) > MAX_PENDING_PROMPTS:
            self._receipts.pop(next(iter(self._receipts)))

    async def _notify_open(self, pending: PendingAskUser) -> None:
        for listener in tuple(self._open_listeners):
            try:
                await listener(pending)
            except Exception:
                logger.exception("ask_user open listener failed")

    async def _notify_close(self, pending: PendingAskUser, outcome: str) -> None:
        for listener in tuple(self._close_listeners):
            try:
                await listener(pending, outcome)
            except Exception:
                logger.exception("ask_user close listener failed")

    async def aclose(self) -> None:
        for task in tuple(self._timeout_tasks):
            task.cancel()
        if self._timeout_tasks:
            await asyncio.gather(*self._timeout_tasks, return_exceptions=True)
        for pending in tuple(self._pending.values()):
            if not pending.future.done():
                pending.future.cancel()
            await self._notify_close(pending, "cancelled")
        self._pending.clear()
        self._by_session.clear()
