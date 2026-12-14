# dsh-pikpak-drive

A DeepSeek Harness bundle that adds a PikPak cloud-drive panel to the left sidebar and wires the PikPak MCP connector in one install.

左側欄的 PikPak 雲盤面板外掛，安裝時同時接上 PikPak MCP 連線。

## What it does / 功能

| Right-click action / 右鍵選單 | Behavior / 行為 |
| --- | --- |
| Attach to conversation / 附加到對話 | Pulls the file through the PikPak MCP tool, stages it as a read-only conversation attachment, and queues a message in the current conversation. |
| Save to workspace / 下載到工作區 | Writes an editable copy to `<session cwd>/PikPak/` and tells the conversation where it is. |
| Save and attach / 下載並附加 | Writes the copy, then also attaches a read-only version. |

Double-click a folder to open it, double-click a file to attach it. A toolbar toggle switches between list view and a Windows-Explorer-style medium-icon (thumbnail) view.

## Requirements / 需求

- DSH `0.3.x`.
- A PikPak account, signed in through the bundled connector (OAuth credential `mcp-client/pikpak`). The plugin stores no credentials and opens no second connection: it reuses the `mcp__pikpak__ls` / `mcp__pikpak__get` tools.
- A workspace is required for "Save to workspace"; "Attach to conversation" works without one.

## Install / 安裝

From a published tarball or npm package:

```sh
dsh plugin --profile <name> add dsh-pikpak-drive
```

From a local checkout:

```sh
dsh plugin --profile <name> add ./pikpak-drive
```

After install, reload the page. The sidebar shows a Drive entry; the first time you open it, sign in to PikPak when prompted.

## How it works / 架構

- **Host half `lib/index.js`** registers `/api/pikpak-drive`:
  - `GET /status` — reports whether the PikPak MCP tools are reachable.
  - `GET /list?parent=&token=` — lists one folder page through the MCP tool.
  - `POST /import` — resolves the download URL, streams the bytes, and either stages a conversation attachment (`fileUploads.uploadStream` + `sessionController.prompt`) or writes a workspace copy.
- **Browser half `lib/client.js`** is a hand-written ModuleLoader bundle (no build step) that registers `sidebar.panellist` and the matching `main` panel.

Panel requests are user-triggered and have no pending agent tool call, so the host half invokes the MCP tool definitions directly instead of through the agent tool pipeline.

## License / 授權

[MIT](LICENSE)
