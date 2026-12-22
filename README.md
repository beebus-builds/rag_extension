# DeepSeek IDE

A small local IDE (file explorer + code editor + chat) that lets you **chat with DeepSeek Cloud in your own signed-in account** and have the file changes it writes land directly in your project.

It works exactly like a human using chat.deepseek.com:

```
your project folder ──► IDE (server + browser UI)
        │  picks a message: your prompt + file list + open file + edit-format instructions
        ▼
  Chrome (real Chrome, dedicated profile, launched once and remembered)
        │  Playwright types the message into chat.deepseek.com, presses Enter
        ▼
  DeepSeek Cloud replies ──► IDE reads the raw reply
        │  SSE stream sniff  →  Copy button/clipboard  →  rendered DOM fallback
        ▼
  IDE extracts ```edit path=...``` blocks  ──►  “Proposed changes” with a diff
        │  you click Apply (per file or Apply all)
        ▼
  files on disk are created/updated  (old versions backed up to data/backups)
```

No DeepSeek API key, no official API, no browser extension needed. It drives the real DeepSeek Chat website through your own logged-in Chrome.

---

## Quick start

```sh
npm install
npm start
```

Then open **http://127.0.0.1:4173** in your browser.

1. **Open a project** — type the full path of a folder (e.g. `C:\Users\you\projects\my-app`) and click *Open project*.
2. **Click “Open DeepSeek in Chrome”** in the top bar. A real Chrome window opens on `chat.deepseek.com` using a dedicated profile (`%LOCALAPPDATA%\deepseek-ide\chrome-profile`).
3. **Sign in once** in that Chrome window (email/password or Google). The login is remembered in that profile.
4. Back in the IDE, click **“Recheck sign-in”** — the status dot turns green (“DeepSeek connected”).
5. Click a file in the explorer (optional — it is sent as context), type your request in the chat box, press **Enter**.

DeepSeek replies in the Chrome window. When the reply finishes, the IDE extracts the edits and shows them under **Proposed changes** with a diff. Click **Apply** / **Apply all** — files are written, open editor tabs are refreshed, and overwritten files are backed up to `data/backups/<project-hash>/<timestamp>/…`.

Use **New chat** in the top bar to start a fresh DeepSeek conversation.

---

## How DeepSeek knows what to produce

Each message sent to DeepSeek is the user's prompt plus an appended block:

- `[DeepSeek IDE context]` — project name, flat file list (first 120 files), and the currently open file (up to 24 KB, toggleable with the *Include the open file* checkbox).
- `[DeepSeek IDE instructions]` — the output format. For every file to create/rewrite, DeepSeek writes the path on its own line and then a fenced block:

  ````markdown
  **`src/hello.js`**
  ```edit path=src/hello.js
  console.log("hello");
  ```
  ````

The block must contain the **complete** file content. The parser (`src/edits.js`) is deliberately forgiving:

- accepts `edit path=src/a.js`, `edit path="src/a.js"`, `edit:src/a.js`, `edit src/a.js`, or just a path as the info string;
- if the web UI's code-block renderer loses the info string, it recovers the path from the bold/backticked line directly above the fence (this is what makes the DOM fallback work);
- plain code snippets in prose are ignored;
- unsafe paths (`..`, absolute paths, drive letters) and duplicates are rejected/normalised.

Nothing is written until you click Apply. `src/project.js` resolves every path inside the project root, rejects symlink escapes and binary/large files, and keeps a backup of every overwritten file.

---

## Reading DeepSeek's reply reliably

DeepSeek's website is a closed React app, so the reply text is recovered using three independent methods (in this order):

| Method | What it does | Used when |
| --- | --- | --- |
| **SSE sniff** | Playwright listens for the response of `POST /api/v0/chat/completion` (the stream that powers the page) and reassembles the `RESPONSE` fragments on the server side, ignoring `THINK` fragments. This yields the exact markdown including code fences and info strings. | Default on chat.deepseek.com and on the local mock |
| **Clipboard** | Hovers the last answer, clicks its copy button, and reads the clipboard (browser API, then PowerShell `Get-Clipboard` on Windows). Raw markdown again. | If the SSE body is unavailable |
| **DOM rebuild** | Walks the rendered `.ds-markdown` element and turns every `<pre>` block back into a fenced block, using the code-block banner / `language-…` class for the info string. | Last resort |

The wait loop also detects completion independently of DOM text: it tracks the in-flight completion request and falls back to “DOM text stable for 2.5 s and no stop button” if the network request isn't seen. While waiting, the IDE shows a live text preview (polled from the DOM).

### Why headed Chrome and not headless?

Observed during testing: `chat.deepseek.com` returns **403 Request blocked** (CloudFront) to headless Chrome, while a normal headed Chrome window loads the sign-in page and works. The app therefore always launches headed Chrome. The `CHROME_HEADLESS=1` flag exists only for the local mock tests.

---

## Already signed in to Chrome with your normal profile?

Two options:

