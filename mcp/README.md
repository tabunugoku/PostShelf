# postshelf-mcp

Native Messaging MCP host for the [PostShelf](https://github.com/tabunugoku/PostShelf) Chrome extension (Node.js 20+). Works with **Claude Code**, **Codex**, **Antigravity**, **Muse**, and other MCP clients.

## Install

Register the Native Messaging host for Chrome (no admin privileges required):

```bash
npx postshelf-mcp install
```

Then enable **AI Agent Integration (MCP)** in PostShelf Settings.

## Update an existing host

Chrome runs a copy of the host registered for your OS user account. Updating the extension leaves that copy unchanged.

1. Disconnect your agent from PostShelf. Leave **Enable AI agent integration** on in PostShelf Settings.
2. Register the new host under the same OS account as before. Choose one method.
   - Run `npx postshelf-mcp@latest install` to get the latest version from npm.
   - Download the new `postshelf-mcp.mjs` from [GitHub Releases](https://github.com/tabunugoku/PostShelf/releases) and run `node postshelf-mcp.mjs install` in the download directory.
3. [Update the extension](https://github.com/tabunugoku/PostShelf/blob/main/docs/INSTALL.en.md#2-updating-the-same-steps-every-time) if needed. Reload PostShelf at `chrome://extensions` in each Chrome profile that uses the integration, even if you only updated the host. This starts the new host.
4. Check that PostShelf Settings shows **Connected**. If a connection error persists, quit Chrome completely and start it again. Reconnect your agent and verify that the read-only `list_accounts` call succeeds.

## Connecting AI agents (just ask in plain prose)

Paste a casual setup prompt into your agent's chat—no manual config editing needed:

- **Claude Code**: *"Set up the PostShelf MCP server (`postshelf`) in Claude Code using `npx -y postshelf-mcp stdio` (run `npx postshelf-mcp install` first if needed) and verify it with `list_accounts`."*
- **Codex**: *"Add the PostShelf MCP server (`postshelf`) to Codex using `npx -y postshelf-mcp stdio` (via `codex mcp add` or `~/.codex/config.toml`) and check that it connects."*
- **Antigravity**: *"Add `postshelf` to `~/.gemini/config/mcp_config.json` with `command: "npx"` and `args: ["-y", "postshelf-mcp", "stdio"]`, running `npx postshelf-mcp install` first if needed."*
- **Muse**: enable **Allow connections over Tailscale** in PostShelf Settings, then ask Muse: *"Connect to my PostShelf MCP server over Tailscale at `http://100.x.y.z:17322/mcp` (Streamable HTTP) with header `Authorization: Bearer <TOKEN>` and test it with `list_accounts`."*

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
