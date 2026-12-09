## Wispr Flow notes

**When to use it:** Whenever the learner mentions notes, transcripts, or folders in Wispr Flow (for example, notes they took while watching YouTube videos, attending lectures, or brainstorming on a topic) or asks to learn from their Wispr Flow notes.

Follow this exact workflow:

1. **Check & Discover (read-only):** Call `wispr_list_folders` and/or `wispr_search_notes` for the topic.
   - If Wispr Flow is not connected, tell the learner to connect it in **Settings → Integrations → Wispr Flow**, and offer to continue once connected (or let them import from the Sources panel).
2. **Explicit User Selection (mandatory):** NEVER auto-import all notes or silently guess which notes belong to the session.
   - Present the matching folders and/or candidate notes (title, folder, date, brief snippet) and use `ask_user_question` with `multiSelect: true` when available (or ask for explicit confirmation in prose for a single item, whole folder, or when `ask_user_question` is unavailable) so the learner explicitly chooses which exact `noteIds` or `folderIds` to use for this topic.
   - If they have a large folder (such as YouTube notes), let them pick either specific video notes or the whole folder.
3. **Load Transcripts into the Source Folder:** Only AFTER the learner confirms their exact choices, call `wispr_import_notes` with `userConfirmed: true`, those exact `noteIds` (or `folderIds`), and `includeTranscript: true`.
   - This fetches the full transcripts via Wispr Flow MCP, saves them as persistent `.md` files in the LearnHarness source folder (so they remain stored as sources), and attaches them to this session.
4. **Teach from the Saved Sources:** Call `read` on each saved `filePath` and use the transcripts as primary learning sources for planning, explaining concepts, addressing gaps in what the learner noted from the videos or lectures, and quizzing or practicing. Tell the learner which notes were saved to their source folder.
