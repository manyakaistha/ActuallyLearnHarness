# Upstream merge risk (read-only survey)

Repo: /Volumes/1700 APFS/PERSONAL_PROGRAMMING_PROJECTS/lh-personal (branch fork/integration == personal/main 60af69d4).
Upstream: upstream/main e672f28e (package.json version 0.8.0, Pi libs 1.7.0). Fork: version 0.6.1, Pi 1.4.0.
Merge-base: cb25c8e4. Fork-only commits 92 (0 equal by patch-id: `git cherry upstream/main personal/main` = 83 "+" lines, 0 "-"; i.e. no byte-identical cherry-picks). Upstream-only 182.
Diffstat: upstream 471 files, +37481/-4791; fork 240 files, +22396/-1211. 87 files touched by both; 32 conflict (31 content + 2 add/add; see list).
Method: `git merge-tree --write-tree --name-only personal/main upstream/main` -> tree 4462b95e (conflicted). Read with `git show 4462b95e:<path>`.

## (a) Fork commits that duplicate upstream work

1. Subfolders from folder rows: fork cdeaa807 == upstream fda099d5 (#1064). Same files (chain-table.tsx, source-folder-tree.tsx, getting-started.md, render-source-folders.test.tsx, source-name-ui.test.tsx). Upstream version is a superset (+architecture.md, bigger source-name-ui test, +13 lines chain-table). Take UPSTREAM for all of these.
2. ChatGPT / model catalog refresh: fork b62282ad ("validated remote model catalog refresh for ChatGPT subscriptions") builds on the earlier upstream 1cfb7ea2 (manual catalog refresh, Agent settings) + 1f77ebc9 (validate wire metadata) which are also in upstream's range; fork's src/server/remote-model-catalog.ts is an add/add (11 hunks). Upstream since added: Pi 1.7.0 wire flags (#1108 c3d... c3aa), 101af956 (#1134 stop desktop setup refresh loop; adds src/core/contracts/model-catalog-http.ts, modelCatalogHttp(), notifyCatalogReaders option in refreshConnectionCatalog), 8b38deb5 (#199 transient ChatGPT discovery retries, electron/chatgpt.cjs), 6a9f459d, 95bb9171 (Pi 1.7.0).
   Fork-only extras on top: syncChatGPTStatus (src/agent/chatgpt-bridge.ts), syncChatGPTCatalogAfterRefresh, ModelCatalogRefreshOutcome/Response types, tests/chatgpt-remote-catalog.test.ts (487 lines), Copilot catalog refresh (09c7d09f, 29c50347: refreshSubscriptionModels(nativeId==="github-copilot")), initializeModelCatalog() call.
3. Equivalents of other upstream PRs? Nothing else in the fork log carries "(#NNNN)" -- no other duplicates. Fork commit 53c51196 (#1038 refused imports) is UPSTREAM only (it showed up in source-organization log only because of path filter on upstream side).
4. Auto-merged-clean areas where both sides touched same files (87 total) still need a build+test pass; notable: package.json/package-lock.json (fork changed 4 lines of package.json, 100 of lock; auto-merged -> regenerate lock with `npm install` after merge, then `npm ci` to verify), config.ts, app/api/settings/[section]/route.ts, components/home.tsx, new-session.tsx, activity-dock.tsx, keys-section.tsx, settings-dialog.tsx, docs/plugin-api/{events,plugins}.md.

## (b) Conflicts (31 content + 2 add/add), by nature

Hunk counts in parens.
Model catalog cluster (resolve together; biggest semantic):
- src/server/remote-model-catalog.ts add/add (11): fork uses `DEFAULT_DATA_ROOT` (machine-global, not relocated with data dir; config.ts:23) vs upstream `PATHS.data`; fork `keyValue` vs upstream `providerKeyPresent`; Pi 1.4.0 vs 1.7.0 wire flags. Take upstream as base, re-apply fork: DEFAULT_DATA_ROOT file path, syncChatGPTStatus import, ChatGPT-subscription reuse of `openai` shard.
- src/server/model-catalog.ts (1): refreshConnectionCatalog signature. Upstream `(provider?, {notifyCatalogReaders=true})`, `getBuiltinModels`; fork `piModels().getModels`, `initializeModelCatalog()`, `refreshSubscriptionModels(nativeId==="github-copilot")`. Merge both: new options arg + fork copilot flag.
- app/api/models/route.ts (3): upstream `modelCatalogHttp()` + `ModelCatalogHttpRefreshResponse`; fork `modelCatalog()` + `syncChatGPTCatalogAfterRefresh()` outcome bump. Keep upstream types, keep fork sync call.
- components/model-catalog.ts (3): type renames only (ModelCatalogHttp*); take upstream names.
- components/model-picker.tsx (1), components/settings/agent-section.tsx (1), src/agent/models.ts (1: upstream adds `type SimpleStreamOptions` import), instrumentation.ts (1), src/core/contracts.ts (1: fork `export * from "./contracts/courses.ts"` vs upstream `export type * from "./contracts/model-catalog-http.ts"` -> keep BOTH lines), src/core/settings.ts (1: fork adds `ANTIGRAVITY_UNAVAILABLE`, upstream adds `LEGACY_PROVIDER_KEY_MISSING_TAIL`; combine in the same `||` chain).
Extraction cluster (fork's resumable/automatic extraction vs upstream's refactor):
- src/agent/subagents/extraction.ts (4): fork `performExtraction`, `extractionErrors` Map, `active`/`resumes` promises (`__lhExtractionPromises`), `assertDataStoreWritable()`, importNotes(id param `sourceId`); upstream `executeChatBatches`, `setExtractionError/clearExtractionError/formatExtractionError`, `isChatExtractionRunning`, `importNotes(input, onAdmitted?)`, #970 readiness check. Hardest file. Recommend: take upstream structure, port fork's coverage-resume, auto-extraction hooks, data-store-writable guard.
- src/server/chats.ts (2): upstream `extractionError()/isChatExtractionRunning()` vs fork `extractionErrors.get`. Use upstream accessors, keep fork's data-dir guards.
- app/api/graph/coverage/extract/route.ts (3), components/extraction-coverage.tsx (4), tests/extraction.test.ts (1), tests/render-extraction-coverage.test.tsx (1), tests/activity-destinations.test.tsx add/add (1; fork added; upstream #1047 session-link test) -> merge both assertions.
- instrumentation.ts: fork calls `initializeAutoExtraction()` (src/server/auto-extraction.ts, fork-only); upstream removed that region. Keep fork lines, check upstream's other edits.
- src/agent/tools/jobs.ts (3): fork `resolvePolicyForChat`/course-scoped file access + `checkLearnerImage(image, chatId)`; upstream #1104/#1124/#1127 `checkPdfPage`, `checkPdfPath`, blank image path, `show_image`. Keep both: call upstream checks with fork's chatId policy argument.
- src/agent/tools.ts (1).
Sidebar/UI (fork Courses vs upstream shared session folders, #76f04ab3 and follow-ups):
- components/sidebar.tsx (6): upstream turned the list into a folder tree (components/sidebar-folders.tsx, src/core/session-folders.ts, useSourceDirectory, compactSessionList appearance, FolderPlusIcon); fork has course filter (`chatMatchesCourseFilter`, courseFilter, membership), kind filter. Semantic conflict: must filter by course/kind before tree build. Needs hand design + tests/render-sidebar*.test.tsx.
- components/chat.tsx (1: imports), components/chain-table.tsx (1), components/graph-view.tsx (1), components/source-folder-tree.tsx (2: `cn` import, TreeGuide `through` prop; take upstream).
Plugin cluster:
- src/server/plugin-host.ts (6): fork `beginActivity` hook, `deactivate()` returning {failures,timedOut}, bounded teardown, `mkdirDataDirectory`; upstream community catalog `communityEnabled`, `invalidateActivation`, `stopCommunity`, `onChange(communityEnabled)`. Interleaved; reapply by hand.
- src/server/plugins.ts (2), plugin-inference.ts (1), plugin-transport.ts (1).
Other:
- electron/main.cjs (1): fork `startupDataLocation?.currentDir ?? DATA_DIR()` into serverDataDir for readAppearance vs upstream `dataDir` const reused later; keep fork packagedDataDir, keep upstream variable if used below.
- docs/development.md, docs/getting-started.md, docs/plugin-api/README.md (1 each): text merges.

Semantic (non-textual) risks beyond conflicts:
- Fork made `PATHS`/`SOURCES_FILE` etc. mutable/relocatable getters (config.ts:82..162, data-directory feature). Upstream code that does module-scope `path.join(PATHS.data, ...)` freezes the path; upstream-added files checked: only remote-model-catalog.ts (use DEFAULT_DATA_ROOT) and electron/desktop-entry.cjs (inspect). Also check new STT/local-stt model storage and community plugin cache locations for data-dir use.
- Pi bump 1.4.0->1.7.0 may break fork's Antigravity provider (src/agent/antigravity/*), Copilot discovery and chatgpt-bridge; run typecheck.
- Upstream release 0.8.0 version bump; fork package.json version 0.6.1 will merge to 0.8.0 (fine).
- electron/main.cjs, plugin docs generated SDK reference (docs/plugin-api) must be regenerated (`createDataDirectory`, `LhMessage.lhNotice` in fork).

## (c) Fork-only features to preserve (key files)
1. Courses (largest): docs/courses.md; src/core/courses.ts, src/core/contracts/courses.ts, src/store/courses.ts, src/server/courses.ts, src/server/course-sources.ts, src/server/source-deletion.ts, app/api/courses/route.ts, app/api/courses/files/route.ts, components/courses.tsx, course-scoped graph/practice/prompts/file tools, sessionFiles attach modes, managed copies, exclusions.
2. Antigravity CLI provider w/ multi-account + quota failover: docs/antigravity.md; src/agent/antigravity/{acp-client,provider,runtime-source,stream}.ts, src/server/antigravity/{account,config,http,installation}.ts, src/core/contracts/antigravity.ts, app/api/antigravity/route.ts, components/antigravity-account-switcher.tsx, antigravity-shared.ts, settings/antigravity-status.tsx, LhMessage.lhNotice.
3. Custom data directory (copy/keep-old/delete-old, unplugged-drive recovery): config.ts DEFAULT_DATA_ROOT/DATA_CONFIG_FILE/data-location.json, src/server/data-directory.ts, data-directory-files.ts, src/core/contracts/data-directory.ts, app/api/settings/data-dir/route.ts, components/settings/data-directory-settings.tsx, electron startup data location (electron/main.cjs), electron/sensitive-paths.cjs, plugin host `createDataDirectory`.
4. Revision notes, session progress, start-session, provider pickers: src/agent/prompts/notes/00-revision.md, src/core/session-progress.ts, components/session-progress.tsx, components/start-session.ts.
5. Automatic/resumable extraction: src/server/auto-extraction.ts + instrumentation.ts hook, coverage ledger, recovery of broken session links (e4b033bd), fix 60af69d4.
6. ChatGPT remote catalog + Copilot account model discovery/Auto (b62282ad, 09c7d09f, 29c50347, tests/chatgpt-remote-catalog.test.ts).
7. Per-file source removal (475e65f3), build(desktop) productName (82c26ad1).

## Recommendation
MERGE, not rebase. Reasons: 92 fork commits with many WIP/fixup-on-fixup pairs would replay conflicts repeatedly (extraction.ts, plugin-host.ts hit 4-6 hunks each); fork is a long-lived published branch (personal/main); a single merge gives one resolution pass for 33 files and keeps `git rerere`-style future merges cheap. Do it on a throwaway branch off personal/main, with `git config rerere.enabled true`. Use `git merge upstream/main` (no squash).
Optional prep: a pre-merge commit dropping fork's cdeaa807 duplicate is unnecessary; just take upstream sides.

## Ordered checklist
1. Branch `merge/upstream-0.8.0` from personal/main; `git merge --no-commit upstream/main`.
2. Trivial/upstream-wins: docs/*.md (3), components/source-folder-tree.tsx, chain-table.tsx, graph-view.tsx, components/chat.tsx imports (keep both import sets).
3. Contracts/types first: src/core/contracts.ts (both exports), src/core/settings.ts (both constants), then model-catalog-http types.
4. Model catalog cluster: remote-model-catalog.ts (upstream base + DEFAULT_DATA_ROOT + syncChatGPTStatus), model-catalog.ts, app/api/models/route.ts, components/model-catalog.ts/model-picker.tsx/agent-section.tsx, src/agent/models.ts, instrumentation.ts. Run `tsc` + tests chatgpt-*, remote-model-catalog, model-catalog*, copilot, auth-provider-keys.
5. Plugin cluster: plugin-host.ts, plugins.ts, plugin-inference.ts, plugin-transport.ts; run plugin-host/community-catalog/data-directory teardown tests.
6. Extraction cluster: extraction.ts (hardest), chats.ts, coverage route, extraction-coverage.tsx, jobs.ts, tools.ts, tests; run tests/extraction*, activity-destinations, auto-extraction tests.
7. Sidebar: hand-merge sidebar.tsx so course filter and kind filter apply before upstream folder tree; run render-sidebar*, courses UI tests, keyboard-toggle-sidebar.
8. electron/main.cjs.
9. `npm install` to reconcile package-lock.json (Pi 1.7.0), regenerate plugin docs SDK reference, `npm run typecheck`/lint/test, `next build`, then run the real app (Antigravity panel, courses, data-dir picker, ChatGPT model refresh) before finishing.
