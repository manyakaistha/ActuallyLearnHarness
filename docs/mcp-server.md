# Connect an agent to LearnHarness

The MCP server reads your courses, sessions, notes, sources, and knowledge graph. You can run it automatically over loopback HTTP while LearnHarness is open, or spawn it via stdio while the desktop app is closed. It does not call a model or change learning data.

## Start with the app

Open **Settings → Integrations** and turn on **Start MCP server when LearnHarness opens** (off by default).

- **Works everywhere:** The loopback Streamable HTTP listener runs inside the LearnHarness server process, so it works in `npm run dev`, `next start`, and the packaged desktop app without a source checkout or `scripts/lh-mcp.mjs`.
- **Port and lifecycle:** Defaults to port `3333` (`1024–65535`) on `127.0.0.1` (`http://127.0.0.1:<port>/mcp`). It automatically restarts if you switch data folders, change the port, or regenerate the token, and closes when LearnHarness exits. Startup port conflicts or credential errors are shown in **Settings → Integrations** without blocking app startup.
- **Token storage:** On first enable, LearnHarness generates a random 64-character hex bearer token and stores it in `mcp-credentials.json` inside the active data folder (`0600`). It is never written to `settings.json`, excluded from GitHub sync (`*-credentials.json*`), and never readable through MCP tools. Use **Copy token**, **Reveal token**, and **Regenerate** in **Settings → Integrations**.

Copy-paste HTTP client configurations are shown in **Settings → Integrations**:

- **Claude Code:**

  ```sh
  claude mcp add --transport http learnharness http://127.0.0.1:3333/mcp --header "Authorization: Bearer <token>"
  ```

- **Codex (`~/.codex/config.toml`):**

  ```toml
  [mcp_servers.learnharness]
  url = "http://127.0.0.1:3333/mcp"

  [mcp_servers.learnharness.http_headers]
  Authorization = "Bearer <token>"
  ```

  Codex also supports `bearer_token_env_var = "LH_MCP_TOKEN"` instead of `[mcp_servers.learnharness.http_headers]` if you keep the token in your shell environment.

- **Gemini CLI (`~/.gemini/settings.json`):**

  ```json
  {
    "mcpServers": {
      "learnharness": {
        "httpUrl": "http://127.0.0.1:3333/mcp",
        "headers": {
          "Authorization": "Bearer <token>"
        }
      }
    }
  }
  ```

## Start the server (standalone stdio)

Use a source checkout with its Node dependencies installed. The packaged desktop app does not include this script, so it cannot run the stdio script. Run the entry script with Node 22 or newer:

```sh
node /absolute/path/to/learnharness/scripts/lh-mcp.mjs
```

The default transport is stdio. Only MCP messages go to stdout. Startup information and errors go to stderr. The script resolves its own repository directory, so the client's working directory does not matter.

You can also run `npm run --silent mcp -- --data-dir /absolute/path/to/data` from the repository. Use the Node entry script in agent configurations because npm's usual script banner corrupts stdio MCP.

The server selects the first available setting in this order:

1. `--data-dir PATH`
2. `LH_DATA_DIR`
3. The desktop's `data-location.json` pointer, read without changing it:
   - macOS: `~/Library/Application Support/LearnHarness/data-location.json`
   - Linux: `~/.config/LearnHarness/data-location.json`
   - Windows: `%APPDATA%/LearnHarness/data-location.json`
4. The desktop app's default data folder, used only when it exists and no pointer is present:
   - macOS: `~/Library/Application Support/LearnHarness/data`
   - Linux: `~/.config/LearnHarness/data`
   - Windows: `%APPDATA%/LearnHarness/data`
5. `<repository>/data`

This explicit override order is specific to the MCP server. `LH_DATA_CONFIG_FILE` and `LH_DEFAULT_DATA_DIR` do not override it. The resolved directory appears on stderr. A broken desktop pointer causes startup to fail instead of silently selecting another store. Version 2 pointers must match `.learnharness-store-id`. Legacy pointers without an identity still require an existing, ordinary directory. A read-only data folder can be served: the server needs read access only.

## Configure your agent

Open **Settings → Integrations** to copy HTTP snippets (available in both source checkouts and the packaged desktop app) or, in a source checkout, stdio snippets. In the packaged desktop app, the stdio subsection shows a notice instead because the app cannot run `scripts/lh-mcp.mjs`; use the built-in HTTP option above, or run a source checkout (`npm ci`, then `npm run dev`) for stdio snippets. For stdio, the panel fills in the repository's absolute path and the server's Node executable. Merge the snippet with your existing configuration.

For Claude Desktop, add this entry to `claude_desktop_config.json`. Gemini CLI uses the same `mcpServers` shape in `~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "learnharness": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/learnharness/scripts/lh-mcp.mjs"]
    }
  }
}
```

For Claude Code, run the command shown in the panel, or adapt this example:

```sh
claude mcp add learnharness -- /absolute/path/to/node /absolute/path/to/learnharness/scripts/lh-mcp.mjs
```

For Codex, add this table to `~/.codex/config.toml`:

```toml
[mcp_servers.learnharness]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/learnharness/scripts/lh-mcp.mjs"]
```

Restart or reconnect the client after saving its configuration. These instructions do not change any global agent configuration automatically. The server requires the checkout; a packaged desktop installation alone does not contain this entry script.

## Read data

Every tool accepts optional `cursor` and `pageSize` arguments. Tool content is one JSON envelope:

```json
{"format":"json","text":"...","nextCursor":"12000","totalChars":24000}
```

The default page has at most 12,000 characters. The maximum is 24,000. To continue, repeat the same tool and arguments with `cursor` set to `nextCursor`. Join all `text` pages before parsing JSON. `nextCursor: null` marks the end. Data is read fresh on each call, so restart pagination if the app changes that record during your read. Image payloads are removed or replaced with `[image]`.

