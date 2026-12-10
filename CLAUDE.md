# CLAUDE.md — WebMCP Local Agent

## What this is

A Chrome MV3 extension whose side panel wires together two things:

1. **WebMCP inspector** — discovers the tools the active tab registers on
   `navigator.modelContext` / `window.modelContext`, and knows how to run them.
2. **Local Ollama client** (`127.0.0.1:11434`) — chat with a dynamic picker of pulled
   models and **tool calling**: the model calls the page's tools, they execute against the
   DOM, and the result goes back to the model so it can write the final answer.

Vanilla JS, no bundler, no dependencies. The "build" (`build.ps1`) only validates and zips.
Everything is local: the only network destination is Ollama.

Repo language is **English** — code, comments, UI strings, docs and commit messages.

## Repo

- Remote: **`https://github.com/molidestroyer/webmcp-local-agent`** (public).
- ⚠️ The account is **`molidestroyer`**, not `miguelmolinamontilla`. Those are two
  different accounts of Miguel's; the main one (CV and the rest of his repos) and the
  credentials stored in this machine's Git Credential Manager both belong to
  `molidestroyer`. Pushing to the other account fails with 403.
- Published: `v0.1.0`, with the zip attached to the release.

## Layout

| File | World | Responsibility |
| --- | --- | --- |
| `manifest.json` | — | MV3. Permissions: `sidePanel`, `activeTab`, `scripting`, `storage`, `tabs`. Host permissions **only** towards `11434`. |
| `lib/webmcp-schema.js` | MAIN + panel + node | Pure shared logic: schema normalization, RegisteredTool matching, naming helpers. Publishes `globalThis.__WebMCPLocalAgentSchema` **and** `module.exports`, so `node --test` covers it. Listed **before** `page-hook.js` in `content_scripts` and in `ensureInjected`. |
| `page-hook.js` | MAIN | Wraps `provideContext` / `registerTool` / `unregisterTool` to track tools and keep the real reference to `execute`. Answers `list` and `execute` over `postMessage`. |
| `tests/schema.test.js` | node | 23 tests, no dependencies. Run by `build.ps1` and CI before packaging. |
| `content.js` | ISOLATED | Bridge. Opens `chrome.runtime.connect({name:'webmcp-bridge'})` **towards** the SW. |
| `background.js` | SW | `tabId → Port` map, request/response routing with timeouts, `sidePanel.setPanelBehavior`, rescue injection via `scripting.executeScript`. |
| `sidepanel.{html,css,js}` | panel | Six tabs (`#tab-chat`, `#tab-tools`, `#tab-execute`, `#tab-history`, `#tab-logs`, `#tab-settings`) over one shared `state`, plus the tool-calling loop against `/api/chat`. Fixed dark theme, no light mode. |
| `lib/copilot-service.js` | panel + node | GitHub Copilot provider: model listing and OpenAI-shaped chat completions with tool calling. Endpoint URLs are built by `endpointFor()`. |
| `demo/` | — | Playground: `index.html` landing, `webmcp-demo.html` (imperative), `webmcp-native-demo.html` (native API shape) and `webmcp-form-demo.html` (declarative `<form toolname>`, no registration code at all). Published to GitHub Pages **and** shipped inside the zip from this one folder, so the two can never drift. |
| `.github/workflows/pages.yml` | — | Deploys `demo/` to <https://molidestroyer.github.io/webmcp-local-agent/> on pushes that touch it. Needs Settings → Pages → Source = **GitHub Actions** (one-time, done by hand). |
| `build.ps1` | — | Validates + packages into `dist/webmcp-local-agent-<version>.zip`. |
| `.github/workflows/build.yml` | — | CI: runs `build.ps1` (pwsh is preinstalled on `ubuntu-latest`), uploads the artifact and publishes a release on `v*` tags. |

## Decisions worth not undoing

- **The content script connects towards the SW**, never the other way round. That avoids
  needing `host_permissions: ["<all_urls>"]` (no `tabs.sendMessage`). If this ever
  changes, the manifest will need that permission and Chrome will show the "read all your
  data on all websites" warning.
- **`world: "MAIN"` in `content_scripts`**, not `<script>` injection: many pages' CSP
  blocks the latter.
- **`document_start`** is mandatory: if the page calls `provideContext()` before we hook
  in, the only fallback left is reading `tools`/`getTools()`, which many implementations
  do not expose.
- `page-hook.js` passes `execute()` an object that works both for `execute(args)` and for
  `execute({ name, arguments })`, because implementations differ.
- Everything crossing `postMessage` goes through `JSON.parse(JSON.stringify(...))`: tool
  results may carry functions or DOM nodes and would break `structuredClone`.

## Side panel internals

- `state` is the single source of truth; every `render*()` reads from it. `detectPageTools()`
  re-renders the Tools list and the Execute picker, and runs before every chat turn.
- Persisted in `chrome.storage.local`: `selectedModel`, `confirmTools`, `activeTab`,
  `history` (capped at `HISTORY_LIMIT`, newest first). Nothing else survives a reload —
  the conversation itself is deliberately in-memory.
- `state.openTools` keeps expanded tool cards open across the re-render that happens on
  every message.
