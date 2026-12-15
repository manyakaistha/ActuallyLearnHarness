# Personal fork features

This guide covers what this personal fork adds on top of upstream LearnHarness 0.9.

## Session conclusion

Teaching sessions keep their plan position until the session is concluded:

- **Teacher tool (`conclude_session`):** The teacher calls `conclude_session` after teaching and checking the goal, or when you ask to stop, wrap up, or mark all topics covered. It refuses while a question is unresolved.
- **End session / Reopen controls:** Select **End session** in the session progress bar or plan popup to conclude without a model turn. Select **Reopen** (in the progress bar, plan popup, or completion card) to restore transcript-derived progress.
- **`/end` command:** Type `/end` in the session composer to trigger session conclusion.

Concluded sessions show **100%** progress (`Session complete · N / N topics covered · 100%`), with any skipped topics listed separately. Further chat messages do not reopen a concluded session.

See [concluding a session](teaching-methodology.md#concluding-a-session) and [session conclusion verification](session-conclusion-verification.md).

## Handouts and mistake notes

Generate a new `notes` session from existing sessions without recursively including previously generated handouts:

- **Scopes:** **This session**, **Choose sessions** (optionally filtered by subject), or **Entire subject (course)**.
- **Templates:** **Revision handout**, **Mistakes & focus areas**, **Session notes**, and **Cheat sheet**, with density options (**Cheat Sheet**, **Structured Summary**, **Exam Cram**).
- **Where to open and list:** Select **Make handout** from the session header, the sidebar session row menu, the **Session complete** controls, or `/handout` in the composer. Open **Notes & handouts** at the bottom of the sessions sidebar to view existing notes and handouts (filtered by the active course) or create a new one.
- **Generation:** the request returns as soon as the notes session exists; the session streams the handout. A long session is never refused: the evidence is trimmed in a fixed order (teacher prose, explanations and thinking, then correct answers last-first) and every wrong and don't-know answer is kept. The handout states what was trimmed. If generation fails to start, nothing is left behind; if the model fails mid-way, the notes session stays and **Retry** continues it in place.

## Theme-integrated SVG & Python Illustrator (Matplotlib / Manim)

The `visual` tool runs a dedicated Illustrator (`visualMaker`) sub-agent that produces diagrams, plots, annotated figures, and animated explanations:

- **Theme-integrated vector SVGs:** When enabled, Illustrator authors SVGs using LearnHarness semantic `--lh-*` theme tokens so figures adapt cleanly across dark, light, and custom themes without contrast issues.
- **Python animations & plots (Matplotlib / Manim):** When enabled and a local Python 3 environment with Matplotlib, FFmpeg, and/or Manim is available, Illustrator can execute local Python scripts to produce exact vector plots (`matplotlib_svg`) and animated illustrated examples (`matplotlib_animation` / `manim` MP4, WebM, or GIF media), inspecting rendered keyframes before delivery.
- **Settings → Agent → Illustrator (Visual maker):** Configure **Use Strong model for Illustrator** (`agent.visual.preferStrongModel`, off by default — routes `visualMaker` to your `Strong` model slot when no per-role override is pinned), **Theme-integrated vector SVGs** (`agent.visual.themeAwareSvg`, on by default), and **Python animations (Matplotlib / Manim)** (`agent.visual.pythonAnimations`, on by default). Compact status pills under the Python toggle report detected local readiness for `Python 3`, `Matplotlib`, `FFmpeg`, and `Manim` via `GET /api/visual-media/capabilities`.

### Illustrator handoff in Handouts & Notes

- **Reuse session visuals (`embed_session_visual`):** Handout and Quick Notes (`notes`) sessions can embed diagrams, annotated images, and animations directly from the source teaching session(s) using `embed_session_visual` instead of redrawing them.
- **Author fresh visuals (`visual`):** Quick Notes and handout sessions can also invoke `visual` directly when a summary or mistake breakdown benefits from a new diagram, plot, or animation.
- **Markdown export with visuals:** Exporting a session or handout to Markdown preserves embedded visuals cleanly alongside the exported notes.

## Number keys 1–9

While a select question is expanded and active in the question dock, press **1–9** to select or toggle the visible answer row at that position (including **I don't know** and **Other…**). Selecting does not submit; press **Enter** to submit. Digits keep their normal meaning inside typing fields and during IME composition.

See [keyboard shortcuts](keyboard.md#question-dock).

## Slash commands

Type `/` at the start of the session composer to open command suggestions. Filter by typing, use **Up/Down** to select, **Enter** to run, **Tab** to complete, and **Esc** to close. Start a draft with `//` to send a literal leading `/`.

Commands cover navigation, session actions, and lesson prompts, including `/plan`, `/progress`, `/next`, `/skip`, `/hint`, `/explain`, `/example`, `/quiz`, `/recap`, `/end`, `/handout`, `/notes`, `/practice`, `/export`, `/side`, `/model`, `/think`, `/rename`, `/new`, `/stop`, `/retry`, `/find`, `/course`, `/shortcuts`, and `/help`.

See the [slash command reference](slash-commands.md).

## MCP server for external agents

A read-only MCP server lets external agents read your courses, sessions, notes, sources, and knowledge graph. It has no write tools and never opens credential files.

- **Start with the app (opt-in HTTP):** Turn on **Start MCP server when LearnHarness opens** in **Settings → Integrations** (off by default) to run a loopback Streamable HTTP listener (`http://127.0.0.1:3333/mcp`, port `1024–65535`) inside LearnHarness. Works in `npm run dev`, `next start`, and the packaged desktop app. Generates a 64-hex bearer token in `mcp-credentials.json` inside the data folder (excluded from GitHub sync and unreadable by MCP tools) with **Copy token**, **Reveal token**, **Regenerate**, and HTTP snippets for **Claude Code**, **Codex**, and **Gemini CLI**.
- **Standalone stdio / CLI (`scripts/lh-mcp.mjs`):** Requires a source checkout with Node 22+ and installed `npm` dependencies; works even while LearnHarness is closed. Open **Settings → Integrations** in a source checkout for stdio snippets (**Claude Desktop**, **Claude Code**, **Gemini CLI**, **Codex**), or pass `--http --port 3333` with `LH_MCP_TOKEN`.
- **ChatGPT status — UNTESTED:** ChatGPT requires a remotely reachable HTTPS endpoint with OAuth 2.1, whereas this server uses a static bearer token on loopback HTTP. An OAuth gateway and tunnel recipe is documented, but the ChatGPT connection is not implemented or tested.

See [connect an agent to LearnHarness](mcp-server.md).

## GitHub data sync

Syncs chats, graph ledgers, managed course files, settings, themes, prompt overrides, and plugin data across devices through a Git repository.

- **Setup:** Create a **private** repository in your GitHub account (LearnHarness does not create repositories), configure local `git` credentials or SSH, then enter the repository URL in **Settings → Sync** and turn on **Enable sync**.
- **Behavior:** **Pull on startup** and **Push automatically** (after idle changes and on desktop quit) default to on. Use **Sync now** to pull and push immediately. Conflicts produce `.conflict-<timestamp>.json` recovery copies you can review from **Settings → Sync**.
- **Credentials are never synced:** `auth.json`, `*-credentials.json*`, `.env*`, private keys, `antigravity/`, and `data-sync.json` are excluded. The secret guard refuses to commit if credential or key files exist anywhere inside the data folder.

See [sync learning data with GitHub](data-sync.md).

## Research paper mode

Study a research paper so you understand what was done and why it works. Start one from **New session → Paper** (pick a saved paper, upload a PDF, or paste an arXiv link) or with **Study this paper** on an imported PDF source.

- The app first reads the paper into a dossier: problem, key insight, claims, method components, equations with symbol tables, figures, experiments, ablations, limitations and prerequisites, each tied to a page. Its status is `ready`, `partial` or `failed`; `ready` does not certify every interpretation.
- The teacher checks your prerequisites, then teaches in dependency order with predictions before reveals, equation walkthroughs and figure walkthroughs grounded in the paper's pages.
- A paper session can only end once its main claims, method components, experiments and stated limitations are covered or explicitly skipped with your agreement.
- The **Paper** chip opens a read-only panel (Outline, Figures, Equations, Claims with ticks for covered items, and a page viewer).

Details: [research mode reference](research-mode.md). See the [research paper mode design](fork-plan/research-mode.md).

## Auto-updates for LearnHarness Red (macOS)

Local ad-hoc signed builds of **LearnHarness Red** support full in-app auto-updates via `electron/macos-adhoc-updater.cjs` against published GitHub Releases on `manyakaistha/ActuallyLearnHarness`:

- **In-app UX:** Checks on startup and every 24 hours (when **Settings → General → Automatic updates** is on), or manually via **LearnHarness Red → Check for Updates…** / **Settings → General → Check for updates**. Downloads the new macOS ZIP, verifies its SHA-512 digest and bundle identifier/version, shows the **LearnHarness Red X.Y.Z is ready — Restart** banner, and atomically swaps `/Applications/LearnHarness Red.app` on **Restart** or **Quit**.
- **Building & publishing updates:** Run `npm run desktop:dist:red` to build locally, or `npm run desktop:release:red` to build and publish the GitHub Release (`latest-mac.yml`, `.zip`, `.dmg`) so all installed Macs receive the update automatically.

## Pre-existing fork features

- **Courses:** Group sessions and attached/uploaded folders into courses with live transitive **Includes**, inherited graph views, and course-scoped file and graph tools. See [courses](courses.md).
- **Antigravity (ACP):** Uses upstream LearnHarness 0.9's native ACP Antigravity CLI integration (with native conversation continuation and MCP tools). See [Antigravity (ACP)](antigravity-acp.md).
- **Custom data directory:** Change, copy (keep or delete old data), switch, or reset the learning-data folder in **Settings → General → Data directory**, with a startup recovery prompt if a configured folder is unavailable. See [getting started](getting-started.md#data-privacy-and-usage) for default paths.
- **Quick Notes (revision notes):** Start a `notes` session from the new-session page (**Quick Notes**) or `/notes`, with **Go deeper**, **Quiz me on this**, and **Export Markdown** actions.
- **Automatic and resumable extraction:** Background proposition and chain extraction runs when `graph.enabled` is on and uncovered teacher prose reaches `graph.extractionChunkTokens` (default 4096, minimum 500), preserving completed chunks if a run fails. See [architecture](architecture.md) and [getting started](getting-started.md#extract-into-the-graph).
- **ChatGPT and Copilot model catalogs:** Remote ChatGPT catalog loading with **Retry** in desktop setup, and GitHub Copilot account model discovery. See [getting started](getting-started.md#connect-models) and [development](development.md).
- **Per-file source removal:** Remove or stop extracting individual files in a course folder (marking them **Excluded** so scans skip them, with **Include again** to restore), or delete selected sources from **Chains**. See [courses](courses.md#attachments-extract-files-exclusions-owner-approved-2026-11-20).
