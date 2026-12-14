# Agent Harness — Architecture & Implementation Plan

> Living engineering blueprint for the modular, verification-first, BYOK coding agent harness.
> Update the **Status** checkboxes and **Decision Log** as waves/modules complete so any future session or subagent has full context.

---

## 1. Core Vision & Product Differentiators

1. **Universal BYOK (Any Model / Any API Key):** Users plug in API keys or endpoints for Anthropic, OpenAI, Google Gemini, or any OpenAI-compatible provider (OpenRouter, Groq, DeepSeek, Ollama, LM Studio, vLLM) with role-based model routing (`coder`, `reviewer`, `compactor`, `explorer`).
2. **Explicit Verification-First Loop (Trust Pyramid):**
   - Normal conversational/coding turns remain fast.
   - Explicit `/verify` (or `--verify`) triggers a closed **Write → Verify → Issues Found → Fix** state machine.
   - Follows the **Trust Pyramid** from cheapest/deterministic to highest-cost:
     1. **Tier 1 (Static & Runtime Deterministic Gates):** lint, typecheck, build, unit/integration tests, coverage/custom checks via auto-detection or `.harness/verify.json`.
     2. **Tier 2 (Independent Reviewer Subagent):** Fresh-context subagent (zero coder confirmation bias) inspecting task goal + git diff + Tier 1 outputs for bugs, regressions, edge cases, and missing tests.
     3. **Tier 3 (Human Review):** Clean diff summary + verification report + trace link.
3. **Experiment-Ready Context & Caching:**
   - All conversation/tool/verification history lives in an **immutable, append-only canonical JSONL EventStore**.
   - `ContextManager` and `CacheStrategy` sit behind clean `@harness/contracts` interfaces so experimental context/caching packages can be plugged in, A/B tested via observability metrics, or discarded without touching `core`.
4. **Safety & Isolation First:**
   - Every built-in and MCP tool goes through `PermissionPolicy` (workspace path confinement, sensitive file protection, `allow`/`ask`/`deny`) and `ExecutionSandbox` (`LocalSandbox` or `DockerSandbox`).
   - `WorkspaceProvider` supports both `DirectWorkspace` (default) and `GitWorktreeWorkspace` (isolated branch/directory for parallel write subagents or safe try-and-discard verification runs).
5. **Headless Core + Local Protocol (Desktop-Ready):**
   - `packages/core` and `packages/server` (HTTP/SSE + WebSocket) contain zero UI dependencies.
   - `apps/cli` (streaming REPL first, optional TUI later) and any future Desktop/Web app (`apps/desktop`) connect as thin clients over `@harness/contracts` protocol types.

---

## 2. Tech Stack & Runtime Rules

- **Runtime:** Node.js `22+` (ESM, `"type": "module"`)
- **Monorepo:** `pnpm` workspaces (`packages/*`, `apps/*`)
- **Language:** TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true` where practical, project references / composite builds or `tsc` + `vitest`)
- **Validation:** `zod` (runtime boundary validation + tool parameter schemas)
- **Testing:** `vitest`
- **Persistence:** Pure JSON configs & append-only JSONL logs on disk (zero native database bindings)
- **Portability Rule:** Keep leaf packages and `core` on standard Node/Web APIs (`node:fs/promises`, `node:path`, `node:child_process`, `fetch`, `EventTarget`)—avoid runtime-specific APIs unless isolated behind an adapter.

---

## 3. Strict Dependency Rules (Modularity Guarantee)

```text
                       ┌────────────────────────┐
                       │   @harness/contracts   │  (Zero workspace deps; pure interfaces, schemas, events)
                       └───────────┬────────────┘
                                   │
   ┌───────────────┬───────────────┼───────────────┬───────────────┬──────────────┐
   ▼               ▼               ▼               ▼               ▼              ▼
