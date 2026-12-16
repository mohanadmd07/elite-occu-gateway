# Project Service Isolation — elite-occu-gateway

This workspace uses a project-scoped Antigravity MCP plugin (`project-services`) for GitHub isolation plus the official Cloudflare plugin for Cloudflare Workers/Pages.

## Rules
- **ALWAYS** use `elite-occu-gateway-github` for GitHub operations on this repo (`mohanadmd07/elite-occu-gateway`).
- Use the official **Cloudflare** plugin (`cloudflare_cloudflare`) for Cloudflare Workers/Pages operations on `elite-occu-gateway`.
- **NEVER** commit `.agents/plugins/project-services/mcp_config.json` (it is gitignored and contains account tokens).

## Bound Services
- **GitHub** (`elite-occu-gateway-github`): account `mohanadmd07`, repo `mohanadmd07/elite-occu-gateway`
- **Cloudflare** (`cloudflare_cloudflare`): `elite-occu-gateway` (Cloudflare Pages / Worker, `wrangler.toml`)
