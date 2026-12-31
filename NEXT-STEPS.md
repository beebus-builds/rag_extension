# NEXT-STEPS — BeeAgent v0.3.0 (handoff note)

> Read this first when continuing. It records what is built, what is decided and exactly
> what to do next. Last updated: end of the session that pushed commit after `8a91eed`.

## What this project is

- Repo: https://github.com/beebus-builds/rag_extension (branch `main`)
- **Working clone:** `C:\Users\poude\AppData\Local\Temp\opencode\rag_extension`
  (the user's OneDrive folder `C:\Users\poude\OneDrive\rag_extension` must contain ONLY the
  three release binaries — never put source there; OneDrive has reverted that folder before)
- App was "DeepSeek IDE"; the user is rebranding it to **BeeAgent** (his choice, stage 5).
- Shipped already: **v0.2.2** binaries sit in the OneDrive folder (Setup/Portable 0.2.2 + APK 0.2.2),
  fixing DeepSeek Web's "Content is too long" rejection (prompt budget + relevance ranking).
  Commit `7280e7c`. README integrity table matches those binaries.

## The user's request (v0.3.0, "all five features")

1. **Finish agent mode** — tool calling like OpenCode (read/write/search/run), approval flow. (WIP in `8a91eed` + this commit)
2. **BeeAgent branding** — name in UI/window/installer/APK, logo/icon; name changeable later in Settings.
3. **Memory + sessions** — persistent agent memory + conversation session list (save/switch/delete).
4. **Autonomous goal mode** — give a goal, agent loops until it calls `goal_complete`.
5. **Custom persona** — user's own system instructions/personality in every prompt.
6. **Permission modes** (user said "should have all these"): Settings dropdown
   `ask` (approve every command) | `safe` (auto-approve read/test/build, ask otherwise) |
   `auto` (approve everything). Default `ask`. Implemented server-side this commit.

## Status of the code right now

Committed in `8a91eed` (WIP) + the commit you are reading this in:

