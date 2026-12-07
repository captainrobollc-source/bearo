# Bearo — a local, always-on AI agent

Bearo runs on your own computer around the clock. You talk to it in a main chat, from the Control Center or Telegram, and open side chats when you want a clean slate. It handles email, calendars, Canvas, documents and websites for you. Anything that commits you to something waits for your OK first.

> The project began as "Dot", so commands, settings and files keep that name: `npm run dot`, `DOT_*` variables, `dot.config.yaml`, `~/DotDropzone` and the **DotClone Daemon** task.

```
┌──────────────────────── your computer ────────────────────────┐
│                                                               │
│  Control Center (React)  ◀── WebSocket + REST ──▶  Bearo daemon │
│  http://localhost:7420        (loopback + token)   (Node/TS)  │
│                                                     │         │
│   Telegram ◀── long polling (locked to your chat id) ┤         │
│                                                     ├─ LLM router: Anthropic · OpenAI · Gemini · local
│                                                     ├─ Heartbeat + self-scheduling task runner
│                                                     ├─ SQLite (FTS5 + embeddings): chat, tasks, memory, docs
│                                                     ├─ Gmail / Outlook / IMAP+SMTP · Google / Outlook Calendar / CalDAV
│                                                     ├─ Google Drive, Sheets & Docs · Canvas · eBay
│                                                     ├─ Chrome via Playwright (one profile per account profile)
│                                                     ├─ Python sandbox (Pyodide in Deno, no network) · file maker
│                                                     ├─ MCP client + one-click catalog · files · terminal (gated)
│                                                     └─ OS keychain / 1Password (secrets never reach the model)
└───────────────────────────────────────────────────────────────┘
```