- **Execute tab.** `controlFor()` picks the input type and `smartDefault()` prefills it.
  Name heuristics match **whole tokens**, never substrings: `/date/` on `update` would
  turn it into a date picker. `tokens()` splits camelCase/snake/kebab first.
- **Same rule for `iconForTool()`**, which regressed exactly this way: `setPayload` read as
  a payment, `cancelBooking` as a booking. Its list is ordered so the action beats the
  subject, and the description is consulted only when the name matches nothing.
- The live JSON editor and the form sync both ways behind a `syncingJson` guard to avoid
  a feedback loop. `execArguments()` prefers the JSON when it parses — it is what the user
  edited last — and falls back to reading the form.
- **Only one execution UI.** `Run ▶` on a tool card selects the tool and switches to
  Execute rather than duplicating the form logic. Keep it that way.
- `recordExecution()` is called from both the manual path and `runToolCall()`, so History
  covers manual and model-driven runs alike.

## Native WebMCP API (the part that bit us)

Three things about the **current** API, all fixed in 0.4.1 and all easy to regress:

- The context object lives on **`document.modelContext`**. `navigator.modelContext` and
  `window.modelContext` are earlier drafts; keep checking them, but `document` goes first.
- **`RegisteredTool.inputSchema` is a JSON string.** Treating it as an object silently
  produced an empty schema, so the inspector said "No input needed" and the model invented
  arguments (`trigger_type: "User Story"` for a `triggerType` enum). `normalizeInputSchema`
  parses strings; anything that is not a JSON object throws so the error is visible.
  **Never let a schema failure fall back to "no parameters".**
- **`executeTool(registeredTool, args)` takes the object, not the name.** A string throws
  `The provided value is not of type 'RegisteredTool'`. The object is realm-bound: it
  cannot be cached in the panel nor cross `postMessage`, so `resolveRegisteredTool()` calls
  `getTools()` in the page immediately before each execution and matches on name + origin.
  Legacy `callTool(name, args)` runs **only** for contexts without the current API — never
  try the string form first and swallow its TypeError.
- **Registration is `registerTool(tool)`, once per tool — there is no `provideContext()`.**
  Confirmed from a real `document.modelContext` dump: a genuine `ModelContext` instance with
  `registerTool`/`ontoolchange` and nothing else. `provideContext({ tools })` is an
  older/draft bulk shape some polyfills still expose; a demo page that calls it
  unconditionally silently registers nothing on the real API (`webmcp-demo.html` and
  `webmcp-contacts-demo.html` did exactly this — fixed in 0.6.6). Every demo now checks
  `registerTool` first and only falls back to `provideContext` when that is all a
  polyfill/draft offers.

`supportsRegisteredToolApi()` detects the current API **by shape** (`getTools` +
`executeTool`), since the spec exposes no version to test. Its known limit: an old
experimental implementation exposing both methods but still expecting
`executeTool(name, args)` matches and then fails. Left that way on purpose — sniffing
harder means guessing at implementations nobody here can test, and retrying with the
string form on error would re-introduce the swallowed-TypeError bug. Such a page fails
loudly with its own error shown in the panel.

`demo/webmcp-native-demo.html` reproduces all three locally (the `createFeature` case), and
its fake `executeTool` throws the real TypeError when handed a name.

## Registration method (Tools card badge)

`RegisteredTool` says nothing about how it was registered — the IDL is identical for
declarative and imperative — so `page-hook.js` infers it and the panel must never
hardcode a value (it did, and reported every declarative form as "JavaScript API"):

- `javascript` — the name passed through the wrapped `provideContext()`/`registerTool()`.
- `declarative` — `document.querySelector('form[toolname="<name>"]')` matches. The
  declarative API uses `toolname`, `tooldescription` and `toolparamdescription`.
- `unknown` — neither. **Say unknown; never fall back to "JavaScript API".**

`unknown` is expected when the hook was rescue-injected into an already-loaded tab: it
could not have seen a registration that predates it. `descriptor.installedEarly` records
whether we were in place at `document_start`, so that case remains distinguishable.

## executeTool argument form

The spec says `executeTool(tool, optional object inputObject)`; the shipping
implementation wants a **JSON string** and rejects an object (it stringifies to
`"[object Object]"`). Two wordings seen so far: `Failed to parse input string as JSON` and
`Failed to parse input arguments` — **match the shape of the message, not one literal**, or
the next rephrasing breaks it again, which is exactly what happened in 0.5.0.
`callExecuteTool()` sends the object, then retries once with `JSON.stringify(args)` **only**
on a parse-the-input message —
which the platform raises before the tool runs, so nothing executes twice. Every other
rejection propagates untouched: never widen that regex into a generic retry, or a failing
`createFeature` will create two features. The result is cached per context in a WeakMap.

## Keeping the badge and tool list fresh

Three signals, and all three are needed:

- `chrome.tabs.onActivated` and `onUpdated` (`complete`) in `background.js` → `refreshBadge`.
  Without these the count is only ever computed when a tab's bridge connects.
- `tools-changed` from the wrapped `provideContext`/`registerTool` → script registrations.
- A throttled `MutationObserver` on `form[toolname]` in `page-hook.js` → **declarative**
  tools, which are markup and come and go with client-side navigation without any script
  call the wrappers could see.

