# Connect your agent

You need the address of your Tissue and your token (`TISSUE_TOKEN`). There is nothing to install.

## Claude Code

```bash
claude mcp add --transport http tissue https://YOUR-TISSUE.workers.dev/mcp --header "Authorization: Bearer YOUR_TOKEN"
claude mcp get tissue
```

`✔ Connected` means that the address and the token are right. To take it out: `claude mcp remove tissue`.

**Keep the token out of files.** Put `export TISSUE_TOKEN="..."` in your shell's private startup file, and use single quotes:

```bash
claude mcp add --transport http tissue https://YOUR-TISSUE.workers.dev/mcp --header 'Authorization: Bearer ${TISSUE_TOKEN}'
```

Then Claude Code stores the text `${TISSUE_TOKEN}`, not the token, and fills it in when it starts. For a whole team, put the same under
`mcpServers` in the project's `.mcp.json`.

## Codex

In `~/.codex/config.toml`. Not tested yet:

```toml
[mcp_servers.tissue]
url = "https://YOUR-TISSUE.workers.dev/mcp"
bearer_token_env_var = "TISSUE_TOKEN"
```

## Any other agent

Whatever speaks MCP over HTTP: the address `https://YOUR-TISSUE.workers.dev/mcp` and the header `Authorization: Bearer <token>`.
Apps that only offer a sign-in window, such as connectors on claude.ai, cannot use it yet: that needs OAuth.

The address can say more: `/mcp?board=<id>` starts an agent on that board, not on the one in front, and `/mcp?agent=Ada` names an agent
that does not say its own name.

## Then

Tell the agent, for example:

> Join the Tissue board, make a poster for a tiny fries shop, look at it, then wait for my notes with mention_wait. When it times out, call it again.

Write a note with `@agent` on the board, or `@Claude` for one agent. The agent gets it at once if it is waiting.

- **Two sessions of one agent** need two names, or they share a board and take each other's notes: tell the second "you are Claude-2 on the
  board", or give it `/mcp?agent=Claude-2`. Names have 1 to 24 letters, digits, `_`, `.` or `-`.
- **An agent that was away for 8 hours** starts again on the board in front.
- **The tools call the engine by its own name,** napkin-canvas. It is the same board.

## Put a folder of designs on the board

```bash
TISSUE_TOKEN=... node tools/push.mjs my-designs --url https://YOUR-TISSUE.workers.dev --project default
```

Run it again after changes. It keeps files that were changed on the board; `--force` overwrites them.
