# postshelf-mcp

Native Messaging MCP host for the [PostShelf](https://github.com/tabunugoku/PostShelf) Chrome extension (Node.js 20+). Works with **Claude Code**, **Codex**, **Antigravity**, **Muse**, and other MCP clients.

## Install

Register the Native Messaging host for Chrome (no admin privileges required):

```bash
npx postshelf-mcp install
```

Then enable **AI Agent Integration (MCP)** in PostShelf Settings.

## Connecting AI agents

- **Claude Code**: `claude mcp add --transport http postshelf http://127.0.0.1:17322/mcp --header "Authorization: Bearer <TOKEN>"` (or `claude mcp add postshelf -- npx -y postshelf-mcp stdio`)
- **Codex**: `codex mcp add postshelf -- npx -y postshelf-mcp stdio` (or configure `url` + `bearer_token_env_var` in `~/.codex/config.toml`)
- **Antigravity**: add `"postshelf": { "command": "npx", "args": ["-y", "postshelf-mcp", "stdio"] }` under `mcpServers` in `~/.gemini/config/mcp_config.json`
- **Muse**: enable **Allow connections over Tailscale** in PostShelf Settings and provide the Tailscale URL (`http://100.x.y.z:17322/mcp`) and Bearer token to Muse on the same tailnet

Once connected, you can prompt casually in plain prose (e.g., *"Summarize my recent PostShelf bookmarks about UI design"* or *"Sort my Unsorted bookmarks into folders"* when write access is enabled).

## Stdio relay

For MCP clients that use stdio instead of Streamable HTTP:

```bash
npx -y postshelf-mcp stdio
```

Specify a port when running multiple Chrome profiles: `npx -y postshelf-mcp stdio --port 17323` (or `POSTSHELF_MCP_PORT=17323`).

## Uninstall

```bash
npx postshelf-mcp uninstall
```

## Documentation

Full guide (Japanese): https://github.com/tabunugoku/PostShelf/blob/main/docs/MCP.md