observability   providers       sandbox          tools          context          mcp
(Wave 1)        (Wave 1)        (Wave 1)        (Wave 1)        (Wave 1)        (Wave 1)
   │               │               │               │               │              │
   └───────────────┴───────────────┴───────┬───────┴───────────────┴──────────────┘
                                           ▼
                               ┌───────────────────────┐
                               │     @harness/core     │  (Wave 2: Agent loop, subagents, DI wiring)
                               └───────────┬───────────┘
                                           ▼
                               ┌───────────────────────┐
                               │   @harness/verifier   │  (Wave 2: Gates + Reviewer loop)
                               └───────────┬───────────┘
                                           ▼
                               ┌───────────────────────┐
                               │    @harness/server    │  (Wave 3: Local HTTP/SSE + WS daemon)
                               └───────────┬───────────┘
                                           ▼
                        ┌──────────────────┼──────────────────┐
                        ▼                  ▼                  ▼
                  apps/cli (Wave 3)  apps/web (Wave 4)  apps/desktop (Wave 5, wraps apps/web)
```

**Hard Rule:** Wave 1 packages **must NOT** import each other. They communicate solely via `@harness/contracts` types and interfaces.

---

## 4. Module Map & Responsibilities

| Package | Wave | Purpose & Key Exports |
| --- | --- | --- |
| `@harness/contracts` | 0 | Shared IDs, typed errors, canonical messages, event union, provider/tool/sandbox/context/verifier/observability interfaces, client-server protocol schemas (with Zod). |
| `@harness/observability` | 1 | `InMemoryEventBus`, `JsonlTraceSink`, `MetricsCollector` (tokens, latency, cost, cache hit rate per role/model/session). |
| `@harness/providers` | 1 | `ConfigStore` (`~/.harness/config.json` + env vars), `ProviderRegistry`, `VercelAiSdkAdapter` (Anthropic, OpenAI, Google, OpenAI-compatible `baseURL`), `RoleModelRouter`. |
| `@harness/sandbox` | 1 | `PermissionPolicyEngine` (path confinement, sensitive-file guardrails, rule matching), `LocalSandbox`, `DockerSandbox`, `DirectWorkspace`, `GitWorktreeWorkspace`. |
| `@harness/tools` | 1 | `DefaultToolRegistry` + built-in tools (`read_file`, `write_file`, `edit_file` with unified diff, `list_dir`, `glob`, `grep`, `run_command`). |
| `@harness/context` | 1 | `JsonlEventStore` (append-only canonical history), `SlidingCompactionContextManager` (default strategy), `DefaultCachePolicy` (provider `CacheHint` placement + hook points for custom experiments). |
| `@harness/mcp` | 1 | `McpClientManager` wrapping `@modelcontextprotocol/sdk` (stdio + Streamable HTTP/SSE) to expose MCP tools as standard `ToolDefinition`s. |
| `@harness/core` | 2 | `AgentRuntime`, `SessionManager`, `SubagentRunner` (isolated child runs + optional worktree isolation), `HarnessEngine` wiring all modules via DI. |
| `@harness/verifier` | 2 | `StackDetector` + `.harness/verify.json` loader, `DeterministicGateRunner` (Tier 1), `IndependentReviewer` (Tier 2 fresh-context subagent), `VerificationLoop` (Write→Verify→Fix). |
| `@harness/server` | 3 | Local HTTP/SSE + WebSocket daemon exposing `HarnessProtocol`, session lifecycle, streaming events, and interactive permission round-trips. |
| `apps/cli` | 3 | Streaming CLI REPL (`harness`) connecting to `@harness/server` (or embedded engine), slash commands (`/auth`, `/model`, `/verify`, `/sandbox`, `/trace`, `/compact`, `/clear`), diff & approval prompts. |
| `@harness/web` (`apps/web`) | 4 | Local Vite + React + TypeScript + Tailwind + shadcn/ui client using browser `WebSocket` + `fetch`, `@harness/contracts`, configurable server URL, and `HostPlatformAdapter` (Electron-ready). |
| `apps/desktop` | 5 | Future Electron shell wrapping `apps/web` + embedded `@harness/server` + `ElectronHostAdapter` (native OS folder picker, etc.). |

---

## 5. Wave Checklist & Current Status

### Wave 0 — Foundation & Contracts
- [x] Initialize Git repo + `.gitignore` + `.editorconfig`
- [x] Configure root `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `vitest.config.ts`, `eslint.config.mjs`
- [x] Implement `@harness/contracts` (`ids`, `errors`, `messages`, `events`, `providers`, `tools`, `sandbox`, `context`, `verifier`, `observability`, `protocol`)
- [x] Add Zod schemas & unit tests for `@harness/contracts`
- [x] Verify clean build, typecheck (`src` + `test`), ESLint, and Vitest across Wave 0

