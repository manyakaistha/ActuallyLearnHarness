# Session conclusion verification

Verified on 2026-12-07 against the merged fork integration base. All session content used for verification is synthetic.

## Regression and contract checks

The fixture in `tests/fixtures/session-conclusion/synthetic.ts` has a 15-node chain, a final `synthesis` sink, answered tagged checks, and a learner request to mark all topics covered. Before conclusion, progress reports 14/15. After conclusion, it reports 15/15 and 100%. Skipped topics remain skipped while the session reports 100% settled.

Targeted command:

```sh
NODE_ENV=test node_modules/.bin/tsx --test --test-concurrency=2 \
  tests/session-conclusion.test.ts tests/render-session-conclusion.test.tsx \
  tests/session-progress.test.ts tests/question-tools.test.ts \
  tests/render-plan-block.test.tsx
```

Result: 64 passed, zero failed. After regenerating the SDK reference, the 41 checks across `plugin-api-reference`, `session-conclusion`, `render-session-conclusion`, and `question-tools` also passed. Additional refusal checks cover both malformed unresolved questions and valid pending questions, busy reopening, and practice-session separation.

## Real model check

The app ran with `npm run dev -- --webpack --port 3215`, isolated `LH_DATA_DIR` and `LH_AUTH_FILE`, and no `LH_DATA_CONFIG_FILE`. Only the permitted Copilot credential was copied to the disposable auth directory. The credential copy was deleted after verification, and the server was stopped.

`GET /api/models` listed the Copilot connection under its current provider id, `github-copilot-subscription`. `PUT /api/settings/models` configured `gpt-4.1` from that catalog. The API created a teaching session about adding zero. Three learner text inputs, plus the automatic probe handoff, produced a three-node plan and a successful conclusion. No prompt retry was needed.

The final learner input was:

> I think this is a good place to stop, mark all the topics as covered.

The stored record contained:

```json
{
  "chatId": "chat_mxdiivjr_19449cc0",
  "toolCall": {
    "name": "conclude_session",
    "arguments": {
      "summary": "You confirmed and explained the identity property a + 0 = a: adding zero means adding no objects, so the count remains unchanged. This generalizes for all numbers and is called the additive identity property. No further steps needed."
    }
  },
  "conclusion": {
    "at": "2026-12-07T16:57:37.352Z",
    "by": "teacher"
  }
}
```

A `tsx -e` script loaded the saved JSON and called:

```ts
sessionProgress(record.kind, record.tree, projectView(record.messages), false,
  record.practiceTarget, record.conclusion)
```

Observed output:

```json
{
  "label": "Session complete · 3 / 3 topics covered · 100%",
  "covered": 3,
  "total": 3,
  "percent": 100
}
```

The learner routes ran through curl against the same stored session:

```sh
curl -fsS -X DELETE -w '\nDELETE HTTP %{http_code}\n' \
  http://localhost:3215/api/chats/chat_mxdiivjr_19449cc0/conclude
curl -fsS -X POST -H 'Content-Type: application/json' \
  -d '{"summary":"Learner-side completion verification"}' \
  -w '\nPOST HTTP %{http_code}\n' \
  http://localhost:3215/api/chats/chat_mxdiivjr_19449cc0/conclude
```

Observed output:

```text
{"ok":true}
DELETE HTTP 200
{"ok":true,"conclusion":{"at":"2026-12-07T17:00:35.950Z","by":"learner","summary":"Learner-side completion verification"}}
POST HTTP 200
```

The transcript still had 13 messages after both mutations.

## Environment limits

The supplied dependency-link helper creates links outside the worktree. Turbopack rejects those links. Two plugin build guards also reject linked runtime dependencies. Local copies of the relevant plugin runtime dependencies let the required npm dev command run with webpack, without a fresh install or committed build changes.

The live chat page could not be verified with this webpack setup. It fails on the existing `node:crypto` import through `src/core/coverage.ts` and the browser core barrel. Those files are unchanged from integration. Progress, popup, and completion-card rendering were verified through the component render tests.

Two full-suite packaging checks reject dependencies outside the payload. Both failures reproduced using untouched integration test and smoke-script files extracted to an isolated directory with the same dependency links:

- `tests/next-compression-drain.test.ts`: `dependency escaped payload` for Next compression.
- `tests/provider-runtime-payload.test.ts`: `dependency escaped standalone payload` for Pi AI.

The upstream `plugin-document-proxy` forced-clone control is the other known failure. The generated SDK-reference failure from the first run was fixed by regenerating the reference. The final gate results were:

- `npm run typecheck`: passed.
- `npm run lint`: passed.
- `npm test -- --test-concurrency=2`: 6,211 tests, 6,201 passed, six failed, four skipped, zero cancelled.
- Three failures are the packaging and upstream failures described above. The other three were SDK consumer compiler subprocesses reaching their 120-second limit without compiler diagnostics.
- Sequential rerun of those three SDK tests passed, three of three, with zero failures:

```sh
NODE_ENV=test node_modules/.bin/tsx --test --test-concurrency=1 \
  tests/plugin-document-types.test.ts tests/plugin-grading-types.test.ts \
  tests/plugin-problem-types.test.ts
```

The full-suite command ran with the E2E data and auth environment variables unset. Full-suite green status remains unverified because of the three persistent environment/upstream failures; no U5 test failed.

## Integration contracts

`registerSessionConclusionPreCheck` is exported from `src/server/index.ts`. Its synchronous callback receives the stored `ChatRecord` and returns `{ uncovered: string[] }` or `null`. A nonempty uncovered list blocks teacher conclusion unless explicitly skipped. Learner conclusion bypasses the coverage guard and records uncovered ids as skipped. Registration returns a disposer. No paper-specific coverage logic is included.

The current chat listens for `lh:session-conclude` with `{ chatId }`. Its end action confirms before calling the learner route. **Make handout** dispatches `lh:handout-open` with `{ chatId }`. Conclusion persists across further messages until the learner reopens the session.
