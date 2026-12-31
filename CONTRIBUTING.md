# Contributing to NextStian

Thank you for your interest in contributing to **NextStian**! We welcome bug reports, documentation improvements, security reviews, and pull requests.

## Ways to Contribute

- **Report bugs** or **propose features** via [GitHub Issues](https://github.com/caspianchan31/nextStian/issues).
- **Submit pull requests** for bug fixes, docs, tests, or items on the [Roadmap](./ROADMAP.md).
- **Audit security & MCP edge cases** — strict sandboxing and permission isolation are core to NextStian.

## Local Development Setup

Requires **Node.js 22+**.

```bash
git clone https://github.com/caspianchan31/nextStian.git
cd nextStian
npm install
npm run setup
npm run dev
```

On Windows PowerShell, use `npm.cmd` if script execution policy blocks `npm.ps1`.

## Pull Request Guidelines

1. **Branch from `main`** using a descriptive branch name (e.g. `feat/v0.2-postgres-auth`, `fix/mcp-path-check`, `docs/readme-typo`). Never commit directly to `main`.
2. **Keep PRs focused and verifiable**:
   - Run all local checks before opening or updating a PR:
     ```bash
     npm run types:check
     npm test
     npm run build && npm run verify
     ```
   - Browser flows (setup, sign-in, page tree, proposals, read-only invites, in both the default and sky themes) run in CI with Playwright. To run them locally, install Chromium once with `npx playwright install chromium`, then run `npm run build && npm run test:e2e`. Each run starts its own server on an empty PGlite directory.
3. **Respect NextStian's Security Invariants**:
   - **No arbitrary code execution in MDX**: All user/agent-written MDX must pass `lib/docs/validate.ts` and render strictly through whitelisted components with safe props.
   - **Never leak secrets**: Never commit `.env.local`, API keys, tokens, or local user paths. Ensure server logs never print credentials.
   - **Explicit authorization**: Every read/write/export endpoint must enforce explicit caller permissions (never silently fall back to admin privileges).
4. **Contributor License Agreement (CLA)**:
   - NextStian is licensed under **AGPL-3.0**, and the project maintains the ability to offer commercial dual-licensing to sustain long-term open-source development without feature-gating community features.
   - By submitting a Pull Request, you agree to the terms in [CLA.md](./CLA.md) and confirm the CLA checkbox in the PR template.

## Security Disclosures

If you discover a security vulnerability (path traversal, MDX XSS/RCE, auth bypass, cross-space data leak), please open a private security advisory on GitHub rather than a public issue with exploit steps.
