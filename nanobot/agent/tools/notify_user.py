from __future__ import annotations

from typing import Any

from nanobot.agent.tools.base import Tool, tool_parameters
from nanobot.agent.tools.context import current_request_context
from nanobot.agent.tools.schema import StringSchema, tool_parameters_schema


@tool_parameters(tool_parameters_schema(
    when=StringSchema(
        "When to notify: 'on_stop' arms a one-shot watch for the current task (fires once "
        "when it finishes or needs input); 'now' sends an alert for a condition already reached.",
        enum=["on_stop", "now"],
    ),
    message=StringSchema(
        "REQUIRED for 'now': concise alert text. For 'on_stop', an optional concise summary "
        "shown instead of the full answer preview.",
    ),
    title=StringSchema("Optional concise notification title (max 60 chars)."),
    milestone_id=StringSchema(
        "Optional stable ID for 'now' alerts; repeat calls with the same ID notify only once.",
    ),
    required=["when"],
    description="Request a Web Push alert for this saved WebUI chat. Use on_stop for final "
                "results and now only for a distinct milestone already reached.",
))
class NotifyUserTool(Tool):
    @property
    def name(self) -> str:
        return "notify_user"

    @property
    def description(self) -> str:
        return (
            "Ask the gateway to push a notification to the user's enrolled devices for this "
            "saved WebUI conversation. Use when='on_stop' when the user asked to be told when "
            "you are done, or when a saved instruction says to alert only on a specific outcome "
            "(then call it once that outcome is confirmed). Use when='now' for a distinct "
            "milestone already reached while work continues. Do not use for every reply: a "
            "visible chat report alone does not need a push."
        )

    async def execute(self, when: str, message: str = "", title: str = "",
                      milestone_id: str = "", **kwargs: Any) -> str:
        ctx = current_request_context()
        if not ctx or ctx.channel != "websocket" or not ctx.chat_id or not ctx.persist_session:
            return self.error("Error: notify_user needs a persistent WebUI conversation")
        if when == "now" and not message.strip():
            return self.error("Error: notify_user with when='now' requires a message")
        from nanobot.webui.webpush import WebPushService

        service = WebPushService.instance()
        status = service.status()
        if not status["enabled"]:
            return self.error("Web Push sender is unavailable in this gateway.")
        if not status["device_count"]:
            return self.error("No device is enrolled for Web Push. Enable it in Settings > Notifications.")
        if when == "on_stop":
            armed = service.arm_watch(ctx.chat_id, turn_id=ctx.turn_id or None,
                                      title=title or None, summary=message or None)
            if not armed:
                return "No device is enrolled for Web Push yet; the alert was not armed. Ask the user to enable Web Push in Settings > Notifications."
            return "Watch armed: the user will get one push when this task finishes or needs input."
        queued = await service.notify_now(ctx.chat_id, title=title or "nanobot", body=message,
                                          milestone_id=milestone_id or None)
        return "Alert queued." if queued else "No alert queued (already queued for this milestone or sender busy)."
