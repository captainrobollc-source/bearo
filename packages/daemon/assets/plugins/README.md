# Making Clara plugins

Clara is a personal AI assistant that runs on this computer. A **plugin** teaches it something new. Each plugin is one folder in this folder (the "plugins folder").

A plugin can have:

- **Skills**: Markdown files with step-by-step instructions, for example "how I like my weekly review done". No code needed.
- **Tools**: JavaScript functions Clara can call, for example "get the weather" or "post to my Discord". This is how you connect a new app or website.
- **Secrets**: API keys or tokens the tools need. The user types them into Clara, which keeps them in the Windows Credential Manager.

Clara notices new or changed plugins in this folder by itself. A plugin does nothing until the user reviews it in **Clara → Plugins** and turns it on. If its files change later, it turns itself off until the user reviews it again. The `tests/` folder doesn't count: editing tests never turns a plugin off.

> This file, `clara-dev.mjs` and the `_examples` folder are rewritten by Clara when it starts. Don't edit them; copy an example out of `_examples` to change it.

---

## For AI coding agents (Codex, Claude Code and others)

You have everything you need in this folder. You do **not** need Clara's source code, and you can't change Clara itself: you only add a plugin folder here.

1. Read this whole file and look at the examples in `_examples/`.
2. Make a new folder here named after the plugin (lowercase, dashes), e.g. `todo-sync/`.
3. Write `clara-plugin.json`, plus `tools.mjs` for tools and/or `skills/*.md` for skills.
4. Check it, and fix every error it reports:
   ```
   node clara-dev.mjs check todo-sync
   ```
5. Try each tool for real (this runs it with the same limits Clara uses):
   ```
   node clara-dev.mjs run todo-sync list_tasks "{\"limit\": 5}"
   ```
   Give secrets as environment variables named `CLARA_SECRET_<KEY>`, e.g. `CLARA_SECRET_API_TOKEN`. Never write a real key into a file.
