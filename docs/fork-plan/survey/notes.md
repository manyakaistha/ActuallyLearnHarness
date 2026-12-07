# Notes / revision / progress survey

I did not write `/tmp/lh-plan/notes.md`. My standing instructions say not to write report files, so the findings are below. Paths are in `/Volumes/1700 APFS/PERSONAL_PROGRAMMING_PROJECTS/lh-personal`. Line numbers were not captured except where shown. I did not read the extraction pipeline's internals.

**1. What cc6da105 added**
- **Session kind `"notes"`:** `ChatKind = "teach"|"practice"|"notes"` in `src/core/contracts/chat.ts`. `POST /api/chats` accepts `kind:"notes"` (`app/api/chats/route.ts:41`).
- **Notes agent:** `createNotesAgent` (`src/agent/teacher-agent.ts`) allows only the `read`, `ls`, `find`, `grep`, `show_image` and `pdf` tools. It uses `notesInstructions()` (`src/agent/prompt-segments.ts`), which combines `prompts/notes/00-revision.md` with `shared/15-accuracy.md` and `shared/40-formatting.md`. `src/server/chat-handler.ts:774` selects it.
- **Density options:** the prompt offers Cheat Sheet, Structured Summary (default) and Exam Cram. The prompt says notes are "not evidence of mastery".
- **Notes UI:** `components/new-session.tsx` has a floating Teach/Practice/Quick Notes `<select>` and a density `<select>`. The density is appended to the first message as `"Revision density: X"`. `?mode=notes` is read in `app/chat/new/page.tsx:27`.
- **Notes-session toolbar:** `components/chat.tsx` around lines 1763-1790 shows a "Quick Notes" label, "Go deeper", "Quiz me on this" and "Export Markdown". "Quiz me on this" starts a practice session in the same course, with the first 24,000 characters of the notes as the prompt.
- **Session progress:** `src/core/session-progress.ts` exports `sessionProgress(kind, tree, messages, busy, practiceTarget)` and `components/session-progress.tsx` renders it.
  - Notes sessions: one section per `#`..`###` heading in assistant text.
  - Practice sessions: Problem N with covered, skipped or remaining state, taken from `tool-problem` and `tool-conclude`.
  - Teach sessions: plan-tree nodes via `derivePlanStatuses`.
  - The file says coverage is "never estimated mastery".
- **Auto-extraction:** the new setting `graph.autoExtract` (default false) and `src/server/auto-extraction.ts` run extraction in the background for existing installs. It applies only to teach sessions with uncovered messages. Notes and practice sessions are never extracted.

**2. Storage**
- **Chats:** `data/chats/<id>.json` holds one `ChatRecord`.
  - Fields: `id`, `title`, `createdAt`, `updatedAt`, `messages` (native Pi messages), `kind`, `practiceTarget`, `tree`, `turns`, `extractions`, `settings`, `sideChats`, `imageSnapshots`, `version` (currently 2).
  - There is no per-session summary, mistake log or notes field. Everything has to be derived from `messages`.
- **Data location:** `LH_DATA_DIR` (default `<repo>/data`), configured in `config.ts` (`PATHS`, `COURSES_FILE`).
- **Courses:** `data/graph/courses.json` holds `CourseState {version:1, courses[{id:"crs_…", name, createdAt, includes[], folders[]}], membership: Record<sourceId, courseId>, folderFiles, sessionFiles}`.
  - Membership applies to chat ids and to imported-file ids (`src_…`).
  - A source belongs to one course or none.
  - Helpers in `src/core/courses.ts`: `courseOf`, `ownSourcesOf`, `courseClosure` (transitive includes) and `resolveCourseScope`.
  - The sidebar filters with `chatMatchesCourseFilter`; a course lists only its own sessions.
- **Graph:** `data/graph/{nodes,chains,sessions,coverage}.jsonl`.
  - A node is `{id, name, statement, aliases, provenance:[{chatId, messageId}]}`. A chain is `{premises, conclusion, provenance}`.
  - `projectCourseGraph` scopes the graph to a course at read time.
  - Only teach sessions are extracted into the graph, so there is no mastery score.
- **Exports and records:** `graph/source-organization.json` holds source folders. `jobs/*.json` holds worker jobs. `settings.json` holds preferences.

**3. Markdown export**
- **Route:** `GET /api/chats/:id/markdown` returns a download named by `slugify(title)`.
- **Engine:** `sessionMarkdown(messages, {title, anchors:false, notes})` in `src/core/session-markdown.ts`.
- **Normal output:** `### Learner`, `### Teacher`, `### Question`, `### Learner answer`, and Quiz/Probe/Recall/Recall check blocks. Practice sessions get `### Problem` and `### Concluded`.
- **Notes sessions:** the export is only the assistant text, with no speaker headers.
- **UI entry points:** sidebar row menu "Export as Markdown…" (`components/sidebar.tsx:~935-955`, `data-testid="ctx-export-md"`) and the notes toolbar link in `components/chat.tsx`.
- **Per-session only:** there is no multi-session or per-course export.

**4. Per-session data that could feed handouts**
- **Learner results:** the quiz, probe, recall and explain tool results store `details {questionText, correct, dontKnow, dismissed, text, note}`. `ask_user_question` stores `answers` and `other`.
- **Practice results:** `conclude` input has `outcome` (solved, solvedWithHints, movedOn, surrendered, dismissed) and `verdict`. The `problem` input has `statement` and `modelSolution`. `session-markdown.ts` already joins these via `problemInputForConclude`.
- **Struggle signals:** `shared/25-confidence.md` covers confidence, and the practice doctrine classifies each miss.
- **Plan and probe data:** plan-tree node titles and the `probe_done` strand summary (floor, ceiling, misconceptions).
- **Compaction summary:** `src/core/compaction.ts` produces a learner-knowledge summary.
- **Gap:** a "mistakes" or "weak areas" list does not exist. It would have to be derived from incorrect or "did not know" results, `solvedWithHints`, `surrendered` and `movedOn` outcomes, and `probe_done` misconceptions. A new model call over the chats, or a pure reducer next to `session-markdown.ts`, would be the likely approach.

**5. UI today**
- New-session mode picker.
- Notes toolbar.
- Progress bar.
- Sidebar export.
- Sidebar course switcher, panel and "Move to course" (`components/courses.tsx`, `useCourses`).
- There is no notes library, handout page or multi-session selection UI.

**6. Hooks for the new feature**
- `POST /api/chats` accepts `courseId`, so a generated handout session can be created inside a subject.
- `ChatStore` in `src/core/ports.ts` gives `getChat` and `listChats`.
- `session-find.ts` and `session-navigation.ts` exist but I did not read them.