| Tool | Arguments beyond character paging | Output |
| --- | --- | --- |
| `list_courses` | None | Courses |
| `get_course` | `id` | Course, source IDs, session summaries, including inherited courses |
| `list_sessions` | `course`, `kind`, `date`, `text`, `limit`, `offset` | Filtered sessions, newest first |
| `get_session` | `id`, `mode: "markdown"` or `"structured"` | Metadata and Markdown, or question/answer results |
| `get_session_results` | `id` | Quiz, explain, probe, recall, practice-conclude, and ask-user-question results |
| `search_sessions` | Required `text`, plus session filters | Title and visible transcript matches |
| `list_sources` | Optional `course` | Registered imported source IDs and file paths |
| `read_source` | `id` | Registered UTF-8 source text |
| `graph_search` | Required `text`, optional `course`, `limit`, `offset` | Matching merged graph nodes |
| `get_graph_node` | `id` | Merged node and its reasoning chains |
| `list_notes` | Session filters | Notes-kind sessions |
| `get_note` | `id` | Notes Markdown |

`course` is a course ID and includes inherited sources. `kind` is `teach`, `practice`, or `notes`. Session lists (`list_sessions`, `search_sessions`, `list_notes`, `get_course`, `get_session_digest`) report `skipped`: the IDs of chat files that could not be read as sessions. Those files are left out of the results, and the rest of the list still works. `date` is the UTC creation date as `YYYY-MM-DD`. Text matching is case-insensitive. List and search limits default to 20 and have a maximum of 100. For more matches, repeat with `offset: nextOffset` after consuming all character pages for the current batch.

Results retain stored `questionText`, `correct`, `dontKnow`, `dismissed`, `text`, `note`, `thinking`, `readingThinking`, `confidence`, and answer fields. Confidence uses the stored 0–100 value. Failed tool results are omitted. Practice outcomes and verdicts come from the matching `conclude` call arguments, with the problem and committed solution joined through the app's reader. Missing fields remain absent.

Two resource templates expose the same bounded envelopes:

- `learnharness://session/{id}`
- `learnharness://course/{id}`

Append `?cursor=<nextCursor>` to continue a resource. Session Markdown uses the app's `sessionMarkdown` formatter. Structured mode contains question/answer results rather than raw model history.

## Serve Streamable HTTP

```sh
export LH_MCP_TOKEN="$(openssl rand -hex 32)"
node /absolute/path/to/learnharness/scripts/lh-mcp.mjs --http --port 3333
```

The endpoint is `http://127.0.0.1:3333/mcp`. The server binds only to loopback and requires `Authorization: Bearer <LH_MCP_TOKEN>` on every request. Tokens must contain at least 32 non-whitespace characters. Keep the token in the client's environment or secret store. Do not put it in the URL. The server uses stateless Streamable HTTP with JSON responses. Cross-origin browser requests are refused.

## Connect ChatGPT: UNTESTED

ChatGPT needs a remotely reachable HTTPS MCP endpoint, or its supported private tunnel. It cannot spawn this stdio script on your Mac. Current OpenAI documentation expects OAuth 2.1 for an authenticated MCP integration, including discovery metadata, PKCE, and a supported client-registration method. This server implements a static bearer token, **not OAuth discovery or an authorization server**. A plain tunnel and this token alone are not a demonstrated ChatGPT connector setup.

An untested deployment recipe is:

1. Start the loopback HTTP server with a random `LH_MCP_TOKEN`.
2. Put an MCP-compatible OAuth gateway in front of it. Configure OAuth 2.1 discovery, protected-resource metadata, PKCE, and a supported registration method. After validating the user's access token, the gateway forwards requests to the loopback server with its private static bearer token. It must strip the incoming authorization header before setting the backend token.
3. Expose the gateway's port through an HTTPS deployment or a development tunnel such as `cloudflared tunnel --url http://127.0.0.1:<gateway-port>` or `ngrok http <gateway-port>`. Forward `/mcp` and the gateway's OAuth discovery endpoints. Expose only the gateway.
4. In ChatGPT, add the remote MCP endpoint and configure the gateway's OAuth authentication. Connect and test the tools before relying on the integration.

The gateway and ChatGPT connection are not implemented or tested by this change. Deep research and company knowledge can also require dedicated `search` and `fetch` tools; this server exposes the LearnHarness tools listed above, without those compatibility aliases.

Sources consulted on 2026-12-07:

- [OpenAI remote MCP guide](https://platform.openai.com/docs/mcp)
- [Connect and test an MCP integration](https://developers.openai.com/apps-sdk/deploy/connect-chatgpt/)
- [MCP authentication requirements](https://developers.openai.com/apps-sdk/build/auth/)

## Read-only boundaries

The server has no write tools. Reads do not create a missing data directory, stamp formats, remove retired graph ledgers, or initialize app services. Readers check the store identity and the data root on every call. The full walk over managed data, which rejects links and unsupported entries, runs at most every 30 seconds per server process. Source reads accept registered IDs rather than arbitrary paths, reject traversal, symlinks, credential names, and the app's sensitive paths, and refuse binary content or files above 5 MiB. `auth.json` and `*-credentials.json` are never opened as sessions or source contents.

Imported PDFs and other binary sources remain visible in source listings, but `read_source` does not decode them. Use their extracted knowledge graph nodes or the original app for those files. The MCP client can read private learning content, so configure only clients you trust.

Run the SDK transport checks with:

```sh
NODE_ENV=test node --import tsx --test tests/mcp-server.test.ts
```

The fixture checks every tool, both resources, transcript continuation, grading and practice joins, secret and traversal rejection, HTTP authentication, and the data-tree hash after reads.