- `src/toolProtocol.js` — shared tool protocol: ` ```tool ` JSON fences, `parseToolCalls`,
  `formatToolResults`, `summarizeToolArgs`, `AGENT_INSTRUCTION_LINES` (includes `remember` tool),
  caps: `AGENT_MAX_STEPS=10`, `AGENT_MAX_TOOLS_PER_STEP=6`, result caps.
- `src/tools.js` — desktop executor: `toolListDir/toolReadFile/toolSearch/toolWriteFile`
  (write = immediate + backup via `project.applyEdits`), `runShellCommand` (cmd/sh, timeout,
  abort), `isSafeCommand` heuristic for `safe` mode, `remember` tool (appends to memory).
- `src/appSettings.js` — NEW store (`data/app-settings.json`): `{appName:'BeeAgent',
  persona, permissionMode, memory}` + `appendMemory`.
- `src/edits.js` — `buildIdePrompt`/`buildIdeMessages` accept `agent`, `persona`, `memory`;
  persona/memory render as `[Your persona…]` / `[Agent memory…]` blocks in the instructions.
- `src/app.js` — `/api/chat` accepts `agent:true`; `runAgent` loop (web: re-sends tool results as
  follow-up messages; API: appends assistant+user turns); `/api/tool-response` approval endpoint;
  `/api/app-settings` GET/PUT; `/api/state` includes `appSettings`; permission modes applied in
  `executeAgentTools`; events: `tool`, `tool_confirm`, `file_changed`, `note`, `done{agent,steps}`.
- Desktop client (`client/main.js` + `public/index.html` + `public/styles.css`) — OpenCode-style
  dark monospace theme, ⚡ Agent toggle, tool cards, command-approval modal (Enter/Esc),
  auto tree/tab refresh on agent writes.
- Mobile (`mobile/main.js` + `index.html` + `styles.css`) — same theme, ⚡ Agent toggle,
  JS-orchestrated agent loop over the native bridge (`N.sendChat` per step), mobile tools:
  list_dir/read_file/search/write_file (via `applyEdits`); `run_command` reports desktop-only.
- `src/mock.js` — e2e hooks: prompt containing `AGENT-TEST` → returns a `read_file` tool fence;
  follow-up containing `[tool result read_file` → `AGENT-TEST-DONE`. Same pattern for `AGENT-WRITE`
  (writes `agent-made.txt` with content `hello from the agent\n`).

### NOT done yet (the actual TODO list, in order)

**Stage 1 finish (agent mode + settings UI + tests):**
- [ ] Desktop Settings: add an "Agent" section in `renderSettings()` (client/main.js ~line 712):
      app-name input, persona textarea + preset buttons, permission-mode select, memory viewer/
      editor + clear. Wire to `/api/app-settings` (PUT). Show `appName` in title/status bar.
- [ ] Mobile settings sheet: persona + memory fields (localStorage), pass into `buildIdePrompt`.
- [ ] `test/tools.test.js`: parseToolCalls variants, formatToolResults caps, isSafeCommand cases,
      executor tests on a temp project (list/read/search/write+backup/traversal/unknown/remember),
      runShellCommand echo.
- [ ] `test/edits.test.js`: agent-mode prompt contains `[DeepSeek IDE agent mode]` + tool fences;
      persona/memory blocks appear when set; normal mode unchanged.
- [ ] `test/providers.test.js`: API agent loop with a scripted mock provider (1st reply = tool fence,
      2nd = final); permission-mode tests (`ask` → tool_confirm then approve via /api/tool-response;
      `safe` → `node -e …` auto-runs without confirm).
- [ ] `test/e2e-mock.js`: web agent scenarios using the AGENT-TEST / AGENT-WRITE hooks
      (assert tool events + file on disk + `done.agent`).
- [ ] Run `npm test`, `npm run test:e2e`, `npm run smoke:ui`, `node scripts/mobile-ui-check.js`.

**Stage 2 — sessions:** client-side session store (desktop localStorage or `data/sessions.json`;
mobile localStorage): list/switch/rename/delete, each session keeps messages; switching resets
server `apiHistory` via `/api/chat/reset` and reloads messages. OpenCode-like sidebar or dropdown.

**Stage 3 — goal mode:** `goal_complete {"summary"}` tool; when agent mode is on AND "goal mode"
is enabled, after an assistant message with no tool calls the server auto-sends
"Continue toward the goal, or call goal_complete" until `goal_complete` or a higher step cap
(~25). UI: goal input + progress. Mobile: same loop client-side.

**Stage 4 — BeeAgent branding:** `package.json` build.productName/artifactName, electron window
title, UI titles/About, `scripts/make-icon.ps1` logo (bee/hexagon), Android `app_name` + adaptive
icon; keep the Settings appName override. Update README (badges, tables, integrity hashes).

**Stage 5 — ship:** version 0.3.0 everywhere (package.json, package-lock, gradle versionCode 4 /
versionName, mobile version strings, DeepSeekClient UA, mobile-ui-check), rebuild
`npm run desktop:dist` + `node scripts/build-apk.js`, update README integrity table, commit,
push, copy the three binaries over the OneDrive folder and delete the 0.2.2 files
(folder must end with ONLY: Setup, Portable, APK).

## Environment / commands cheat-sheet

- Node v26; tests: `npm test` (27 pass now), `npm run test:e2e`, `npm run smoke:ui`.
- Desktop build: `npm run desktop:dist` (~6 min; writes `release/desktop/`).
- APK: set `JAVA_HOME=C:\Android\jdk-17.0.21.1+2`, `ANDROID_HOME=C:\Android\Sdk`,
  then `node scripts/build-apk.js` (~2 min; copies `DeepSeek-IDE-Mobile-<ver>.apk` to repo root).
  Mobile UI check: `node scripts/build-mobile.js && node scripts/mobile-ui-check.js`.
- Git identity already configured (beebus-builds / poudelbibash044@gmail.com).
- NEVER send chat messages to the user's real DeepSeek account/chat; e2e uses the local mock page.
- User's real project for smoke tests: `C:\Users\poude\OneDrive\Automated-Posts`.