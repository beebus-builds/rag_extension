<div align="center">

# ◆ DeepSeek IDE

### Your project files. DeepSeek's brain. On your desktop and in your pocket.

[![Version](https://img.shields.io/badge/version-0.2.2-4D6BFE?style=for-the-badge)](https://deepseek.com)
[![Desktop](https://img.shields.io/badge/Desktop-Windows%2010%20%2F%2011%20x64-0078D6?style=for-the-badge&logo=windows11&logoColor=white)](#-desktop-app)
[![Mobile](https://img.shields.io/badge/Mobile-Android%208.0%2B-3DDC84?style=for-the-badge&logo=android&logoColor=white)](#-mobile-app)
[![Powered by DeepSeek](https://img.shields.io/badge/Powered%20by-DeepSeek-4D6BFE?style=for-the-badge)](#how-it-works)

**Chat with DeepSeek → review real diffs → apply changes to your files — safely, with backups.**

</div>

---

## 📦 What's in this folder

| App | File | Size | Platform |
| :--- | :--- | ---: | :--- |
| 🖥️ **Desktop** — installer | `DeepSeek-IDE-Setup-0.2.2.exe` | 118.5 MB | Windows 10 / 11 (x64) |
| 🖥️ **Desktop** — portable | `DeepSeek-IDE-Portable-0.2.2.exe` | 107.7 MB | Windows 10 / 11 (x64) — no install needed |
| 📱 **Mobile** | `DeepSeek-IDE-Mobile-0.2.2.apk` | 0.3 MB | Android 8.0+ (API 26+) |

> The two desktop executables are the **same application**. Use **Setup** for a normal install, or **Portable** to run it straight from this folder or a USB stick.

### ✨ New in 0.2.2 — fixes "Content is too long" on DeepSeek Web

- **Prompts always fit DeepSeek's input limit.** The whole message is now capped well below DeepSeek Web's single-message limit (~40,000 characters), so DeepSeek no longer rejects your request with *"Content is too long. Please shorten it and try again."* and returns an empty reply.
- **Relevant code is chosen smartly.** Files you mention by name or path come first, followed by entry points like `README.md`, `requirements.txt` and `app.py`; the open file gets the largest share. Less relevant files are listed by name and omitted with a note in the message, so DeepSeek knows they exist and can ask for one.
- **Clear truncation and omission notes.** Any file cut to fit is marked `(truncated)` in the message, and the context block lists omitted files — no silent gaps or invented code.
- **Real error instead of a stale reply.** If DeepSeek still rejects a message, the app now shows an actionable error (ask about a specific file, start a new chat) instead of returning an old answer from the same chat.
- **Mobile shares the same budget** and also sends relevance-ranked project files (not just the file list), using the same limits.
- **DeepSeek still reads your actual code:** file contents are included on every request — just selected and trimmed to fit.

### ✨ Update — VS Code-style UI + any AI provider (desktop & mobile)

- **New workbench UI:** activity bar, explorer, project search, editor tabs (CodeMirror 6), command palette (**Ctrl+K**), quick open (**Ctrl+P**), project search (**Ctrl+Shift+F**), status bar, and light/dark themes.
- **Pick the model in the chat header.** Alongside **DeepSeek Web** (your signed-in Chrome, no API key), the desktop app can talk directly to API providers:
  **OpenAI (GPT)**, **Anthropic (Claude)**, **Google Gemini**, **DeepSeek API**, **Qwen (DashScope)**, **Meta AI**, **NVIDIA NIM**, **Groq**, **Mistral**, **OpenRouter**, **Together**, or any **custom OpenAI-compatible** server (Ollama, LM Studio, vLLM, …).
- **The Android app shares the same provider list** (all of the above except DeepSeek Web, which needs desktop Chrome): provider picker, per-provider API key/model, **Test & refresh models**, custom base URL, thinking mode and streamed reasoning. DeepSeek API stays the default.
- **Settings panel:** paste an API key, choose a model, **Refresh models** and **Test connection** before sending. On desktop, API keys are stored only on your machine in the app's `data/settings.json` (`%APPDATA%\DeepSeek IDE\data\settings.json` on Windows); on Android they stay in the app's private preferences. Keys are never sent anywhere except the provider you configured and are never returned to the UI.
- **Streaming replies with reasoning and Stop:** API providers stream tokens live, show reasoning/thinking text when the model returns it, keep recent conversation history, and can be stopped mid-reply.
- **More reliable DeepSeek Web input:** large project prompts are inserted into the chat composer directly (React-safe) instead of relying on slow simulated typing, and a stalled composer now reports a clear error instead of hanging for 30 seconds.

---

## 🧭 Pick your app

| | 🖥️ Desktop | 📱 Mobile |
| :--- | :--- | :--- |
| **Connects to AI via** | `chat.deepseek.com` in your own signed-in Chrome (**no API key**) or any API provider you configure (OpenAI, Claude, Gemini, DeepSeek API, Qwen, Meta, Groq, Mistral, NVIDIA, OpenRouter, Together, custom OpenAI-compatible) | Any API provider you configure — **DeepSeek API** by default, plus OpenAI, Claude, Gemini, Qwen, Meta, Groq, Mistral, NVIDIA, OpenRouter, Together, custom OpenAI-compatible — **your own API key** |
| **Cost** | Whatever your DeepSeek web account already includes | Pay-as-you-go per your chosen provider's pricing |
| **Runs on** | Windows 10 / 11 PC | Android 8.0+ phone or tablet |
| **Your files** | Any folder on your PC, chosen with a native folder picker | A private workspace on the phone |
| **Editor** | CodeMirror 6 with tabs, file explorer and diff preview | CodeMirror 6 with Files / Editor / Chat / Changes tabs and diff preview |
| **Safety** | Nothing is written until you click **Apply**; overwritten files are backed up | Nothing is written until you tap **Apply**; overwritten files are backed up |

**Why do they connect differently?** Android cannot run desktop Chrome with automation, so the desktop's "real browser, your own login" trick is impossible inside an APK. The mobile app is a standalone API client instead, with the same provider presets minus DeepSeek Web. Both apps share the same edit format, the same diff review, and the same "nothing changes until you approve it" rule.

---

## 🖥️ Desktop app

### Quick start

1. **Run** `DeepSeek-IDE-Setup-0.2.2.exe` (or `DeepSeek-IDE-Portable-0.2.2.exe`).
   *Not code-signed → if Windows SmartScreen appears, choose **More info → Run anyway**.*
2. **Pick your project folder** on the welcome screen with **Browse…** (or type its path).
3. **Choose your model** in the chat header. For **DeepSeek Web** (default, free with your web account): click **Open Chrome** in the status bar, sign in once on `chat.deepseek.com` — the dedicated profile remembers you and your everyday browser is untouched. For an API provider: open **Settings** (gear icon), select the provider, paste your API key, pick/refresh a model, **Test connection**, then select it in the header.
4. Open a file in the explorer to pin it as the **open file** (it gets the largest share of the message). The most relevant project files are sent automatically with it. Type your request in the chat input and press **Enter** (Shift+Enter for a new line).
5. The reply streams into the chat panel (with reasoning shown when available). Proposed file edits appear under **Proposed changes** with a diff.
6. Click **Apply** on one file or **Apply all**. Open tabs refresh automatically, and previous versions are backed up.
7. **Keyboard shortcuts:** **Ctrl+K** command palette, **Ctrl+P** quick open, **Ctrl+Shift+F** project search, **Ctrl+S** save, **Ctrl+B** toggle sidebar/chat. Use the command palette or status bar to switch light/dark theme.

### Good to know

- **Needs Chrome (or Edge)** installed. Closing the Chrome window is harmless — click **Open DeepSeek in Chrome** to reopen it.
- **You sign in once.** The dedicated profile lives at `%LOCALAPPDATA%\deepseek-ide\chrome-profile`, outside OneDrive and outside your normal browser profile.
- **Backups** go to `%APPDATA%\DeepSeek IDE\backups\<project-hash>\<timestamp>\`, along with the last-opened project state.
- **Already signed in to DeepSeek in your normal Chrome?** That session is intentionally not reused — sign in once in the app's window and it will stay signed in.

---

## 📱 Mobile app

### Quick start

1. Copy `DeepSeek-IDE-Mobile-0.2.2.apk` to your phone and open it. When Android asks, allow **Install unknown apps** for the app you're opening it with. It installs over 0.2.1 with the same signing key, so your workspace, chat history and API key are kept.
2. On first launch you get a small sample project (`README.md`, `src/hello.js`) in the app's private storage.
3. Tap **⚙**, pick a **provider** (DeepSeek API is the default), and paste its **API key** — for DeepSeek get one at [platform.deepseek.com/api_keys](https://platform.deepseek.com/api_keys). Pick or type a **model**, tap **Test & refresh models** to verify the key and load the provider's model list, optionally switch on **Thinking mode**, then **Save settings**. Each provider keeps its own key, model and custom base URL, so you can switch providers without re-entering anything.
4. **Files** — browse, open, create (**＋ New file**) or delete files.<br>
   **Editor** — syntax-highlighted editing with **Save**.<br>
   **Chat** — describe a feature or fix. Replies stream in. The app sends the most relevant workspace text files within the same prompt budget as desktop; "Include open file" also pins the file currently open in the editor.<br>
   **Changes** — every proposed file appears as a diff card. Tap **Apply** on one or **Apply all**.
5. Overwritten files are backed up automatically, and deleting a file keeps a backup too. The last 20 backup sets are kept on the device.

### Settings

| Setting | Default | Notes |
| :--- | :--- | :--- |
| **Provider** | DeepSeek API | OpenAI-compatible providers or Anthropic (Claude); DeepSeek Web is desktop-only |
| **API key** | – | Per provider, stored only in the app's private preferences; optional for local custom servers |
| **Model** | Provider default (`deepseek-chat` for DeepSeek API) | Pick a suggestion, load the live list with **Test & refresh models**, or type any model id |
| **Base URL** | Provider default | Editable for **Custom server**; OpenAI-compatible requests go to `<base>/chat/completions`, Anthropic to `<base>/messages` |
| **Thinking mode** | Off | DeepSeek API sends `thinking`, Anthropic streams extended thinking; the chat shows *Thinking…* and a collapsible Reasoning section |

### Good to know

- **Private workspace.** Files live in `/data/data/com.deepseek.ide.mobile/files/workspace` and backups in `.../files/backups/`. Other apps can't browse it, and **uninstalling removes the workspace, backups, chat history and API key** — copy anything you need out first.
- **Remembered across restarts.** Chat history (the last 12 turns are sent back, with older turns as your text only so the newest message can carry the current code) and pending proposed changes survive relaunching.
- **Readable errors.** Expired key (401), insufficient balance (402), rate limits (429) and network problems are shown as clear messages instead of raw errors.
- **Self-signed APK.** It is signed with a local self-signed key rather than distributed through the Play Store, so Android will ask you to confirm installing an app from outside the store.

---

## How it works

### Desktop — real browser, your own account

```mermaid
flowchart LR
    U["You"] -->|"prompt + open file"| IDE["DeepSeek IDE"]
    IDE -->|"types the message"| CH["Real Chrome window"]
    CH <--> DS["chat.deepseek.com"]
    CH -->|"reply"| IDE
    IDE --> DIFF["Diff preview"]
    DIFF -->|"you click Apply"| FILES["Your project folder"]
    FILES -.->|"backup before write"| BAK["Backups"]
```

The IDE rebuilds each request as your prompt plus the open file, the most relevant project text files and the edit-format instructions, fits the whole message under DeepSeek's input limit (~34,000 characters budget, with omitted/truncated files marked), then inserts it into the normal chat page (using the native React-safe value setter so prompts land instantly) and presses Enter. DeepSeek's reply is recovered as raw markdown using three independent methods:

| Priority | Method | When it's used |
| :---: | :--- | :--- |
| 1 | **Stream capture** — listens to the response powering the page and reassembles the reply text | Default on `chat.deepseek.com` |
| 2 | **Copy button / clipboard** | If the stream isn't available |
| 3 | **Rendered page rebuild** — walks the displayed answer and turns code blocks back into fenced blocks | Last resort |

### Desktop — API providers (optional)

The same prompt context and edit protocol are sent straight to your chosen provider instead of the browser:

```mermaid
flowchart LR
    U["You"] -->|"prompt"| IDE["DeepSeek IDE"]
    IDE -->|"system: project files + edit protocol<br/>user: your message"| API["OpenAI / Anthropic / Gemini /<br/>DeepSeek / Qwen / Groq / custom"]
    API -->|"SSE stream + reasoning"| IDE
    IDE --> DIFF["Diff preview"]
    DIFF -->|"you click Apply"| FILES["Your project folder"]
    FILES -.->|"backup before write"| BAK["Backups"]
```

- OpenAI-compatible providers use `POST <baseUrl>/chat/completions` with `stream: true`; Anthropic uses `POST <baseUrl>/messages` with the Messages streaming format. Non-streaming JSON replies are also accepted.
- Recent user/assistant turns are kept in memory for follow-up questions while the system message is rebuilt from the current files on every turn. **New chat** clears that history.
- Model lists come from `GET <baseUrl>/models`; if a server doesn't implement it, **Test connection** falls back to a tiny one-word chat request.

### Mobile — API providers, streaming

```mermaid
flowchart LR
    U["You"] -->|"chat message"| IDE["DeepSeek IDE Mobile"]
    IDE -->|"HTTPS + API key, SSE stream"| API["Chosen provider (DeepSeek API,<br/>OpenAI, Anthropic, Gemini, …, custom)"]
    API -->|"streamed reply + reasoning"| IDE
    IDE --> DIFF["Diff preview"]
    DIFF -->|"you tap Apply"| WS["Private workspace"]
    WS -.->|"backup before write"| BAK["On-device backups"]
```

- OpenAI-compatible providers use `POST <baseUrl>/chat/completions` with `stream: true`; Anthropic uses `POST <baseUrl>/messages` with the Messages streaming format. Non-streaming JSON replies are also accepted.
- Model lists come from `GET <baseUrl>/models`; if a server doesn't implement it, **Test & refresh models** falls back to a tiny one-word chat request.
- Existing installs are migrated automatically: the old single DeepSeek API key and model become the **DeepSeek API** provider's key and model.

### The edit format

For every file it wants to create or rewrite, DeepSeek writes the path in bold backticks followed by a fenced block containing the **complete** file content:

````markdown
**`src/hello.js`**
```edit path=src/hello.js
export function greet(name) {
  return `Hello, ${name}!`;
}
```
````

The parser is deliberately forgiving:

- accepts `edit path=src/a.js`, `edit path="src/a.js"`, `edit:src/a.js`, `edit src/a.js`, or just a path as the info string;
- if the renderer drops the info string, it recovers the path from the bold/backticked line directly above the fence;
- plain code snippets in prose are ignored;
- unsafe paths (`..`, absolute paths, drive letters) are rejected, and duplicate edits are normalised.

If DeepSeek doesn't follow the format, you'll see **"No file changes were found in this reply"** — just ask it to use `edit path=` blocks.

---

## 🗂️ Where your data lives

| What | Desktop | Mobile |
| :--- | :--- | :--- |
| Project files | The folder you chose | `/data/data/com.deepseek.ide.mobile/files/workspace` |
| Backups | `%APPDATA%\DeepSeek IDE\backups\<project-hash>\<timestamp>\` | `.../files/backups/<timestamp>/` (last 20 kept) |
| Settings / login | Dedicated Chrome profile at `%LOCALAPPDATA%\deepseek-ide\chrome-profile`; provider selection + API keys in `%APPDATA%\DeepSeek IDE\data\settings.json` | App-private preferences (active provider, per-provider keys/models, custom Base URL, thinking) |
| Chat history | DeepSeek Web history in the Chrome tab; API-mode history held in the IDE window (last 24 turns, reset with **New chat**) | Stored on the device |

---

## 🩺 Troubleshooting

| Symptom | Fix |
| :--- | :--- |
| Windows shows "Windows protected your PC" | Click **More info → Run anyway** (the desktop apps are not code-signed) |
| Desktop sign-in dot stays red | Click **Open Chrome** in the status bar, finish signing in on `chat.deepseek.com`, then retry |
| Desktop chat window was closed | Click **Open Chrome** again — your login is still there |
| API provider says "Add your … API key" / 401 | Open **Settings**, select the provider, paste a valid key and click **Test connection** |
| API provider returns 404 or empty model list | Click **Refresh models** and pick one from the list, or check the model name / base URL (for custom servers include `/v1` if the server expects it) |
| DeepSeek Web composer is busy | Wait for the current reply in the Chrome window to finish (or close any dialog), then send again |
| "DeepSeek rejected the message because the input is too long" | The app already trims the prompt to fit; ask about a specific file (mention its path/name), close huge open files, or start a new chat so the failed message isn't part of the conversation, then send again |
| "No file changes were found in this reply" | The reply had no `edit path=` blocks; ask DeepSeek to rewrite the files using the format |
| Mobile can't install the APK | Allow **Install unknown apps** for the file manager/browser you're opening it with |
| Mobile says invalid API key | Re-enter the key for that provider in **⚙** and tap **Test & refresh models** |
| Mobile shows balance / rate-limit errors | Check your balance and limits on that provider's dashboard, then retry |
| Mobile can't connect or returns 404 | Check internet access, the selected provider's **Base URL** (custom servers usually need `/v1`), and the model id |
| Mobile files disappeared after reinstall | The workspace is app-private; uninstalling or clearing app data removes it |

---

## 🔐 Package integrity

These are the ready-to-use 0.2.2 packages. Each desktop package is self-contained, and the APK needs no build tools.

| File | Size | SHA-256 |
| :--- | ---: | :--- |
| `DeepSeek-IDE-Setup-0.2.2.exe` | 118.49 MB | `EB3CFCC9DD8B67DEB9ABB229974114BC139F9613EA605FED0A5DF600B801B217` |
| `DeepSeek-IDE-Portable-0.2.2.exe` | 107.66 MB | `32D7D6C8506E3E34CB525EA97942BD2AC49C238AF7A753E6A77955B3EC0A193D` |
| `DeepSeek-IDE-Mobile-0.2.2.apk` | 0.30 MB | `46BF6C9CE854281B129F437336093C79C3AA9F4D0D5F16D70E564D073A75F12A` |

On Windows, verify a download with `Get-FileHash <file> -Algorithm SHA256`; on Linux/macOS use `sha256sum <file>`.

---

## ⚠️ Good to know & limitations

- **Desktop is website automation.** Use it for your own projects at a normal pace; rate limits, login challenges, feature toggles and DeepSeek UI changes apply, and automated access may be restricted by DeepSeek's terms.
- **Mobile is API-based.** You need an API key with available balance from your chosen provider; usage is billed by that provider according to its pricing. The app never automates the website.
- **No auto-apply, by design.** Both apps always show a diff first and back up files before overwriting or deleting them.
- **Mobile workspace is private.** There is no folder picker or sync to the phone's shared storage — files stay inside the app.
- **Verification.** Both apps were checked end-to-end against local mock DeepSeek servers (the packaged desktop app on Windows, and the APK on an Android 15 emulator). Live calls with a personal DeepSeek account or API key were not run for you — sign in (desktop) or enter your key (mobile) to go live.

---

<div align="center">

**DeepSeek IDE · v0.2.2**

*Built for people who'd rather review a diff than copy-paste code from a chat window.*

</div>
