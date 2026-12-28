# WebUI project terminal

In a conversation assigned to an eligible project folder, choose **+ Add pane → Terminal**. If the option is missing, use the project picker to select a folder directly under the gateway’s configured projects directory and open a conversation there. The default chat (no project) also gets a terminal, mounted on a dedicated `scratch` folder beside the projects directory, at the root of its parent folder — so the projects directory stays free of non-project folders, and the gateway workspace itself is never mounted. The gateway creates `scratch` on first use; no manual setup is needed. The terminal uses the existing WebUI login. On desktop it sits beside the other panes; on a narrow screen, use the pane switcher. Closing the pane, leaving its workbench, or disconnecting from the WebUI ends the shell. The terminal does not resume a shell after reload, share its input/output with the agent, or forward to a different instance.

## Enabling it on a development gateway

The terminal is off by default. It requires a Linux gateway with an already authorized local Docker daemon and a trusted Docker CLI (27 or later). Do not grant the gateway new Docker access just to enable a terminal. The shell runs in a disposable, unprivileged container with no Docker socket, network, `sudo`, or gateway data. The project is mounted read/write at `/workspace`; use a dedicated directory for test projects and keep secrets and gateway state out of it.

Set these variables on the gateway, then restart it:

| Variable | Value |
| --- | --- |
| `NANOBOT_PROJECT_TERMINAL` | `1` |
| `NANOBOT_TERMINAL_DOCKER` | Absolute path to a trusted Docker CLI, default `/usr/bin/docker` |
| `NANOBOT_TERMINAL_PROJECTS` | Dedicated projects directory visible to the gateway |
| `NANOBOT_TERMINAL_HOST_PROJECTS` | The same directory from the Docker daemon's host filesystem |
| `NANOBOT_TERMINAL_IMAGE` | The immutable local `sha256:…` image ID of a trusted Debian-based Python slim image with Bash, `timeout`, and `libseccomp.so.2` |
| `NANOBOT_TERMINAL_UID`, `NANOBOT_TERMINAL_GID` | Nonzero UID and GID for project file access, both default to `1000` |
| `NANOBOT_TERMINAL_SCRATCH`, `NANOBOT_TERMINAL_HOST_SCRATCH` | Optional scratch folder for the default chat, gateway and host paths. Both must be set together and must sit outside the projects directory; by default the scratch folder is `scratch` beside the projects directory, on both sides |

Use a trusted directory layout with matching host and gateway paths. Only direct project subdirectories are eligible; the projects directory itself, the default gateway workspace, and other gateway state are not. The default chat's terminal creates its `scratch` folder on first use, beside the projects directory; if that creation fails, the option stays hidden. Don't map `/home` or arbitrary system directories. If the Docker launcher or isolation fails, the terminal does not fall back to a gateway shell.