1. **Just sign in once in the app's Chrome window** (recommended). It uses its own profile, so it never touches your everyday browser or cookies.
2. **Attach to a Chrome you start yourself.** Close any existing Chrome debug instance, then start Chrome with a separate profile and a debugging port:

   ```powershell
   & "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9333 --user-data-dir="$env:LOCALAPPDATA\deepseek-ide\chrome-profile"
   ```

   (Chrome 136+ ignores `--remote-debugging-port` for the default profile, so a non-default `--user-data-dir` is required.) Sign in in that window, then start the IDE with `DEEPSEEK_CDP_URL=http://127.0.0.1:9333 npm start`. The IDE will attach over CDP and never close your Chrome.

---

## GitHub as a bridge?

GitHub is **not needed** to connect your project to DeepSeek, and on its own it can't do what you want:

- DeepSeek Chat has **no GitHub integration** — it cannot read a private repo, and it cannot push commits for you. It can only return text.
- Making a repo public so DeepSeek's web search can see it leaks your code and still doesn't give it structured, whole-repo context.
- The IDE already gives DeepSeek the context that matters (file list + open file) privately and directly, and writes the results back locally.

GitHub is still useful as an **optional safety/versioning layer**, e.g. a future “Commit & push to a `deepseek/…` branch” button after applying changes, so every AI edit is reviewable as a PR / revertable with git. That's a natural next step, not part of the core loop. (Git is installed on this machine, so it can be added with `git add/commit/push` calls in a new endpoint.)

---

## Configuration (environment variables)

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `4173` | IDE web UI port (bound to `127.0.0.1`) |
| `DEEPSEEK_CDP_PORT` | `9333` | Debugging port for the app-owned Chrome |
| `DEEPSEEK_CDP_URL` | – | Attach to an existing Chrome at this CDP URL instead of launching one |
| `CHROME_PATH` | auto-detected Chrome/Edge | Browser executable |
| `CHROME_PROFILE_DIR` | `%LOCALAPPDATA%\deepseek-ide\chrome-profile` | Dedicated Chrome profile (kept outside OneDrive on purpose) |
| `APP_DATA_DIR` | `./data` | Backups + last-opened project state |
| `DEEPSEEK_URL` | `https://chat.deepseek.com/` | Override chat page (used by the local mock) |
| `CHAT_TIMEOUT_MS` | `600000` | Max wait for a reply |
| `CHROME_HEADLESS` | off | Only for mock tests — real DeepSeek blocks headless |

---

## Tests & troubleshooting commands

```sh
npm test            # unit tests: edit parsing, SSE parsing, prompt building (12 tests)
npm run test:e2e    # full bridge against local mock DeepSeek page in headless Chrome
npm run smoke:ui    # boots the UI in headless Chrome, opens a project, edits+saves, screenshots
npm run smoke:real  # opens real chat.deepseek.com in headed Chrome, reports status, saves screenshot
```

If DeepSeek redesigns its page and the IDE stops finding the chat box or the answer, update the selector lists at the top of `src/deepseek.js`:

- `INPUT_SELECTORS` — the message box (`textarea#chat-input` currently)
- `SEND_SELECTORS` — the send button fallback
- `ANSWER_SELECTOR` — assistant markdown blocks (`.ds-markdown` currently); reasoning lives in `.ds-think-content` and is excluded

Other things to know:

- **It's a website automation, so it inherits website behaviour**: rate limits, “DeepThink”/search toggles, login challenges and UI changes all apply. Using your own account through the normal UI is the same traffic a person would generate, but automated access may still be restricted by DeepSeek's terms — use it for your own projects and at a normal pace.
- **Background use**: the IDE needs the server (`npm start`) and Chrome running. Closing the Chrome window just means clicking “Open DeepSeek in Chrome” again; the sign-in persists in the profile.
- **Server exits**: Ctrl+C in the terminal closes the Chrome the IDE launched (not an externally attached Chrome).
- **When DeepSeek ignores the format**: you'll see “No file changes were found in this reply.” The reply text is still shown; just ask again or tell it to use the `edit path=` block format.
- **No auto-apply by design**: you always see a diff first.

---

## Project layout

```
server.js                 Express server: REST API + chat SSE relay + mock completion endpoint
src/
  config.js               paths, ports, env vars
  project.js              project root, safe paths, tree, read/write, backups, apply
  edits.js                edit protocol: prompt builder, parser, path normalisation
  deepseek.js             Chrome launch/CDP, Playwright page driver, reply extraction
  deepseek-sse.js         parser for chat.deepseek.com's completion SSE stream
  mock.js                 scripted replies for the local mock page
client/main.js            UI: CodeMirror editor, explorer, chat, pending diffs (bundled by esbuild)
public/                   index.html, styles.css, generated bundles
mock/                     local mock DeepSeek page (tests only)
scripts/                  build.js, ui-smoke.js, smoke-real.js
test/                     edits.test.js (unit), e2e-mock.js (end-to-end bridge test)
data/                     runtime: state.json, backups/, smoke screenshots (gitignored)
```