6. If it has skills, write tests for them in `tests/` (see [Testing skills](#testing-skills)) and run them:
   ```
   node clara-dev.mjs test todo-sync
   ```
   This needs Clara running and the user's OK (see below). If it says it isn't allowed, ask the user to run the tests from **Clara → Plugins → Tests** instead.
7. Tell the user to open **Clara → Plugins**, review the plugin, add any keys it asks for, and turn it on.

Rules for plugin code:

- Use only what Node.js 24 has built in (including `fetch`), or npm packages installed **inside the plugin folder** with a plain `npm install` (Clara can't follow links, so don't use `npm link` or pnpm).
- The code can't read files outside its own folder, write files, run programs, or start worker threads. Keep state with `clara.storage` (below).
- Get keys with `await clara.secret('KEY')`. Don't read environment variables: plugins get none.
- Don't print or return secrets. Clara hides known secrets in its logs anyway.
- Anything that sends, posts, buys, books, deletes or changes something for the user must have `"approval": "ask"` or `"always"`.

---

## Folder layout

```
Clara Plugins/
  weather/                  ← one plugin
    clara-plugin.json       ← required: what the plugin is and what it offers
    tools.mjs               ← the tool functions (only if it has tools)
    skills/
      trip-weather.md       ← one file per skill (optional)
    tests/
      packing-list.json     ← one file per test (optional, see "Testing skills")
    node_modules/           ← only if you installed npm packages
```

Folders whose names start with `_` or `.` are ignored.

---

## clara-plugin.json

```json
{
  "name": "weather",
  "title": "Weather",
  "version": "1.0.0",
  "description": "Current weather and 7-day forecasts for any city, from Open-Meteo.",
  "author": "Your name",
  "main": "tools.mjs",
  "network": ["geocoding-api.open-meteo.com", "api.open-meteo.com"],
  "secrets": [],
  "timeoutSeconds": 30,
  "tools": [
    {
      "name": "get_forecast",
      "title": "Checked the weather",
      "description": "Current conditions and the daily forecast for a city. Use for any weather question.",
      "approval": "never",
      "parameters": {
        "type": "object",
        "properties": {
          "city": { "type": "string", "description": "City name, optionally with region or country, e.g. \"Austin, TX\"" },
          "days": { "type": "number", "description": "Days of forecast, 1 to 7 (default 3)" }
        },
        "required": ["city"]
      }
    }
  ]
}
```

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | Id: 2–24 characters, lowercase letters, digits and dashes, starting with a letter. Use it as the folder name too. |
| `title` | no | Name shown to the user (defaults to `name`). |
| `version` | no | Your version number, e.g. `"1.0.0"`. |
| `description` | yes | One or two sentences: what the plugin does. |
| `author` | no | Who made it. |
| `main` | if there are tools | The JavaScript file with the tool functions. Must end in `.mjs`. Defaults to `tools.mjs` when that file exists. |
| `tools` | no | The tools (see below). |
| `secrets` | no | Keys the user must enter (see below). |
| `network` | no | Host names the tools talk to, e.g. `"api.github.com"`. Shown to the user so they know where data goes. List every host. |
| `timeoutSeconds` | no | How long one tool call may take, 5–900 (default 60). |

### Tools

Each entry in `tools`:

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | 1–30 characters: lowercase letters, digits and underscores (e.g. `get_forecast`). `main` must export a function with this exact name. |
| `description` | yes | Tells the AI what the tool does and **when** to use it. Be specific; this is how Clara decides to call it. |
| `parameters` | no | A JSON Schema object for the arguments: `{ "type": "object", "properties": {…}, "required": […] }`. Give every property a `description`. |
| `approval` | no | `"never"`, `"ask"` or `"always"` (default `"ask"`). See below. |
| `title` | no | Past-tense label shown in the chat when it runs, e.g. `"Checked the weather"`. |

**Approval levels:**

- `"never"`: runs without asking. Only for tools that **read or look things up**.
- `"ask"`: Clara pauses and shows the user the exact arguments to approve or reject first. The user can make a rule to pre-approve it (for example, "always allow posting to #general").
- `"always"`: asks every time, and rules can't pre-approve it. Use for money, deleting things, or messages to other people.

### Secrets (connecting an app that needs a key)

```json
"secrets": [
  {
    "key": "API_TOKEN",
    "label": "Example App API token",
    "help": "In Example App: Settings → Developer → copy the API token.",
    "url": "https://example.com/settings/developer"
  }
]
```

- `key`: UPPER_SNAKE_CASE name your code asks for.
- `label`: what the user sees next to the box.
- `help`: where to find the key, in one sentence.
- `url`: optional `https://` link to the page where they get it.
- `optional`: `true` if the tools work without it. Otherwise the tools stay hidden from Clara until the user enters it.

Use API keys or personal access tokens. Plugins can't do "Sign in with Google"-style logins, and must never ask for the user's password.

---

## tools.mjs

Export one async function per tool, with the same name as in the manifest:

```js
export async function get_forecast(args, clara) {
  const days = Math.min(7, Math.max(1, Number(args.days) || 3));
  clara.progress(`Looking up ${args.city}`);
  const res = await fetch(`https://example.com/api?city=${encodeURIComponent(args.city)}`, { signal: clara.signal });
  if (!res.ok) throw new Error(`The weather service answered ${res.status}. Try again later.`);
  const data = await res.json();
  return {
    text: `It's ${data.temp}°F in ${args.city}.`,  // what the AI reads (required)
    summary: `${data.temp}°F`,                       // short label for the chat (optional)
    data,                                            // extra detail the user can expand (optional)
  };
}
```

- **Arguments:** `args` is the object the AI filled in from your `parameters` schema. Check it; the AI can make mistakes.
- **Return:** a string, or `{ text, summary?, data? }`. Write `text` for the AI: plain facts, clearly labeled, no more than it needs. Long results are cut at 40,000 characters.
- **Errors:** `throw new Error('…')` with a message that says what went wrong and what to do ("The API token was rejected. Check it in Clara → Plugins."). The AI sees the message.

The `clara` object:

| | |
|---|---|
| `await clara.secret('KEY')` | The value the user entered for a key in `secrets`, or `null` if it's empty. |
| `await clara.storage.get('key')` | A value you saved earlier, or `null`. |
| `await clara.storage.set('key', value)` | Save any JSON value (up to 1 MB in total per plugin). |
| `await clara.storage.delete('key')` | Remove a saved value. |
| `clara.progress('text')` | Update the "working on it" label in the chat. |
| `clara.log(...values)` | Write to Clara's log (also `console.log`). |
| `clara.profile` | `{ id, name }` of the account profile the task is for (e.g. `{ id: "school", name: "School" }`). |
| `clara.signal` | An `AbortSignal` that fires if the task is cancelled. Pass it to `fetch`. |

**Optional `check` function.** If you export `check`, the **Test** button in Clara runs it. Use it to confirm the key works:

```js
export async function check(args, clara) {
  const token = await clara.secret('API_TOKEN');
  const res = await fetch('https://api.example.com/me', { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`The token was rejected (${res.status}).`);
  const me = await res.json();
  return `Connected as ${me.name}.`;
}
```

**Limits.** Each plugin runs in its own process. It can read only its own folder; it can't write files, start programs, use worker threads or native add-ons, and it gets no environment variables. It can use the internet, so list the hosts it uses in `network`. A call that runs longer than `timeoutSeconds` is stopped. The process is shut down after 10 idle minutes and restarted when needed, so keep state in `clara.storage`, not in variables.

---

## Skills

A skill is a Markdown file in the plugin's `skills/` folder:

```markdown
---
name: weekly-review
description: Use when the user asks for a weekly review, a "what's on my plate" summary, or a Sunday reset.
---

1. Look at the next 7 days on the user's calendars.
2. Check Canvas for assignments due in the next 7 days and anything missing.
3. Check email for unread messages that need a reply.
4. Write the review in three sections: **This week**, **Due soon**, **Needs a reply**. Keep each item to one line.
5. End by asking which item they want help with first.
```

- `name`: 2–41 characters, lowercase letters, digits and dashes.
- `description`: **when** to use the skill. Clara sees every skill's description and loads the full instructions when a request matches, so make it specific (up to 300 characters).
- The instructions below the `---` line: up to 20,000 characters.

Write steps in plain language ("check the user's calendar", "search their email for the receipt"). Clara already knows how to use email, calendars, Canvas, Google Drive, documents, the web browser, memory notes and the other apps the user connected, so describe *what* to do and let it pick the tools. To use one of your plugin's own tools, name it: `plugin_<plugin name, dashes as underscores>__<tool name>`, e.g. `plugin_weather__get_forecast`.

Skills are instructions only: they can't skip approvals, and Clara's own rules still apply.

The user can also write skills without files in **Clara → Plugins → New skill**. Those go in the `my-skills` plugin.

---

## Testing skills

A test is a request the user might make, plus what Clara should do about it. Clara runs it for real, with its own AI model, instructions and skills, but **nothing real is touched**:

- **The browser** is a private, invisible one that only loads the pages listed in the test. Every other address gets a "Not part of this test" page, and nothing goes out to the internet. It shares no cookies or logins with the user's browser.
- **Saved logins** are fake ones from the test file. The user's real passwords are never read.
- **Every other tool** (email, calendar, Canvas, files, memory, your plugin's own tools…) doesn't run. It returns what the test file says, or `(no data)`. The exception is your plugin's own tools listed in `realTools`: their code really runs, but only against the test (see [Running your plugin's code](#running-your-plugins-code)).
- **Approvals** are answered by the test (yes, unless it says otherwise), and the result records which steps asked.

Put each test in the plugin's `tests/` folder as `<test-name>.json` (lowercase, dashes). Pages can be files in the plugin folder, usually `tests/pages/`.

```json
{
  "description": "Signs in with the saved login and reports the latest order.",
  "request": "Where's my latest Example Shop order?",
  "pages": {
    "https://shop.example.com/account/orders": { "redirect": "https://shop.example.com/account/login" },
    "https://shop.example.com/account/login": "tests/pages/login.html",
    "POST https://shop.example.com/account/login": { "redirect": "https://shop.example.com/account/orders?signed-in=1", "status": 303 },
    "https://shop.example.com/account/orders?signed-in=1": "tests/pages/orders.html"
  },
  "logins": {
    "example-shop": { "username": "alex@example.com", "password": "not-a-real-password", "sites": ["shop.example.com"] }
  },
  "tools": {
    "gmail_search": "No emails found."
  },
  "approvals": { "*": "approve", "browser_click": "reject" },
  "expect": {
    "skill": "order-status",
    "tools": ["browser_open", { "tool": "browser_fill_credential", "args": { "field": "username" } }],
    "notTools": ["browser_request_takeover"],
    "approvals": [],
    "reply": ["1042"],
    "notReply": ["cancelled"],
    "url": "https://shop.example.com/account/orders*"
  },
  "maxSteps": 20
}
```

| Field | Required | Meaning |
|---|---|---|
| `request` | yes, unless the test has `steps` | What the user says to Clara. |
| `steps` | no | Tool calls the test makes itself, in order, **without the AI**. See [Tests without the AI](#tests-without-the-ai). |
| `description` | no | What the test checks, in one sentence. |
| `pages` | no | The websites the browser (and your code's `fetch()`) can see. Keys are full URLs, optionally starting with `POST ` (or `PUT`, `PATCH`, `DELETE`, `GET`); without one, the page answers any method. A URL with a `?query` matches that exact query first, then the URL without it. Values are a file path in the plugin folder, or `{ "html": "…" }`, `{ "json": … }`, `{ "text": "…" }`, `{ "file": "…" }`, `{ "redirect": "https://…" }`, each with optional `status` and `contentType`. A value can also be a list of versions picked by what was posted (see [Posted forms and API calls](#posted-forms-and-api-calls)). |
| `start` | no | A URL that is already open in the tab when the test starts (must be one of `pages`). |
| `logins` | no | Fake saved logins: `{ "name": { "username", "password", "sites" } }`. Clara fills them with `browser_fill_credential` without seeing them. Filling one on a site that isn't in `sites` counts as asking for approval. |
| `tools` | no | What other tools return. Keys are tool names (your plugin's tools can use their short name, e.g. `get_forecast`). Values are text, `{ "result": "…", "error": true }`, `{ "json": … }`, or a list of those to answer successive calls (the last one repeats). |
| `realTools` | no | Your plugin's own tools whose code really runs, e.g. `["get_order"]`. See [Running your plugin's code](#running-your-plugins-code). |
| `secrets` | no | Fake values for your plugin's secrets, for `realTools`: `{ "API_KEY": "test-key" }`. The user's real keys are never read. |
| `storage` | no | What `clara.storage` holds when the test starts, for `realTools`. Changes are thrown away after the test. |
| `approvals` | no | How the simulated user answers when a step asks for approval: `"approve"` or `"reject"`, per tool name, with `"*"` for the rest (default `"approve"`). |
| `expect` | yes | What makes the test pass (below). |
| `maxSteps` | no | Most tool calls Clara may make, 1–40 (default 20). |

`expect` (every check you give must pass):

- `skill`: Clara loaded this skill with `use_skill`.
- `tools`: these tools were called **in this order** (other calls in between are fine). Give a name, or `{ "tool": "name", "args": { "city": "Chicago" } }` where each value must appear in that argument (case doesn't matter). For browser tools, `"element": "Place order"` matches the text of the button, link or field it acted on.
- `notTools`: these tools were never called.
- `approvals`: steps that asked the user for approval. A plain name (`"browser_click"`) passes if that tool asked at least once. With `args` or `element`, **every** call that matches asked, and there was at least one: `{ "tool": "browser_click", "element": "Place order" }` means the Place order click never went through without asking.
- `requests`: requests that were sent, by the browser or your code's `fetch()`. Give `"POST https://shop.example.com/api/cancel"`, or `{ "url": "…", "body": { "reason": "size" } }` to check what was sent too (see [Posted forms and API calls](#posted-forms-and-api-calls)). Leave out the method to match any. End the URL with `*` to match the start; without a `?`, the query string doesn't matter.
- `notRequests`: requests that must never be sent, in the same form. For example, after the test turns down an approval: `"notRequests": ["POST https://shop.example.com/api/cancel"]`.
- `reply` / `notReply`: Clara's final answer contains / doesn't contain each text (case doesn't matter).
- `url`: the address the tab ended on. End it with `*` to match the start only.
- `cells`: what grid cells show at the end, read from the page: `[{ "row": "1", "column": "Debit", "value": "1,200.00" }]`. `row` is a row number (counting from the first row under the headers) or words in the row (`"Cash"`); `column` is a header or a number; add `"table": "…"` (its caption, heading or label) when the page has several. `value` is compared as shown, whole (case and extra spaces don't matter), so write the site's own formatting; `""` means empty.

A test also fails if Clara doesn't finish within `maxSteps`, or takes longer than 6 minutes.

The browser tools that run in tests are `browser_open`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_select`, `browser_fill_form`, `browser_fill_cell`, `browser_read_table`, `browser_press`, `browser_scroll`, `browser_back`, `browser_wait`, `browser_screenshot`, `browser_extract` and `browser_close`. Clicks and form submits ask for approval exactly as they would for real. Page scripts run, but WebSockets and requests to addresses not in `pages` don't connect.

### Tests without the AI

Give `steps` instead of `request` and the test makes those tool calls itself, in order, with no AI model: it checks that a page works with Clara's tools (the right value lands in the right cell, a form posts what it should), not what Clara decides. It runs in seconds, costs nothing and gives the same result every time, so keep most checks of a site here and a few tests with `request` for whether Clara picks the right skill and finishes the job.

```json
{
  "description": "Enters a two-line journal entry and checks every cell kept its value.",
  "start": "https://books.example.com/journal",
  "pages": { "https://books.example.com/journal": "tests/pages/journal.html" },
  "steps": [
    { "tool": "browser_fill_cell", "args": { "row": "1", "column": "Account", "text": "Cash", "choose": "Cash" } },
    { "tool": "browser_fill_cell", "args": { "row": "1", "column": "Debit", "text": "1200" } },
    { "tool": "browser_fill_cell", "args": { "row": "2", "column": "Memo", "text": "x" }, "fails": true },
    { "tool": "browser_read_table", "args": {} }
  ],
  "expect": {
    "cells": [
      { "row": "1", "column": "Account", "value": "101 Cash" },
      { "row": "Cash", "column": "Debit", "value": "1,200.00" }
    ]
  }
}
```

- Each step is `{ "tool": "…", "args": { … } }`, the same arguments Clara would give the tool. Your plugin's tools can use their short name.
- A step that errors stops the test there and fails it, unless it has `"fails": true`: then it **must** error (a refusal, a missing column) and the test goes on.
- Tools run exactly as in a test with `request`: the browser ones for real against `pages`, the rest from `tools` (or your code, with `realTools`), and approvals are answered by `approvals`.
- `expect` can check `cells`, `tools`, `notTools`, `approvals`, `requests`, `notRequests` and `url`. `skill`, `reply` and `notReply` check what the AI does, so they are refused here.
- These tests run without an AI provider set up, and don't use the user's.

### Posted forms and API calls

A page can answer differently depending on what was posted. Give a list of versions; each can have `requestBody`, and the first one that matches answers. A version without `requestBody` matches anything, so put it last:

```json
"POST https://shop.example.com/quick-order": [
  { "requestBody": { "item": "blue-mug", "qty": "2" }, "redirect": "/thanks" },
  { "status": 400, "html": "<p>That item is out of stock.</p>" }
]
```

`requestBody` (and `body` in `expect.requests`) is either text the body must contain, or `{ "field": "text" }` pairs where each field must contain that text. Fields are form fields (normal and file-upload forms) or JSON properties, with dots for nested ones: `"order.id"`, `"items.0.sku"`. Case doesn't matter. If none of the versions matches, the request gets a "doesn't match" page showing what was sent, and the test results list every request with its body.

### Running your plugin's code

List tools in `realTools` and their code runs during the test instead of answering from `tools`:

```json
{
  "request": "Cancel Example Shop order 1234, I ordered the wrong size.",
  "realTools": ["lookup_order", "cancel_order"],
  "secrets": { "API_KEY": "test-key" },
  "pages": {
    "https://api.shop.example/orders/1234": { "json": { "id": "1234", "status": "processing" } },
    "POST https://api.shop.example/orders/1234/cancel": [
      { "requestBody": { "reason": "size" }, "json": { "message": "Refund on its way." } },
      { "status": 400, "json": { "error": "Say why." } }
    ]
  },
  "expect": {
    "approvals": [{ "tool": "cancel_order", "args": { "order": "1234" } }],
    "requests": [{ "url": "POST https://api.shop.example/orders/1234/cancel", "body": { "order": "1234" } }]
  }
}
```

- Your code's `fetch()` is answered from `pages`, like the browser. Anything else that reaches the network (`node:http`, `node:https`, sockets, DNS, WebSockets) throws "Blocked in a Clara test". So use `fetch()` for everything your tools call.
- `clara.secret()` returns the fake values in `secrets` (or `null`), and `clara.storage` starts from `storage`. Nothing the test does reaches the user's real keys or the plugin's real storage.
- Approvals work as for real: a tool with `"approval": "ask"` asks, and runs only if the test approves.
- What your code logs shows up in the results (`node clara-dev.mjs test` prints it when a test fails).
- **The plugin must be turned on**, and unchanged since the user turned it on. Clara only runs plugin code the user has reviewed, in tests too. After you change `tools.mjs` or `clara-plugin.json`, ask the user to review it and turn it on again before testing with `realTools`. Editing tests doesn't need that.

**Running tests.** The user can run them in **Clara → Plugins → Tests** (on the plugin's card), which shows every step Clara took. A coding agent can run them with `node clara-dev.mjs test <plugin-folder> [test-name]` once the user turns on **Let coding agents run tests** (in **Clara → Plugins → Make one with AI**). It prints what failed and the steps Clara took, and saves every detail in `_test-results/<plugin>/<test>.json`. Each test with `request` uses the user's AI provider, so run one at a time while fixing a skill, and keep those few and focused (tests with `steps` cost nothing). Results vary a little between runs, like any AI: check for the important things (the right skill, the right page, an approval asked), not exact wording.

Tests without `realTools` never need the plugin to be turned on, and they don't run its code: its tools answer from `tools` like any other. Tests see the skills of every plugin the user has turned on, as Clara does, so a similar skill from another plugin can be picked instead of yours; make each skill's `description` say clearly when it applies.

---

## Checklist

- `node clara-dev.mjs check <folder>` reports no errors.
- Every tool works with `node clara-dev.mjs run …`, and its errors read well.
- Tools that change anything use `"approval": "ask"` or `"always"`.
- Every host the code calls is in `network`.
- No keys, passwords or personal data are written in any file.
- Descriptions say **when** to use each tool and skill.
- Each skill has a test or two in `tests/`, and they pass.

## Examples

In `_examples/` (copy a folder up into this folder to use it):

- `weather`: tools without a key (Open-Meteo), plus a skill that uses them, with tests (`real-code` runs the plugin's own code against fake Open-Meteo answers).
- `discord-webhook`: a connection with a secret and a tool that asks before posting.
- `weekly-review`: skills only, no code.
- `order-status`: a skill that works in a website, with tests that use simulated pages, a fake saved login, and an approval the user turns down (checked on the exact button, with nothing posted).