### Wave 1 — Independent Leaf Modules (Parallel Subagents)
- [x] `@harness/observability` (unit tested)
- [x] `@harness/providers` (unit tested with mocked SDK transport)
- [x] `@harness/sandbox` (unit tested: policy confinement, local sandbox, worktree manager)
- [x] `@harness/tools` (unit tested against temp workspaces + mocked sandbox)
- [x] `@harness/context` (unit tested: append-only JSONL store, truncation/compaction, cache hints)
- [x] `@harness/mcp` (unit tested with mocked/in-memory MCP transport)

### Wave 2 — Core Engine & Verification Loop (Subagents)
- [x] `@harness/core` (unit + integration tested with fake `ModelAdapter`)
- [x] `@harness/verifier` (unit + integration tested: Tier 1 gates + Tier 2 reviewer + retry loop)

### Wave 3 — Daemon Server & CLI REPL (Subagents + E2E)
- [x] `@harness/server` (protocol integration tests over HTTP/SSE + WS)
- [x] `apps/cli` (command parser, REPL streaming renderer, interactive permissions, `/verify`, `/auth`, `/model`)
- [x] Full workspace E2E verification

### Wave 4 — Web UI (`apps/web`) & Server Extensions
- [x] **Wave 4A — Contracts & Server API Extensions (`@harness/contracts`, `@harness/server`):**
  - [x] Shared browser-safe HTTP DTO schemas in `@harness/contracts` (redacted provider config, profile upsert, role routing, workspace diff, trace page, sandbox update)
  - [x] Provider/BYOK endpoints: `GET /providers/config` (secrets redacted), `PUT /providers/profiles`, `DELETE /providers/profiles/:id`, `PUT /providers/routing`
  - [x] Workspace diff endpoint: `GET /sessions/:id/diff` (`git status` + unified diff, non-git graceful fallback)
  - [x] Traces & cold metrics hydration: `GET /sessions/:id/traces` + cold-session `MetricsSummary` hydration from `EventStore`
  - [x] Runtime sandbox toggle (`PUT /runtime/sandbox`) & pending permission prompt replay (`GET /sessions/:id/permissions/pending` / WS connect replay)
  - [x] CORS `Access-Control-Allow-Methods` expanded (`GET, POST, PUT, DELETE, OPTIONS`) with strict `Origin` + `Content-Type: application/json` enforcement on mutating endpoints
- [x] **Wave 4B — Local Web UI (`apps/web`, Vite + React + TypeScript + Tailwind + shadcn/ui):**
  - [x] Scaffold `apps/web` (`@harness/web`) with Vite, React, TypeScript (`strict`), Tailwind CSS, and uniform **shadcn/ui** styling & component primitives (`Button`, `Card`, `Badge`, `Dialog`, `Tabs`, `Select`, `Input`, `Textarea`, `Separator`)
  - [x] Browser-standard `WebSocket` + `fetch` client (`HarnessBrowserClient`) sharing `@harness/contracts` types/schemas and configurable server URL
  - [x] `HostPlatformAdapter` interface (`BrowserHostAdapter` for web; swappable `ElectronHostAdapter` for future `apps/desktop`)
  - [x] Views: Session/Workspace sidebar, Chat streaming + collapsible reasoning + tool cards, Interactive tool permission approvals (`allow once` / `allow session` / `deny`), Trust Pyramid `/verify` loop status, Diff previews (inline + full workspace git diff), BYOK API-key/model settings, and Session metrics/traces inspector
  - [x] Component/client unit & integration tests + workspace build/lint/typecheck verification