The side panel also re-inspects on `visibilitychange`.

**The panel does not watch `chrome.tabs` for activation.** The worker pushes an
`active-tab` message instead, because `ports` lives in worker memory: a restart empties
it while the content scripts keep running, so a panel that asks the instant the tab
changes gets an empty map and reports zero tools. `ensureInjected()` therefore waits up
to two seconds for a port **even when `executeScript` throws** — a failed injection says
nothing about a bridge already reconnecting. Removing that wait brings back "you have to
press refresh after every tab switch".

## Signals the platform gives you (use them, do not reinvent them)

- **`toolchange`**. `ModelContext` has an `ontoolchange` handler and the event is fired at
  the document's global object on every registration and unregistration. Listen on the
  context object, the document and the window. A `MutationObserver` over `form[toolname]`
  is a *fallback* for polyfilled pages, not the mechanism — treating it as the mechanism is
  what made declarative tools need a manual refresh.
- **`getTools({ fromOrigins })`**. Bare `getTools()` answers only for its own document, so
  anything registered in a subframe is invisible. `background.js` collects the origins with
  `chrome.webNavigation.getAllFrames()` and passes them down; the hook falls back to a bare
  call if an implementation rejects the argument.

Both were found by reading `beaufortfrancois/model-context-tool-inspector`, which does
both. When something works there and not here, read their source before theorising.

## Executing the right RegisteredTool

`matchRegisteredTool()` prefers `tool.window === window`, the way the upstream inspector
does. Listing asks `getTools({ fromOrigins })` so subframe tools appear, which means
several same-named tools can come back from different documents; executing another
document's tool is rejected in ways that read like an argument problem. **Execution calls
`getTools()` bare** — listing spans frames, execution belongs to this document.

`callExecuteTool()` tries both argument forms in turn, starting with whichever last
worked, and never leaves a cached answer outside the retry: a learned form that later
stops working must not become a dead end.

## Two kinds of tool, two lifetimes

Script registrations land in the hook's `registry` via the wrapped
`provideContext`/`registerTool` and **stay** there. Declarative ones exist only in the
result of `getTools()` and are rediscovered on every listing. Whenever something breaks
for one kind and not the other, that asymmetry is where to look:

- The wrapped `provideContext()` clears only entries flagged `viaScript`. A plain
  `registry.clear()` also destroys declarative tools, which nothing would put back until
  the next listing.
- `snapshot()` **reports** discovery failures in `errors` instead of catching and moving
  on. A page whose `getTools()` throws otherwise looks identical to a page with no tools —
  and, again, only the declarative ones seem to vanish.
- `list` answers `{ tools, errors, discovered, formsInDom }`; `toolsFromListing()` still
  accepts a bare array so a rescue-injected older hook keeps working.

## GitHub Copilot auth (device flow)

Client ID `Iv1.b507a08c87ecfe98` with scope `read:user` — the copilot.vim app, which is
the one whose OAuth tokens `api.github.com/copilot_internal/v2/token` accepts. Two steps,
and only the second proves anything: GitHub's OAuth token is not a Copilot token, it is
exchanged for a short-lived session token (~25 min) plus an `endpoints` object.

- **A device-flow poll answering is not a device-flow poll succeeding.** GitHub replies
  `200 { "error": "authorization_pending" }` until the user types the code, so
  `res.ok` and a transport-level `success: true` are both true the whole time. 0.6.8
  through 0.6.16 shipped a panel that read the worker's `success: true` as authorization:
  the first tick, five seconds in, marked the panel connected and stopped polling, no
  token was ever stored, and every later call failed with "No GitHub OAuth token found".
  `pollCopilotAuth()` therefore returns an explicit `status` of `pending` / `success` /
  `error`, and `COPILOT_PENDING_ERRORS` is the *only* thing that keeps polling alive.
- The same shape applies to `login/device/code`: a bad client ID or an app without device
  flow enabled comes back **200 with an `error` body**. Check the body, not the status.
- A failed token exchange is not a failed authorization. Say which one broke, or a Copilot
  subscription problem reads as "the code you typed was wrong".
- `endpoints.api` is a **base** URL. `endpointFor()` in `lib/copilot-service.js` owns
  appending `/models` or `/chat/completions`; callers must not pre-append, which is how
  `.../models/models` shipped and left only the hardcoded fallbacks working.
- Host permissions: `github.com` and `api.github.com` are listed explicitly,
  `api*.githubcopilot.com` is covered by `<all_urls>`.

## El system prompt

Lo que un modelo pequeño hace mal por defecto es **narrar en vez de llamar**: contesta "ahora
creo el contacto" y se queda tan ancho. El prompt tiene que atacar eso explícitamente, y el
orden importa — lo primero que se lee pesa más:

- `CALL THE TOOL` va **primero**. La versión hasta 0.6.23 abría con "lee los esquemas" y su
  única regla enfática era la de *esperar*.
- Prohibir el anuncio ("I will", "let me") explícitamente, y prohibir dar algo por hecho sin
  resultado de tool. **Excepción deliberada (0.7.11):** una frase corta con el *porqué*, en la
  MISMA respuesta que la llamada y nunca sin ella. Es lo que lee la línea de objetivo del overlay
  (`pickGoal()` en `lib/agent-goal.js`), que la muestra **entera**: recortarla ocultaba justo lo
  que interesa. Si un modelo pequeño empieza a narrar y no llamar, el fallo está en esa regla.
