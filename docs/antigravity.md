# Google Antigravity

LearnHarness uses Google's official Antigravity CLI (`agy`) over Agent Client Protocol (ACP). Model menus and usage label its billing **Antigravity (subscription)**; LearnHarness shows no dollar estimate. Requests use your Antigravity plan's model access and limits.

## Set up

1. Open **Settings → Providers → External CLI** and enable **Antigravity**.
2. Select **Install**. LearnHarness downloads about 220 MB from Google, verifies the release's SHA-512 checksum, and installs the executable in its data directory.
3. Add one or more accounts (for example, personal and work Google accounts). Select **Sign in** on an account to launch `agy acp --login`, open the Google sign-in link it prints, and paste the authorization code (or full callback URL) back into LearnHarness.
4. Wait for the account's email, plan tier, and model count to appear, then choose an Antigravity model from the active account's catalog. Use **Refresh models** if your plan or model access changes, and **Activate** to switch which account handles turns.

Select **Update** when a newer version is available. **Remove downloaded runtime** removes the installation while keeping your accounts, profiles, and catalogs. Wait for active Antigravity requests and account operations to finish if the runtime is in use.

## Multiple accounts and quota failover

Each Antigravity account in LearnHarness gets its own isolated profile directory (`accounts/<hash>/` under `ANTIGRAVITY_DIR`), login token file, model catalog (`models.json`), and per-process temporary directory (`tmp/<hash12>/run-*`). Model pickers expose the **active** account's catalog. Different accounts can run concurrently if a turn starts before you switch the active account.

If an active account hits a quota limit (`RESOURCE_EXHAUSTED` / `Individual quota reached`) before emitting any output for the turn, LearnHarness pauses that account until the reset window `agy` reports (defaulting to 1 hour if unspecified), automatically activates the next signed-in, unpaused, non-busy account in list order whose catalog includes the requested model, and replays the turn on the new account. A short notice (`lhNotice`) is attached to the resulting assistant message naming the paused account, reset time, and switched account. If every eligible account is out of quota, the turn fails with each paused account's reset time.

## How file-based credentials work (`SSH_CONNECTION`)

In `agy` 1.5.x, Google logins are normally stored in a single shared OS Keychain item unless `agy` believes it is running over SSH. To isolate multiple accounts without touching the OS Keychain, LearnHarness sets `SSH_CONNECTION` (preserving an existing value, or defaulting to `127.0.0.1 0 127.0.0.1 0`) along with `AGY_ACP_FORCE_FILE_STORAGE=1` when launching `agy`. In this mode:

- `agy` stores each account's login in its own profile (`<profile>/antigravity-acp/antigravity-oauth-token`, mode `0600`) instead of the shared Keychain.
- Sign-in runs via `agy acp ... --login`, printing a Google URL (`https://accounts.google.com/o/oauth2/auth` with `https://antigravity.google/oauth-callback`) and reading the pasted code or callback URL over stdin.
- **This relies on undocumented `agy` behavior** (tracked upstream in `google-antigravity/antigravity-cli#1610`). Re-check multi-account credential isolation whenever updating `agy` to a new version.
- **Existing OS Keychain logins do not carry over** to LearnHarness accounts; sign in per account inside LearnHarness (and single-account profiles migrated from earlier versions start signed out).
- Any subprocess spawned by `agy` inherits `SSH_CONNECTION` from its environment. LearnHarness disables `agy`'s built-in shell/terminal tools anyway (`clientCapabilities.terminal = false` and permission requests are denied).

## What goes through the CLI

The CLI receives the LearnHarness system prompt, the conversation context needed for the request, and images when included. Tool calls and results pass through a local bridge for LearnHarness tools. Google processes the resulting model requests. LearnHarness stores each account's model list and reported context window locally and records non-secret account metadata (`accounts.json`: id, name, tier, sign-in time, quota pause). LearnHarness never exposes tokens, codes, or profile paths in API status responses, and reads only `id_token_email` (and checks non-empty `token.access_token`) from the token file without following symlinks.

LearnHarness starts the CLI in an empty temporary workspace, supplies a private profile to isolate CLI configuration, advertises no client file or terminal access, appends a preamble telling the model that only LearnHarness tools work, and denies every ACP permission request except approved LearnHarness tool calls. Built-in tools cannot be switched off over ACP, so with agy 1.5.12:

- Commands and file writes (inside or outside the workspace) ask permission and are denied.
- File reads inside the empty workspace run without asking; reads outside it ask and are denied.
- **Web search (`search_web`) runs without asking.** Queries go to Google like the model request itself.
- Subagent and scheduling tools can start, but their file and command work goes through the same denied permissions, and they stop when LearnHarness ends the CLI process.

These are application-level controls. The CLI still runs with the server user's OS permissions and has no OS sandbox. LearnHarness tools continue to use their own permissions and file-access settings.

## Questions, reuse, and usage

The persisted LearnHarness transcript is authoritative. A tool call holds the CLI session open until LearnHarness returns the result, so an answered question continues the same Antigravity session (and never reuses a live process across different accounts). agy abandons a held tool call after about 3 minutes (not configurable over ACP in agy 1.5.12); LearnHarness then ends that session, and the answer starts a fresh session that replays the conversation as labelled text (like [Claude Code](claude-code.md)). Held sessions also end after 10 minutes idle or on a server restart.

Each model's context window comes from agy (for example 131,072 tokens for GPT-OSS 120B and about 1M for Gemini and Claude). Context usage is agy's per-call report; output tokens are the whole prompt's. Cache-read counts are not shown.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Installation fails | Confirm the computer can reach Google's update server and Google Cloud Storage. macOS and Linux require the system `tar` executable. Retry if checksum verification failed. |
| Sign-in stalls or times out | Check for the 90 s slow-start or 30 s network hint (broken IPv6 often stalls `agy`'s bundled Python). Cancel and restart sign-in if needed. |
| Pasted code rejected | Paste either the authorization code shown on `antigravity.google/oauth-callback` or the full callback URL from the same sign-in attempt. |
| Model is missing | Confirm the active account is the intended one and check its plan tier, then select **Refresh models**. |
| Account out of quota | Wait for the reported reset time or add another Antigravity account for automatic failover. |
| Removal reports the runtime or account is in use | Let active Antigravity requests or account operations finish, then retry. |

Verify AI claims independently—they may be inaccurate, incomplete, misleading, or outdated.