### Wave 5 (Future) — Desktop App (`apps/desktop`)
- [ ] Electron shell wrapping `apps/web` build + embedded `@harness/server` + `ElectronHostAdapter` (native folder picker)

---

## 6. Decision Log

- **2026-12-10:** Selected **Node.js 22+ + pnpm workspaces + TypeScript + Vitest** on technical merit for Desktop/Electron, `node-pty`, MCP SDK, and Windows compatibility while avoiding non-standard runtime APIs.
- **2026-12-10:** Selected **Headless Core + Local Server + CLI REPL first** so a Desktop/Web UI can attach cleanly later without core rewrites.
- **2026-12-10:** Selected **JSON / JSONL files** for session history, observability traces, and config (zero native dependencies, inspectable).
- **2026-12-10:** Selected **explicit `/verify` loop** (Tier 1 deterministic gates → Tier 2 fresh-context Reviewer subagent → Fix loop) rather than running heavy verification automatically on every turn.
- **2026-12-10:** Added `WorkspaceProvider` abstraction (`DirectWorkspace` + optional `GitWorktreeWorkspace`) to support safe parallel write subagents and isolated verification experiments.
- **2026-12-10:** Completed Wave 0 (`@harness/contracts`). Switched `ids.ts` to Web Crypto `globalThis.crypto.randomUUID()` so `@harness/contracts` has zero Node built-in dependencies and can be bundled into future Desktop/Web renderers; added `tsconfig.test.json` so `typecheck` covers both `src` and `test`.
- **2026-12-10:** Completed Wave 1 across all 6 independent leaf modules (`observability`, `context`, `sandbox`, `tools`, `providers`, `mcp`). Fixed QA findings (symlink/junction confinement in `@harness/tools`, `keptFromSeq` + `toolCount` propagation in `@harness/context`/`@harness/contracts`, concurrent `connect()` guard in `@harness/mcp`, and timer/worktree cleanup polish in `@harness/sandbox`). All 10 test suites (93 tests) pass.
- **2026-12-10:** Completed Wave 2 (`@harness/core` and `@harness/verifier`), keeping both decoupled via `@harness/contracts` DI and audited by an independent QA subagent. Fixed glob character-class escaping in `ToolDispatcher` and `maxIterations` + `autoDetectGates` merging in `DefaultVerifier`. All 12 test suites (115 tests) pass.
- **2026-12-11:** Completed Wave 3 (`@harness/server` and `@harness/cli`), audited by an independent QA subagent. Fixed `ws.send` `null` callback bug, added non-streaming `llm.completed` rendering in `TerminalRenderer`, fixed WS connect-timeout unhandled error listener, added live `DefaultProviderRegistry.reload()` + `POST /providers/reload` for instant `/auth` & `/model` updates, enforced HTTP origin + `application/json` CSRF checks, and hardened `dispose()` / concurrent `stop()`. All 14 test suites (133 tests) pass.
- **2026-12-11:** Planned Wave 4 (`apps/web` Vite + React + TypeScript + Tailwind + shadcn/ui) as a browser-standard client over `@harness/server` and `@harness/contracts`, isolating OS actions behind `HostPlatformAdapter` for clean future wrapping inside Electron (`apps/desktop`). Identified required `@harness/server` HTTP/WS extensions (masked BYOK config CRUD, git diff, trace pagination / cold metrics hydration, sandbox mode update, pending permission replay, and `PUT`/`DELETE` CORS methods).
- **2026-12-11:** Completed Wave 4 (`@harness/contracts` HTTP DTOs, `@harness/server` Web API extensions, and `@harness/web` Vite + React + Tailwind v4 + shadcn/ui app). All 16 test suites (139 tests), ESLint, TypeScript builds, and `apps/web` Vite production bundle pass.