- Distinguir **preguntar por un parámetro obligatorio** de **pedir permiso**: lo segundo ya
  lo hace la casilla *Confirm every tool*, y un modelo que pide permiso parece colgado.
- Nada de rangos sin criterio: el `wait` es **5 → 10 → 20 y parar**, dentro del `1..30` que
  declara `NATIVE_WAIT_TOOL`. Un "espera entre 5 y 15 s" no le da al modelo forma de elegir.
- Casos que hay que cubrir o el modelo improvisa: **FAILED** (explicar y preguntar, no
  reintentar igual) y **página sin tools** (decirlo, no fingir que ha actuado).

Se une con `
`. Con `.join(' ')` la lista se deshace en un párrafo y se pierde la
estructura que hace que un modelo pequeño la siga.

### Cuándo para el agente (0.7.2)

La salida normal del bucle es una respuesta **sin `tool_calls`**. Por eso «SUCCESS → parar»
en el prompt cortaba los flujos de varios pasos: un modelo obediente narraba el paso 1 y
terminaba. El prompt separa éxito del paso de éxito de la meta, y `runAgentLoop` empuja una
vez (`shouldNudge`, máx. `MAX_NUDGES`) solo si la petición es multi-paso, la ronda anterior
fue bien y la respuesta no es una pregunta. Esos empujones llevan `synthetic: true` y no se
guardan en hilos ni se usan para títulos. `settleTools()` espera a que la lista de tools se
estabilice tras cada ronda, porque un paso que abre un formulario registra las tools del
siguiente un instante después.

## Catálogo: resolver no es aplicar

`resolveContext()` devuelve el `systemContext` de las reglas que casan con la pestaña,
pero hasta 0.6.23 eso **solo** alimentaba el prompt de las sugerencias. El chat seguía
enviando `SYSTEM_PROMPT` a secas, así que un catálogo cargado no cambiaba nada de lo que
veía el modelo y en la interfaz no había ni rastro de él. Dos reglas:

- `syncSystemMessage()` es quien mete las reglas en `state.messages[0]`, y se llama en
  cada `detectPageTools()` **y** al principio de `runAgent()`: las reglas dependen de la
  pestaña, que puede cambiar a mitad de conversación.
- Todo lo que el catálogo hace tiene que **verse** (`renderCatalogActive()`: chip sobre el
  compositor + aviso en el hilo). Una funcionalidad invisible se da por rota, y con razón.

## El proveedor no es siempre Ollama

`state.ollamaOk` dice si Ollama contestó, no si se puede chatear. Usarlo como condición
general dejó la extensión inservible con un modelo de Copilot y Ollama parado: `send`
deshabilitado y sugerencias automáticas que no se generaban nunca. Cualquier condición del
tipo "¿hay proveedor?" va por `providerReady()`, que mira el modelo elegido.

## Chat threads

The Chat tab is two sub-views over one `state`: `#chat-threads-view` (the picker) and
`#chat-active-view`. `state.chatSessions` lives in `chrome.storage.local`, and the picker
filters it by the active tab's domain.

- **A new thread needs a new `currentSessionId`.** `resetConversation()` only clears the
  messages; leaving the id alone means the next `saveCurrentChatSession()` finds the thread
  you just left and overwrites it. `startNewSession()` is the only correct entry point for
  the two "New" buttons.
- `saveCurrentChatSession()` rederives the title from the first user message on **every**
  save, so a name the user chose — typed after a double-click, or written by ✨ — is
  flagged `titleCustom` and skipped. Drop that flag and renaming silently undoes itself on
  the next message.
- Both headers use the same three-slot grid (`1fr auto 1fr`) so the centre column is
  centred in the panel, not between the buttons. The thread picker's left slot is
  deliberately an empty div: remove it and the title drifts left.
- `renderChatHeader()` refuses to touch the title while `dataset.renaming` is set — it is
  called from several places that would otherwise wipe the input mid-rename.

## Catalog status is derived, never remembered

`renderCatalogStatus()` computes the badge from `state.catalogSourceMode` +
`state.catalogData`. It used to be written inline by `syncCatalog()` only, which meant a
panel reopened after a sync — the panel is destroyed every time it closes — restored the
cached catalog, listed its rules in the inspector, and still displayed "No Catalog Active ·
0 rules loaded" above them. Anything shown about the catalog must be computed from state,
because the sync that produced it happened in a previous life of the panel.

## Talking to Copilot (OpenAI shape, not Ollama shape)

`runAgent()` builds **one** tool array, mapped through `toOllamaTool()` and prefixed with
`NATIVE_WAIT_TOOL`, and hands it to whichever provider is selected. Both providers take
the OpenAI `{ type: 'function', function: { name, parameters } }` shape, so it looks
interchangeable — and the two places it is not are both silent:

- `formatToolsForCopilot()` gets that wrapped shape, **not** the flat WebMCP descriptor.
  Reading `t.name`/`t.inputSchema` off it yields `undefined` and the whole turn comes back
  as `tools.0.custom.name: String should have at least 1 character`. It accepts both
  shapes now; keep it that way, and keep dropping nameless tools rather than sending them.
