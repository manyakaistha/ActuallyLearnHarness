# Slash commands

Type `/` at the start of the session composer to open suggestions. Continue typing to filter by command name. Up and Down select a row. Enter runs the selection. Tab completes the name. Commands with arguments complete first, so you can add the argument before sending. Escape closes suggestions before the next Escape reaches dictation or the session.

Commands unavailable in the current session are hidden. Typing an unavailable command manually shows a hint. The question dock replaces the composer while a question is pending.

| Command | Action |
| --- | --- |
| `/plan` | Open the full plan, when a plan exists. |
| `/progress` | Expand session coverage and remaining topics. |
| `/next` | Continue a teaching lesson, or request the next practice problem during the between-problems pause. Unavailable while a question is pending. |
| `/skip [topic]` | Ask to skip to a topic, or to the next topic when omitted. |
| `/hint` | Ask for a hint without the answer. With a pending question, use the existing question side thread. |
| `/explain [topic]` | Ask for a simpler, different explanation. |
| `/example` | Ask for a worked example. |
| `/quiz [topic]` | Ask to be quizzed now. |
| `/recap` | Ask for a recap of covered ideas and gaps. |
| `/end` | Request session conclusion through `lh:session-conclude`, with `{ chatId }`. |
| `/handout` | Open handouts through `lh:handout-open`, with `{ chatId }`. |
| `/notes` | Start Quick Notes in the current session's course. |
| `/practice` | Start practice in the current session's course. |
| `/export` | Download the session as Markdown. Available for every session kind. |
| `/side [question]` | Open the current teaching segment's side conversation. A supplied question becomes its editable draft. |
| `/model` | Open the existing model picker. |
| `/think <level>` | Set this session's thinking level. Levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. The settings route clamps levels to the selected model's support. |
| `/rename <title>` | Rename this session. |
| `/new` | Open the new-session page. |
| `/stop` | Stop the current turn. Available while a turn is running. |
| `/retry` | Retry a failed response without another learner message. |
| `/find [text]` | Open session find, optionally with a query. |
| `/course` | Open the sidebar course selector. |
| `/shortcuts` | Open the keyboard cheat sheet. |
| `/help` | List all commands. Alias: `/commands`. |

Learning prompts are unavailable while a turn runs, the input is blocked, or a question owns the dock. Navigation commands remain available. `/next` does not apply to notes sessions. Course session creation waits for course membership to load. `/side` needs an existing teaching segment.

Only a slash at the very start of the draft introduces a command. Command names are case-insensitive. Unknown names are sent as ordinary text, with a one-time inline hint. Start a draft with `//` to send a literal leading slash: `//foo` sends `/foo`. File-path and citation chips keep their existing input behavior.

Conclusion and handout commands use the sibling features' event contracts. They do not implement conclusion or handout generation themselves.
