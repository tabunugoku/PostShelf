# postshelf-mcp

Native Messaging MCP host for the [PostShelf](https://github.com/tabunugoku/PostShelf) Chrome extension (Node.js 20+).

## Install

Register the Native Messaging host for Chrome (no admin privileges required):

```bash
npx postshelf-mcp install
```

Then enable **AI Agent Integration (MCP)** in PostShelf Settings.

## Stdio relay

For MCP clients that use stdio instead of Streamable HTTP:

```bash
npx postshelf-mcp stdio
```

Specify a port when running multiple Chrome profiles: `npx postshelf-mcp stdio --port 17323`.

## Uninstall

```bash
npx postshelf-mcp uninstall
```

## Documentation

Full guide (Japanese): https://github.com/tabunugoku/PostShelf/blob/main/docs/MCP.md