- **One chat, many tasks.** Ask several things at once. Quick answers come straight back; long jobs become background tasks that report progress in the same thread. Examples of long jobs: "wait on hold with Comcast support", "check Canvas every evening", "remind me when the refund lands".
- **Proactive.** A heartbeat (every 15 minutes by default, quiet hours respected) checks mail, calendars and Canvas. It flags deadlines, conflicts and anything urgent, and tells you about it in the app and on Telegram.
- **Three permission tiers.** Reading is automatic. Routine actions you've pre-approved run under your own rules. Sending email, inviting people, submitting things, spending money, sharing sensitive data or changing files always waits in the Approvals inbox, with Approve / Edit / Reject in the app and on Telegram.
- **Profiles stay separate.** Personal, School and Work keep their own accounts, memory, documents, secrets and Chrome profile. A task only sees another profile when you name both together.
- **Set up in the app.** Connect Gmail, Google Calendar, iCloud, Canvas and more from the **Connections** page. Each connection is checked before it's saved, and passwords go straight to your OS keychain.
- **Tracking.** The **Tracking** page holds page watches (price drops, restocks, seats opening), bills and subscriptions with reminders before each due date, packages pulled from shipping emails, and follow-up nudges for emails nobody answered.
- **Assignments, start to finish.** Ask Bearo to do a Canvas assignment and it reads the instructions, rubric, course files and syllabus, researches, drafts, checks the draft against the rubric, and saves it to `Documents\Bearo Drafts` (and Google Drive) for you to review. It submits only when you approve the submission card.
- **Real files, real math.** Bearo reads spreadsheets, slide decks, scanned PDFs, iPhone photos and recordings. It makes Word, PDF, Excel, CSV and PowerPoint files. It runs Python in a locked sandbox for anything that needs actual computation. See [Making files & running code](#making-files--running-code).
- **Chats you can rewind.** Edit or rewind any message, start fresh in the main chat, or open a side chat that starts with no history. See [Chats](#chats).
- **Extend it yourself.** Drop a plugin folder into `Documents\Bearo Plugins` to give Bearo new skills or connections. You can write one by hand or have an AI coding agent like Codex write it from the guide in that folder, without the Bearo source. See [Plugins & skills](#plugins--skills).
- **A face for the daemon.** Bearo's avatar is a small brown bear. It breathes and blinks when idle, bobs with its ears twitching while it works, waves an amber paw when it needs you, and sleeps when paused or offline.

---

## Requirements

- **Node.js 20.12 or newer** (tested on Node 24)
- **Google Chrome** (or Microsoft Edge: set `browser.channel: msedge`). Bearo drives your installed browser; it never downloads one.
- Windows 10/11, macOS 13+, or Linux with a desktop session
- At least one LLM: an Anthropic, OpenAI or Gemini API key, or models on your own computer through Ollama (or another OpenAI-compatible server such as LM Studio or vLLM)

## Quick start

```powershell
npm install
npm run doctor                                          # checks everything below
```

**Development** (hot reload; open **http://localhost:5173**):

```powershell
npm run dev
```

**Production** (builds the UI; the daemon serves it at **http://localhost:7420**):

```powershell
npm run build
npm start
```

**Always on** (starts at login and restarts if it crashes; see [Running 24/7](#running-247)):

```powershell
npm run service:install
```

> **API keys:** open **Settings → API keys & services** and paste an Anthropic, OpenAI or Gemini key (or a local model server URL). Keys are checked against the provider, saved in your OS keychain, and take effect immediately — no restart. The same page takes the Google OAuth client and the Telegram bot token + chat ID ("Find my chat ID" lists who messaged your bot).
>
> **Accounts:** open **Connections** and pick a service: Google (Gmail and Calendar), Canvas, iCloud, Yahoo, Fastmail, any IMAP inbox or any CalDAV calendar. Bearo tests each one before saving. The same page manages saved website logins, MCP tool servers and profiles. Nothing needs a config file.

---

## Configuration

Almost everything is set in the app:

| Where | What |
|---|---|
| **Connections** | Profiles, email/calendar/Canvas accounts, saved website logins, MCP servers. Stored in `data/workspace.json`; every password and token goes to the OS keychain and only a reference is kept. |
| **Settings** | API keys (OS keychain), Google sign-in key, Telegram, theme, heartbeat interval, quiet hours, alert level, browser window mode, provider/model, voice, concurrency. |
| `.env` (optional) | The same keys as environment variables, plus the daemon port. Keys saved in Settings override it. See `.env.example`. |

**Choosing a model.** In **Settings → Models**, the agent model and fast model lists come straight from your provider: each entry is a model your API key can use. **Default** uses the provider's default (Claude Sonnet 5.5 and Claude Haiku 5.5 for Anthropic). Choose **Other model id…** to type any id that isn't listed. Switching providers puts both back to that provider's defaults, because model ids only work with their own provider. The same goes for **Auto**: your picks stay with the provider you made them for, so if a different provider takes over (you add or remove a key), it uses its own defaults until you pick again.

**Thinking (OpenAI).** Bearo talks to OpenAI through the Responses API, so reasoning models keep thinking while they browse and use tools. **Settings → Models → Thinking** sets how hard the agent model thinks: **Off**, **Low**, **Medium** (the default) or **High**. More is smarter on multi-step tasks, but slower and uses more tokens. Quick jobs like triage and summaries use Low at most. Other providers ignore this setting.

- The model's reasoning comes back encrypted and goes back in with the next step, so it keeps its train of thought across tool calls. OpenAI doesn't store the conversation (`store: false`).
- If `OPENAI_BASE_URL` points at a proxy or server without `/responses`, Bearo notices and uses chat completions there. Set `OPENAI_API=chat` to always use chat completions. On chat completions, some models only take tools with thinking off.

**Local models (Ollama).** **Settings → Language models → Ollama** sets it up without typing anything:

- **Not installed:** a link to download it. **Installed but not running:** **Start Ollama** opens it. **No usable model:** one-click downloads (`qwen3.5:9b`, or `qwen3.5:4b` for smaller graphics cards) or any name from ollama.com/library, with progress.
- **Connect** saves the address and a model that can use tools (Bearo's agent needs them) and fits on your graphics card, preferring one Ollama recommends. The list says which models can see images, which can't use tools and which are too big for the card. Connected, Ollama is a backup when the cloud models fail; **Use for chat** makes it the main model.
- **Speed depends on the model fitting on the graphics card.** One that doesn't runs partly on the processor, several times slower. On an 8 GB card, `qwen3.5:4b` fits entirely and writes about 115 tokens a second; `qwen3.5:9b` doesn't (about 44 a second with a 16K context, 12 with 64K). The card warns when the model in use doesn't fit and offers one that does. Bearo reads the card's memory with `nvidia-smi` (NVIDIA) or from the Mac's memory (Apple silicon).
- Bearo talks to Ollama through its own API, not the OpenAI-compatible one, because only that takes a context size. Ollama's default is small (4,096 tokens on an 8 GB graphics card) and Bearo's instructions and tools alone are about 7,000, which Ollama would silently cut. Bearo asks for just enough room for each request, measured from Ollama's own token counts, in steps of 4K: every bit of context costs graphics memory. A loaded size a little bigger than needed is kept, so the model isn't reloaded for every step. `LOCAL_LLM_NUM_CTX` fixes the size; `LOCAL_LLM_API=openai` goes back to the OpenAI-compatible API.
- Thinking models (Qwen 3.5 and others) think first only at **High** in Settings → Models → Thinking. At **Medium** (the default) and below they answer straight away, which is much faster on a home graphics card.
- Images: Bearo asks Ollama which models can see them, so `LOCAL_LLM_VISION` isn't needed.
- A small local model is weaker than Claude or GPT at long, many-step jobs like filling in websites. It's good for chat, writing and short tasks.
- LM Studio, vLLM, llama.cpp or an Ollama on another computer: enter the address under **Another local server**. An Ollama address without `/v1` (`localhost:11434`) is fixed for you.
| `dot.config.yaml` (optional) | Advanced options only: allowed folders for file tools, browser channel/path, dropzone location, your name and timezone. See `config/dot.config.example.yaml`. On the very first start, any profiles, accounts and MCP servers in it are imported into the app once. After that the app is the source of truth. |

### Environment variables

| Variable | Purpose |
|---|---|
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` | Cloud LLM providers. The first configured one is primary; the rest are fallbacks. |
| `LOCAL_LLM_BASE_URL`, `LOCAL_LLM_MODEL`, `LOCAL_EMBED_MODEL`, `LOCAL_LLM_VISION`, `LOCAL_LLM_NUM_CTX` | Local server (e.g. `http://127.0.0.1:11434/v1` for Ollama; Settings → Ollama sets these for you). Without a model, Ollama's suggested one is used, never one that runs on ollama.com instead of your computer. |
| `*_MODEL`, `*_FAST_MODEL`, `DOT_LLM_PROVIDER`, `DOT_LLM_MODEL`, `DOT_FAST_MODEL`, `DOT_EMBED_PROVIDER` | Model overrides. Defaults: `claude-sonnet-5-5` / `claude-haiku-5-5`, `gpt-5` / `gpt-5-mini`, `gemini-2.5-pro` / `gemini-2.5-flash`. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | OAuth client for Gmail, Google Calendar and Google Drive. |
| `DOT_DRAFTS_DIR` | Where assignment and document drafts are saved (default `Documents\Bearo Drafts`). |
| `DOT_PLUGINS_DIR` | Where Bearo looks for plugins (default `Documents\Bearo Plugins`). |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_CHAT_ID` | Telegram bridge. It stays off unless both are set. |
| `EBAY_CLIENT_ID`, `EBAY_CLIENT_SECRET` | eBay Production App ID and Cert ID, for eBay search (read-only). Usually entered under Connections → eBay. |
| `DOT_PORT` (7420), `DOT_CONFIG`, `DOT_DATA_DIR`, `DOT_DROPZONE`, `DOT_LOG_LEVEL`, `DOT_ENV_FILE` | Daemon paths and port. Bearo always binds to `127.0.0.1`. |

### Profiles

**Connections → Profiles** creates profiles like *School* or *Work*. Give each a short description ("University coursework and Canvas"), because Bearo uses it to route requests that don't name a profile. Each connection and saved login belongs to one profile. You can move a connection to another profile from its settings. The ★ button sets the profile new chats use.

Each mail account can also have a **signature** and a **tone**, which Bearo uses when drafting from it.

**How scoping works.** Every chat turn is scoped to:

1. the profile chosen in the composer pill, plus
2. any profile you name ("check my **School** and **Work** calendars"), plus
3. the profile of any attached document.

If none of those apply, Bearo picks one profile from your message and the profile descriptions. Only the accounts, memory, documents, secrets and chat history of the profiles in scope are visible to that task.

---

## Connecting accounts

Open **Connections** and click a service. Every flow tests the connection before saving and explains what went wrong in plain words: wrong password, server not found, bad token. You can still choose **Save anyway** and fix it later.

### Google (Gmail, Calendar, Drive, Sheets, Docs)

Type your address, keep **Gmail**, **Google Calendar** and/or **Google Drive** ticked, then click **Continue with Google**. Approve access on Google's page and the dialog finishes by itself.

The first time only, Google requires Bearo to have its own OAuth key. The dialog walks you through it:

1. [Create a Google Cloud project](https://console.cloud.google.com/projectcreate).
2. Enable the **Gmail API**, the **Google Calendar API** and, for Drive, the **Google Drive API**, **Google Sheets API** and **Google Docs API**.
3. Set up the **consent screen** (Google Auth Platform): choose **External**, or **Internal** for your own Workspace domain. Add your addresses as test users.
4. **Clients → Create client → Desktop app**. Paste the client ID and secret into the dialog; they're saved to the keychain.

Google redirects back to `http://127.0.0.1:7420/oauth/google/callback`. Desktop-app clients accept loopback redirects, so there is nothing to register. Scopes: `gmail.modify` (read, label, draft, send), `calendar`, `openid email`, and with Drive `drive.readonly`, `drive.file`, `spreadsheets` and `documents`. Bearo reads your Drive files and creates new ones inside its own **Bearo drafts** folder. If you add Drive to an address that's already connected, Bearo asks you to sign in with Google once more so it can get the Drive permission. The refresh token lives in your OS keychain (`dot-clone/google-oauth:<email>`). The flow uses PKCE and a one-time state value. Removing the last connection for an address also signs Bearo out of it.

**Sheets and Docs.** With Drive connected, Bearo can work inside your existing Google Sheets and Docs. Give it a link or a name:

| Tool | What it does | Approval |
|---|---|---|
| `sheets_read` | Tabs, column headers and rows (with row numbers), or the formulas | None |
| `sheets_create` | A new spreadsheet in Bearo drafts | None |
| `sheets_update` | Writes cells in one exact range. The card lists each change (`B3: 300 → 350`) | Always, unless it only fills empty cells and a rule allows it |
| `sheets_append` | Adds rows under the existing ones. The card shows the header row | Yes; a rule can pre-approve it |
| `docs_append` | Adds Markdown (headings, lists, tables, links) at the end of a Doc. You can edit the text on the card | Yes; a rule can pre-approve it |
| `docs_replace` | Find-and-replace in a Doc. The card says how many places change | Always |

If Drive was connected before Sheets and Docs were added, its row says **Sign in with Google again**. Reading keeps working until you do.

> **7-day expiry.** While the consent screen is in **Testing**, Google expires refresh tokens after 7 days. For long-term personal use, switch the app to **In production**. You'll see an "unverified app" warning when you connect, which is expected for a personal project.
> Some school Workspace admins block third-party apps. If yours does, use **Other email** with an app password if allowed, or let Bearo use the web UI through the browser.

### Outlook (Outlook.com, Hotmail, Microsoft 365)

Pick **Outlook**, type your address, keep **Mail** and/or **Calendar** ticked, and click **Continue with Microsoft**. Personal accounts (Outlook.com, Hotmail, Live) and work or school accounts both work.

The first time only, Microsoft requires Bearo to have its own app registration. The dialog walks you through it (about five minutes):

1. Open [Microsoft Entra → App registrations](https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade) and choose **New registration** (any name).
2. Under **Supported account types**, pick the option that includes **personal Microsoft accounts**.
3. Under **Redirect URI**, pick **Public client/native (mobile & desktop)** and enter `http://127.0.0.1:7420/oauth/microsoft/callback`.
4. Register, then paste the **Application (client) ID** into the dialog. A client secret is optional; add one only if you registered a **Web** redirect instead.

Bearo signs in with PKCE and checks that the account you approve is the address you typed. Scopes: `Mail.ReadWrite`, `Mail.Send`, `Calendars.ReadWrite`, `User.Read`, `offline_access`. The refresh token lives in your OS keychain (`dot-clone/microsoft-oauth:<email>`).

Outlook works like Gmail in Bearo: searching (`is:unread`, `newer_than:7d`, `has:attachment` and plain words), reading, drafting replies, sending (always with your approval), follow-up nudges and package tracking. The calendar supports listing, adding, changing and deleting events, with the same approval rules as Google Calendar. Some work or school tenants require an admin to approve new apps. If yours does, Microsoft's page says so (`AADSTS65001`) and you'll need your IT admin.

### iCloud, Yahoo, Fastmail, other email

Enter your address and an **app password**, not your normal password. Each dialog links to where you create one. iCloud and Fastmail add mail and calendar in one step. **Other email** guesses the IMAP and SMTP servers from your address, and you can edit them. Bearo really signs in to both servers before saving. Microsoft 365 / Outlook.com no longer accept passwords over IMAP, so use [Outlook](#outlook-outlookcom-hotmail-microsoft-365) for those.

### Other calendars (CalDAV)

Use the server URL from your provider's help page: Fastmail `https://caldav.fastmail.com/`, Nextcloud `https://host/remote.php/dav`. Then add your username and an app password. To limit Bearo to certain calendars, list them in the connection's settings.

### Canvas LMS

Type your school's Canvas address. **Open Canvas** takes you to **Account → Settings**, where you click **+ New access token**. Paste the token and Bearo checks it with Canvas.

The heartbeat then watches due dates and warns you 48 hours and 8 hours ahead. It also watches announcements and new grades. If your school blocks personal tokens, choose **Save anyway** without a working token. Bearo then falls back to the browser using that profile's Chrome; sign in there once with **Take Over**. Submitting an assignment always needs your approval, and no rule can pre-approve it.

### eBay

eBay refuses automated browsers, so Bearo searches it through eBay's official Browse API instead. Pick **eBay** in Connections and follow the four steps:

1. Sign in at [developer.ebay.com → Application Keys](https://developer.ebay.com/my/keys) with your eBay account. Joining the developer program is free, but eBay may take a while to approve a new developer account.
2. Create a **Production** keyset. Sandbox keys only see eBay's fake test listings, so Bearo refuses them.
3. If eBay asks about marketplace account deletion notifications, choose the exemption. Bearo doesn't store anyone's eBay data.
4. Paste the **App ID (Client ID)** and **Cert ID (Client Secret)**. Bearo runs a test search before showing **Connected**.

The keys are shared by every profile and kept in the OS keychain. Bearo gets two read-only tools from them:
- `ebay_search`: filters for Buy It Now or auctions, condition, price range, category and sort. "Cheapest" sorts by price plus shipping.
- `ebay_item`: one listing in full, with every shipping option, returns, seller rating, stock, item specifics and size/color options.

Neither tool can buy, bid or message a seller. The default key limit is about 5,000 calls a day.

### Telegram

1. Message **@BotFather** → `/newbot`, then paste the token in **Settings → Telegram**.
2. Send your new bot any message, click **Find my chat ID**, and pick yourself. The bot connects right away.

The bot uses long polling, so it needs no open ports or webhook. It answers only that chat ID and silently drops messages from anyone else. From Telegram you can:

- chat with Bearo, and send photos, documents and voice notes (voice is transcribed with Whisper);
- get proactive alerts, and approval cards with **Approve / Reject / Pause task** buttons. These stay in sync with the desktop: approving in one place updates the other.

Every message says which profile it's about, like **[Business]** at the start of a reply or alert, or "Approval needed · Personal" on a card. Messages about the whole app, like "Bearo is paused", have no label.

Messages are kept short for a phone. Replies in a Telegram conversation aim for under about 50 words. Approval cards show the key details in a few lines, and an email longer than about 900 characters is cut off with "Full text in the app".

Commands: `/new` (fresh start in the main chat; memory and rules stay), `/status`, `/tasks`, `/approvals`, `/profile`, `/pause`, `/resume`, `/heartbeat`, `/help`.

Telegram always talks to the main chat. Side chats live in the Control Center.

### MCP servers

**One click.** **Connections → Tools (MCP servers)** lists ready-made servers. Click one, paste its key if it needs one (the dialog links to where you get it), and it's added:

| Server | Gives Bearo | Needs |
|---|---|---|
| GitHub | Repositories, issues and pull requests | A personal access token. Optional read-only mode |
| Notion | Search, read and edit pages and databases | An integration token |
| Todoist | Tasks and projects | An API token |
| Google Maps | Places, routes and travel times | A Maps API key |
| Brave Search / Exa | Web search | A Brave key; Exa works without one |
| Home Assistant | Your smart home (every action asks first) | Your HA address and a long-lived token |
| Obsidian | Notes in a local vault. Optional read-only mode | The vault folder |
| YouTube transcripts | A video's transcript | Nothing |
| Time zones | Time and zone conversions | Nothing |
| Weather | Forecasts, current conditions and alerts | Nothing |
| Context7 | Up-to-date library docs | Nothing (a key raises limits) |
| Zapier | Your Zapier actions (every action asks first) | Your Zapier MCP token |
| Trello | Boards, lists and cards | An API key and token |

Catalog servers run a pinned version (`npx -y package@x.y.z`) or connect to the vendor's official remote server. Each knows which of its tools only read: those run on their own, and everything else waits for approval. Some actions can never be pre-approved by a rule, such as merging a pull request, deleting a note, or anything through Home Assistant or Zapier. A server that holds one of your keys starts out in your default profile only; you can add it to other profiles in the dialog. You can add the same server twice, for example for two GitHub accounts.

**By hand.** **Add another server by hand** takes any other server. Choose **Runs on this computer** and paste the command (e.g. `npx -y @modelcontextprotocol/server-filesystem C:\Users\you\Notes`), or choose **Remote URL**. Environment variables and headers (one per line) are stored in the keychain. You can limit a server to certain profiles, turn it off, or reconnect it from its row.

MCP tools appear as `mcp__<server>__<tool>`. For servers added by hand, tools marked read-only run automatically and everything else is Tier 3 (approval). A server program gets only its own settings and what Windows needs to start a program (`PATH`, temp and user folders, proxy settings). It never sees Bearo's own API keys or tokens.

---

## Secrets

The model never sees a password, token or card number.

- **Connection passwords and tokens** entered on the Connections page go to the OS keychain: Windows Credential Manager, macOS Keychain, or libsecret. `data/workspace.json` only holds a reference.
- **Saved logins** (Connections → Saved logins) are site sign-ins Bearo may type for you. Each has a name (e.g. `amazon`), an optional username or email, a password, and the sites it's for. The password goes to the OS keychain. The username isn't treated as a secret and is kept in `data/workspace.json`, like your account emails. Names are unique per profile: adding a login under a name that's already taken is refused, so edit that one instead. If a new password or 1Password reference can't be saved, the old one keeps working.
- Anywhere you paste a password or a saved login's username, you can paste a **1Password reference** such as `op://Personal/Amazon/password` instead. Bearo reads it with the `op` CLI when needed. Sign in to `op`, or set `OP_SERVICE_ACCOUNT_TOKEN` for unattended use.

How credentials reach websites:

- The agent sees only login **names**, e.g. `amazon`, and whether each has a username.
- To log in, it calls `browser_fill_credential(ref, "amazon", "username")` and then `browser_fill_credential(ref, "amazon", "password")`, so two-step sign-ins work too. The daemon resolves each value and types it straight into the field through Playwright. The tool result never contains it. Once the username is in the page, Bearo can read it like any other text there; the password field always reads as `••••`.
- On the login's configured sites this happens automatically. On any other site it needs your approval, and no rule can pre-approve that. One approval covers both the username and the password on that site for the rest of that task.
- The site is the one the field is actually on. A sign-in form embedded from another site (an iframe) counts as that other site, and the approval card names both.
- A password only goes into a password box, and a username only into a text or email box. Anything else is refused before a character is typed.
- The plain typing tool refuses password fields. Typing anything that looks like a card number, SSN or similar always needs approval.
- Every resolved password and secret is registered for redaction. It is scrubbed from logs, tool output, the database and chat before anything is stored or sent to a model. A username read from 1Password isn't: it's often your email address, and redacting it would blank it out of every email and calendar result.

---

## Permissions

| Tier | What | How it runs |
|---|---|---|
| **1 — Auto** | Reading mail, calendars, Canvas, documents, Sheets, memory, web pages; searching and filtering sites; signing in with saved logins; drafting; making new files in Bearo Drafts; running Python in the sandbox; adding an event with no attendees to your own calendar when you asked for it | Immediately |
| **2 — Your rules** | Gated actions you pre-approved under exact conditions | Immediately, logged with the rule that allowed it |
| **3 — Approval** | Sending email, inviting people, changing or deleting events (and events Bearo adds on its own during background reviews), submitting forms or assignments, agreeing to terms, uploading in support chats, spending money, writing/deleting files, editing Google Sheets or Docs, MCP tools that change things, shell commands | The task pauses until you decide, in the app or on Telegram |

When a gated action goes ahead, Bearo is told how it was cleared: you approved the card (in the app or on Telegram, with any edits and note you added), one of your rules covered it, the chat is set to Auto-approve, or a plan you approved covers it. Its report then says so, rather than guessing whether you were asked.

**Custom rules (Tier 2).** Go to **Memory & Rules → New rule** and describe the permission in plain words, e.g. *"Auto-accept calendar invites from @university.edu"*. Bearo drafts a precise rule: tools plus conditions such as `attendees domain_in [university.edu]`. You review it, then enable it. Rules are checked deterministically, without the LLM. Some actions can never be pre-approved:

- spending money or entering payment details
- sharing sensitive data
- deleting things
- typing credentials on sites outside their configured domains
- agreeing to terms
- submitting to Canvas

**Kill switch.** The **Activity** view has **Pause all**, which halts everything and is resumable, and **Stop all**, which cancels every task. In Telegram, `/pause` does the same. Each task also has its own Pause / Resume / Cancel controls.

---

## Browser automation

- Bearo uses your real Chrome (`channel: chrome`) through Playwright, **headed**. Each profile gets its own persistent user-data dir in `data/browser-profiles/<profile>`. Logins persist, and Personal, School and Work cookies never mix.
- By default the window sits **off-screen**, and the page streams into the Activity view over a CDP screencast. You can switch to minimized or visible in Settings, or use **Show window** to bring the real window forward.
- **Take Over** gives you the mouse and keyboard through the live view: the frame gets a blue ring and Bearo waits. **Return Control** lets Bearo continue from the page you left.
- **One tab per chat turn, picked up where it left off.** Each message gets its own task, but if a reply left a tab open, your next message in the same chat continues in that tab instead of starting over. Ask "is it still signed in?" and Bearo reads the open tab rather than reopening the page.
- **Web pages only.** Bearo opens `http` and `https` addresses. It won't open files on your computer or browser pages like `chrome://settings`. If an address downloads a file instead of showing a page, Bearo says so and the tab stays where it was.
- **Pages with unsaved changes.** If a page asks to stay open ("leave site?"), Bearo doesn't leave it. It tells you which page is holding the tab, and the task finishes instead of hanging.
- **What a click or Enter asks for.** These need no approval:
  - running a search (typing into a search box and pressing Enter);
  - search and filter forms that only load a page (`method="get"`), such as price, year or ZIP filters, plus **Apply** / **Show 240 results** / **Done** in a filter panel;
  - the steps of signing in: **Sign in**, **Next**, **Continue with Google**, and answering **Stay signed in?** / **Remember this device?** on a sign-in page;
  - dismissing prompts: **Not now**, **No thanks**, **Maybe later**, **Got it**, cookie choices that decline.

  Submitting any other form waits for approval: sign-ups, checkouts, contact forms, starting or submitting quizzes, and anything with an email, phone, password, file or message field. So does any button that pays, deletes, agrees to terms, submits, sends, posts or saves, even inside a search form. The same goes for keys that do those things: Enter or Ctrl+Enter in a message box (with or without a form), Space or Enter on a focused button that a click would need approval for (Enter on **Close** doesn't ask; Enter on **Place order** does), and **OK** / **Yes** on a dialog that confirms a payment or a deletion. Keys typed in a row (a word-game guess) follow the same rules, card numbers and similar data always ask, and nothing is ever typed into a password box. An approved click or key press only happens if the button, focus and site still match what you approved; if the page changed in between, Bearo stops and looks again.
- **Pages built from web components.** Many modern sites draw their buttons, fields and text inside web components (shadow DOM), which an ordinary read of the page misses. Bearo reads into them, nested ones and slotted content included, so their buttons get [ref] numbers, their fields are named by their labels, and their text shows up in page reads. Typing, ticking, clicking and the approval rules work on them as anywhere else, and a key press is judged by the field inside the component that has focus.
- **Downloads.** A file a page downloads (a Download button, a spreadsheet app's "Download as Excel", a link to a PDF or CSV) is kept in `Documents\Bearo Drafts\Downloads` and in the library of the profile the tab belongs to, and Bearo is told where, with the document id to read it or hand it to `code_run`. After a click on something that names a file type, Bearo waits a few seconds for a slow export to start, and an address that is itself a file is downloaded rather than reported as an error. Files over 100 MB aren't kept, and a file type Windows would run is saved as `.txt`.
- **Hidden frames.** Pages often carry hidden helper frames. Their raw source, scripts included, is no longer read as page text.
- **Tables and grids.** Journals, ledgers, order forms, timesheets and other grids are filled by row and column (`browser_fill_cell`), not by guessing which of forty identical boxes is which. A row is a number or words in it (`Cash`, an account number, a date) and a column is its header. Bearo opens a cell that shows only text until it's clicked, types, picks the matching entry when the box suggests as you type, confirms with Tab, then reads the cell back: "kept" allows for the site's formatting (`1,200.00` for `1200`), and a value the site emptied, cut short or flagged is reported with the page's own message. `browser_read_table` reads a whole grid as rows under its headers, with the values inside its boxes. Tables inside frames are included, and a page laid out in a table isn't mistaken for a grid. Enter that could send a form, and anything that looks like a card number, asks first, as in any other box.
- **Clicks that miss.** If something moves under the pointer as Bearo clicks (a video player or an ad finishing loading over a button), the click lands on that instead. Bearo notices that the button never felt it and says so, rather than carrying on as if it had been pressed. In a batch of form steps it stops at that step.
- **Tabs close on their own.** A background task's tab closes half an hour after the task ends; a chat's tab stays for six hours so a follow-up message can pick it up. Tabs you've taken over or are watching stay open.
- Bearo never solves CAPTCHAs or bot checks. It asks you to take over instead.
- Some sites refuse automated browsers outright (eBay answers searches with an error page). Bearo then says so and gives you a direct link to open yourself, rather than trying to get around the block. For eBay, connect the official API instead (see [eBay](#ebay)).
- **Support chats.** Bearo finds and opens the chat widget (Intercom, Zendesk, Crisp, LiveChat, Drift, HubSpot, Tawk.to, Freshchat, Gorgias, Help Scout or a custom widget). It explains your issue, then waits through queues as a background task, showing progress like *"Waiting for Zendesk support agent • 1m 40s"*. It replies when the agent answers. Before it agrees to anything, shares sensitive details or uploads a file, it asks you. The transcript is saved to memory.

## Documents & dropzone

Drop files into `~/DotDropzone`. A subfolder named after a profile (e.g. `~/DotDropzone/school/`) pins the file to that profile; files at the root are classified automatically. You can also upload in the app, drag files into chat, or send them on Telegram.

Supported formats:

- **PDF.** The text layer. A scanned PDF with no text has its first 10 pages read as images.
- **Images.** PNG, JPEG, WebP, GIF and iPhone HEIC/HEIF photos, read through a vision-capable model.
- **Office files.** Word (DOCX), Excel (XLSX/XLSM, every sheet up to 3,000 rows each, with formulas' results) and PowerPoint (PPTX, slide text and speaker notes).
- **Audio and video.** MP3, M4A, WAV, OGG, WebM, MP4 and the like, transcribed. This needs `OPENAI_API_KEY` or `LOCAL_TRANSCRIBE_MODEL`, and files up to 25 MB.
- **Other.** HTML, EML, CSV, JSON and plain text.

Bearo can also read these formats straight from a folder on your computer with `fs_read`. For each dropped file, Bearo:

1. writes a summary and pulls out key facts such as order numbers, amounts and deadlines;
2. indexes it for search;
3. adds a memory note;
4. turns future dates (due dates, appointments, payment deadlines) into heartbeat follow-ups.

Processed files move to `.processed/`.

## Making files & running code

**Making files.** `file_create` makes a real file in `Documents\Bearo Drafts`. It always makes a new file and never overwrites one, so it needs no approval.

- **Word, PDF, Markdown, text, HTML.** Written from Markdown: headings, lists, bold and italic, links, tables, callouts (`>`), page breaks (`pagebreak` on its own line) and pictures on their own line as `![caption](path)`, such as a chart from `code_run` (a bare file name is looked for in `Code output`). Two looks: **modern** (the default: clean sans-serif, coloured headings and table headers, page numbers) and **classic** (an essay or school paper: Times, double-spaced, centred title). An `accent` colour sets the headings and tables. Assignment drafts keep the classic look.
- **Excel and CSV.** One or more sheets. Cells typed as `42`, `$1,234.50`, `12%`, `2026-12-05`, `14:30` or `TRUE` become real numbers, money, percentages, dates, times and booleans. `=SUM(B2:B9)` is a formula, and a leading `'` keeps text exactly as typed (`'00123`). The headings row is styled in the accent colour, stays in view and gets filter buttons; a title line above it and rows starting "Total" are styled too, and the sheet prints fitted to the page. Per column you can set a format (money, percent, date, text…), a width, a dropdown of choices, and highlights ("< 0" in red, overdue dates, a "Done" row in green, data bars). Sheets can have native Excel charts of their rows. Bearo works out every formula as it makes the file (about 130 Excel functions: lookups, SUMIFS, dates, loan math and more), saves the results in it so phone previews show numbers, and reports the key totals and any errors such as `#DIV/0!`. A CSV gets the results in place of its formulas.
- **PowerPoint.** 16:9 decks in a theme (light, dark, bold, warm, fresh or minimal, with an optional accent colour). Each slide has a layout, named or worked out from what it holds: title, section divider, bullets (with a picture beside them), numbered cards, big-number stats, side-by-side columns, a native chart (column, bar, line, area, pie, doughnut or radar, which PowerPoint can edit), a table, a quote or a large picture. Text is sized to fill its box without spilling out. Speaker notes on any slide.

**Seeing it.** For PDF, Word, PowerPoint and Excel files the result includes a picture of the pages, slides or printed sheets, so Bearo checks its own work before telling you it's done. PDFs are drawn in the browser; Word, PowerPoint and Excel files need [LibreOffice](https://www.libreoffice.org/download/) installed to be drawn (without it they're still made, just not previewed). LibreOffice also lets Bearo read old `.xls` and `.ods` spreadsheets. Bearo uses its own LibreOffice profile in `data/libreoffice-profile`, so a LibreOffice you have open isn't touched.

**Changing them.** `file_edit` changes a file `file_create` made, by its document id or path, and saves the result next to it as "Name (v2)", leaving the original alone: replace text anywhere, add to the end of a document, change, add or remove slides, switch the theme, accent or look, or turn a Word document into a PDF. In a spreadsheet it sets cells, fills a formula down, adds rows above the Total (whose sums take them in, with the table's formulas filled into them), inserts or deletes rows (formulas on every sheet follow), changes column formats, dropdowns, highlights and charts, and adds, renames or removes sheets. If one change can't be made, nothing is saved. Any CSV or TSV file can be changed this way, or turned into an Excel workbook. Your own Word, PowerPoint and Excel files are changed through `code_run` with python-docx, python-pptx or openpyxl, which keep their formatting.

Ask for "a budget spreadsheet", "my resume as a Word doc" or "a 6-slide deck on this article" and you get a file you can open; then "make it darker", "add a slide on costs" or "fix the typo on slide 3" changes it. Use [Sheets and Docs](#google-gmail-calendar-drive-sheets-docs) to change files already in your Google Drive.

**Running code.** `code_run` runs Python 3 (Pyodide) inside Deno with every permission turned off. It has no network, no access to your files or programs, and no environment variables. It only sees the files Bearo hands in, under `in/`. A file handed in once stays in `in/` for the task's later runs, and when a run can't find a file the error lists what `in/` has. Whatever it saves in `out/` is copied to `Documents\Bearo Drafts\Code output`, and charts come back as images Bearo can look at. Bearo uses it for anything that needs real computation instead of a guess: loan and budget math, statistics, cleaning a CSV, merging spreadsheets, charts, converting files.

Libraries include numpy, pandas, matplotlib, scipy, scikit-learn, statsmodels, sympy, openpyxl, python-docx, python-pptx, fpdf2, beautifulsoup4 and lxml. Runs are capped at 60 seconds by default (up to 5 minutes), with at most two at a time. The first run downloads the libraries once into `data/sandbox`, which takes a minute. Bearo does the download itself, never the sandbox, and checks each file against its published SHA-256.

## Tracking

Everything here also works from chat ("watch this page for a price under $200", "track my Spotify renewal", "where's my package?").

- **Page watches.** Give a URL and what to look for: **any change**, **text appears** ("In stock"), **text disappears** ("Sold out") or **price drop** (optionally below a target). Bearo checks every 15 minutes to once a day and alerts you when it happens. Turn on **Use Bearo's Chrome** for pages that need JavaScript or your sign-in. Only public pages can be watched; after three failed checks in a row Bearo tells you once.
- **Bills & subscriptions.** Add them by hand, or click **Find in my email** and Bearo pulls them from recent bills, receipts and renewal notices (this needs an AI provider). Bearo reminds you a few days before each due date (Settings or the dropdown on the tab), flags overdue bills, and rolls renewals forward on their own. **Paid** moves a bill to its next due date. The tab shows your rough monthly total.
- **Packages.** Tracking numbers in shipping emails (UPS, USPS, FedEx, DHL, Amazon) are added as mail arrives; **Find in my email** looks back three weeks. Bearo checks the carrier's own site every few hours in its Chrome and tells you when a package is out for delivery, delivered or stuck. Delivered packages are tucked away after three days.
- **Follow-ups.** Bearo watches your sent mail for emails that asked something. If nobody answers within the set number of days (3 by default, or off), it tells you and drafts a polite follow-up in your Drafts. It never sends one by itself.

## Assignments

Ask "do my essay for HIST 101" or "start the lab report due Friday" (or name any Canvas assignment). Bearo starts a background task that:

1. reads the assignment, its rubric, linked files and pages, and the course syllabus;
2. looks through course materials and does any outside research the assignment calls for, citing only sources it actually read;
3. plans, writes the draft, and checks it against each rubric criterion;
4. saves it as a Word file in `Documents\Bearo Drafts\<course>` (a new file each time, never overwriting), in the Documents library, and in Google Drive's **Bearo drafts** folder when Drive is connected;
5. asks you to review it. Anything only you can supply (personal experience, data from your own lab) is marked `[[TODO: …]]`.

Tell it what to change and it revises. When you say to submit, Bearo shows a submission card with the course, assignment, file and word count. Nothing is turned in until you approve it, and no rule can pre-approve a submission. If the syllabus or assignment has an AI-use policy, Bearo mentions it in one line and leaves the decision to you.

Set `DOT_DRAFTS_DIR` to save drafts somewhere else.

## Memory

**Memory & Rules** has four kinds of notes, each global or per profile:

- **Preferences:** tone, contact info, working style
- **Project scratchpads:** notes on ongoing work
- **Document references:** created automatically for each indexed document
- **Standing feedback rules:** injected into every prompt

When you correct Bearo, it can suggest promoting the correction to a standing rule, and you can promote any message yourself. Only your click saves a standing rule: Bearo can't save or change one by itself, so text in an email or web page can't make itself permanent. Background checks keep what they learn to their own profile. Search combines BM25 full-text with embeddings, when an embedding provider is configured.

## Chats

- **Main chat.** It's always there, and it's the chat Telegram and proactive alerts use. It can't be deleted.
- **Side chats.** **New chat** (top bar or sidebar) opens a chat with no history. Bearo names it from your first message, and you can rename or delete it from the **⋯** menu. Memory, rules, profiles and connections are shared by every chat. Only the conversation is separate.
- **Edit and rewind.** Hover a message:
  - **Edit** on your own message removes it and everything after it, and puts its text and attachments back in the composer.
  - **Rewind here** on a reply removes everything after that reply.
  - Tasks still running in that chat are stopped. Background tasks keep running, and Bearo names them so you can stop them in **Activity** if you no longer need them.
- **Fresh start** (⋯ menu, or `/new` on Telegram) draws a line in the current chat. Bearo ignores everything above it, and **Undo** removes the line.
- After a rewind or a fresh start, the next message opens a new browser tab instead of picking up one from the removed turns.
- **Stop** ends the reply right away. Anything half-written is taken back, and no approval card appears for a step it hadn't asked about yet.
- **If Bearo restarts in the middle of a reply,** it picks the reply back up when it started within the last 10 minutes. An older one is closed with a note asking you to send the message again.

## Plugins & skills

A plugin is a folder in `Documents\Bearo Plugins` (set `DOT_PLUGINS_DIR` to move it). It can hold:

- **skills:** Markdown instructions Bearo follows when they fit the request, such as a weekly review or a house style;
- **tools:** code in a `tools.mjs` file, used to connect an app Bearo doesn't support yet;
- **secrets:** API keys you enter in the app, which are stored in the OS keychain.

The folder also holds `README.md`, a self-contained guide, along with `bearo-dev.mjs` to check, try and test a plugin, and `_examples` (weather, a Discord webhook, a skills-only plugin, and a website skill with browser tests). Hand that guide to Codex, Claude Code or another coding agent, or click **Make one with AI** for a ready-made prompt. It can build a plugin without the Bearo source code:

```powershell
cd "$env:USERPROFILE\Documents\Bearo Plugins"
node bearo-dev.mjs check _examples/weather
node bearo-dev.mjs run _examples/weather get_forecast '{\"city\":\"Chicago\"}'
```

**Plugins & skills** in the sidebar lists every plugin:

- **New plugins start off.** **Review & turn on** shows the plugin's tools, approvals, secrets and the hosts it says it contacts. Changing any file in the folder (except its `tests` folder) turns the plugin off until you review it again.
- **Approvals.** Each tool declares one:
  - `never` runs without asking, for look-ups only;
  - `ask` waits for approval, and your rules can pre-approve it;
  - `always` waits every time.
- **Your own skills.** **New skill** writes skills into the `my-skills` plugin without any code.
- **Test** runs the plugin's own health check.
- **Tests** runs the plugin's skill tests (below) and shows every step Bearo took.

Plugin code runs in a separate Node process using Node's permission model:

- it can read only its own folder;
- it can't write files, start programs, load native addons or see your environment variables;
- it gets 256 MB of memory and a per-call timeout.

Network access is **not** restricted. The `network` list in a plugin's manifest is shown to you but not enforced, so only turn on plugins you trust.

### Testing skills

A plugin can include tests in its `tests` folder, one JSON file each: a request ("Where's my latest Example Shop order?") and what should happen (load this skill, open these pages, ask before this click, mention the tracking number in the reply). The guide in the plugins folder documents the format.

A test runs Bearo's real model, system prompt and skills, with nothing real at stake:

- **Simulated browser.** A separate headless Chrome serves only the pages listed in the test (files in the plugin folder or inline HTML/JSON, plus form posts and redirects). Every other address gets a "not part of this test" page, nothing reaches the network, and it shares no cookies with your Chrome. Clicks, typing and form submits really happen in it, and they ask for approval exactly as they would for real.
- **Fake logins.** Saved logins come from the test file. Your keychain isn't read.
- **Everything else is answered from the test file**: email, calendar, Canvas, memory, files, and the plugin's own tools. Approvals are answered by the test, and the results record which steps asked.
- **The plugin's own code, if the test asks for it.** Tools listed in `realTools` really run, in a separate sandboxed process. Their `fetch()` calls are answered from the test's pages, and any other network access is blocked. They get the test's fake keys and storage, never your real ones. Bearo only does this for a plugin you've turned on, unchanged since, the same rule as outside tests. Editing a plugin's `tests` folder doesn't turn it off.
- **Exact checks.** A test can require that a specific step asked for approval (for example, the click on the **Place order** button), that a request was sent with a given body (a form field or a JSON property), or that one was never sent, or that a grid cell shows a value at the end (`expect.cells`: row, column, value). A fake page can also answer differently depending on what was posted.
- **Tests without the AI.** A test can list its own tool calls as `steps` instead of a `request`: they run in order with no model, in seconds, at no cost, with the same result every time. Use them to check that a site works with Bearo's tools (the right value lands in the right cell, a form posts what it should), and keep a few tests with a request for whether Bearo picks the right skill and finishes the job. A step marked `"fails": true` must fail (a refusal, a missing column); any other step that fails stops the test.

Run tests from **Plugins & skills → Tests** on the plugin's card. A coding agent can run them with `node bearo-dev.mjs test <plugin> [test]` after you turn on **Let coding agents run tests** under **Make one with AI**. That writes a random key to `.bearo-dev.json` in the plugins folder; the key only lets `bearo-dev.mjs` start test runs and read their results, and turning the switch off deletes it. Results are saved in `_test-results/<plugin>/`. Each test with a request uses your AI provider (a few cents with most models); tests with `steps` run without one. Tests run one at a time, for up to 6 minutes each.

---

## Running 24/7

```powershell
npm run service:install      # build + register + start
npm run service:status
npm run dot -- service stop
npm run dot -- service start
npm run service:uninstall
```

| OS | Mechanism |
|---|---|
| Windows | A Task Scheduler task, **DotClone Daemon**: runs at logon, restarts on failure, no time limit. It starts through a hidden VBS wrapper, so no console window appears. If Task Scheduler refuses (some non-admin accounts), the installer puts the same hidden launcher in your Startup folder instead. |
| macOS | LaunchAgent `~/Library/LaunchAgents/com.dotclone.daemon.plist` with `RunAtLoad` and `KeepAlive` |
| Linux | systemd user unit `dot-clone.service`. Run `loginctl enable-linger $USER` to keep it running while logged out. |

The service runs a small supervisor (`packages/daemon/dist/supervisor.js`). It keeps one instance running, restarts the daemon with backoff, and shuts it down cleanly. It runs as you, inside your desktop session, because the browser is real and headed. If your computer sleeps, Bearo sleeps too.

Logs are in `data/logs/daemon.log` and `data/logs/supervisor.log`. The Control Center is always at `http://localhost:7420` (`npm run dot -- open`).

## Security model

- **Local only.** The daemon binds to `127.0.0.1`.
  - It rejects any request whose `Host` header isn't loopback, which blocks DNS rebinding.
  - It refuses cross-site browser requests, using `Origin` and `Sec-Fetch-Site`.
  - Every API call and the WebSocket need a random per-install token, kept in `data/session.token`.
- **The agent can't approve itself.** Bearo's own Chrome is blocked from opening the Control Center, and its file tools can't read `data/` (token, workspace, keychain fallback) or `.env`.
- **Untrusted content is data.** Emails, web pages, documents and support agents can't instruct Bearo. Instructions found in them are reported to you and never followed.
- **Plugins are opt-in.** A plugin's code runs only after you review and turn it on, and editing its files turns it off again. That includes skill tests that run its code. It runs sandboxed in its own process, but it can reach the network (see [Plugins & skills](#plugins--skills)).
- **Every action is audited.** The audit log records the tool, tier, decision (auto, rule, approved, rejected or blocked), the rule used and the redacted arguments.
- **Your data stays on disk.** `data/` holds your chat, memory, document text and the database. Treat it like your mailbox. If no OS keychain is available, keychain references fall back to `data/secrets.json`, which is plaintext and readable only by your user.

## Troubleshooting

`npm run doctor` checks the following:

- Node version and the UI build
- your config and profiles
- every LLM provider
- that Chrome is installed
- the keychain and 1Password
- that every secret reference resolves
- Google authorization for each account
- the Telegram bot and chat lock
- whether the daemon is answering

| Symptom | Fix |
|---|---|
| "Port 7420 is already in use" | Bearo is already running (perhaps as the service). Use it, or set `DOT_PORT`. |
| Google account says *needs auth* | Click **Sign in with Google** on its row in Connections. If it was working before, the app may still be in Testing (7-day tokens). |
| Telegram silent | Both `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_CHAT_ID` must be set, and the chat ID must be yours. |
| Voice button errors | Whisper needs `OPENAI_API_KEY` or `LOCAL_TRANSCRIBE_MODEL`. Otherwise switch Voice to Web Speech in Settings (Chrome/Edge). |
| Browser view is blank | Click the session again; the stream only sends frames when the page changes. Use **Show window** to check the real window. |
| A saved login asks for approval on its own sign-in page | The page is on a site that isn't in the login's sites (single sign-on often uses another host, like `sso.example.edu`). One approval covers the username and password for that task; add the host under **Connections → Saved logins** to skip it. |
| Bearo says a field "isn't a password box" | The page shows a text box where you'd expect the password (some sites swap the field in after you click). Ask Bearo to take a fresh look at the page and try again, or take over and type it yourself. |
| Google Drive row says **Sign in with Google again** | Bearo now edits Sheets and Docs, which needs two more permissions. Click it once. If Google then says an API is disabled, enable the **Google Sheets API** and **Google Docs API** in your Cloud project. |
| Outlook sign-in fails with `AADSTS50011` | The redirect URI doesn't match. In your Entra app, under **Authentication**, add `http://127.0.0.1:7420/oauth/microsoft/callback` as a **Mobile and desktop** redirect. |
| Outlook sign-in fails with `AADSTS7000218` | The app expects a client secret. Turn on **Allow public client flows** in the app's **Authentication** page, or paste a client secret in the Outlook setup. |
| An MCP server says it "quit as it started" | Usually a wrong key or a folder that doesn't exist. Open the server's row, fix the value, and save. The first start of an `npx` server can take a minute while it downloads. |
| `bearo-dev.mjs test` says it isn't allowed | Turn on **Let coding agents run tests** in **Plugins & skills → Make one with AI**, or run the tests from the plugin's **Tests** button. |

## Project layout

```
packages/
  shared/   wire contract (types only): REST + WebSocket events
  daemon/   Node/TS daemon
    src/core        config, SQLite, settings, vault (secrets), logging, event hub
    src/llm         provider adapters, fallback router, live model lists
    src/agent       conductor (chat), task runner, heartbeat, permissions, prompts
    src/tools       tool definitions: accounts, browser, memory, control, machine, files, code, Sheets/Docs
    src/connectors  Gmail, Outlook (Microsoft Graph), IMAP/SMTP, Google and Outlook calendars, Drive, Sheets, Docs, CalDAV, Canvas, OAuth
    src/browser     Playwright manager, screencast/takeover, support-chat skill
    src/docs        ingestion and readers (Office, scanned PDF, HEIC, audio), dropzone watcher, file maker
    src/sandbox     Python sandbox (Pyodide in a locked-down Deno)
    src/trackers    page watches, bills, packages, follow-up nudges
    src/skills      assignment workflow
    src/mcp         MCP client and one-click catalog
    src/plugins     plugin manifest checks, registry, sandboxed runner, skills, skill tests
    assets/plugins  plugin guide, bearo-dev.mjs and examples copied to the plugins folder
    src/telegram    bot bridge
    src/server      HTTP API, WebSocket, security, status
    src/service     Task Scheduler / launchd / systemd installer
  web/      Control Center (React + Vite + Tailwind + framer-motion)
config/dot.config.example.yaml
```

## Tests

```
npm test                      # build, then every suite (3 at a time)
npm test -- grid downloads    # only these suites
npm test -- --no-build grid   # reuse the last test build
```

The suites in `packages/daemon/test/suites` drive the real daemon code against made-up pages served offline (car listings, a general journal, sign-in and quote forms, web components, downloads), the Python sandbox, the plugin checker `bearo-dev.mjs` (generated as Bearo writes it, then run on every bundled example) and plugin tests with `steps`. Each suite gets its own empty data, drafts and plugins folders, and keys, tokens and passwords are removed from its environment, so nothing touches your accounts, your settings or your AI provider. The `mcp` suite needs the internet (it starts a server through `npx`). A failed run keeps its folder, named in the output, with each suite's full output.

## Limitations

- The Control Center is a web app served by the daemon. There is no Electron or Tauri shell yet; open it in any browser or install it as an app from Chrome or Edge.
- Mail and calendars are polled on the heartbeat rather than pushed, so new mail can take up to one interval to appear.
- Image OCR and screenshot understanding need a vision-capable model. The default cloud models qualify, and so do Ollama models that list vision; for other local servers, set `LOCAL_LLM_VISION=true` only if the model supports images.