- **A tool result must carry `tool_call_id`.** Ollama pairs results with calls by
  `tool_name`, OpenAI-shaped APIs by the id of the call. `runToolCall()` returns both from
  a single `toolMessage()` helper precisely so no exit path can forget one.

`/models` lists everything the account can reach, including embeddings models and models
that only answer on `/responses`; offering those means the failure lands at send time as
`unsupported_api_for_model`. `isChatCompletionsModel()` filters them, and falls back to
the unfiltered list if the filter leaves nothing — a listing shape we did not anticipate
should not produce an empty picker.

## Logs tab

`#tab-logs` monkey-patches `console.log/warn/error` in the panel and keeps the last 300
lines. Two things it is easy to get wrong:

- **A pane in the markup is not a tab.** `setTab()` validates against `TABS`, and anything
  missing there silently falls back to the chat — which is exactly how 0.6.16 shipped a
  Logs tab that could not be opened.
- The panel's console does not see the service worker's. Auth, badge refresh and the
  bridge all run there, so `background.js` mirrors its diagnostics with
  `diag()` → `BG_LOG` → `appendLog()`. Without that, an auth failure is half invisible.

## Gotchas

- After reloading the extension you must **F5 the open tabs**; content scripts are not
  re-injected on their own.
- The SW sleeps: `content.js` reconnects the port on `onDisconnect` after 1 s.
- **Ollama `403`**: `chrome-extension://` is not in `OLLAMA_ORIGINS` by default. It is
  confusing because it fails halfway: Chrome does not add `Origin` to `GET /api/tags`
  (no headers of its own) so the models load, but `POST /api/chat` carries `Content-Type`
  → Chrome adds `Origin` → 403. Verified on Ollama 0.32.15: the same POST without
  `Origin` returns 200. Fix: `setx OLLAMA_ORIGINS "chrome-extension://*"` + restart Ollama.
  Deliberate decision: this is **not** worked around by stripping `Origin` with
  `declarativeNetRequest`, because that rule would also apply to requests from any website
  visited and would expose the local Ollama to any page.
- `/api/chat` streaming is NDJSON; `tool_calls` arrive as a complete object in a single
  chunk, not as deltas → accumulated with `push(...)`.
- Models without the `tools` capability (see `/api/tags` → `capabilities`) ignore the tool
  array without raising an error.
- **`flex: 0 0 auto` on the children of `.chat` and `.tools-list` is load-bearing.** Both
  are flex columns, so their children default to `flex-shrink: 1` and get squeezed once the
  content overflows instead of letting the container scroll. `.toolcall` and `.tool-card`
  both clip with `overflow: hidden` (needed for the `border-radius`), so squeezing does not
  produce a scrollbar — it silently cuts them off. Measured, not guessed: a tool call card
  collapsed to 2px, and tool cards lost their footer. **Any scrolling flex column added
  here needs the same rule.**

- **Recording capture** (0.7.x). `tabCapture.getMediaStreamId()` runs in the worker and
  needs `activeTab` on that exact tab, which Chrome drops on navigation or tab switch. The
  fallback, `desktopCapture.chooseDesktopMedia(['tab'])`, **must run in the side panel**:
  from the service worker it has no window to anchor to and returns an empty id at once.
  The worker answers `needsPicker`; the panel picks and hands back `streamId` + `source`.

- **Recording modes** (0.7.7). `state.recordMode` is `turn` (stop when the agent answers) or
  `session` (stop only on the Rec button). Both go through `beginSessionCapture()` /
  `endSessionCapture()`; never call `stopSessionRecording()` from `runAgent`'s `finally`
  directly, or a continuous recording ends after the first message. `updateRecButton()` keeps
  the button visible whenever `sessionLive`, so a recording always has a stop control. A picker
  recording lives in the panel and cannot survive it closing.

- **Where recordings are saved** (0.7.8). `chrome.downloads` prompts whenever Chrome's "Ask where
  to save each file" is on, whatever `saveAs` says, so `lib/recordings-folder.js` lets the user
  pick a folder once (`showDirectoryPicker`, handle in IndexedDB). Everything goes through
  `saveRecordingFile()`, which falls back to a download: a missing permission must never lose a
  recording. Permission can only be re-requested inside a user gesture, hence the
  `resolveRecordingsDir()` call at the top of `beginSessionCapture()`. Don't write to the folder
  from the service worker or the offscreen document: the handle belongs to the panel.

- **Session log and on-page overlay** (0.7.9). The `.log` format is `lib/session-log.js`; a tool's
  result goes in `detail`, indented under its line. Every way `runToolCall` can end goes through
  `trace()`, so a new exit path must too, or it vanishes from the log and the banner. The overlay
  is a stack (`createHudStack()` in `virtual-cursor.js`, pure and tested): minimum on-screen
  time, max 4 cards, oldest finished evicted first. The goal line (`lib/agent-goal.js`) must stay
  free: it reads what the model already emitted and falls back to a label from the tool name.
  Never add a request, or a required field, just to feed it.
  **Order (0.7.12):** model text → `wait` reason → this call's tool label (+ its key argument) →
  the user's request. The request used to sit before the tool label and, being almost never empty,
  made the label unreachable: a model that calls tools silently left the line frozen for the whole
  run. It is announced **per call**, not once per reply.

