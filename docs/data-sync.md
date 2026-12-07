# Sync learning data with GitHub

## Connect your first device

1. Create a **private** repository in your GitHub account. LearnHarness does not create repositories.
2. Install the system `git` command and configure your git name and email.
3. Sign in through your existing git credential helper or configure SSH access. Do not put a token in the remote URL.
4. Open **Settings → Sync** in LearnHarness.
5. Enter the repository's HTTPS or SSH URL.
6. Turn on **Enable sync**. LearnHarness commits your data, pulls existing remote history, and pushes the merged result.
7. Check the status and last sync time. Use **Sync now** to pull and push immediately.

For local testing, a `file:///absolute/path/to/repository.git` URL also works.

## Add another device

1. Open LearnHarness with its own data folder and local credentials on the other device.
2. Enter the same repository URL in **Settings → Sync**.
3. Enable sync. Existing remote data merges with this device's data.
4. Use **Sync now** before switching devices. Let active chat turns, extractions, jobs, and course scans finish first.

Keep one running server per data folder. Each device needs a separate folder. Sync refuses operations while app work is active and blocks app writes during git operations.

**Pull on startup** defaults to on. The server starts a background pull before automatic extraction and plugin initialization. Its operation times out after about 20 seconds. The app can open while the pull runs. An offline remote leaves an error in Settings and does not prevent startup. Packaged Electron runs this same server instrumentation hook.

**Push automatically** defaults to on. Data changes reset a two-minute timer. The app pushes once it is idle. A busy or offline app retries after another idle interval. The desktop app also attempts a push before quitting, with a bounded wait. Forced termination cannot guarantee a final push.

## Review a conflict

1. Open **Settings → Sync** after a failed merge or a conflict notice.
2. Follow the link to the saved `.conflict-<timestamp>.json` file.
3. Compare the copy with the current file in your data folder.
4. Apply any missing changes while the app is idle.
5. Select **Sync now**.

JSONL graph ledgers use git's union merge driver. For chat histories where one message list is a prefix of the other, LearnHarness keeps the longer list and the newer scalar fields. Other conflicts use one tool-free call to your configured extraction/worker model. Chats must retain every message id from both devices. Course results must satisfy the app's course schema and preserve course and membership ids. Settings conflicts prefer this device's version.

If the model is unavailable, fails, or produces invalid JSON, LearnHarness keeps this device's version and saves the remote version beside it. Chat listings exclude these conflict copies. Binary conflicts preserve the original bytes in the recovery copy. Restore the original extension before opening a binary copy. A sync error aborts any pending git merge. Review notices before deleting recovery copies.

Conflicted file contents go to your configured model provider. Use a provider appropriate for your learning data. Sync only with repositories you trust. Plugin source and data can be synced, and plugins can execute code when enabled.

## Check what is included

The repository includes chats, graph ledgers, managed course files, settings, themes, prompt overrides, and plugin data. Conversation text and uploaded files can contain private information. Keep the repository private.

LearnHarness adds these exclusions:

- Temporary writes matching `*.tmp-*` and `.learnharness-copy-*`.
- `debug/`, `jobs/`, `graph/positions.json`, `plugins/*/dist/`, and `node_modules/`.
- The local Antigravity profile in `antigravity/` and the `model-catalog.json` cache.
- `.DS_Store` and the machine's `.learnharness-store-id` marker.
- `auth.json`, `*-credentials.json*`, `.env*`, private key files, and certificate keys.

The secret guard refuses to commit if `auth.json`, a credentials JSON file, an `.env*` file, or a recognized private key exists anywhere inside the data folder, even if git ignores it. Move credentials outside the data folder before retrying. Incoming tracked secrets, symbolic links, submodules, and store identity markers are also refused before merging. The guard does not detect secrets pasted into chat text or arbitrary files, and cannot remove secrets from existing git history.

Sync preferences, timestamps, errors, and conflict notices live in `data-sync.json` beside the machine-local `auth.json`. They are keyed by the absolute data-folder path and never synced. `LH_SYNC_CONFIG_FILE` can override that local path, which must remain outside the data folder. Changing data folders uses that folder's own sync configuration.

Source paths, course folder paths, and allowed filesystem paths in settings can be specific to a device. Reattach unavailable folders on each device. Uploaded managed course files sync, but existing absolute references can still need repair. Git is a backup and transfer mechanism, not continuous collaboration. It does not pull periodically while you work.
