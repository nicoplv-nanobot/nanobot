from nanobot.webui.sidebar_state import normalize_webui_sidebar_state


def test_workspace_pane_state_keeps_legacy_and_typed_panes():
    chat, files, extra, malformed = "websocket:chat", "files:one", "files:two", "files:invalid"
    workbench = {
        "version": 1,
        "tabs": {
            "legacy": {"title": "Legacy", "paneKeys": ["websocket:legacy"]},
            "mixed": {
                "title": "Review",
                "paneKeys": [chat, files, malformed],
                "layoutPaneKeys": [files, chat],
                "layout": "main-stack",
                "splitRatios": [0.65],
                "minimizedPaneKeys": [files, malformed],
                "filePanes": {
                    files: {"kind": "files", "sourceSessionKey": chat, "contents": "discard"},
                    malformed: {"kind": "terminal"},
                },
            },
            "files-only": {"paneKeys": [extra], "filePanes": {extra: {"kind": "files"}}},
        },
    }
    tabs = normalize_webui_sidebar_state({"workbench": workbench})["workbench"]["tabs"]
    assert tabs["legacy"]["paneKeys"] == ["websocket:legacy"]
    assert tabs["mixed"]["paneKeys"] == [chat, files]
    assert tabs["mixed"]["layoutPaneKeys"] == [files, chat]
    assert tabs["mixed"]["splitRatios"] == [0.65]
    assert tabs["mixed"]["minimizedPaneKeys"] == [files]
    assert tabs["mixed"]["filePanes"] == {files: {"kind": "files", "sourceSessionKey": chat}}
    assert tabs["files-only"]["filePanes"] == {extra: {"kind": "files"}}