- **Fixed extension ID** (0.7.11). `manifest.json` carries a `key` (public half only), so the ID is
  always `jiadmihhccjnmohgemenocmifipigolh` whatever folder an unpacked copy is loaded from. Storage is per ID, and the
  Copilot login, settings, chats and the recordings folder handle live in it. **Never remove or
  regenerate the key**: every user would lose that storage. `tests/manifest.test.js` guards it.
  The private key was not kept; only the public key is needed to load unpacked. If the extension is
  ever published on the Chrome Web Store, check how it treats a manifest `key` first.

- **Overlay vs recording** (0.7.11). The tool cards and goal line depend only on
  `state.showVirtualCursor`, never on `sessionLive`: tying them to a recording made them invisible to
  anyone testing the chat, who then reasonably concluded they did not exist. The virtual cursor stays
  recording-only (`setCursor`). The catalog prompt browser lists **all** rules (`browsePrompts()`), not
  just matching ones, and labels which apply; matching has one implementation, `ruleMatches()`.

- **Recording vs threads, tabs and the browser** (0.7.12). Thread switching (New, open, delete
  the current one) is refused while `state.busy`: the running turn keeps writing into
  `state.messages` and its `finally` saves into whatever `currentSessionId` is by then, so the
  rest of the run landed in the other thread. While idle, a *session* recording keeps going
  across threads and the `.log` marks the switch. `checkRecordedTab()` warns once per switch
  when the tab in front is not the filmed one (the agent follows the front tab, the video does
  not). `lib/recorder.js` must survive a capture that ends on its own (tab closed, "Stop
  sharing"): MediaRecorder stops by itself, and `stop()` waiting for a fresh `onstop` hung
  forever with the Rec button disabled. Both recorders report it: the panel's via `onEnded`, the
  offscreen one by broadcasting `REC_ENDED`, which the panel hears directly. `beginSessionCapture()` shares one in-flight start so
  Rec and Send cannot open two pickers.

- **Catalog for E2E** (0.7.12). The sample catalog leads with `chromelabs-hotel-chain`, for
  Google's demo at `googlechromelabs.github.io/webmcp-tools/demos/hotel-chain`. Its
  `systemContext` was written from that demo's source: the tools per page, the step order, the
  price formula, and **what the site does not have** (room types, phone, terms checkbox,
  confirmation code), so a full scripted prompt is reported honestly instead of invented. A
  rule for a multi-page flow should match on `urlPattern` only: `requiredTools` would switch
  its context off on every page but one. `demo/catalog-sample.json` and `DEMO_SAMPLE_CATALOG`
  are the same data (a test enforces it). The prompt browser opens on 📍 *This page* (rules
  that apply, or whose urlPattern names this URL) when there are any; the search takes
  `/regex/` and also matches ids and urlPatterns.

- **Declarative form execution** (0.7.12). `page-hook.js` fills `<form toolname>` itself (since
  0.6.21, to avoid native `execute()` promises that never settle). Three rules found by the E2E run:
  set fields through the **prototype setter** (`setFieldValue()`): a plain `el.value =` is invisible
  to React and the page submits its old state. A form that is filled but not submitted must say
  **NOT submitted** in its result, never a bare `success: true`, or the model reports the action
  as done. It submits when `toolautosubmit` is present and not `"false"`, or when the user turned
  on `state.submitForms` (E2E testing), which travels in the `execute` payload.

- **`e2e/hotel-chain.js`** drives the real extension in headless Chromium (Playwright,
  `channel: 'chromium'`; the headless shell cannot load extensions). The panel is opened as a
  tab, so its init script points `chrome.tabs.query({ active, currentWindow })` at the demo tab
  and records every `hud` message. Recording works headless with
  `--auto-select-desktop-capture-source=<page title>`. Chromium has no native WebMCP, hence the
  polyfill. Downloads vanish when the context closes, so copy them first. Run it after touching
  the agent loop, page-hook execution, the overlay or recording.

## Stop and token usage (0.7.13)

- **Stop is the Send button.** `agentAbort` (an `AbortController`, declared near
  `updateSendState()` so the first render does not hit its TDZ) exists only while a turn
  runs, and its presence is what turns ➤ into ■. Its signal reaches `ollamaChat`,
  `copilotChat` → `chatCompletion` (which must rethrow on abort instead of trying the next
  fallback URL), `settleTools`, the `wait` tool (`sleep()`) and `card.confirm()`.
- **A page tool cannot be cancelled**: `runToolCall` races `executeOnPage` against
  `whenAborted()` and says the tool *may* have completed. Never claim it was undone.
- **Every `tool_call` gets a result, even after Stop.** Calls a Stop skipped get
  `STOPPED_BEFORE_CALL` through `toolResultMessage()`. Leave one unanswered and Copilot
  rejects the whole next turn.
- An answer cut mid-stream stays visible (`msg--stopped`) but is **not** pushed to
  `state.messages`.
- **Tokens** are read, never estimated: `lib/token-usage.js` normalises Ollama's final
  chunk and OpenAI `usage`, and keeps "not reported" apart from 0. `runAgentLoop` sums one
  turn and prints it in the turn report. Only agent calls count; suggestions and titles do
  not. Never a money figure from a price table; the only cost shown is Copilot's measured one.
- `withoutThinking()` drops `thinking` from what is sent to Ollama. It stays in
  `state.messages` and in the bubble.

## Turn report and Copilot balance (0.7.14)

- **The verdict is computed, never asked for.** `lib/turn-report.js` (pure, tested) takes how
  the loop ended (`agentRounds()` returns `answered` / `stopped` / `limit` /
  `provider-error`), every tool outcome recorded by `trace()` into `turnWatch`, and the page
  errors. A tool that returns normally but says `FAILED`/`Error:` counts as failed; `NOT
  submitted` is its own warning. `wait` is not a page tool: a turn of only waits is "Answer
  only". The report is never sent to the model. Do not add a model call to produce it.
- **One console capture, two readers.** The worker captures one tab (`consoleCaptureTab`).
  `syncConsoleCapture()` is the only thing that switches it: the recording's tab while a
  session log is open, else the turn's tab while a turn runs, else off. It wraps the page's
  `console.error/warn`, so it must never be left on outside those two. Do not send
  `CONSOLE_CAPTURE` from anywhere else, or one reader turns off the other's capture.
- Errors a tool triggers land after it returns, hence `TURN_ERRORS_GRACE_MS` before the
  report (skipped after Stop).
- **Copilot balance**: `fetchCopilotQuota()` in the worker calls
  `api.github.com/copilot_internal/user` with the **OAuth** token (`token gho_…`), not the
  session token. Undocumented; the shape and headers follow **Win-CodexBar**
  (`nesszer/Win-CodexBar`, `rust/src/providers/copilot/api.rs`), which tracks it against live
  accounts — read theirs before theorising, as with the upstream inspector. `parseCopilotQuota()`
  treats every field as optional and shows less rather than a wrong number.
  `token_based_billing` (top level, sometimes per snapshot) decides credits vs requests.
  **A token-billed seat may report entitlement 0 on every snapshot**: that means "allowance not
  reported", and the consumption lives only in `credits_used`. Never render it as "0 of 0
  left". `placeholder: true` snapshots are skipped; the Free plan uses `limited_user_quotas` /
  `monthly_quotas`. The per-turn cost is the balance
  difference (`quotaSpent()`), shown only when positive: GitHub's snapshot may lag. The worker
  dumps only the quota fields to Logs, once, never the login or organisations.

## Test cases, replay and the agent trace (0.7.15)

- **Copilot can split one answer across `choices`** (Claude: text in one, `tool_calls` in
  another). `mergeChoices()` in `lib/copilot-service.js` joins them. Reading `choices[0]`
  alone drops the call whenever text comes first, and the symptoms are indirect: an extra
  nudge per step, tokens up, and the overlay showing a tool label instead of the model's
  sentence. The trace's `choices=N` is how to spot it.
- **The catalog is a QA's list of test cases.** A `suggestedPrompts` entry is a string or
  `{ title, prompt }`; `listRulePrompts()` gives every case a `title` (`caseTitle()`: first
  line, 80 chars). `resolveContext()` returns `testCases` for the chips, and `browsePrompts()`
  groups carry `cases`. The UI shows titles, never a whole E2E script: at most
  `MAX_CASE_CHIPS` chips plus "All N test cases…". `demo/catalog-sample.json` and
  `DEMO_SAMPLE_CATALOG` still must match.
- The catalog notice in the thread and the Settings rule cards are `<details>`: the
  `systemContext` is often a page of text and only opens on demand.
- **`replayConversation()` redraws a saved thread**: thinking, text, and each tool call as a
  card paired with its result (by `tool_call_id`, else the next unused one by name).
  Synthetic nudges are skipped. Anything added to the live chat that is also stored in
  `state.messages` needs a replay path here, or it comes back blank.
- **The agent trace** (`lib/agent-trace.js`, pure, tested) is filled per model call in
  `agentRounds()` (`turnWatch.rounds`) and per turn in `recordTrace()`, kept in
  `chrome.storage.local.agentTrace` (last 20). Prompt parts are estimates (4 chars/token);
  the totals are the provider's numbers. Keep it free of conversation text beyond clips.
- **Verdict titles (0.7.16).** `buildTurnReport()` collects every issue, worst first, and the
  first one is the title. A model's question is a suffix (`· waiting for you`), **never** the
  verdict when there is an issue: it hid a booking that was never sent. Rounds that never
  answered (Stop, provider error) are pushed to the trace from `agentRounds()`'s catch.

## Status bar under the composer (0.7.17)

- `renderUsageBar()` is **derived** from `state.model`, `state.copilotQuota` and
  `state.threadUsage` and is called wherever one of them changes (quota load, model change,
  end of turn, thread load/reset). Do not write its text from one place only, or it goes
  stale the way the catalog badge did.
- `quotaBar()` (`lib/copilot-service.js`) draws a bar only when there is an allowance to
  measure against. Unlimited or zero-entitlement seats get text only: a bar at 0 % or 100 %
  would be invented.
- `state.threadUsage` (`addTurnToThread()` in `lib/token-usage.js`) is saved as
  `session.usage`; `resetConversation()` clears it. `ctx` is the input of the turn's last call
  that reported usage, not a sum.
- The quota is refreshed at panel open, around each Copilot turn, and on switching to a
  Copilot model when older than `QUOTA_STALE_MS`. No timer: an idle panel makes no requests.

## Deterministic 0-AI Replay & Playwright Export (0.9.0)

- **Retrocompatible `meta` on `execute`:** `page-hook.js` sends `{ result, error, meta }` (never
  wrapping `result`), capturing `toolType` (`javascript`/`declarative`), `submitForm`, `urlBefore`,
  `urlAfter`, `frameUrl`, `durationMs` and `inputSchema`. `content.js` and `background.js` forward
  `meta` untouched. `page-hook.js` also answers `dom-summary` for final deterministic assertions.
- **CSP-safe template engine (`lib/template-resolver.js`):** Zero `eval` / `new Function` (MV3
  CSP compliant). Resolves `{{steps.<idx>.result.<path>}}` (throwing `CorrelationResolutionError`
  instead of passing `"undefined"`), `{{fn:daysFromToday:N}}`, `{{fn:uniqueEmail:prefix}}`,
  `{{fn:uuid}}`, and `{{env:VAR}}`.
- **Single JSON artifact (`lib/trace-exporter.js`):** `RecordedWebMCPExecution` v1.0.0 feeds both
  the in-extension 0-AI runner (`lib/deterministic-runner.js`, stored under `webmcp_recordings_v1`
  keyed by `suiteId::caseId`) and CI/CD Playwright export (`lib/playwright-generator.js` +
  `e2e/helpers/webmcp-harness.js`).
- **0-AI Replay in `📋 Catalog` & `debug.html`:** Passing AI runs from a Catalog test case
  auto-save when `state.autoRecordReplay` is enabled (Settings → Agent Limits). Replays record
  into `agentTrace` with `mode: 'replay-0ai'` and `model: 'deterministic-0ai'` so Debug Dashboard
  inspects and exports them identically to AI runs.
- **Portable 0-AI sharing (0.9.3):** Test cases inside `catalog.json` may carry an optional
  `recording` (`RecordedWebMCPExecution`), automatically hydrated on catalog load without
  overwriting local recordings (`extractEmbeddedRecordings` / `mergeRecordings`). Catalog Studio
  also offers `⬇ + 0-AI` (portable catalog), `📦 0-AI` (standalone `webmcp-recordings-bundle/1.0`)
  and `📥 0-AI` (imports bundles, portable catalogs, or single `.recording.json` files).
  `DEMO_SAMPLE_CATALOG` / `demo/catalog-sample.json` ships a ready-to-run 6-step 0-AI recording
  for Google's Hotel Chain demo (`TC-01`).

## What the model is re-sent (0.9.7)

- **The model gets a lean copy of each tool result** (`LC.compactToolResult()` in
  `lib/lean-context.js`, applied in `runToolCall()`'s `toolMessage`). Cards, History, the trace and
  0-AI recordings keep the full text: correlation paths (`{{steps.N.result...}}`) read the trace,
  never `state.messages`. A cut is always marked, never silent.
- **History is append-only.** The lean copy is computed once and old results are never rewritten
  or summarised: the provider caches by prefix (tools → system → messages), so editing an old
  message re-bills everything after it. Compaction was considered and deliberately left out.
- **The system message is locked during a turn** (`systemLocked`): rules may change, but an empty
  tool list between views must not clear them. Tool definitions still change with the view, and
  every change voids the cache from the top: inherent to WebMCP, not worked around.
- **`settleTools(signal, before)`** compares against the tools before the round's calls
  (`toolSnapshot()`); the decision lives in `createToolSettler()`, which is tested. Do not go back
  to "two identical reads": that handed late-registering editors to the model as empty pages.
- Measuring: run `e2e/hotel-chain.js` on two versions and `node e2e/token-compare.js a.bodies b.bodies`.

## Running it

```bash
ollama serve
```

`chrome://extensions` → Developer mode → Load unpacked → the repo folder.
Open `demo/webmcp-demo.html` and ask it to "add buy bread".

## Packaging and publishing

```bash
pwsh ./build.ps1
```

- The zip must carry `manifest.json` **at its root**, not inside a subfolder, or Chrome
  and the Web Store reject it. That is why `$staging\*` is compressed, not the folder.
- `$include` in `build.ps1` is an allowlist: **if you add a new file that ships, it has to
  go in there** or it will not reach the zip (the script fails when a listed file is
  missing, but it cannot warn about files nobody listed).
- Release: `git tag vX.Y.Z && git push origin vX.Y.Z`. The workflow aborts if the tag does
  not match the manifest `version`, so **bump the manifest version first**.
- Chrome cannot install `.zip`/`.crx` from outside the Web Store: real distribution is
  download the release zip, unzip, "Load unpacked".

## Credits (keep them visible)

The README explicitly credits **François Beaufort**
(`beaufortfrancois/model-context-tool-inspector`, Apache-2.0) and **n4ze3m**
(`page-assist`, MIT). Do not remove that section nor the credits note in the side panel.
