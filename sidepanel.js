/**
 * WebMCP Local Agent - sidepanel.js
 *
 * Four tabs over one shared state:
 *   Chat     - Ollama conversation with automatic tool calling
 *   Tools    - rich cards for the tools the active tab exposes
 *   Execute  - manual runs with a schema-driven form and a live JSON editor
 *   History  - every execution, manual or model-driven
 */
'use strict';

const OLLAMA_HOSTS = ['http://127.0.0.1:11434', 'http://localhost:11434'];
const DEFAULT_MAX_TOOL_STEPS = 100;
const HISTORY_LIMIT = 100;
// Local models (Ollama) can take much longer than Copilot to answer a suggestion
// request, especially on first load when the model has to be paged into VRAM.
const SUGGESTION_TIMEOUT_MS = 45000;
const TABS = ['chat', 'tools', 'execute', 'history', 'catalog', 'logs', 'settings'];

// Ollama answers 403 to any origin missing from OLLAMA_ORIGINS, and
// chrome-extension:// is not allowed by default. Chrome does not attach an
// Origin header to the GET on /api/tags (it carries no headers of its own) but
// it does to the POST on /api/chat, hence the confusing symptom: "the models
// load fine but sending a message returns 403".
const CORS_HINT = 'Ollama is rejecting the extension origin (403). Allow it: on Windows run '
  + '  setx OLLAMA_ORIGINS "chrome-extension://*"  and restart Ollama from the tray icon '
  + '(setx only affects newly started processes).';

const SYSTEM_PROMPT = [
  'You are the agent inside a Chrome side panel. The page the user is looking at exposes',
  'WebMCP tools, and you are the only thing that can call them.',
  '',
  'HOW TO ANSWER',
  '- If the request can be done with a tool, CALL THE TOOL. Text never replaces the call.',
  '- In the SAME response as the call, write ONE short sentence (under 15 words) saying WHY',
  '  you make it, for the person watching the screen. Example: "The form needs a surname',
  '  before it can be submitted." For "wait", say what you are waiting for. Give the reason,',
  '  not the plan: never "I will", "let me" or "I\'m going to". No sentence without a call.',
  '- Never report something as done unless a tool returned a result saying so.',
  '- Ask the user only when a REQUIRED parameter is missing and cannot be inferred. Do not',
  '  ask for permission: the panel already does that when the user wants it.',
  '- Read the input schema before filling arguments. Use its exact property names and its',
  '  allowed enum values. Never invent tools, parameters or results.',
  '- If the page exposes no tools other than "wait", say so plainly: this page publishes no',
  '  WebMCP tools, so there is nothing here you can act on. Answer from your own knowledge if',
  '  the question allows it, and never pretend to have acted on the page.',
  '',
  'AFTER A TOOL RUNS',
  '- A tool succeeding is not the end of the job. If the user gave several steps (a list, or',
  '  "then ..."), a SUCCESS or COMPLETED from one tool only finishes that step: check what is',
  '  left and call the next tool in this same turn. Do not write a progress note ("step 1',
  '  done, now step 2") unless the tool call for step 2 is in that same turn.',
  '- In-progress status (PENDING, RUNNING, QUEUED) or a navigation: call "wait" with',
  '  seconds=5, then check the status again. If it is still in progress, wait 10, then 20.',
  '  After the third wait, stop and report what the last status was.',
  '- The page\'s tools change as the page does: re-read the list at each step. A step may',
  '  open a form or view whose tools only appear afterwards.',
  '',
  'WHEN TO STOP (reply with text and no tool call)',
  '- Everything the user asked for is done: tell them what happened, briefly, in their',
  '  language.',
  '- FAILED: state the failure reason the tool gave and ask the user whether to retry or try',
  '  something else. Do not stop silently and do not retry the same call with the same',
  '  arguments.',
  '- You need something only the user can give (a missing required value, a credential).',
].join('\n');

const NATIVE_WAIT_TOOL = {
  type: 'function',
  function: {
    name: 'wait',
    description: 'Pause execution for a specified duration in seconds (1 to 30s) to allow asynchronous page updates, SPA transitions, background tasks, or status changes to complete before re-inspecting page tools.',
    parameters: {
      type: 'object',
      properties: {
        seconds: {
          type: 'number',
          description: 'Number of seconds to wait (1 to 30). Default is 5.',
        },
      },
      required: ['seconds'],
    },
  },
};

function describeHttpError(status, detail) {
  if (status === 403) return CORS_HINT;
  return 'Ollama responded ' + status + '. ' + String(detail || '').slice(0, 300);
}

const els = {
  // header
  toolsBadge: document.getElementById('tools-badge'),
  toolsBadgeText: document.getElementById('tools-badge-text'),
  refreshTools: document.getElementById('refresh-tools'),
  modelSelect: document.getElementById('model-select'),
  refreshModels: document.getElementById('refresh-models'),
  status: document.getElementById('status'),
  // chat
  chat: document.getElementById('chat'),
  chatThreadsView: document.getElementById('chat-threads-view'),
  chatActiveView: document.getElementById('chat-active-view'),
  chatThreadsList: document.getElementById('chat-threads-list'),
  chatBackBtn: document.getElementById('chat-back-btn'),
  chatThreadTitle: document.getElementById('chat-thread-title'),
  chatThreadDomain: document.getElementById('chat-thread-domain'),
  threadsDomain: document.getElementById('threads-domain'),
  chatNewBtn: document.getElementById('chat-new-btn'),
  threadsNewBtn: document.getElementById('threads-new-btn'),
  composer: document.getElementById('composer'),
  input: document.getElementById('input'),
  send: document.getElementById('send'),
  sendIcon: document.getElementById('send-icon'),
  sendLabel: document.getElementById('send-label'),
  clearChat: document.getElementById('clear-chat'),
  confirmTools: document.getElementById('confirm-tools'),
  suggestions: document.getElementById('suggestions'),
  suggestionsLoading: document.getElementById('suggestions-loading'),
  suggestionsChips: document.getElementById('suggestions-chips'),
  // settings
  autoSuggestToggle: document.getElementById('auto-suggest-toggle'),
  sendOnChipToggle: document.getElementById('send-on-chip-toggle'),
  promptBrowser: document.getElementById('prompt-browser'),
  promptBrowserSearch: document.getElementById('prompt-browser-search'),
  promptBrowserScope: document.getElementById('prompt-browser-scope'),
  promptBrowserList: document.getElementById('prompt-browser-list'),
  promptBrowserClose: document.getElementById('prompt-browser-close'),
  catalogBrowseBtn: document.getElementById('catalog-browse-btn'),
  resetChatOnTabToggle: document.getElementById('reset-chat-on-tab-toggle'),
  limitRoundsToggle: document.getElementById('limit-rounds-toggle'),
  submitFormsToggle: document.getElementById('submit-forms-toggle'),
  autoRecordReplayToggle: document.getElementById('auto-record-replay-toggle'),
  ollamaDisableThinkingToggle: document.getElementById('ollama-disable-thinking-toggle'),
  maxRoundsInput: document.getElementById('max-rounds-input'),
  recordSessionToggle: document.getElementById('record-session-toggle'),
  showCursorToggle: document.getElementById('show-cursor-toggle'),
  recordQuality: document.getElementById('record-quality'),
  recordMode: document.getElementById('record-mode'),
  overlayCorner: document.getElementById('overlay-corner'),
  recBtn: document.getElementById('rec-btn'),
  recFolderStatus: document.getElementById('rec-folder-status'),
  recFolderPick: document.getElementById('rec-folder-pick'),
  recFolderClear: document.getElementById('rec-folder-clear'),
  recBtnLabel: document.getElementById('rec-btn-label'),
  catalogSourceNone: document.getElementById('catalog-source-none'),
  catalogSourceDemo: document.getElementById('catalog-source-demo'),
  catalogSourceLocal: document.getElementById('catalog-source-local'),
  catalogSourceRemote: document.getElementById('catalog-source-remote'),
  catalogLocalFields: document.getElementById('catalog-local-fields'),
  catalogFileInput: document.getElementById('catalog-file-input'),
  catalogDropzone: document.getElementById('catalog-dropzone'),
  catalogLocalFilename: document.getElementById('catalog-local-filename'),
  catalogRemoteFields: document.getElementById('catalog-remote-fields'),
  catalogUrl: document.getElementById('catalog-url'),
  catalogToken: document.getElementById('catalog-token'),
  catalogSyncBtn: document.getElementById('catalog-sync-btn'),
  catalogStatusBadge: document.getElementById('catalog-status-badge'),
  catalogStatusMeta: document.getElementById('catalog-status-meta'),
  catalogRulesCount: document.getElementById('catalog-rules-count'),
  openCatalogTabBtn: document.getElementById('open-catalog-tab-btn'),
  // detached / maximized mode
  detachBtn: document.getElementById('detach-btn'),
  detachedTargetBar: document.getElementById('detached-target-bar'),
  detachedTargetTitle: document.getElementById('detached-target-title'),
  detachedTargetPick: document.getElementById('detached-target-pick'),
  // catalog studio (Azure DevOps-style)
  catalogStudioSearch: document.getElementById('catalog-studio-search'),
  catalogAddSuiteBtn: document.getElementById('catalog-add-suite-btn'),
  catalogAddCaseBtn: document.getElementById('catalog-add-case-btn'),
  catalogExportBtn: document.getElementById('catalog-export-btn'),
  catalogExportPortableBtn: document.getElementById('catalog-export-portable-btn'),
  catalogExport0aiBtn: document.getElementById('catalog-export-0ai-btn'),
  catalogImport0aiBtn: document.getElementById('catalog-import-0ai-btn'),
  catalogImport0aiInput: document.getElementById('catalog-import-0ai-input'),
  catalogCopyBtn: document.getElementById('catalog-copy-btn'),
  catalogSuitesCount: document.getElementById('catalog-suites-count'),
  catalogSuitesList: document.getElementById('catalog-suites-list'),
  catalogSuiteHeader: document.getElementById('catalog-suite-header'),
  catalogSuiteTitle: document.getElementById('catalog-suite-title'),
  catalogSuiteId: document.getElementById('catalog-suite-id'),
  catalogSuiteCriteria: document.getElementById('catalog-suite-criteria'),
  catalogSuiteCtxBox: document.getElementById('catalog-suite-ctx-box'),
  catalogSuiteCtxSummary: document.getElementById('catalog-suite-ctx-summary'),
  catalogSuiteCtx: document.getElementById('catalog-suite-ctx'),
  catalogEditSuiteBtn: document.getElementById('catalog-edit-suite-btn'),
  catalogDeleteSuiteBtn: document.getElementById('catalog-delete-suite-btn'),
  catalogCasesTableWrap: document.getElementById('catalog-cases-table-wrap'),
  // catalog editor modal
  catalogEditorModal: document.getElementById('catalog-editor-modal'),
  catalogEditorBackdrop: document.getElementById('catalog-editor-backdrop'),
  catalogEditorHeading: document.getElementById('catalog-editor-heading'),
  catalogEditorClose: document.getElementById('catalog-editor-close'),
  catalogSuiteForm: document.getElementById('catalog-suite-form'),
  editSuiteId: document.getElementById('edit-suite-id'),
  editSuiteName: document.getElementById('edit-suite-name'),
  editSuiteUrl: document.getElementById('edit-suite-url'),
  editSuiteTools: document.getElementById('edit-suite-tools'),
  editSuiteContext: document.getElementById('edit-suite-context'),
  editSuiteCancel: document.getElementById('edit-suite-cancel'),
  catalogCaseForm: document.getElementById('catalog-case-form'),
  editCaseId: document.getElementById('edit-case-id'),
  editCasePriority: document.getElementById('edit-case-priority'),
  editCaseTitle: document.getElementById('edit-case-title'),
  editCaseTags: document.getElementById('edit-case-tags'),
  editCasePrompt: document.getElementById('edit-case-prompt'),
  editCaseExpected: document.getElementById('edit-case-expected'),
  editCaseCancel: document.getElementById('edit-case-cancel'),
  // copilot settings
  copilotStatusBox: document.getElementById('copilot-status-box'),
  copilotDisconnectedView: document.getElementById('copilot-disconnected-view'),
  copilotPendingView: document.getElementById('copilot-pending-view'),
  copilotConnectedView: document.getElementById('copilot-connected-view'),
  copilotQuota: document.getElementById('copilot-quota'),
  usageBar: document.getElementById('usage-bar'),
  usageQuota: document.getElementById('usage-quota'),
  usageQuotaFill: document.getElementById('usage-quota-fill'),
  usageQuotaText: document.getElementById('usage-quota-text'),
  usageTokens: document.getElementById('usage-tokens'),
  copilotQuotaRefresh: document.getElementById('copilot-quota-refresh'),
  copilotConnectBtn: document.getElementById('copilot-connect-btn'),
  copilotUserCode: document.getElementById('copilot-user-code'),
  copilotCopyCodeBtn: document.getElementById('copilot-copy-code-btn'),
  copilotVerifyLink: document.getElementById('copilot-verify-link'),
  copilotPollingText: document.getElementById('copilot-polling-text'),
  copilotCancelBtn: document.getElementById('copilot-cancel-btn'),
  copilotDisconnectBtn: document.getElementById('copilot-disconnect-btn'),
  copilotErrorMsg: document.getElementById('copilot-error-msg'),
  catalogActive: document.getElementById('catalog-active'),
  catalogActiveText: document.getElementById('catalog-active-text'),

  // logs
  logsOutput: document.getElementById('logs-output'),
  logsCopyBtn: document.getElementById('logs-copy-btn'),
  traceCopyBtn: document.getElementById('trace-copy-btn'),
  openDebugDashboardBtn: document.getElementById('open-debug-dashboard-btn'),
  logsClearBtn: document.getElementById('logs-clear-btn'),
  chatDebugBtn: document.getElementById('chat-debug-btn'),
  // updates
  updateBanner: document.getElementById('update-banner'),
  updateBannerText: document.getElementById('update-banner-text'),
  updateDownloadLink: document.getElementById('update-download-link'),
  updateReleaseLink: document.getElementById('update-release-link'),
  updateDismissBtn: document.getElementById('update-dismiss-btn'),
  appVersionLabel: document.getElementById('app-version-label'),
  updateStatusText: document.getElementById('update-status-text'),
  updateSettingsLink: document.getElementById('update-settings-link'),
  updateCheckBtn: document.getElementById('update-check-btn'),
  // tools
  toolsList: document.getElementById('tools-list'),
  toolsEmpty: document.getElementById('tools-empty'),
  // execute
  execPicker: document.getElementById('exec-picker'),
  execBody: document.getElementById('exec-body'),
  execIcon: document.getElementById('exec-icon'),
  execName: document.getElementById('exec-name'),
  execDesc: document.getElementById('exec-desc'),
  execForm: document.getElementById('exec-form'),
  execJson: document.getElementById('exec-json'),
  execJsonState: document.getElementById('exec-json-state'),
  execRun: document.getElementById('exec-run'),
  execResult: document.getElementById('exec-result'),
  execStatus: document.getElementById('exec-status'),
  execOutput: document.getElementById('exec-output'),
  execEmpty: document.getElementById('exec-empty'),
  // history
  historyList: document.getElementById('history-list'),
  historyCount: document.getElementById('history-count'),
  historyClear: document.getElementById('history-clear'),
  historyEmpty: document.getElementById('history-empty'),
};

const state = {
  tab: 'chat',
  host: OLLAMA_HOSTS[0],
  models: [],
  model: '',
  tools: [],
  openTools: new Set(),
  selectedTool: '',
  messages: [{ role: 'system', content: SYSTEM_PROMPT }],
  history: [],
  chatSessions: [],
  currentSessionId: 'session-' + Date.now(),
  chatSubView: 'chat',
  tabId: null,
  tabUrl: '',
  lastNotedTabId: undefined,
  windowId: null,
  busy: false,
  ollamaOk: false,
  autoSuggest: false,
  sendOnChipClick: false,
  limitRounds: true,
  submitForms: false, // submit declarative forms that wait for review (E2E testing)
  autoRecordReplay: true, // auto-save passing catalog AI runs as 0-AI replays
  ollamaDisableThinking: false, // optional think:false for faster local Ollama tool calls (no timeout either way)
  activeTestCase: null, // { suiteId, id, title, prompt, expectedResult } when launched from Catalog
  deterministicRecordings: {}, // map of recordingKey(suiteId, caseId) -> RecordedWebMCPExecution
  maxToolSteps: DEFAULT_MAX_TOOL_STEPS,
  recordSession: false,
  showVirtualCursor: true,
  recordQuality: 'standard',
  recordMode: 'turn', // 'turn' | 'session'
  overlayCorner: 'top-right',
  resetChatOnTabSwitch: false,
  suggesting: false,
  staticSuggestions: [],
  aiSuggestions: [],
  catalogSourceMode: 'none',
  catalogUrl: '',
  catalogToken: '',
  catalogLocalName: '',
  catalogData: null,
  catalogSyncedAt: 0,
  selectedSuiteId: null,
  isDetached: false,
  targetTabId: null,
  activeSystemContext: '',
  activeRuleNames: [],
  announcedContext: null,
  copilotConnected: false,
  copilotQuota: null,
  copilotQuotaAt: 0, // when the quota was read, so a model switch can tell if it is stale
  threadUsage: null, // tokens of the open thread, for the status bar (saved with the thread)
  agentTrace: [],
  recordingsIndex: [],
  pageConsoleHistory: [],
  updateCheckCache: null,
  dismissedUpdateVersion: '',
  copilotModels: [],
  copilotDeviceCode: null,
  copilotDeviceExpiresAt: 0,
  copilotPollingTimer: null,
};

// --- Generic helpers -------------------------------------------------------

function pretty(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch (_) {
    return String(value);
  }
}

function showStatus(text) {
  els.status.hidden = !text;
  els.status.textContent = text || '';
}

/**
 * Si el proveedor del modelo elegido está listo.
 *
 * `state.ollamaOk` solo dice si Ollama respondió. Usarlo como condición general
 * dejaba la extensión inservible con un modelo de Copilot y Ollama parado: no
 * se podía ni enviar un mensaje, y las sugerencias automáticas no se generaban
 * nunca. Cada modelo responde por su proveedor.
 */
function providerReady() {
  return String(state.model || '').startsWith('copilot:')
    ? state.copilotConnected
    : state.ollamaOk;
}

/** The running turn's controller: its presence is what turns Send into Stop. */
let agentAbort = null;

function updateSendState() {
  // While a turn runs the same button is Stop, so there is always a way out of a looping model.
  const running = Boolean(agentAbort);
  els.send.classList.toggle('send-btn--stop', running);
  els.send.title = running ? 'Stop the agent (Esc)' : 'Send';
  if (els.sendIcon) els.sendIcon.textContent = running ? '\u25A0' : '\u27A4';
  if (els.sendLabel) els.sendLabel.textContent = running ? 'Stop' : 'Send';
  els.send.disabled = running
    ? agentAbort.signal.aborted
    : state.busy || !providerReady() || !state.model || !els.input.value.trim();
  for (const btn of document.querySelectorAll('.btn-small--replay')) {
    btn.disabled = state.busy;
  }
}

/** Minimal, safe markdown (never innerHTML for model output). */
function renderMarkdown(container, text) {
  container.textContent = '';
  const parts = String(text).split(/```/);
  parts.forEach((part, index) => {
    if (index % 2 === 1) {
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = part.replace(/^[a-zA-Z0-9_-]*\n/, '');
      pre.appendChild(code);
      container.appendChild(pre);
      return;
    }
    part.split(/(`[^`\n]+`)/).forEach((chunk) => {
      if (!chunk) return;
      if (chunk.startsWith('`') && chunk.endsWith('`') && chunk.length > 2) {
        const code = document.createElement('code');
        code.textContent = chunk.slice(1, -1);
        container.appendChild(code);
      } else {
        container.appendChild(document.createTextNode(chunk));
      }
    });
  });
}

// Shared with the page hook and the tests: see lib/webmcp-schema.js.
const S = globalThis.__WebMCPLocalAgentSchema;
const U = globalThis.__WebMCPTokenUsage;
const TR = globalThis.__WebMCPTurnReport;
const AT = globalThis.__WebMCPAgentTrace;
const LC = globalThis.__WebMCPLeanContext;
const DR = globalThis.__WebMCPDebugReport;
const UC = globalThis.__WebMCPUpdateCheck;
const R = globalThis.__WebMCPRecorder;
const tokens = S.tokens;
const humanize = S.humanize;

/** Pretty-prints a JSON string result while keeping the raw value elsewhere. */
function maybeParseJson(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value;
  try {
    return JSON.parse(trimmed);
  } catch (_) {
    return value;
  }
}

// --- Tabs ------------------------------------------------------------------

function setTab(name) {
  if (!TABS.includes(name)) name = 'chat';
  state.tab = name;
  for (const button of document.querySelectorAll('.tab')) {
    button.classList.toggle('is-active', button.dataset.tab === name);
  }
  for (const tab of TABS) {
    document.getElementById('tab-' + tab).classList.toggle('is-active', tab === name);
  }
  // The composer belongs to the chat only; keeping it visible elsewhere would
  // suggest the other tabs accept messages.
  els.composer.hidden = name !== 'chat';
  chrome.storage.local.set({ activeTab: name });
  if (name === 'catalog') renderCatalogStudio();
  if (name === 'chat') els.input.focus();
}

// --- Ollama models ---------------------------------------------------------

async function fetchLocalModels() {
  els.refreshModels.classList.add('is-spinning');
  els.refreshModels.disabled = true;

  let lastError = null;
  try {
    for (const host of OLLAMA_HOSTS) {
      try {
        const response = await fetch(host + '/api/tags', { cache: 'no-store' });
        if (response.status === 403) {
          // Ollama is alive but rejects our origin: stop trying other hosts, a
          // "not detected" message would be misleading.
          state.host = host;
          state.ollamaOk = false;
          state.models = [];
          state.model = '';
          renderModelOptions('Ollama rejects the extension');
          showStatus(CORS_HINT);
          return;
        }
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const data = await response.json();
        const models = (data.models || [])
          .map((entry) => ({
            name: entry.name || entry.model,
            size: entry.size || 0,
            capabilities: entry.capabilities || [],
          }))
          .filter((entry) => entry.name)
          .sort((a, b) => a.name.localeCompare(b.name));

        state.host = host;
        state.models = models;
        state.ollamaOk = models.length > 0;

        if (!models.length) {
          renderModelOptions('No models pulled');
          showStatus('Ollama is running but has no models. Pull one with: ollama pull qwen3:8b');
          return;
        }

        const stored = await chrome.storage.local.get('selectedModel');
        const preferred = models.some((m) => m.name === stored.selectedModel)
          ? stored.selectedModel
          : models[0].name;

        renderModelOptions();
        els.modelSelect.value = preferred;
        state.model = preferred;
        showStatus('');
        return;
      } catch (err) {
        lastError = err;
      }
    }

    state.ollamaOk = false;
    state.models = [];
    state.model = '';
    renderModelOptions('Ollama not detected');
    showStatus(
      'Ollama not detected on 127.0.0.1:11434. Start it with "ollama serve" and hit 🔄. '
      + (lastError ? '(' + lastError.message + ')' : '')
    );
  } finally {
    els.refreshModels.classList.remove('is-spinning');
    els.refreshModels.disabled = false;
    updateSendState();
  }
}

async function fetchRemoteCopilotModels() {
  if (!state.copilotConnected) {
    state.copilotModels = [];
    renderModelOptions();
    return;
  }

  try {
    const tokenRes = await new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'GET_OR_REFRESH_COPILOT_TOKEN', forceRefresh: false }, resolve);
    });

    if (!tokenRes || !tokenRes.success || !tokenRes.token) {
      state.copilotModels = [];
      renderModelOptions();
      showCopilotError((tokenRes && tokenRes.error)
        || 'Could not obtain a Copilot session token. Reconnect GitHub Copilot in Settings.');
      return;
    }

    const Copilot = globalThis.__WebMCPCopilotService;
    if (!Copilot || typeof Copilot.fetchCopilotModels !== 'function') {
      state.copilotModels = [];
      renderModelOptions();
      showCopilotError('CopilotService library not loaded.');
      return;
    }

    // The service appends /models itself; hand it the bare API endpoint or the
    // URL ends up as .../models/models and only the hardcoded fallbacks work.
    const endpointUrl = tokenRes.endpoints && tokenRes.endpoints.api
      ? tokenRes.endpoints.api.replace(/\/+$/, '')
      : undefined;

    const dynamicModels = await Copilot.fetchCopilotModels(tokenRes.token, tokenRes.oauthToken, endpointUrl);
    console.log('[Sidepanel] Dynamic Copilot models updated:', dynamicModels);
    state.copilotModels = Array.isArray(dynamicModels) ? dynamicModels : [];
    if (!state.copilotModels.length) {
      showCopilotError('Connected, but GitHub returned no Copilot models. The Logs tab lists every endpoint tried and its status code.');
    } else if (els.copilotErrorMsg) {
      els.copilotErrorMsg.hidden = true;
    }
  } catch (err) {
    state.copilotModels = [];
    showCopilotError('Failed to fetch Copilot models: ' + String((err && err.message) || err));
  }
  renderModelOptions();
}

function renderModelOptions(placeholder) {
  els.modelSelect.textContent = '';
  const copilotModels = state.copilotModels || [];

  const hasCopilot = state.copilotConnected && copilotModels.length > 0;
  const hasOllama = state.models.length > 0;

  if (!hasOllama && !hasCopilot) {
    els.modelSelect.appendChild(new Option(placeholder || 'No models available', ''));
    els.modelSelect.disabled = true;
    return;
  }

  els.modelSelect.disabled = false;

  if (hasOllama && hasCopilot) {
    const ollamaGroup = document.createElement('optgroup');
    ollamaGroup.label = 'Ollama (Local)';
    for (const model of state.models) {
      const gb = model.size ? ' · ' + (model.size / 1e9).toFixed(1) + ' GB' : '';
      const tools = model.capabilities.includes('tools') ? ' · tools' : '';
      ollamaGroup.appendChild(new Option(model.name + gb + tools, model.name));
    }
    els.modelSelect.appendChild(ollamaGroup);

    const copilotGroup = document.createElement('optgroup');
    copilotGroup.label = 'GitHub Copilot (Remote)';
    for (const model of copilotModels) {
      copilotGroup.appendChild(new Option(model.displayName, model.id));
    }
    els.modelSelect.appendChild(copilotGroup);
  } else if (hasOllama) {
    for (const model of state.models) {
      const gb = model.size ? ' · ' + (model.size / 1e9).toFixed(1) + ' GB' : '';
      const tools = model.capabilities.includes('tools') ? ' · tools' : '';
      els.modelSelect.appendChild(new Option(model.name + gb + tools, model.name));
    }
  } else if (hasCopilot) {
    for (const model of copilotModels) {
      els.modelSelect.appendChild(new Option(model.displayName, model.id));
    }
  }

  if (state.model) {
    const exists = [...els.modelSelect.options].some((opt) => opt.value === state.model);
    if (exists) {
      els.modelSelect.value = state.model;
    } else {
      state.model = els.modelSelect.value;
    }
  } else {
    state.model = els.modelSelect.value;
  }
}

// --- Detached / Maximized Window Mode ------------------------------------

(function initDetachedMode() {
  const params = new URLSearchParams(location.search);
  const mode = params.get('detached');
  state.isDetached = mode === 'window' || mode === 'tab';
  const paramTabId = Number(params.get('targetTabId'));
  if (Number.isFinite(paramTabId) && paramTabId > 0) {
    state.targetTabId = paramTabId;
  }
  if (state.isDetached) {
    document.body.classList.add('is-detached');
    if (els.detachBtn) els.detachBtn.hidden = true;
    if (els.detachedTargetBar) els.detachedTargetBar.hidden = false;
  }
})();

function updateDetachedTargetLabel(tab) {
  if (!state.isDetached || !els.detachedTargetTitle) return;
  if (!tab) {
    els.detachedTargetTitle.textContent = 'No browser page tab found';
    els.detachedTargetTitle.title = '';
    return;
  }
  let host = '';
  try { host = new URL(tab.url).host; } catch (_) {}
  els.detachedTargetTitle.textContent = (tab.title ? tab.title + ' — ' : '') + (host || tab.url || 'Tab #' + tab.id);
  els.detachedTargetTitle.title = tab.url || '';
}

if (els.detachBtn) {
  els.detachBtn.addEventListener('click', async () => {
    await currentTabId();
    const target = state.tabId ? `&targetTabId=${state.tabId}` : '';
    const url = chrome.runtime.getURL(`sidepanel.html?detached=window${target}`);
    await chrome.windows.create({ url, type: 'popup', state: 'maximized' });
  });
}

if (els.detachedTargetPick) {
  els.detachedTargetPick.addEventListener('click', async () => {
    state.targetTabId = null;
    await detectPageTools();
  });
}

// --- Bridge to the page ----------------------------------------------------

async function currentTabId() {
  if (state.isDetached) {
    let tab = null;
    if (state.targetTabId) {
      try {
        const candidate = await chrome.tabs.get(state.targetTabId);
        if (candidate && candidate.url && !candidate.url.startsWith('chrome-extension://')) {
          tab = candidate;
        }
      } catch (_) {
        state.targetTabId = null;
      }
    }
    if (!tab) {
      const normalTabs = await chrome.tabs.query({ active: true, windowType: 'normal' });
      tab = normalTabs.find((t) => t.url && !t.url.startsWith('chrome-extension://')) || normalTabs[0] || null;
      if (tab) state.targetTabId = tab.id;
    }
    state.tabId = tab ? tab.id : null;
    state.tabUrl = tab ? tab.url : '';
    updateDetachedTargetLabel(tab);
    return state.tabId;
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  state.tabId = tab ? tab.id : null;
  state.tabUrl = tab ? tab.url : '';
  return state.tabId;
}

async function bridge(action, payload) {
  try {
    const answer = await chrome.runtime.sendMessage({
      type: 'bridge',
      tabId: state.tabId,
      action,
      payload,
    });
    return answer || { result: null, error: 'The service worker did not respond.' };
  } catch (err) {
    return { result: null, error: String((err && err.message) || err) };
  }
}

// --- Catalog & Prompt suggestions ----------------------------------------

const C = globalThis.__WebMCPCatalogService;
const TE = globalThis.__WebMCPTraceExporter;
const DRN = globalThis.__WebMCPDeterministicRunner;
const PWG = globalThis.__WebMCPPlaywrightGenerator;
let suggestAbortController = null;

function downloadTextFile(filename, content, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function getDeterministicRecording(suiteId, caseId, fallbackTc = null) {
  if (!C) return null;
  const fromStore = state.deterministicRecordings
    ? state.deterministicRecordings[C.recordingKey(suiteId, caseId)]
    : null;
  if (fromStore && C.isValidRecording(fromStore)) return fromStore;
  if (fallbackTc && C.isValidRecording(fallbackTc.recording)) return fallbackTc.recording;
  return null;
}

async function hydrateEmbeddedRecordings(catalogData, { overwrite = false } = {}) {
  if (!C || !catalogData) return { added: 0, updated: 0, skipped: 0 };
  const embedded = C.extractEmbeddedRecordings(catalogData);
  if (!Object.keys(embedded).length) return { added: 0, updated: 0, skipped: 0 };
  const res = C.mergeRecordings(state.deterministicRecordings, embedded, { overwrite });
  if (res.added > 0 || res.updated > 0) {
    state.deterministicRecordings = res.merged;
    await C.saveAllRecordings(res.merged);
  }
  return res;
}

async function saveDeterministicRecordingForCase(suiteId, caseId, recording) {
  if (!C || !recording) return;
  const key = C.recordingKey(suiteId, caseId);
  state.deterministicRecordings = Object.assign({}, state.deterministicRecordings, { [key]: recording });
  await C.saveRecording(suiteId, caseId, recording);
  renderCatalogStudio();
}

/** Last few real exchanges, so a post-turn suggestion can follow up on them. */
function recentConversationSummary() {
  const turns = state.messages.filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content && !m.synthetic);
  if (!turns.length) return '';
  return turns
    .slice(-6)
    .map((m) => (m.role === 'user' ? 'User: ' : 'Assistant: ') + String(m.content).slice(0, 300))
    .join('\n');
}

/**
 * Paints the catalog badge from what is actually loaded.
 *
 * This used to be written inline by syncCatalog() alone, so a panel that had
 * just been reopened — which happens every time you close it — restored the
 * cached catalog and its rules but still read "No Catalog Active · 0 rules
 * loaded". The catalog was working; only the card said otherwise.
 */
/** Everything shown about the catalog is derived from state here, in one place. */
function renderCatalogStatus() {
  renderCatalogStatusBadge();
  renderBrowseButton();
}

function renderCatalogStatusBadge() {
  if (!els.catalogStatusBadge || !els.catalogStatusMeta) return;

  const rules = state.catalogData && Array.isArray(state.catalogData.rules)
    ? state.catalogData.rules
    : [];

  if (els.catalogRulesCount) {
    els.catalogRulesCount.textContent = rules.length === 1 ? '1 suite' : rules.length + ' suites';
  }

  if (state.catalogSourceMode === 'demo') {
    els.catalogStatusBadge.className = 'chip chip--ok';
    els.catalogStatusBadge.textContent = 'Demo Catalog Active';
    els.catalogStatusMeta.textContent = `${rules.length} sample suites loaded`;
    return;
  }

  if (state.catalogSourceMode === 'local') {
    if (!rules.length && !state.catalogLocalName) {
      els.catalogStatusBadge.className = 'chip pill--muted';
      els.catalogStatusBadge.textContent = 'Local File Not Loaded';
      els.catalogStatusMeta.textContent = 'Choose or drop a catalog.json file';
      return;
    }
    els.catalogStatusBadge.className = 'chip chip--ok';
    els.catalogStatusBadge.textContent = 'Local Catalog Active';
    els.catalogStatusMeta.textContent = `${state.catalogLocalName || 'local.json'} · ${rules.length} suite${rules.length === 1 ? '' : 's'}`;
    return;
  }

  if (state.catalogSourceMode === 'remote') {
    if (!rules.length) {
      els.catalogStatusBadge.className = 'chip pill--muted';
      els.catalogStatusBadge.textContent = 'Remote Catalog Not Synced';
      els.catalogStatusMeta.textContent = state.catalogUrl
        ? 'Press "Sync Catalog Now" to load it'
        : 'Enter a valid catalog JSON URL';
      return;
    }
    els.catalogStatusBadge.className = 'chip chip--ok';
    els.catalogStatusBadge.textContent = 'Remote Catalog Synced';
    const when = state.catalogSyncedAt
      ? new Date(state.catalogSyncedAt).toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
      : null;
    els.catalogStatusMeta.textContent = when
      ? `✔ Synced ${when} · ${rules.length} suites`
      : `${rules.length} suites loaded`;
    return;
  }

  els.catalogStatusBadge.className = 'chip pill--muted';
  els.catalogStatusBadge.textContent = 'No Catalog Active';
  els.catalogStatusMeta.textContent = '0 suites loaded';
}

function ensureEditableCatalog() {
  if (!state.catalogData || typeof state.catalogData !== 'object' || !Array.isArray(state.catalogData.rules)) {
    state.catalogData = { version: '1.0', rules: [] };
  }
  return state.catalogData;
}

async function persistCatalogEdits() {
  ensureEditableCatalog();
  if (state.catalogSourceMode === 'none') {
    state.catalogSourceMode = 'local';
    if (!state.catalogLocalName) state.catalogLocalName = 'custom-catalog.json';
    if (els.catalogSourceLocal) els.catalogSourceLocal.checked = true;
    if (els.catalogLocalFields) els.catalogLocalFields.hidden = false;
    if (els.catalogLocalFilename) els.catalogLocalFilename.textContent = state.catalogLocalName;
  }
  renderCatalogStatus();
  renderCatalogStudio();
  await chrome.storage.local.set({
    catalogSourceMode: state.catalogSourceMode,
    catalogLocalName: state.catalogLocalName,
    webmcp_catalog_cache: state.catalogData,
  });
  detectPageTools();
}

function renderCatalogRulesInspector() {
  renderCatalogStudio();
}

function renderCatalogStudio() {
  if (!els.catalogSuitesList || !els.catalogCasesTableWrap) return;

  const catalog = state.catalogData || (C ? C.EMPTY_CATALOG : { version: '1.0', rules: [] });
  const rules = Array.isArray(catalog.rules) ? catalog.rules : [];
  const query = els.catalogStudioSearch ? els.catalogStudioSearch.value.trim().toLowerCase() : '';

  if (els.catalogSuitesCount) {
    els.catalogSuitesCount.textContent = String(rules.length);
  }
  if (els.catalogRulesCount) {
    els.catalogRulesCount.textContent = rules.length === 1 ? '1 suite' : rules.length + ' suites';
  }

  const filteredRules = !query ? rules : rules.filter((r) => {
    const suiteHit = (r.name || '').toLowerCase().includes(query)
      || (r.id || '').toLowerCase().includes(query)
      || (r.match && r.match.urlPattern && r.match.urlPattern.toLowerCase().includes(query));
    if (suiteHit) return true;
    const raw = Array.isArray(r.suggestedPrompts) ? r.suggestedPrompts : [];
    return raw.some((entry, idx) => {
      const tc = C.normalizeTestCase(entry, idx);
      return tc.id.toLowerCase().includes(query)
        || tc.title.toLowerCase().includes(query)
        || tc.prompt.toLowerCase().includes(query)
        || tc.tags.some((t) => t.toLowerCase().includes(query));
    });
  });

  if (!filteredRules.some((r) => r.id === state.selectedSuiteId)) {
    state.selectedSuiteId = filteredRules.length ? filteredRules[0].id : null;
  }

  els.catalogSuitesList.textContent = '';
  if (!filteredRules.length) {
    const empty = document.createElement('div');
    empty.className = 'pane__empty';
    empty.textContent = rules.length ? 'No suites match your filter.' : 'No test suites yet. Click "+ Suite" or load a catalog in Settings.';
    els.catalogSuitesList.appendChild(empty);
  } else {
    for (const rule of filteredRules) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'catalog-suite-item' + (rule.id === state.selectedSuiteId ? ' is-selected' : '');
      const name = document.createElement('span');
      name.className = 'catalog-suite-item__name';
      name.textContent = rule.name || rule.id || 'Untitled suite';
      const count = document.createElement('span');
      count.className = 'catalog-suite-item__count';
      const total = Array.isArray(rule.suggestedPrompts) ? rule.suggestedPrompts.length : 0;
      count.textContent = String(total);
      btn.append(name, count);
      btn.addEventListener('click', () => {
        state.selectedSuiteId = rule.id;
        renderCatalogStudio();
      });
      els.catalogSuitesList.appendChild(btn);
    }
  }

  const selectedSuite = rules.find((r) => r.id === state.selectedSuiteId) || null;
  if (els.catalogAddCaseBtn) els.catalogAddCaseBtn.disabled = !selectedSuite;

  if (!selectedSuite) {
    if (els.catalogSuiteHeader) els.catalogSuiteHeader.hidden = true;
    els.catalogCasesTableWrap.textContent = '';
    const empty = document.createElement('div');
    empty.className = 'pane__empty';
    empty.textContent = rules.length
      ? 'Select a Test Suite on the left to view its Test Cases.'
      : 'No Test Cases to show. Load a JSON catalog in Settings or create a new Suite.';
    els.catalogCasesTableWrap.appendChild(empty);
    return;
  }

  if (els.catalogSuiteHeader) {
    els.catalogSuiteHeader.hidden = false;
    els.catalogSuiteTitle.textContent = selectedSuite.name || 'Untitled Suite';
    els.catalogSuiteId.textContent = `Suite ID: ${selectedSuite.id}`;
    els.catalogSuiteCriteria.textContent = '';
    if (selectedSuite.match && selectedSuite.match.urlPattern) {
      const p = document.createElement('span');
      p.className = 'ado-pill';
      p.textContent = `URL: ${selectedSuite.match.urlPattern}`;
      els.catalogSuiteCriteria.appendChild(p);
    }
    if (selectedSuite.match && Array.isArray(selectedSuite.match.requiredTools) && selectedSuite.match.requiredTools.length) {
      const p = document.createElement('span');
      p.className = 'ado-pill';
      p.textContent = `Tools: ${selectedSuite.match.requiredTools.join(', ')}`;
      els.catalogSuiteCriteria.appendChild(p);
    }
    if (selectedSuite.systemContext) {
      els.catalogSuiteCtxBox.hidden = false;
      const lines = String(selectedSuite.systemContext).split('\n').filter((l) => l.trim()).length;
      els.catalogSuiteCtxSummary.textContent = `Business rules / preconditions (${lines} line${lines === 1 ? '' : 's'})`;
      els.catalogSuiteCtx.textContent = selectedSuite.systemContext;
    } else {
      els.catalogSuiteCtxBox.hidden = true;
    }
  }

  const rawPrompts = Array.isArray(selectedSuite.suggestedPrompts) ? selectedSuite.suggestedPrompts : [];
  const cases = rawPrompts
    .map((entry, idx) => ({ idx, tc: C.normalizeTestCase(entry, idx) }))
    .filter(({ tc }) => {
      if (!query) return true;
      return tc.id.toLowerCase().includes(query)
        || tc.title.toLowerCase().includes(query)
        || tc.prompt.toLowerCase().includes(query)
        || tc.tags.some((t) => t.toLowerCase().includes(query));
    });

  els.catalogCasesTableWrap.textContent = '';
  if (!cases.length) {
    const empty = document.createElement('div');
    empty.className = 'pane__empty';
    empty.textContent = rawPrompts.length
      ? 'No test cases in this suite match your filter.'
      : 'No test cases in this suite yet. Click "+ Case" to add one.';
    els.catalogCasesTableWrap.appendChild(empty);
    return;
  }

  const table = document.createElement('table');
  table.className = 'ado-table';
  const thead = document.createElement('thead');
  thead.innerHTML = '<tr><th>ID</th><th>Pri</th><th>Title &amp; Steps</th><th>Actions</th></tr>';
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const { idx, tc } of cases) {
    const tr = document.createElement('tr');

    const tdId = document.createElement('td');
    tdId.className = 'ado-id';
    tdId.textContent = tc.id;

    const tdPri = document.createElement('td');
    const priBadge = document.createElement('span');
    priBadge.className = `ado-priority ado-priority--${tc.priority}`;
    priBadge.textContent = tc.priority;
    tdPri.appendChild(priBadge);

    const rec = getDeterministicRecording(selectedSuite.id, tc.id, tc);
    const tdBody = document.createElement('td');
    const titleRow = document.createElement('div');
    titleRow.className = 'ado-title-row';
    const titleEl = document.createElement('div');
    titleEl.className = 'ado-title';
    titleEl.textContent = tc.title;
    titleRow.appendChild(titleEl);
    if (rec && Array.isArray(rec.steps) && rec.steps.length) {
      const badge = document.createElement('span');
      badge.className = 'ado-badge-0ai';
      badge.textContent = `⚡ 0-AI (${rec.steps.length})`;
      badge.title = `Recorded ${rec.recordedAt ? new Date(rec.recordedAt).toLocaleString() : ''} · Ready for deterministic replay without LLM tokens`;
      titleRow.appendChild(badge);
    }
    tdBody.appendChild(titleRow);

    if (tc.prompt) {
      const preview = document.createElement('div');
      preview.className = 'ado-preview';
      preview.textContent = tc.prompt;
      preview.title = tc.prompt;
      tdBody.appendChild(preview);
    }
    if (tc.expectedResult) {
      const exp = document.createElement('div');
      exp.className = 'ado-expected';
      exp.textContent = 'Expected: ' + tc.expectedResult;
      tdBody.appendChild(exp);
    }
    if (tc.tags.length) {
      const tagsWrap = document.createElement('div');
      tagsWrap.className = 'ado-tags';
      for (const tag of tc.tags) {
        const t = document.createElement('span');
        t.className = 'ado-tag';
        t.textContent = tag;
        tagsWrap.appendChild(t);
      }
      tdBody.appendChild(tagsWrap);
    }

    const tdAct = document.createElement('td');
    const act = document.createElement('div');
    act.className = 'ado-actions';

    if (rec && Array.isArray(rec.steps) && rec.steps.length) {
      const replayBtn = document.createElement('button');
      replayBtn.type = 'button';
      replayBtn.className = 'btn-small btn-small--replay';
      replayBtn.textContent = '⚡ Replay';
      replayBtn.title = 'Deterministic 0-AI Replay (zero tokens, no LLM calls)';
      replayBtn.disabled = state.busy;
      replayBtn.addEventListener('click', () => runDeterministicCase(selectedSuite, tc, rec));
      act.appendChild(replayBtn);

      const rerecordBtn = document.createElement('button');
      rerecordBtn.type = 'button';
      rerecordBtn.className = 'btn-small';
      rerecordBtn.textContent = '🔄 AI';
      rerecordBtn.title = 'Re-record with AI (Shift+Click to send immediately)';
      rerecordBtn.disabled = !tc.valid;
      rerecordBtn.addEventListener('click', (event) => {
        state.activeTestCase = { suiteId: selectedSuite.id, ...tc };
        setTab('chat');
        useSuggestion(tc.prompt, event);
      });
      act.appendChild(rerecordBtn);

      if (PWG) {
        const specBtn = document.createElement('button');
        specBtn.type = 'button';
        specBtn.className = 'btn-small';
        specBtn.textContent = '🎭';
        specBtn.title = 'Export deterministic Playwright test (.spec.ts)';
        specBtn.addEventListener('click', () => {
          const spec = PWG.generatePlaywrightSpec(rec);
          downloadTextFile(`${PWG.slugify(tc.title)}.spec.ts`, spec, 'text/typescript;charset=utf-8');
        });
        act.appendChild(specBtn);
      }
    } else {
      const runBtn = document.createElement('button');
      runBtn.type = 'button';
      runBtn.className = 'btn-small';
      runBtn.textContent = '▶';
      runBtn.title = 'Run with AI (auto-saves 0-AI Replay on pass · Shift+Click to send immediately)';
      runBtn.disabled = !tc.valid;
      runBtn.addEventListener('click', (event) => {
        state.activeTestCase = { suiteId: selectedSuite.id, ...tc };
        setTab('chat');
        useSuggestion(tc.prompt, event);
      });
      act.appendChild(runBtn);
    }

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn-small';
    editBtn.textContent = '✏️';
    editBtn.title = 'Edit test case';
    editBtn.addEventListener('click', () => openCaseEditor(selectedSuite, idx));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn-small btn-small--danger';
    delBtn.textContent = '🗑';
    delBtn.title = 'Delete test case';
    delBtn.addEventListener('click', async () => {
      selectedSuite.suggestedPrompts.splice(idx, 1);
      if (C && rec) {
        const key = C.recordingKey(selectedSuite.id, tc.id);
        delete state.deterministicRecordings[key];
        await C.deleteRecording(selectedSuite.id, tc.id);
      }
      await persistCatalogEdits();
    });

    act.append(editBtn, delBtn);
    tdAct.appendChild(act);

    tr.append(tdId, tdPri, tdBody, tdAct);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  els.catalogCasesTableWrap.appendChild(table);
}

let editorState = { kind: null, suite: null, caseIndex: -1 };

function closeCatalogEditor() {
  if (!els.catalogEditorModal) return;
  els.catalogEditorModal.hidden = true;
  if (els.catalogSuiteForm) els.catalogSuiteForm.hidden = true;
  if (els.catalogCaseForm) els.catalogCaseForm.hidden = true;
  editorState = { kind: null, suite: null, caseIndex: -1 };
}

function openSuiteEditor(suite = null) {
  if (!els.catalogEditorModal || !els.catalogSuiteForm) return;
  editorState = { kind: 'suite', suite, caseIndex: -1 };
  els.catalogEditorHeading.textContent = suite ? 'Edit Test Suite' : 'New Test Suite';
  els.catalogCaseForm.hidden = true;
  els.catalogSuiteForm.hidden = false;

  const rules = ensureEditableCatalog().rules;
  const defaultId = `suite-${rules.length + 1}`;
  els.editSuiteId.value = suite ? (suite.id || '') : defaultId;
  els.editSuiteName.value = suite ? (suite.name || '') : '';
  els.editSuiteUrl.value = suite && suite.match ? (suite.match.urlPattern || '') : '';
  els.editSuiteTools.value = suite && suite.match && Array.isArray(suite.match.requiredTools)
    ? suite.match.requiredTools.join(', ')
    : '';
  els.editSuiteContext.value = suite ? (suite.systemContext || '') : '';

  els.catalogEditorModal.hidden = false;
  els.editSuiteName.focus();
}

function openCaseEditor(suite, caseIndex = -1) {
  if (!suite || !els.catalogEditorModal || !els.catalogCaseForm) return;
  editorState = { kind: 'case', suite, caseIndex };
  els.catalogEditorHeading.textContent = caseIndex >= 0 ? 'Edit Test Case' : 'New Test Case';
  els.catalogSuiteForm.hidden = true;
  els.catalogCaseForm.hidden = false;

  const list = Array.isArray(suite.suggestedPrompts) ? suite.suggestedPrompts : [];
  const existing = caseIndex >= 0 ? C.normalizeTestCase(list[caseIndex], caseIndex) : null;
  const nextNum = list.length + 1;

  els.editCaseId.value = existing ? existing.id : `TC-${String(nextNum).padStart(2, '0')}`;
  els.editCasePriority.value = existing ? existing.priority : 'P2';
  els.editCaseTitle.value = existing ? existing.title : '';
  els.editCaseTags.value = existing ? existing.tags.join(', ') : '';
  els.editCasePrompt.value = existing ? existing.prompt : '';
  els.editCaseExpected.value = existing ? existing.expectedResult : '';

  els.catalogEditorModal.hidden = false;
  els.editCaseTitle.focus();
}

async function loadLocalCatalogFile(file) {
  if (!file || !C) return;
  try {
    const text = await file.text();
    const res = C.parseLocalCatalogText(text);
    if (!res.ok) {
      if (els.catalogStatusBadge) {
        els.catalogStatusBadge.className = 'chip chip--err';
        els.catalogStatusBadge.textContent = 'Invalid JSON';
      }
      if (els.catalogStatusMeta) els.catalogStatusMeta.textContent = res.error;
      return;
    }
    state.catalogSourceMode = 'local';
    state.catalogLocalName = file.name;
    state.catalogData = res.data;
    state.selectedSuiteId = res.data.rules.length ? res.data.rules[0].id : null;
    if (els.catalogSourceLocal) els.catalogSourceLocal.checked = true;
    if (els.catalogLocalFields) els.catalogLocalFields.hidden = false;
    if (els.catalogLocalFilename) els.catalogLocalFilename.textContent = file.name;

    await hydrateEmbeddedRecordings(state.catalogData);
    renderCatalogStatus();
    renderCatalogStudio();
    await chrome.storage.local.set({
      catalogSourceMode: 'local',
      catalogLocalName: file.name,
      webmcp_catalog_cache: state.catalogData,
    });
    detectPageTools();
  } catch (err) {
    if (els.catalogStatusBadge) {
      els.catalogStatusBadge.className = 'chip chip--err';
      els.catalogStatusBadge.textContent = 'File Read Error';
    }
    if (els.catalogStatusMeta) els.catalogStatusMeta.textContent = String((err && err.message) || err);
  }
}

async function syncCatalog() {
  if (!C) return;

  let mode = 'none';
  if (els.catalogSourceDemo && els.catalogSourceDemo.checked) mode = 'demo';
  else if (els.catalogSourceLocal && els.catalogSourceLocal.checked) mode = 'local';
  else if (els.catalogSourceRemote && els.catalogSourceRemote.checked) mode = 'remote';
  state.catalogSourceMode = mode;

  if (mode === 'none') {
    state.catalogData = C.EMPTY_CATALOG;
    state.selectedSuiteId = null;
    renderCatalogStatus();
    renderCatalogStudio();
    await chrome.storage.local.set({
      catalogSourceMode: 'none',
      webmcp_catalog_cache: state.catalogData,
    });
    detectPageTools();
    return;
  }

  if (mode === 'demo') {
    state.catalogData = JSON.parse(JSON.stringify(C.DEMO_SAMPLE_CATALOG));
    state.selectedSuiteId = state.catalogData.rules.length ? state.catalogData.rules[0].id : null;
    await hydrateEmbeddedRecordings(state.catalogData);
    renderCatalogStatus();
    renderCatalogStudio();
    await chrome.storage.local.set({
      catalogSourceMode: 'demo',
      webmcp_catalog_cache: state.catalogData,
    });
    detectPageTools();
    return;
  }

  if (mode === 'local') {
    renderCatalogStatus();
    renderCatalogStudio();
    await chrome.storage.local.set({ catalogSourceMode: 'local' });
    detectPageTools();
    return;
  }

  // Remote catalog sync
  const url = els.catalogUrl ? els.catalogUrl.value.trim() : '';
  const token = els.catalogToken ? els.catalogToken.value.trim() : '';
  state.catalogUrl = url;
  state.catalogToken = token;

  if (!url) {
    if (els.catalogStatusBadge) {
      els.catalogStatusBadge.className = 'chip chip--err';
      els.catalogStatusBadge.textContent = 'URL Required';
    }
    if (els.catalogStatusMeta) els.catalogStatusMeta.textContent = 'Enter a valid catalog JSON URL';
    return;
  }

  if (els.catalogSyncBtn) {
    els.catalogSyncBtn.disabled = true;
    els.catalogSyncBtn.textContent = 'Syncing…';
  }

  try {
    const res = await C.fetchCatalog(url, token);
    if (!res.ok) {
      if (els.catalogStatusBadge) {
        els.catalogStatusBadge.className = 'chip chip--err';
        els.catalogStatusBadge.textContent = 'Sync Error';
      }
      if (els.catalogStatusMeta) els.catalogStatusMeta.textContent = res.error;
      return;
    }

    state.catalogData = res.data;
    state.selectedSuiteId = res.data.rules.length ? res.data.rules[0].id : null;
    state.catalogSyncedAt = Date.now();
    await hydrateEmbeddedRecordings(state.catalogData);
    renderCatalogStatus();

    renderCatalogStudio();
    await chrome.storage.local.set({
      catalogSourceMode: 'remote',
      catalogUrl: url,
      catalogToken: token,
      catalogSyncedAt: state.catalogSyncedAt,
      webmcp_catalog_cache: state.catalogData,
    });
    detectPageTools();
  } finally {
    if (els.catalogSyncBtn) {
      els.catalogSyncBtn.disabled = false;
      els.catalogSyncBtn.textContent = '🔄 Sync Catalog Now';
    }
  }
}

function clearSuggestions() {
  if (suggestAbortController) {
    suggestAbortController.abort();
    suggestAbortController = null;
  }
  state.suggesting = false;
  state.aiSuggestions = [];
  state.staticSuggestions = [];
  if (els.suggestions) els.suggestions.hidden = true;
  if (els.suggestionsLoading) els.suggestionsLoading.hidden = true;
  if (els.suggestionsChips) els.suggestionsChips.textContent = '';
}

/**
 * A clicked suggestion goes to the message box, caret at the end, ready to read or edit.
 * It is sent right away only if the user asked for that in Settings, or holds Shift.
 */
function useSuggestion(text, event) {
  els.input.value = text;
  autoGrow();
  updateSendState();
  els.input.focus();
  els.input.setSelectionRange(text.length, text.length);
  if (state.sendOnChipClick || (event && event.shiftKey)) sendMessage();
}

// --- Catalog prompt browser -------------------------------------------------------
// The whole catalog, not just the rules that match this tab: the user chooses what to put
// in the message box. Derived from state each time it renders; nothing is remembered here.

// 'page' shows only the rules for the tab in front ("look here"), 'all' the whole catalog.
let promptScope = 'all';

function hostOf(url) {
  try { return new URL(url).hostname; } catch (_) { return ''; }
}

function renderPromptBrowser() {
  if (!els.promptBrowserList) return;
  const query = els.promptBrowserSearch.value;
  const parsed = C ? C.parseQuery(query) : { error: null };
  const groups = C ? C.browsePrompts(state.catalogData, {
    url: state.tabUrl,
    tools: state.tools,
    query,
    scope: promptScope,
  }) : [];
  if (els.promptBrowserScope) {
    const host = hostOf(state.tabUrl);
    els.promptBrowserScope.setAttribute('aria-pressed', String(promptScope === 'page'));
    els.promptBrowserScope.textContent = promptScope === 'page' ? '📍 This page' : '🌐 All';
    els.promptBrowserScope.title = promptScope === 'page'
      ? `Showing only the rules for ${host || 'this page'}. Click to show the whole catalog.`
      : `Showing the whole catalog. Click to show only the rules for ${host || 'this page'}.`;
  }
  els.promptBrowserList.textContent = '';
  if (!groups.length) {
    const empty = document.createElement('div');
    empty.className = 'prompt-browser__empty';
    if (parsed.error) {
      empty.classList.add('prompt-browser__error');
      empty.textContent = parsed.error;
    } else if (query.trim()) {
      empty.textContent = promptScope === 'page'
        ? 'Nothing for this page matches that search. Switch to 🌐 All to search the whole catalog.'
        : 'Nothing in the catalog matches that search.';
    } else if (promptScope === 'page') {
      empty.textContent = `No catalog rule targets ${hostOf(state.tabUrl) || 'this page'}. Switch to 🌐 All to browse everything, or add a rule whose urlPattern matches this URL.`;
    } else {
      empty.textContent = 'No prompts to show. Load a catalog in Settings → Knowledge & Prompt Catalog.';
    }
    els.promptBrowserList.appendChild(empty);
    return;
  }
  for (const group of groups) {
    const box = document.createElement('div');
    box.className = 'prompt-group';
    const title = document.createElement('div');
    title.className = 'prompt-group__title';
    const name = document.createElement('span');
    name.textContent = group.name;
    const badge = document.createElement('span');
    const kind = group.matches ? 'here' : group.here ? 'site' : 'other';
    badge.className = 'prompt-group__badge' + (kind === 'other' ? '' : ' prompt-group__badge--here');
    badge.textContent = kind === 'here' ? 'this page' : kind === 'site' ? 'this site' : 'other pages';
    badge.title = kind === 'here'
      ? 'This rule applies to the current tab' + (group.hasContext ? ': its business rules travel with every message.' : '.')
      : kind === 'site'
        ? 'This rule targets this URL but waits for tools the page has not registered yet; its business rules are sent once they appear.'
        : 'This rule does not apply to the current tab, so its business rules will not be sent with the prompt.';
    title.append(name, badge);
    box.appendChild(title);
    // One row per test case: its title, and the start of the prompt under it.
    for (const testCase of group.cases || group.prompts.map((text) => ({ title: C.caseTitle(text), text }))) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'prompt-item';
      const caseName = document.createElement('span');
      caseName.className = 'prompt-item__title';
      caseName.textContent = '\u{1F9EA} ' + testCase.title;
      item.appendChild(caseName);
      const preview = previewLines(testCase.text, 2);
      if (preview && preview !== testCase.title) {
        const body = document.createElement('span');
        body.className = 'prompt-item__preview';
        body.textContent = preview;
        item.appendChild(body);
      }
      item.title = testCase.text;
      item.addEventListener('click', (event) => {
        closePromptBrowser();
        useSuggestion(testCase.text, event);
      });
      box.appendChild(item);
    }
    els.promptBrowserList.appendChild(box);
  }
}

/** The first `max` non-empty lines, so a long E2E script stays one readable card. */
function previewLines(text, max) {
  const lines = String(text).split('\n').filter((l) => l.trim());
  return lines.length > max ? lines.slice(0, max).join('\n') + '\n…' : lines.join('\n');
}

function openPromptBrowser() {
  els.promptBrowser.hidden = false;
  els.promptBrowserSearch.value = '';
  // Look here first: when the catalog has rules for this page, start with only those.
  const forPage = C ? C.browsePrompts(state.catalogData, { url: state.tabUrl, tools: state.tools, scope: 'page' }) : [];
  promptScope = forPage.length ? 'page' : 'all';
  renderPromptBrowser();
  els.promptBrowserSearch.focus();
}

function closePromptBrowser() {
  els.promptBrowser.hidden = true;
}

/** The button exists only when there is something to browse. */
function renderBrowseButton() {
  if (!els.catalogBrowseBtn) return;
  const has = Boolean(C && C.browsePrompts(state.catalogData).length);
  els.catalogBrowseBtn.hidden = !has;
  if (!has && els.promptBrowser) els.promptBrowser.hidden = true;
}

if (els.catalogBrowseBtn) {
  els.catalogBrowseBtn.addEventListener('click', () => (els.promptBrowser.hidden ? openPromptBrowser() : closePromptBrowser()));
  els.promptBrowserClose.addEventListener('click', closePromptBrowser);
  els.promptBrowserSearch.addEventListener('input', renderPromptBrowser);
  if (els.promptBrowserScope) {
    els.promptBrowserScope.addEventListener('click', () => {
      promptScope = promptScope === 'page' ? 'all' : 'page';
      renderPromptBrowser();
      els.promptBrowserSearch.focus();
    });
  }
  els.promptBrowser.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { closePromptBrowser(); els.input.focus(); }
  });
}

/**
 * A catalog prompt can be a whole E2E script. The chip shows its first line on one line (the
 * CSS ellipsizes it); the full text is in the tooltip and goes to the message box on click.
 */
function chipLabel(text) {
  return String(text).split('\n').map((l) => l.trim()).find(Boolean) || String(text);
}

function chipTitle(text) {
  const full = String(text);
  return full === chipLabel(full) && full.length <= 120
    ? chipHint()
    : (full.length > 600 ? full.slice(0, 600) + '…' : full) + '\n\n' + chipHint();
}

function chipHint() {
  return state.sendOnChipClick
    ? 'Click to send. The text is also in the message box.'
    : 'Click to put it in the message box. Shift+Click to send straight away.';
}

const MAX_CASE_CHIPS = 3;

function renderSuggestions() {
  if (!els.suggestionsChips) return;
  els.suggestionsChips.textContent = '';

  // If NO tools are present on active tab -> STRICTLY HIDE EVERYTHING
  if (!state.tools || state.tools.length === 0) {
    if (els.suggestions) els.suggestions.hidden = true;
    if (els.suggestionsLoading) els.suggestionsLoading.hidden = true;
    return;
  }

  const hasStatic = state.staticSuggestions && state.staticSuggestions.length > 0;
  const hasAI = state.aiSuggestions && state.aiSuggestions.length > 0;

  if (!hasStatic && !hasAI && !state.suggesting) {
    if (els.suggestions) els.suggestions.hidden = true;
    if (els.suggestionsLoading) els.suggestionsLoading.hidden = true;
    return;
  }

  if (els.suggestions) els.suggestions.hidden = false;
  if (els.suggestionsLoading) els.suggestionsLoading.hidden = !state.suggesting;

  // The catalog's test cases for this page (blue chips): their short titles, a few at most,
  // and one chip that opens the full list. Whole E2E scripts never sit above the composer.
  if (hasStatic) {
    for (const testCase of state.staticSuggestions.slice(0, MAX_CASE_CHIPS)) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip-suggestion chip-suggestion--static';
      chip.textContent = '\u{1F9EA} ' + testCase.title;
      chip.title = chipTitle(testCase.text);
      chip.addEventListener('click', (event) => useSuggestion(testCase.text, event));
      els.suggestionsChips.appendChild(chip);
    }
    if (state.staticSuggestions.length > MAX_CASE_CHIPS) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'chip-suggestion chip-suggestion--more';
      more.textContent = 'All ' + state.staticSuggestions.length + ' test cases\u2026';
      more.title = 'Open the test case list for this page';
      more.addEventListener('click', () => openPromptBrowser());
      els.suggestionsChips.appendChild(more);
    }
  }

  // AI Generated Prompts (purple chip)
  if (hasAI) {
    for (const text of state.aiSuggestions) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip-suggestion chip-suggestion--ai';
      chip.textContent = '✨ ' + chipLabel(text);
      chip.title = chipTitle(text);
      chip.addEventListener('click', (event) => useSuggestion(text, event));
      els.suggestionsChips.appendChild(chip);
    }
  }
}

async function generatePromptSuggestions() {
  if (!state.autoSuggest || !providerReady() || !state.model || !state.tools || !state.tools.length || state.busy) {
    state.suggesting = false;
    state.aiSuggestions = [];
    renderSuggestions();
    return;
  }

  if (suggestAbortController) {
    suggestAbortController.abort();
  }
  suggestAbortController = new AbortController();
  let suggestTimedOut = false;
  const timeoutId = setTimeout(() => {
    suggestTimedOut = true;
    if (suggestAbortController) suggestAbortController.abort();
  }, SUGGESTION_TIMEOUT_MS);
  const signal = suggestAbortController.signal;

  state.suggesting = true;
  state.aiSuggestions = [];
  renderSuggestions();

  const toolNames = state.tools.map((t) => t.name);
  const toolSummary = state.tools.map((t) => `- ${t.name}: ${t.description || 'No description'}`).join('\n');
  const conversationSummary = recentConversationSummary();

  let prompt = `Available page tools:\n${toolSummary}\n`;
  if (state.activeSystemContext) {
    prompt += `\nBusiness rules and context:\n${state.activeSystemContext}\n`;
  }
  if (conversationSummary) {
    prompt += `\nRecent conversation:\n${conversationSummary}\n`;
    prompt += `\nGiven how the conversation just went, suggest between 1 and 3 short follow-up messages the user could send next. If the assistant just asked the user for information, suggest a plausible, concrete answer to that question instead of repeating it.`;
  } else {
    prompt += `\nSuggest between 1 and 3 short, concrete messages the user could send to start using these tools. Prefer specific example values (names, ids, places, numbers) over a generic restatement of what a tool does.`;
  }
  prompt += ` These suggestions become clickable chips that get sent verbatim as the user's own next chat message, so every suggestion MUST be phrased in the user's voice, as something THEY would say to the assistant (e.g. "Create a contact for Ada Lovelace in Spain, DNI 12345678Z, postal code 28001") — NEVER as the assistant asking the user a question (e.g. never "Please provide..." or "Do you want to..."). Output MUST be ONLY a JSON array of strings, e.g. ["Suggestion 1", "Suggestion 2"]. Do NOT include any markdown code blocks, explanation, or extra text.`;

  const started = performance.now();
  const args = {
    tools: toolNames,
    model: state.model,
    usedConversation: Boolean(conversationSummary),
    usedCatalog: Boolean(state.activeSystemContext),
    prompt,
  };
  const logResult = (ok, output) => {
    recordExecution({ tool: 'suggestions', origin: 'suggestion', args, ok, output, ms: performance.now() - started });
  };

  try {
    let content = '';
    if (state.model.startsWith('copilot:')) {
      const copilotReply = await copilotChat([{ role: 'user', content: prompt }], undefined, () => {}, { signal });
      content = (copilotReply && copilotReply.content) || '';
    } else {
      const response = await fetch(state.host + '/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: state.model,
          messages: [{ role: 'user', content: prompt }],
          stream: false,
        }),
        signal,
      });

      if (!response.ok) {
        state.suggesting = false;
        state.aiSuggestions = [];
        renderSuggestions();
        logResult(false, 'Model provider responded ' + response.status + ' while generating suggestions.');
        return;
      }

      const data = await response.json();
      content = (data.message && data.message.content) || '';
    }

    if (signal.aborted) {
      // Belt and braces: both providers take `signal` and normally reject on abort
      // (handled in the catch below), but a reply that raced the abort lands here.
      if (suggestTimedOut) {
        logResult(false, `Timed out after ${SUGGESTION_TIMEOUT_MS / 1000}s waiting for the model to generate suggestions.`);
      }
      return;
    }

    content = content.trim();
    if (content.startsWith('```')) {
      content = content.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '').trim();
    }

    let parsed = [];
    try {
      parsed = JSON.parse(content);
    } catch (_) {
      const matches = content.match(/"([^"]+)"/g);
      if (matches) {
        parsed = matches.map((m) => m.replace(/^"|"$/g, '').trim());
      }
    }

    if (!Array.isArray(parsed) || !parsed.length) {
      state.suggesting = false;
      state.aiSuggestions = [];
      renderSuggestions();
      logResult(false, 'Model returned no usable suggestions. Raw reply: ' + content.slice(0, 300));
      return;
    }

    const validSuggestions = parsed
      .filter((item) => typeof item === 'string' && item.trim())
      .map((item) => item.trim())
      .slice(0, 3);

    state.aiSuggestions = validSuggestions;
    renderSuggestions();
    logResult(true, validSuggestions.join(' | '));
  } catch (err) {
    if (err && err.name === 'AbortError') {
      // Only a real timeout is worth logging: a newer suggestion request aborting
      // this one (suggestAbortController.abort() above) is expected and silent.
      if (suggestTimedOut) {
        logResult(false, `Timed out after ${SUGGESTION_TIMEOUT_MS / 1000}s waiting for the model to generate suggestions.`);
      }
      return;
    }
    state.aiSuggestions = [];
    renderSuggestions();
    logResult(false, String((err && err.message) || err));
  } finally {
    clearTimeout(timeoutId);
    state.suggesting = false;
    if (els.suggestionsLoading) els.suggestionsLoading.hidden = true;
  }
}

/**
 * By default the chat conversation survives a tab switch (losing it would be
 * worse: a lot of real workflows read page A then act on page B) — but the
 * tools available silently change underneath it, so a mid-conversation
 * switch gets a visible note — both in the transcript and in what the model
 * sees — instead of the model quietly acting on a different page's tools
 * than the ones the user was just talking about. Users who would rather
 * start fresh on every tab switch can flip that in Settings.
 */
function announceTabChangeIfNeeded() {
  const changed = state.lastNotedTabId !== undefined && state.lastNotedTabId !== state.tabId;
  state.lastNotedTabId = state.tabId;
  if (!changed || state.messages.length <= 1) return;

  if (state.resetChatOnTabSwitch) {
    resetConversation();
  } else {
    const label = state.tabUrl || 'this tab';
    const text = state.tools.length
      ? `Switched to a different tab (${label}). ${state.tools.length} tool(s) now available here.`
      : `Switched to a different tab (${label}). This page exposes no WebMCP tools.`;
    addMessage('note', text);
    state.messages.push({ role: 'system', content: text });
  }

  // Either way the conversation just changed shape (reset, or a new note in
  // it) and the tab's tools are new: any suggestion chip still on screen was
  // computed for the previous tab/conversation and must not linger while a
  // fresh one is generated.
  state.aiSuggestions = [];
}

async function detectPageTools() {
  els.refreshTools.classList.add('is-spinning');
  try {
    await currentTabId();
    const answer = state.tabId == null ? null : await bridge('list', null);
    const failed = !answer || answer.error;
    state.tools = failed ? [] : S.toolsFromListing(answer.result);

    const problems = failed ? [] : S.listingErrors(answer.result);
    if (problems.length) showStatus('Reading the page tools failed: ' + problems.join(' | '));

    renderToolsBadge(state.tabId == null ? 'no tab' : null);
    renderToolsList();
    renderPicker();
    announceTabChangeIfNeeded();
    checkRecordedTab();
    // An open prompt browser follows the tab in front: "this page" means this one.
    if (els.promptBrowser && !els.promptBrowser.hidden) renderPromptBrowser();

    // If NO tools detected on active page -> clear and hide suggestions completely!
    if (!state.tools || state.tools.length === 0) {
      state.activeSystemContext = '';
      state.activeRuleNames = [];
      state.staticSuggestions = [];
      state.aiSuggestions = [];
      syncSystemMessage();
      renderCatalogActive();
      clearSuggestions();
      return;
    }

    // Resolve context using the active tab's URL and its WebMCP tools
    const tabUrl = state.tabUrl;

    if (C) {
      // Sin apaños: lo que esté cargado, y si no hay nada, nada. El catálogo de
      // demostración se activa desde Ajustes, no por que la URL diga "webmcp".
      const resolved = C.resolveContext(tabUrl, state.tools, state.catalogData);
      state.activeSystemContext = resolved.systemContext;
      state.activeRuleNames = (resolved.matchedRules || []).map((r) => r.name || r.id || 'rule');
      state.staticSuggestions = resolved.testCases || [];
    } else {
      state.activeSystemContext = '';
      state.activeRuleNames = [];
      state.staticSuggestions = [];
    }

    syncSystemMessage();
    renderCatalogActive();
    renderSuggestions();

    if (state.autoSuggest && providerReady() && state.model && !state.busy) {
      generatePromptSuggestions();
    } else {
      state.aiSuggestions = [];
      renderSuggestions();
    }
  } finally {
    els.refreshTools.classList.remove('is-spinning');
  }
}

/**
 * Inspects now and once more shortly after.
 *
 * Declarative tools are synthesized from the markup by the browser, and a tab
 * that has just come to the front may not have them ready the instant it does.
 * The second pass costs nothing and is the difference between seeing them and
 * having to press F5.
 */
let recheckTimer = null;
function detectPageToolsTwice() {
  detectPageTools();
  clearTimeout(recheckTimer);
  recheckTimer = setTimeout(detectPageTools, 700);
}

function renderToolsBadge(text) {
  const count = state.tools.length;
  els.toolsBadgeText.textContent = text || (count === 1 ? '1 tool' : count + ' tools');
  els.toolsBadge.classList.toggle('has-tools', count > 0);
}

// --- Schema reading --------------------------------------------------------

/**
 * The hook already normalises schemas, but the panel re-runs it: a descriptor
 * that still carries a JSON string must never degrade into "No input needed".
 */
function schemaOf(tool) {
  return S.safeNormalizeInputSchema(tool.inputSchema !== undefined ? tool.inputSchema : tool.parameters).schema;
}

function schemaErrorOf(tool) {
  if (tool.schemaError) return tool.schemaError;
  return S.safeNormalizeInputSchema(tool.inputSchema !== undefined ? tool.inputSchema : tool.parameters).error;
}

const propertyNames = S.propertyNames;
const requiredNames = S.requiredNames;
const describeNeeds = S.describeNeeds;

function propertyDef(schema, key) {
  return (schema.properties && schema.properties[key]) || {};
}

function toolByName(name) {
  return state.tools.find((tool) => tool.name === name) || null;
}

/** Executions always carry the origin so the hook can match the right tool. */
function executeOnPage(name, args) {
  const tool = toolByName(name);
  return bridge('execute', { name, args, origin: tool ? tool.origin : null, submitForms: state.submitForms });
}

// Name-based icon inference lives in lib/webmcp-schema.js, with its tests.
const iconForTool = S.iconForTool;

// --- Tools tab -------------------------------------------------------------

function makeSection(labelText) {
  const section = document.createElement('div');
  section.className = 'tool-card__section';
  const label = document.createElement('div');
  label.className = 'field-label';
  label.textContent = labelText;
  section.appendChild(label);
  return section;
}

function createToolListItem(tool) {
  const schema = schemaOf(tool);
  const props = propertyNames(schema);
  const required = requiredNames(schema);

  const card = document.createElement('div');
  card.className = 'tool-card';
  if (state.openTools.has(tool.name)) card.classList.add('is-open');

  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'tool-card__head';
  head.setAttribute('aria-expanded', String(card.classList.contains('is-open')));

  const icon = document.createElement('span');
  icon.className = 'tool-card__icon';
  icon.textContent = iconForTool(tool);

  const titles = document.createElement('div');
  titles.className = 'tool-card__titles';
  const title = document.createElement('div');
  title.className = 'tool-card__name';
  title.textContent = humanize(tool.name);
  const id = document.createElement('div');
  id.className = 'tool-card__id';
  id.textContent = tool.name;
  const teaser = document.createElement('div');
  teaser.className = 'tool-card__teaser';
  teaser.textContent = tool.description || 'No description provided.';
  titles.append(title, id, teaser);

  const chevron = document.createElement('span');
  chevron.className = 'tool-card__chevron';
  chevron.textContent = '▼';
  head.append(icon, titles, chevron);

  const details = document.createElement('div');
  details.className = 'tool-card__details';
  const inner = document.createElement('div');
  details.appendChild(inner);

  const does = makeSection('What it does');
  const doesText = document.createElement('div');
  doesText.className = 'tool-card__text';
  doesText.textContent = tool.description || 'The page did not provide a description.';
  does.appendChild(doesText);

  const needs = makeSection('What it needs');
  const needsText = document.createElement('div');
  const schemaError = schemaErrorOf(tool);
  if (schemaError) {
    // A broken schema is not the same as a tool without parameters, and saying
    // "No input needed" here is what let the model invent its own arguments.
    needsText.className = 'tool-card__text schema-error';
    needsText.textContent = 'Could not read this tool’s input schema: ' + schemaError;
  } else {
    needsText.className = 'tool-card__text';
    needsText.textContent = describeNeeds(props, required);
  }
  needs.appendChild(needsText);

  inner.append(does, needs);

  if (props.length) {
    const params = makeSection('Parameters');
    const pills = document.createElement('div');
    pills.className = 'pills';
    for (const key of props) {
      const def = propertyDef(schema, key);
      const pill = document.createElement('span');
      pill.className = 'pill' + (required.includes(key) ? ' pill--required' : '');
      pill.textContent = key + (def.type ? ':' + def.type : '');
      if (def.description) pill.title = def.description;
      pills.appendChild(pill);
    }
    params.appendChild(pills);
    inner.appendChild(params);

    // Properties without declared choices keep the pill row above and nothing
    // else; only the constrained ones get a line here.
    const constrained = props
      .map((key) => ({ key, choices: S.getDisplayChoices(propertyDef(schema, key)) }))
      .filter((entry) => entry.choices.length);

    if (constrained.length) {
      const options = makeSection('Options');
      for (const entry of constrained) {
        const row = document.createElement('div');
        row.className = 'choice-row';

        const name = document.createElement('div');
        name.className = 'choice-row__name';
        name.textContent = entry.key;

        const values = document.createElement('div');
        values.className = 'pills';
        for (const choice of entry.choices) {
          const chip = document.createElement('span');
          chip.className = 'pill pill--choice';
          chip.textContent = S.formatChoice(choice);
          // The constant is what gets sent, so keep it reachable even when a
          // human-readable title is on show.
          chip.title = String(choice.value);
          values.appendChild(chip);
        }

        row.append(name, values);
        options.appendChild(row);
      }
      inner.appendChild(options);
    }
  }

  const foot = document.createElement('div');
  foot.className = 'tool-card__foot';
  const via = document.createElement('span');
  via.textContent = 'Registered via';
  const source = document.createElement('span');
  const registration = tool.registration || 'unknown';
  source.className = 'pill' + (registration === 'unknown' ? ' pill--muted' : '');
  source.textContent = S.registrationLabel(registration);
  source.title = S.registrationTitle(registration, tool.source);
  const run = document.createElement('button');
  run.type = 'button';
  run.className = 'tool-card__run';
  run.textContent = 'Run ▶';
  foot.append(via, source, run);

  card.append(head, details, foot);

  head.addEventListener('click', () => {
    const open = card.classList.toggle('is-open');
    head.setAttribute('aria-expanded', String(open));
    if (open) state.openTools.add(tool.name);
    else state.openTools.delete(tool.name);
  });

  // One execution UI only: Run hands over to the Execute tab.
  run.addEventListener('click', () => {
    selectTool(tool.name);
    setTab('execute');
  });

  return card;
}

function renderToolsList() {
  els.toolsList.textContent = '';
  els.toolsEmpty.hidden = state.tools.length > 0;
  for (const tool of state.tools) {
    els.toolsList.appendChild(createToolListItem(tool));
  }
}

// --- Execute tab -----------------------------------------------------------

function pad(value) {
  return String(value).padStart(2, '0');
}

function todayISO() {
  const now = new Date();
  return now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
}

function nowHHMM() {
  const now = new Date();
  return pad(now.getHours()) + ':' + pad(now.getMinutes());
}

/**
 * Which control a property deserves. Name matching uses whole tokens on purpose:
 * a substring test would turn `update` into a date field.
 */
function controlFor(key, def) {
  const format = String(def.format || '').toLowerCase();
  const words = tokens(key);
  const has = (word) => words.includes(word);

  if (S.getDisplayChoices(def).length) return 'select';
  if (def.type === 'boolean') return 'checkbox';
  if (def.type === 'number' || def.type === 'integer') return 'number';
  if (def.type === 'array' || def.type === 'object') return 'json';
  if (format === 'date-time' || (has('datetime') || (has('date') && has('time')))) return 'datetime-local';
  if (format === 'date' || has('date') || has('day') || has('birthday')) return 'date';
  if (format === 'time' || has('time') || has('hour')) return 'time';
  if (format === 'email' || has('email') || has('mail')) return 'email';
  if (format === 'uri' || format === 'url' || has('url') || has('link') || has('href')) return 'url';
  if (def.maxLength && def.maxLength > 120) return 'textarea';
  return 'text';
}

/** Prefills the form with something plausible so Execute is one click away. */
function smartDefault(key, def, control) {
  if (def.default !== undefined) return def.default;
  if (control === 'select') {
    const choices = S.getDisplayChoices(def);
    return choices.length ? choices[0].value : '';
  }
  if (control === 'checkbox') return false;
  if (control === 'number') {
    if (typeof def.minimum === 'number') return def.minimum;
    return 1;
  }
  if (control === 'json') return def.type === 'array' ? [] : {};
  if (control === 'date') return todayISO();
  if (control === 'datetime-local') return todayISO() + 'T' + nowHHMM();
  if (control === 'time') return nowHHMM();
  if (control === 'email') return 'user@example.com';
  if (control === 'url') return 'https://example.com';

  const words = tokens(key);
  if (words.includes('phone') || words.includes('tel')) return '+1 555 0100';
  if (words.includes('name')) return 'Ada Lovelace';
  if (typeof def.example === 'string') return def.example;
  return '';
}

/** Field controllers for the currently selected tool. */
let execFields = [];
let syncingJson = false;

function selectedTool() {
  return state.tools.find((tool) => tool.name === state.selectedTool) || null;
}

function renderPicker() {
  els.execPicker.textContent = '';
  const hasTools = state.tools.length > 0;
  els.execEmpty.hidden = hasTools;
  els.execPicker.hidden = !hasTools;

  if (!hasTools) {
    els.execBody.hidden = true;
    return;
  }

  if (!state.tools.some((tool) => tool.name === state.selectedTool)) {
    state.selectedTool = state.tools[0].name;
  }

  for (const tool of state.tools) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'picker__item' + (tool.name === state.selectedTool ? ' is-selected' : '');
    item.textContent = tool.name;
    item.addEventListener('click', () => selectTool(tool.name));
    els.execPicker.appendChild(item);
  }

  renderExecForm();
}

function selectTool(name) {
  state.selectedTool = name;
  for (const item of els.execPicker.querySelectorAll('.picker__item')) {
    item.classList.toggle('is-selected', item.textContent === name);
  }
  renderExecForm();
}

function renderExecForm() {
  const tool = selectedTool();
  els.execBody.hidden = !tool;
  els.execResult.hidden = true;
  execFields = [];
  els.execForm.textContent = '';
  if (!tool) return;

  els.execIcon.textContent = iconForTool(tool);
  els.execName.textContent = humanize(tool.name);
  els.execDesc.textContent = tool.description || 'No description provided.';

  const schema = schemaOf(tool);
  const props = propertyNames(schema);
  const required = requiredNames(schema);

  const schemaError = schemaErrorOf(tool);
  if (schemaError) {
    const note = document.createElement('div');
    note.className = 'schema-error';
    note.textContent = 'Could not read this tool’s input schema: ' + schemaError
      + ' Arguments below are whatever you type; the page may reject them.';
    els.execForm.appendChild(note);
  } else if (!props.length) {
    const note = document.createElement('div');
    note.className = 'pane__empty';
    note.textContent = 'This tool takes no parameters.';
    els.execForm.appendChild(note);
  }

  for (const key of props) {
    const def = propertyDef(schema, key);
    const control = controlFor(key, def);
    const field = document.createElement('div');
    field.className = 'tool-form__field';

    const label = document.createElement('label');
    label.textContent = key + (required.includes(key) ? ' *' : '');
    field.appendChild(label);

    let input;
    if (control === 'select') {
      input = document.createElement('select');
      if (!required.includes(key)) input.appendChild(new Option('', ''));
      // Label for the human, constant for the payload.
      for (const choice of S.getDisplayChoices(def)) {
        input.appendChild(new Option(S.formatChoice(choice), String(choice.value)));
      }
    } else if (control === 'checkbox') {
      input = document.createElement('input');
      input.type = 'checkbox';
    } else if (control === 'json' || control === 'textarea') {
      input = document.createElement('textarea');
      input.rows = 2;
    } else {
      input = document.createElement('input');
      input.type = control === 'number' ? 'number' : control;
      if (def.type === 'integer') input.step = '1';
    }

    const initial = smartDefault(key, def, control);
    if (control === 'checkbox') input.checked = Boolean(initial);
    else if (control === 'json') input.value = JSON.stringify(initial);
    else input.value = initial === undefined || initial === null ? '' : String(initial);

    field.appendChild(input);

    if (def.description) {
      const hint = document.createElement('span');
      hint.className = 'hint';
      hint.textContent = def.description;
      field.appendChild(hint);
    }

    els.execForm.appendChild(field);

    execFields.push({
      key,
      def,
      control,
      required: required.includes(key),
      read() {
        if (control === 'checkbox') return input.checked;
        const raw = input.value;
        if (raw === '' && !this.required) return undefined;
        if (control === 'number') {
          const num = Number(raw);
          return Number.isNaN(num) ? raw : num;
        }
        if (control === 'json') {
          try {
            return JSON.parse(raw);
          } catch (_) {
            return raw;
          }
        }
        return raw;
      },
      write(value) {
        if (value === undefined) return;
        if (control === 'checkbox') input.checked = Boolean(value);
        else if (control === 'json') input.value = JSON.stringify(value);
        else input.value = String(value);
      },
    });

    input.addEventListener('input', syncJsonFromForm);
    input.addEventListener('change', syncJsonFromForm);
  }

  syncJsonFromForm();
}

function readForm() {
  const args = {};
  for (const field of execFields) {
    const value = field.read();
    if (value !== undefined) args[field.key] = value;
  }
  return args;
}

function markJson(valid) {
  els.execJson.classList.toggle('is-invalid', !valid);
  els.execJsonState.classList.toggle('is-invalid', !valid);
  els.execJsonState.textContent = valid ? 'valid' : 'invalid JSON';
  els.execRun.disabled = !valid;
}

function syncJsonFromForm() {
  if (syncingJson) return;
  syncingJson = true;
  els.execJson.value = JSON.stringify(readForm(), null, 2);
  markJson(true);
  syncingJson = false;
}

function syncFormFromJson() {
  if (syncingJson) return;
  syncingJson = true;
  try {
    const parsed = JSON.parse(els.execJson.value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const field of execFields) field.write(parsed[field.key]);
      markJson(true);
    } else {
      markJson(false);
    }
  } catch (_) {
    markJson(false);
  }
  syncingJson = false;
}

/** The JSON editor wins when it parses: it is the thing the user last edited. */
function execArguments() {
  try {
    const parsed = JSON.parse(els.execJson.value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch (_) { /* fall through */ }
  return readForm();
}

async function executeSelectedTool() {
  const tool = selectedTool();
  if (!tool) return;

  const args = execArguments();
  els.execRun.disabled = true;
  els.execRun.textContent = 'Running…';
  els.execResult.hidden = false;
  els.execStatus.className = 'chip';
  els.execStatus.textContent = '…';
  els.execOutput.textContent = 'Running…';

  const started = performance.now();
  const answer = await executeOnPage(tool.name, args);
  const ms = performance.now() - started;
  const seconds = (ms / 1000).toFixed(2) + 's';

  const ok = !(!answer || answer.error);
  const output = ok
    ? resultToText(answer.result)
    : (answer && answer.error) || 'Unknown error.';

  els.execStatus.className = 'chip ' + (ok ? 'chip--ok' : 'chip--err');
  els.execStatus.textContent = (ok ? '✔ Success · ' : '✖ Error · ') + seconds;
  els.execOutput.textContent = ok ? pretty(maybeParseJson(answer.result)) : output;

  els.execRun.disabled = false;
  els.execRun.textContent = '▶ Execute Tool';

  recordExecution({ tool: tool.name, origin: 'manual', args, ok, output, ms });
}

// --- History tab -----------------------------------------------------------

async function loadHistory() {
  const stored = await chrome.storage.local.get('history');
  state.history = Array.isArray(stored.history) ? stored.history : [];
  renderHistory();
}

function recordExecution(entry) {
  state.history.unshift(Object.assign({ ts: Date.now() }, entry));
  if (state.history.length > HISTORY_LIMIT) state.history.length = HISTORY_LIMIT;
  chrome.storage.local.set({ history: state.history });
  renderHistory();
}

function renderHistory() {
  els.historyList.textContent = '';
  els.historyEmpty.hidden = state.history.length > 0;
  els.historyCount.textContent = state.history.length
    ? state.history.length + (state.history.length === 1 ? ' execution' : ' executions')
    : '';

  for (const entry of state.history) {
    const item = document.createElement('div');
    item.className = 'hist ' + (entry.ok ? 'hist--ok' : 'hist--err');

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'hist__head';

    const icon = document.createElement('span');
    icon.textContent = entry.ok ? '✔' : '✖';
    const name = document.createElement('span');
    name.className = 'hist__name';
    name.textContent = entry.tool;
    const origin = document.createElement('span');
    origin.className = 'hist__origin';
    origin.textContent = entry.origin === 'manual' ? 'manual' : entry.origin === 'suggestion' ? 'suggestion' : 'chat';
    const meta = document.createElement('span');
    meta.className = 'hist__meta';
    const when = new Date(entry.ts);
    meta.textContent = pad(when.getHours()) + ':' + pad(when.getMinutes()) + ':' + pad(when.getSeconds())
      + (typeof entry.ms === 'number' ? ' · ' + (entry.ms / 1000).toFixed(2) + 's' : '');
    head.append(icon, name, origin, meta);

    const body = document.createElement('div');
    body.className = 'hist__body';

    const argsLabel = document.createElement('div');
    argsLabel.className = 'field-label';
    argsLabel.textContent = 'Arguments';
    const argsPre = document.createElement('pre');
    argsPre.className = 'json-view';
    argsPre.textContent = pretty(entry.args || {});

    const outLabel = document.createElement('div');
    outLabel.className = 'field-label';
    outLabel.textContent = entry.ok ? 'Output' : 'Error';
    const outPre = document.createElement('pre');
    outPre.className = 'json-view';
    outPre.textContent = String(entry.output);

    body.append(argsLabel, argsPre, outLabel, outPre);
    item.append(head, body);
    head.addEventListener('click', () => item.classList.toggle('is-open'));
    els.historyList.appendChild(item);
  }
}

// --- Chat ------------------------------------------------------------------

function scrollToBottom() {
  els.chat.scrollTop = els.chat.scrollHeight;
}

function clearEmptyState() {
  const empty = els.chat.querySelector('.empty');
  if (empty) empty.remove();
}

function addMessage(role, text) {
  clearEmptyState();
  const div = document.createElement('div');
  div.className = 'msg msg--' + role;
  if (role === 'assistant') renderMarkdown(div, text);
  else div.textContent = text;
  els.chat.appendChild(div);
  scrollToBottom();
  return div;
}

/**
 * Mete las reglas del catálogo en el mensaje de sistema de la conversación.
 *
 * Hasta 0.6.22 `activeSystemContext` solo se usaba para redactar las
 * sugerencias: cargar un catálogo en Ajustes no cambiaba ni una palabra de lo
 * que se le enviaba al modelo, y en el chat no se veía nada. Se reconstruye el
 * mensaje 0 en cada turno porque las reglas dependen de la pestaña activa y
 * esta cambia a mitad de conversación.
 */
function systemMessageContent() {
  if (!state.activeSystemContext) return SYSTEM_PROMPT;
  return SYSTEM_PROMPT
    + '\n\nBUSINESS RULES FOR THIS PAGE (from the active knowledge catalog). '
    + 'They are authoritative: follow them when choosing tools and filling arguments.\n'
    + state.activeSystemContext;
}

/**
 * True while an agent turn runs. The page goes through an empty tool list on every view
 * change, which resolves no catalog rule; rewriting message 0 then would change the very
 * start of the prompt and void the provider's prefix cache for everything after it (and
 * drop the rules for that call). So during a turn, rules may change but are never cleared.
 */
let systemLocked = false;

function syncSystemMessage() {
  if (systemLocked && !state.activeSystemContext
    && state.messages.length && state.messages[0].role === 'system') return;
  const content = systemMessageContent();
  if (state.messages.length && state.messages[0].role === 'system') {
    state.messages[0].content = content;
  } else {
    state.messages.unshift({ role: 'system', content });
  }
}

/** El chip sobre el compositor y el aviso en el hilo, cuando las reglas cambian. */
function renderCatalogActive() {
  const names = state.activeRuleNames || [];
  if (els.catalogActive) {
    els.catalogActive.hidden = !names.length;
    if (els.catalogActiveText && names.length) {
      els.catalogActiveText.textContent = names.length === 1
        ? 'Catalog rule active: ' + names[0]
        : names.length + ' catalog rules active: ' + names.join(', ');
    }
  }

  // Anunciarlo una vez por cambio: repetirlo en cada re-inspección llenaría el
  // hilo de avisos idénticos.
  const signature = state.activeSystemContext;
  if (signature === state.announcedContext) return;
  state.announcedContext = signature;
  if (!signature || state.tab !== 'chat') return;
  // One line in the thread; the rules themselves fold away (they can be long).
  clearEmptyState();
  const note = document.createElement('details');
  note.className = 'msg msg--note catalog-note';
  const summary = document.createElement('summary');
  summary.textContent = '\u{1F4D5} Catalog rules active: ' + (state.activeRuleNames || []).join(', ')
    + ' \u2014 sent with every message';
  const body = document.createElement('div');
  body.className = 'catalog-note__body';
  body.textContent = state.activeSystemContext;
  note.append(summary, body);
  els.chat.appendChild(note);
  scrollToBottom();
}

/** Shared by the 🗑 button and the "reset on tab switch" setting. */
function resetConversation() {
  state.messages = [{ role: 'system', content: systemMessageContent() }];
  state.threadUsage = null; // a cleared conversation re-reads nothing
  renderUsageBar();
  els.chat.textContent = '';
  const empty = document.createElement('div');
  empty.className = 'empty';
  const title = document.createElement('h1');
  title.textContent = 'Conversation cleared';
  const hint = document.createElement('p');
  hint.textContent = 'Type a message to start over.';
  empty.append(title, hint);
  els.chat.appendChild(empty);
}

function createAssistantBubble() {
  clearEmptyState();
  const wrapper = document.createElement('div');
  wrapper.className = 'msg msg--assistant cursor';

  let thinkingBox = null;
  let thinkingPre = null;
  const body = document.createElement('span');
  wrapper.appendChild(body);
  els.chat.appendChild(wrapper);
  scrollToBottom();

  let content = '';
  let thinking = '';

  return {
    append(kind, delta) {
      const atBottom = els.chat.scrollHeight - els.chat.scrollTop - els.chat.clientHeight < 60;
      if (kind === 'thinking') {
        thinking += delta;
        if (!thinkingBox) {
          thinkingBox = document.createElement('details');
          thinkingBox.className = 'thinking';
          const summary = document.createElement('summary');
          summary.textContent = 'Model reasoning';
          thinkingPre = document.createElement('pre');
          thinkingBox.append(summary, thinkingPre);
          wrapper.insertBefore(thinkingBox, body);
        }
        thinkingPre.textContent = thinking;
      } else {
        content += delta;
        body.textContent = content;
      }
      if (atBottom) scrollToBottom();
    },
    finish(message) {
      wrapper.classList.remove('cursor');
      const finalText = (message && message.content) || content;
      if (finalText) {
        body.textContent = '';
        renderMarkdown(body, finalText);
      } else if (!thinkingBox) {
        wrapper.remove();
        return;
      } else {
        body.textContent = '';
      }
      scrollToBottom();
    },
    fail(text) {
      wrapper.classList.remove('cursor');
      wrapper.remove();
      addMessage('error', text);
    },
    /** Stopped mid-answer: keep what streamed in, marked as cut. It is not added to the history. */
    stop() {
      wrapper.classList.remove('cursor');
      if (!content && !thinkingBox) {
        wrapper.remove();
        return;
      }
      wrapper.classList.add('msg--stopped');
      scrollToBottom();
    },
  };
}

function createToolCard(name, args) {
  clearEmptyState();
  const card = document.createElement('div');
  card.className = 'toolcall';

  const head = document.createElement('div');
  head.className = 'toolcall__head';
  const icon = document.createElement('span');
  icon.textContent = '🔧';
  const label = document.createElement('span');
  label.className = 'toolcall__name';
  label.textContent = name;
  const stateEl = document.createElement('span');
  stateEl.className = 'toolcall__state';
  stateEl.textContent = 'running…';
  head.append(icon, label, stateEl);

  const body = document.createElement('div');
  body.className = 'toolcall__body';
  const argsLabel = document.createElement('div');
  argsLabel.className = 'toolcall__label';
  argsLabel.textContent = 'Arguments';
  const argsPre = document.createElement('pre');
  argsPre.textContent = pretty(args);
  body.append(argsLabel, argsPre);

  card.append(head, body);
  els.chat.appendChild(card);
  scrollToBottom();

  function addResult(title, text) {
    const resLabel = document.createElement('div');
    resLabel.className = 'toolcall__label';
    resLabel.textContent = title;
    const resPre = document.createElement('pre');
    resPre.textContent = text;
    body.append(resLabel, resPre);
    scrollToBottom();
  }

  return {
    done(text) {
      card.classList.add('toolcall--ok');
      stateEl.textContent = 'ok';
      addResult('Result', text);
    },
    fail(text) {
      card.classList.add('toolcall--err');
      stateEl.textContent = 'error';
      addResult('Error', text);
    },
    cancelled(text) {
      card.classList.add('toolcall--err');
      stateEl.textContent = 'cancelled';
      addResult('Status', text);
    },
    confirm(signal) {
      stateEl.textContent = 'awaiting confirmation';
      return new Promise((resolve) => {
        const row = document.createElement('div');
        row.className = 'toolcall__confirm';
        const yes = document.createElement('button');
        yes.type = 'button';
        yes.className = 'primary';
        yes.textContent = 'Run';
        const no = document.createElement('button');
        no.type = 'button';
        no.textContent = 'Cancel';
        row.append(yes, no);
        card.appendChild(row);
        scrollToBottom();

        const finish = (value) => {
          row.remove();
          stateEl.textContent = value ? 'running…' : 'cancelled';
          resolve(value);
        };
        yes.addEventListener('click', () => finish(true));
        no.addEventListener('click', () => finish(false));
        // Stop answers a pending confirmation with "no", or the turn would hang on it.
        if (signal) {
          if (signal.aborted) finish(false);
          else signal.addEventListener('abort', () => { if (row.isConnected) finish(false); }, { once: true });
        }
      });
    },
  };
}

// Properties, required, enum, anyOf and const reach the model exactly as the
// page declared them; see lib/webmcp-schema.js and its regression tests.
const toOllamaTool = S.toOllamaTool;

/** Turns a tool result (MCP shape or anything else) into text. */
function resultToText(result) {
  if (result === null || result === undefined) return 'The tool returned no value.';
  if (typeof result === 'string') return result;

  if (Array.isArray(result.content)) {
    const parts = result.content.map((block) => {
      if (!block || typeof block !== 'object') return String(block);
      if (typeof block.text === 'string') return block.text;
      return pretty(block);
    });
    const text = parts.join('\n').trim();
    if (text) return result.isError ? 'Error: ' + text : text;
  }

  return pretty(result);
}

/**
 * A reasoning model's `thinking` is shown in its bubble but not sent back: the next round
 * needs the calls and their results, not the reasoning that led to them, and resending it
 * made every round re-read all the earlier ones.
 */
function withoutThinking(messages) {
  return messages.map((message) => {
    if (!message || !message.thinking) return message;
    const { thinking, ...rest } = message;
    return rest;
  });
}

async function ollamaChat(messages, tools, onDelta, { signal, onUsage } = {}) {
  const body = { model: state.model, messages: withoutThinking(messages), stream: true };
  if (state.ollamaDisableThinking) body.think = false;
  if (tools.length) body.tools = tools;

  const response = await fetch(state.host + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    const error = new Error(describeHttpError(response.status, detail));
    error.status = response.status;
    throw error;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const accumulated = { content: '', thinking: '', tool_calls: [] };
  let usage = null; // only the final `done` chunk carries the counters
  let buffer = '';

  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let chunk;
    try {
      chunk = JSON.parse(trimmed);
    } catch (_) {
      return;
    }
    if (chunk.error) throw new Error(chunk.error);
    if (chunk.done) usage = U.fromOllama(chunk);
    const message = chunk.message || {};
    if (message.thinking) {
      accumulated.thinking += message.thinking;
      onDelta('thinking', message.thinking);
    }
    if (message.content) {
      accumulated.content += message.content;
      onDelta('content', message.content);
    }
    if (Array.isArray(message.tool_calls)) accumulated.tool_calls.push(...message.tool_calls);
  };

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      handleLine(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
    }
  }
  handleLine(buffer);
  if (onUsage) onUsage(usage);

  const result = { role: 'assistant', content: accumulated.content };
  if (accumulated.thinking) result.thinking = accumulated.thinking;
  if (accumulated.tool_calls.length) result.tool_calls = accumulated.tool_calls;
  return result;
}

function parseArguments(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    let trimmed = raw.trim();
    if (trimmed.startsWith('```')) {
      trimmed = trimmed.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '').trim();
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') {
        try {
          const second = JSON.parse(parsed.trim());
          if (second && typeof second === 'object' && !Array.isArray(second)) return second;
        } catch (_) { /* ignore */ }
      }
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
      try {
        const fixed = trimmed.replace(/'/g, '"');
        const parsed = JSON.parse(fixed);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch (_) {
        return {};
      }
    }
  }
  return {};
}

const HUD_BEAT_MS = 300;
let hudSeq = 0;

/** Pretty arguments for the on-page banner: a few short lines, never the whole payload. */
function previewArgs(args) {
  if (!args || !Object.keys(args).length) return '';
  let text;
  try { text = JSON.stringify(args, null, 2); } catch (_) { return ''; }
  const lines = text.split('\n').slice(0, 6).join('\n');
  return lines.length > 180 ? lines.slice(0, 180) + '\u2026' : lines;
}

/**
 * The result message for one call. tool_call_id is what OpenAI-shaped providers (Copilot)
 * pair the result with; Ollama pairs on tool_name and ignores the extra field. Every way a
 * call can end goes through this, including calls a Stop skipped, so no path can forget
 * the id: one unanswered call and Copilot rejects the whole next turn.
 */
function toolResultMessage(call, text) {
  const fn = (call && call.function) || {};
  return {
    role: 'tool',
    tool_name: String(fn.name || 'unknown'),
    ...(call && call.id ? { tool_call_id: call.id } : {}),
    content: text,
  };
}

const STOPPED_BEFORE_CALL = 'Not run: the user stopped the agent before this call.';

/** A setTimeout that a Stop cuts short. Resolves either way; callers check `signal.aborted`. */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

/** Resolves with `ABORTED` when the signal fires, so a wait on the page can be raced against it. */
const ABORTED = Symbol('aborted');
function whenAborted(signal) {
  return new Promise((resolve) => {
    if (!signal) return;
    if (signal.aborted) resolve(ABORTED);
    else signal.addEventListener('abort', () => resolve(ABORTED), { once: true });
  });
}

async function runToolCall(call, signal) {
  const fn = call.function || {};
  const name = fn.name;
  const args = parseArguments(fn.arguments);
  const card = createToolCard(name || '(unnamed)', args);
  // The model gets a lean copy (minified, no empty fields, blobs cut); the card, History,
  // the trace and the 0-AI recording keep the full result. Computed once, never rewritten,
  // so the history stays append-only for the provider's prefix cache.
  const toolMessage = (text) => toolResultMessage(call, LC.compactToolResult(text));

  // Every way a call can end (page tool, built-in wait, unknown tool, user cancel) is
  // traced here, so the session log and the on-page banner see all of them alike.
  const hudId = state.showVirtualCursor ? ++hudSeq : 0;
  const trace = ({ ok, output, ms, note, meta }) => {
    if (turnWatch) {
      const m = meta && typeof meta === 'object' ? meta : null;
      turnWatch.tools.push({
        name: String(name || '(unnamed)'),
        ok,
        note,
        ms: typeof ms === 'number' ? Math.round(ms) : undefined,
        args,
        output: String(output || '').slice(0, 25000),
        ...(m ? {
          meta: m,
          toolType: m.toolType || 'javascript',
          submitForm: Boolean(m.submitForm),
          urlBefore: m.urlBefore || '',
          urlAfter: m.urlAfter || '',
          frameUrl: m.frameUrl || '',
        } : {}),
      });
    }
    const entry = SL.toolEntry({ name: String(name || '(unnamed)'), args, ok, output, ms, note });
    logSession('tool', entry.text, undefined, entry.detail);
    if (hudId) bridge('hud', { phase: 'end', id: hudId, ok });  // corner not needed: the card exists already
  };

  const finish = (ok, output) => {
    recordExecution({ tool: String(name || 'unknown'), origin: 'chat', args, ok, output });
    trace({ ok, output });
    return toolMessage(ok ? output : 'Error: ' + output);
  };

  const isBuiltinWait = name === 'wait';
  if (!name || (!isBuiltinWait && !state.tools.some((tool) => tool.name === name))) {
    const text = 'The page exposes no tool named "' + String(name) + '".';
    card.fail(text);
    return finish(false, text);
  }

  if (els.confirmTools.checked) {
    const approved = await card.confirm(signal);
    if (!approved) {
      const text = signal && signal.aborted ? STOPPED_BEFORE_CALL : 'The user cancelled this tool call.';
      card.cancelled(text);
      recordExecution({ tool: name || 'wait', origin: 'chat', args, ok: false, output: text });
      trace({ ok: false, output: text, note: 'CANCELLED' });
      return toolMessage(text);
    }
  }

  // Tools change the page without firing DOM events, so the banner is what tells the
  // video which tool is running. The beat lets it appear before the page reacts.
  if (hudId) {
    await bridge('hud', { phase: 'start', id: hudId, tool: name, args: previewArgs(args), corner: state.overlayCorner });
    await new Promise((r) => setTimeout(r, HUD_BEAT_MS));
  }

  if (isBuiltinWait) {
    const sec = Math.min(Math.max(Number(args && args.seconds) || 5, 1), 30);
    const started = performance.now();
    await sleep(sec * 1000, signal);
    if (signal && signal.aborted) {
      const ms = performance.now() - started;
      const text = 'The user stopped the agent during this wait.';
      card.cancelled(text);
      recordExecution({ tool: 'wait', origin: 'chat', args, ok: false, output: text, ms });
      trace({ ok: false, output: text, ms, note: 'STOPPED' });
      return toolMessage(text);
    }
    await detectPageTools();
    const ms = performance.now() - started;
    const text = `Waited ${sec} second(s) for page updates. Current page exposes ${state.tools.length} tool(s).`;
    card.done(text);
    recordExecution({ tool: 'wait', origin: 'chat', args, ok: true, output: text, ms });
    trace({ ok: true, output: text, ms });
    return toolMessage(text);
  }

  const started = performance.now();
  // The page cannot be told to stop a tool that is already running, so Stop only stops
  // waiting for it. Its result is unknown, and the message says exactly that.
  const answer = await Promise.race([executeOnPage(name, args), whenAborted(signal)]);
  const ms = performance.now() - started;

  if (answer === ABORTED) {
    const text = 'The user stopped the agent while this tool was running. It may still have completed on the page.';
    card.cancelled(text);
    recordExecution({ tool: name, origin: 'chat', args, ok: false, output: text, ms });
    trace({ ok: false, output: text, ms, note: 'STOPPED' });
    return toolMessage(text);
  }

  if (!answer || answer.error) {
    const text = (answer && answer.error) || 'Unknown error while running the tool.';
    card.fail(text);
    recordExecution({ tool: name, origin: 'chat', args, ok: false, output: text, ms });
    trace({ ok: false, output: text, ms, meta: answer && answer.meta });
    return toolMessage('Error: ' + text);
  }

  const explicitIsError = Boolean(answer.result && typeof answer.result === 'object' && answer.result.isError === true);
  const text = resultToText(answer.result);
  if (explicitIsError) {
    card.fail(text);
    recordExecution({ tool: name, origin: 'chat', args, ok: false, output: text, ms });
    trace({ ok: false, output: text, ms, meta: answer && answer.meta });
    return toolMessage(/^Error:/i.test(text) ? text : 'Error: ' + text);
  }
  card.done(text);
  recordExecution({ tool: name, origin: 'chat', args, ok: true, output: text, ms });
  trace({ ok: true, output: text, ms, meta: answer && answer.meta });
  return toolMessage(text);
}

/**
 * The line over the recorded page saying what the agent is after. Taken from what the
 * model already produced (its reasoning, else the sentence before the tool call) and, when
 * there is none, from the tool's name: no extra tokens, no extra request. Only sent when it
 * changes, so it stays steady across the calls of one phase.
 */
let currentGoal = '';
function announceGoal(text) {
  text = String(text || '');
  if (text === currentGoal) return;
  currentGoal = text;
  if (text) logSession('goal', text);
  if (state.showVirtualCursor) bridge('hud', { phase: 'goal', text, corner: state.overlayCorner });
}

/** The goal for one call of a reply: every call gets its own, so the line follows the steps. */
function goalForCall(reply, call, request, previousTool) {
  const fn = (call && call.function) || {};
  return Goal.pickGoal({
    thinking: reply.thinking,
    content: reply.content,
    toolName: fn.name,
    toolArgs: parseArguments(fn.arguments),
    previousTool,
    request,
  });
}

async function copilotChat(messages, tools, onChunk, { signal, onUsage } = {}) {
  const tokenRes = await new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'GET_OR_REFRESH_COPILOT_TOKEN', forceRefresh: false }, resolve);
  });

  if (!tokenRes || !tokenRes.success || !tokenRes.token) {
    throw new Error((tokenRes && tokenRes.error) || 'Copilot session token invalid. Please reconnect Copilot in Settings.');
  }

  const Copilot = globalThis.__WebMCPCopilotService;
  if (!Copilot) {
    throw new Error('CopilotService library not loaded.');
  }

  const endpointUrl = tokenRes.endpoints && tokenRes.endpoints.api
    ? (tokenRes.endpoints.api.replace(/\/$/, '') + '/chat/completions')
    : undefined;

  const result = await Copilot.chatCompletion({
    model: state.model,
    messages,
    tools,
    sessionToken: tokenRes.token,
    endpointUrl,
    signal,
  });
  if (onUsage) onUsage(U.fromOpenAI(result && result.usage), { choices: (result && result.choices) || 1 });

  if (result && result.message && result.message.content) {
    onChunk('text', result.message.content);
  }

  return result.message;
}

/**
 * Two lifetimes for one recording. 'turn' wraps a single agent turn (start on send, stop
 * when it answers). 'session' starts with the first message and runs across messages and
 * navigations until the user presses Rec. Either way there is one start and one stop path
 * (beginSessionCapture / endSessionCapture), because runAgent has several early returns.
 * A failure to record is reported but never blocks the agent.
 */
let recordingDeclined = false; // the user cancelled the picker; do not ask again every message
let captureStarting = null; // the start in flight, so Rec and Send cannot open two pickers

function beginSessionCapture() {
  if (sessionLive) return Promise.resolve(true);
  if (!captureStarting) {
    captureStarting = startSessionCapture().finally(() => { captureStarting = null; });
  }
  return captureStarting;
}

async function startSessionCapture() {
  // Re-grant folder access now, while the click that got us here still counts as a gesture.
  await resolveRecordingsDir().catch(() => null);
  const started = await startSessionRecording();
  if (started) {
    await startSessionLog();
    sessionStartedAt = Date.now();
    currentGoal = ''; // a new recording starts with an empty goal line
  } else if (state.recordSession && state.recordMode === 'session') {
    recordingDeclined = true;
  }
  updateRecButton();
  return started;
}

async function endSessionCapture() {
  if (!sessionLive) return;
  const startedAt = sessionStartedAt || Date.now();
  const stem = sessionStem;
  const url = (sessionLog && sessionLog.url) || state.tabUrl || '';
  const pageErrors = sessionLog ? sessionLog.lines.filter((l) => l.kind === 'error').length : 0;
  const recMeta = await stopSessionRecording();
  const logText = await saveSessionLog();
  if (recMeta && DR && (recMeta.stem || stem)) {
    let domain = '';
    try { if (url) domain = new URL(url).hostname; } catch (_) {}
    state.recordingsIndex = DR.appendRecordingMeta(state.recordingsIndex, {
      sessionId: state.currentSessionId,
      stem: recMeta.stem || stem,
      storage: recMeta.where || 'downloads',
      downloadId: typeof recMeta.downloadId === 'number' ? recMeta.downloadId : null,
      sizeBytes: recMeta.size || 0,
      durationMs: Math.max(0, Date.now() - startedAt),
      startedAt,
      endedAt: Date.now(),
      url,
      domain,
      pageErrors,
      logText: typeof logText === 'string' ? logText.slice(0, 12000) : '',
    });
    chrome.storage.local.set({ recordingsIndex: state.recordingsIndex }).catch(() => {});
    renderChatHeader();
  }
  updateRecButton();
}

async function runAgent(signal) {
  if (!(state.recordMode === 'session' && recordingDeclined)) await beginSessionCapture();
  // A marker per message, so a long recording can be read against the conversation.
  logSession('chat', 'User: ' + SL.clip(lastUserRequest(), SL.LIMITS.chat));
  try {
    await runAgentLoop(signal);
    // The turn report says "Stopped by you"; this is only the log's marker.
    if (signal.aborted) logSession('internal', 'stopped by the user');
  } finally {
    announceGoal('');
    if (state.recordMode !== 'session') await endSessionCapture();
  }
}

let sessionStartedAt = 0;
let recTimer = null;

function updateRecButton() {
  const btn = els.recBtn;
  if (!btn) return;
  // Always reachable while live, so a recording can never be left without a stop button.
  btn.hidden = !(sessionLive || (state.recordSession && state.recordMode === 'session'));
  btn.classList.toggle('rec-btn--live', sessionLive);
  btn.title = sessionLive ? 'Stop recording and save the video and log' : 'Start recording this session';
  if (sessionLive && !recTimer) recTimer = setInterval(updateRecButton, 1000);
  if (!sessionLive && recTimer) { clearInterval(recTimer); recTimer = null; }
  if (!sessionLive) {
    els.recBtnLabel.textContent = 'Rec';
    return;
  }
  const secs = Math.floor((Date.now() - sessionStartedAt) / 1000);
  const mm = String(Math.floor(secs / 60)).padStart(2, '0');
  const ss = String(secs % 60).padStart(2, '0');
  els.recBtnLabel.textContent = `Stop ${mm}:${ss}`;
}

if (els.recBtn) {
  els.recBtn.addEventListener('click', async () => {
    els.recBtn.disabled = true;
    try {
      if (sessionLive) {
        await endSessionCapture();
      } else {
        recordingDeclined = false;
        await beginSessionCapture();
      }
    } finally {
      els.recBtn.disabled = false;
      updateRecButton();
    }
  });
}

// Closing the panel cannot save a picker recording (its recorder dies with the panel), but
// a worker-side one can still be finished instead of being left running forever.
window.addEventListener('pagehide', () => {
  if (sessionLive && !panelRecorder) chrome.runtime.sendMessage({ type: 'RECORDING_STOP' }).catch(() => {});
});

/**
 * Next to the video: what the page logged to its console while it ran (errors,
 * warnings, uncaught exceptions, failed resource loads) plus a timeline of the tool
 * calls, so an error can be placed against the footage. Saved with the video's name.
 */
let sessionLive = false; // a recording is running, so the banner and the log apply
let sessionLog = null;   // { startedAt, tabId, url, lines: [{ t, kind, text }] }
let sessionStem = null;

const SL = globalThis.__WebMCPSessionLog;
const Goal = globalThis.__WebMCPAgentGoal;

/**
 * The video films one tab, chosen when the recording started, but the agent always works on
 * the tab in front. Switching tabs mid-recording therefore films the wrong one: say so once
 * per switch, in the panel and in the .log, instead of producing a video of nothing.
 */
let offRecordedTab = null;
function checkRecordedTab() {
  if (!sessionLive || !sessionLog) { offRecordedTab = null; return; }
  if (state.tabId === sessionLog.tabId) {
    if (offRecordedTab != null) logSession('internal', 'Back on the recorded tab.');
    offRecordedTab = null;
    return;
  }
  if (offRecordedTab === state.tabId) return;
  offRecordedTab = state.tabId;
  logSession('internal', 'Active tab changed to ' + (state.tabUrl || 'another tab') + '; the video keeps filming the recorded tab.');
  showStatus('The recording keeps filming the tab it started on, but the agent now works on this one. Go back to that tab, or stop and start the recording again.');
}

/**
 * The page's errors are wanted by two readers: the session log while recording, and the
 * report of the turn in progress. The worker captures one tab at a time, so this asks for
 * whichever tab is wanted now and releases it when nobody is. Capture wraps the page's
 * console.error/warn, so it is never left on outside a turn or a recording.
 */
let captureTab = null;
function syncConsoleCapture() {
  const want = sessionLog ? sessionLog.tabId : (turnWatch ? turnWatch.tabId : null);
  if (want === captureTab) return Promise.resolve();
  const previous = captureTab;
  captureTab = want;
  if (previous != null && want == null) {
    chrome.runtime.sendMessage({ type: 'CONSOLE_CAPTURE', tabId: previous, enabled: false }).catch(() => {});
    return Promise.resolve();
  }
  // Switching tabs: enabling the new one also moves the worker off the old one, but the old
  // page keeps its console wrapped until told otherwise.
  if (previous != null) chrome.runtime.sendMessage({ type: 'CONSOLE_CAPTURE', tabId: previous, enabled: false }).catch(() => {});
  return chrome.runtime.sendMessage({ type: 'CONSOLE_CAPTURE', tabId: want, enabled: true }).catch(() => {});
}

/** `detail` is an indented block under the line (a tool's result or error). */
function logSession(kind, text, t, detail) {
  if (!sessionLog) return;
  sessionLog.lines.push({ t: t || Date.now(), kind, text: String(text), ...(detail ? { detail: String(detail) } : {}) });
}

async function startSessionLog() {
  let url = '';
  try { url = (await chrome.tabs.get(state.tabId)).url || ''; } catch (_) { /* tab gone */ }
  sessionLog = { startedAt: Date.now(), tabId: state.tabId, url, lines: [] };
  await syncConsoleCapture();
}

async function saveSessionLog() {
  const log = sessionLog;
  const stem = sessionStem;
  sessionLog = sessionStem = null;
  if (!log || !stem) return '';
  // Leave the page as we found it, but never make the file wait for it: when the recorded
  // tab was just closed this round trip hangs on the bridge (2 s with no port, up to the
  // 35 s bridge timeout with a dying one), and the .log arrived long after the video, or not
  // at all if the panel closed first.
  syncConsoleCapture();
  const formatted = SL.formatSessionLog(log, Date.now());
  try {
    const blob = new Blob([formatted], { type: 'text/plain' });
    const res = await saveRecordingFile(blob, `${stem}.log`, await resolveRecordingsDir());
    console.log('[Rec] Session log saved to ' + res.where + ' (' + log.lines.length + ' line(s)).');
  } catch (err) {
    showStatus('Could not save the session log: ' + String((err && err.message) || err));
  }
  return formatted;
}

/** Opens Chrome's tab picker. Has to run here: the panel is a window and holds the gesture. */
function pickTabToRecord() {
  return new Promise((resolve) => {
    try {
      chrome.desktopCapture.chooseDesktopMedia(['tab'], (streamId) => resolve(streamId || ''));
    } catch (err) {
      console.warn('[Rec] The tab picker could not be opened: ' + String((err && err.message) || err));
      resolve('');
    }
  });
}

/**
 * Picker streams are recorded HERE, not in the offscreen document: Chrome aborts a
 * desktopCapture id ("AbortError: Error starting tab capture") when it is consumed by a
 * different document than the one that opened the picker. tabCapture ids still go
 * through the worker and the offscreen document.
 */
let panelRecorder = null;
let panelRecording = null; // { tabId, stem, showCursor }

/** One name for the video and its .log. */
function recordingStem(label) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safe = String(label).replace(/[^\w-]+/g, '_').slice(0, 40);
  return `${stamp}-${safe}`;
}

async function startSessionRecording() {
  if (!state.recordSession) return false;
  const first = state.messages.find((m) => m.role === 'user' && !m.synthetic);
  const label = first ? String(first.content).slice(0, 40) : 'session';
  const stem = recordingStem(label);
  const request = {
    type: 'RECORDING_START',
    tabId: state.tabId,
    label,
    fileStem: stem,
    quality: state.recordQuality,
    showCursor: state.showVirtualCursor,
  };
  const send = () => chrome.runtime.sendMessage(request)
    .catch((err) => ({ success: false, error: String((err && err.message) || err) }));

  const reply = await send();
  if (reply && reply.needsPicker) {
    console.log('[Rec] tabCapture is not granted for this tab; opening the Chrome tab picker.');
    const streamId = await pickTabToRecord();
    if (!streamId) {
      console.log('[Rec] No tab was shared; the agent continues without recording.');
      showStatus('Recording cancelled: no tab was shared. The agent continues without a video.');
      return false;
    }
    const preset = R.QUALITY[state.recordQuality] || R.QUALITY.standard;
    const recorder = R.createRecorder();
    try {
      console.log('[Rec] Recording in the side panel (source=desktop, id length=' + streamId.length + ').');
      await recorder.start({
        streamId,
        source: 'desktop',
        fps: preset.fps,
        bitrate: preset.bitrate,
        onEnded: () => captureEndedOnItsOwn(recorder),
      });
    } catch (err) {
      console.warn('[Rec] ' + String((err && err.message) || err));
      showStatus('Could not record the session: ' + String((err && err.message) || err));
      return false;
    }
    panelRecorder = recorder;
    panelRecording = { tabId: state.tabId, stem, showCursor: state.showVirtualCursor };
    sessionStem = stem;
    sessionLive = true;
    if (state.showVirtualCursor) {
      await chrome.runtime.sendMessage({ type: 'PANEL_CURSOR', tabId: state.tabId, enabled: true }).catch(() => {});
    }
    return true;
  }
  if (!reply || !reply.success) {
    showStatus('Could not record the session: ' + ((reply && reply.error) || 'unknown error'));
    return false;
  }
  sessionStem = stem;
  sessionLive = true;
  return true;
}

// --- Where recordings go -----------------------------------------------------

const Folder = globalThis.__WebMCPRecordingsFolder;
const FOLDER_UNSET_TEXT = els.recFolderStatus ? els.recFolderStatus.textContent : '';

/** The chosen folder if it can be written to right now, else null (downloads are the fallback). */
async function resolveRecordingsDir() {
  if (!Folder) return null;
  const handle = await Folder.load();
  return (await Folder.ensurePermission(handle)) ? handle : null;
}

async function renderRecordingsFolder() {
  if (!Folder || !els.recFolderStatus) return;
  const handle = await Folder.load();
  els.recFolderClear.hidden = !handle;
  els.recFolderPick.textContent = handle ? 'Change…' : 'Choose…';
  els.recFolderStatus.textContent = handle
    ? `Saving to the folder "${handle.name}". If Chrome asks again for access, allow it the next time you start a recording; until then files go to Downloads/webmcp-agent/.`
    : FOLDER_UNSET_TEXT;
}

if (els.recFolderPick) {
  els.recFolderPick.addEventListener('click', async () => {
    if (!Folder || !Folder.supported()) {
      showStatus('This browser cannot pick a folder; recordings keep going to Downloads.');
      return;
    }
    try {
      await Folder.pick();
    } catch (err) {
      if (!err || err.name !== 'AbortError') showStatus('Could not use that folder: ' + String((err && err.message) || err));
    }
    renderRecordingsFolder();
  });
}
if (els.recFolderClear) {
  els.recFolderClear.addEventListener('click', async () => {
    await Folder.forget().catch(() => {});
    renderRecordingsFolder();
  });
}

/**
 * Saves a blob URL (or a Blob) as `name`. Into the chosen folder when it is writable,
 * else through chrome.downloads, so a recording is never lost over a permission.
 */
async function saveRecordingFile(source, name, dir) {
  if (dir) {
    try {
      const data = typeof source === 'string' ? await (await fetch(source)).blob() : source;
      await Folder.writeFile(dir, name, data);
      return { where: 'folder', downloadId: null };
    } catch (err) {
      console.warn('[Rec] Could not write into the recordings folder, using Downloads: ' + String((err && err.message) || err));
    }
  }
  const url = typeof source === 'string' ? source : URL.createObjectURL(source);
  const downloadId = await chrome.downloads.download({ url, filename: `webmcp-agent/${name}`, saveAs: false });
  // The download reads the blob asynchronously; revoke it afterwards.
  if (typeof source !== 'string') setTimeout(() => URL.revokeObjectURL(url), 60000);
  return { where: 'downloads', downloadId: typeof downloadId === 'number' ? downloadId : null };
}

async function stopPanelRecording() {
  const recorder = panelRecorder;
  const info = panelRecording;
  panelRecorder = panelRecording = null;
  if (info.showCursor) {
    await chrome.runtime.sendMessage({ type: 'PANEL_CURSOR', tabId: info.tabId, enabled: false }).catch(() => {});
  }
  try {
    const { url, size } = await recorder.stop();
    const res = await saveRecordingFile(url, `${info.stem}.webm`, await resolveRecordingsDir());
    console.log('[Rec] Recording saved to ' + res.where + ' (' + Math.round(size / 1024) + ' KB).');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return { stem: info.stem, where: res.where, downloadId: res.downloadId, size };
  } catch (err) {
    showStatus('Could not save the recording: ' + String((err && err.message) || err));
    return null;
  }
}

/**
 * The recorded tab was closed or the user pressed Chrome's "Stop sharing". Nothing more can
 * be filmed, so save what there is now instead of leaving a dead recording "live" until the
 * end of the turn (or forever, in session mode).
 */
function captureEndedOnItsOwn(recorder) {
  // Panel recordings pass their recorder; offscreen ones (REC_ENDED) pass null.
  if (!sessionLive || (recorder ? recorder !== panelRecorder : panelRecorder)) return;
  console.log('[Rec] The captured tab stopped being shared; saving what was recorded.');
  showStatus('The recorded tab is no longer being captured (closed, or sharing stopped). The video so far is being saved.');
  logSession('internal', 'Capture ended by the browser (tab closed or sharing stopped).');
  endSessionCapture();
}

async function stopSessionRecording() {
  sessionLive = false;
  if (panelRecorder) return stopPanelRecording();
  const dir = await resolveRecordingsDir();
  const reply = await chrome.runtime.sendMessage({ type: 'RECORDING_STOP', download: !dir })
    .catch((err) => ({ success: false, error: String((err && err.message) || err) }));
  if (!reply || !reply.success) {
    showStatus('Could not save the recording: ' + ((reply && reply.error) || 'unknown error'));
    return null;
  }
  if (reply.skipped) return null;
  // With a folder the worker hands the video over instead of downloading it.
  if (dir && reply.url) {
    try {
      const res = await saveRecordingFile(reply.url, `${reply.stem}.webm`, dir);
      console.log('[Rec] Recording saved to ' + res.where + '.');
      return { stem: reply.stem, where: res.where, downloadId: res.downloadId, size: reply.size || 0 };
    } catch (err) {
      showStatus('Could not save the recording: ' + String((err && err.message) || err));
      return null;
    }
  }
  return {
    stem: reply.stem || '',
    where: 'downloads',
    downloadId: typeof reply.downloadId === 'number' ? reply.downloadId : null,
    size: reply.size || 0,
  };
}

const MAX_NUDGES = 10;
const NUDGE_TEXT = 'Continue with the next step of my instructions now by calling its tool. '
  + 'If every step is already done, just say so briefly.';
const SETTLE_STEP_MS = 250;

function lastUserRequest() {
  for (let i = state.messages.length - 1; i >= 0; i--) {
    const m = state.messages[i];
    if (m.role === 'user' && !m.synthetic) return String(m.content || '');
  }
  return '';
}

/** The tool list, URL and tab state before a round's calls ran: what settleTools compares to. */
function toolSnapshot() {
  return { signature: S.toolSignature(state.tools), count: state.tools.length, url: state.tabUrl || '' };
}

async function tabIsLoading() {
  if (state.tabId == null) return false;
  try {
    const tab = await chrome.tabs.get(state.tabId);
    return Boolean(tab && tab.status === 'loading');
  } catch (_) {
    return false;
  }
}

/**
 * Waits, without asking the model, until the page has published the next view's tools.
 * `before` is toolSnapshot() from before the round's calls. The rules live in
 * LC.createToolSettler (pure, tested): with no sign of a view change it returns after a
 * short grace; once the tools, the URL or the tab's loading state change, it waits until
 * the list is non-empty and has been quiet for a moment, bounded by SETTLE_DEFAULTS.maxMs.
 * Before 0.9.7 two identical reads 250 ms apart counted as settled, so an editor that
 * registered its tools a little later reached the model as an empty page, and the model
 * paid for calls to `wait`.
 */
async function settleTools(signal, before) {
  const settler = LC.createToolSettler(before || toolSnapshot());
  const started = performance.now();
  const startCount = before ? before.count : state.tools.length;
  for (;;) {
    await detectPageTools();
    if (signal && signal.aborted) return;
    const verdict = settler.observe({
      signature: S.toolSignature(state.tools),
      count: state.tools.length,
      url: state.tabUrl || '',
      loading: await tabIsLoading(),
      at: performance.now(),
    });
    if (verdict.done) {
      const ms = Math.round(performance.now() - started);
      const line = `settleTools: ${verdict.reason} after ${ms} ms, ${startCount} -> ${state.tools.length} tool(s)`;
      if (verdict.reason === 'timeout') console.warn('[Agent] ' + line);
      else console.log('[Agent] ' + line);
      logSession('internal', line);
      return;
    }
    await sleep(SETTLE_STEP_MS, signal);
    if (signal && signal.aborted) return;
  }
}

/** What the turn in progress did, for its report: filled by trace() and by PAGE_LOG. */
let turnWatch = null; // { tabId, tools: [], pageErrors: [] }
const TURN_ERRORS_MAX = 50;
/** An error a tool's last action triggers lands a moment after the tool returns. */
const TURN_ERRORS_GRACE_MS = 400;
const REPORT_ICONS = { ok: '\u2705', warn: '\u26A0\uFE0F', fail: '\u274C', info: '\u{1F4AC}' };

/**
 * The card under each turn: a verdict computed from tool outcomes, how the loop ended and
 * the page's errors, plus the turn's tokens. Never sent to the model, so it costs nothing.
 * Only the agent's calls count as tokens: suggestions and ✨ titles are separate requests.
 */
function renderTurnReport(report, usageText, extras = {}) {
  clearEmptyState();
  const card = document.createElement('details');
  card.className = 'msg turn-report turn-report--' + report.level;
  const summary = document.createElement('summary');
  const title = document.createElement('span');
  title.className = 'turn-report__title';
  title.textContent = REPORT_ICONS[report.level] + ' ' + report.title;
  summary.appendChild(title);
  if (usageText) {
    const usage = document.createElement('span');
    usage.className = 'turn-report__usage';
    usage.textContent = '\u{1FA99} ' + usageText;
    summary.appendChild(usage);
  }
  card.appendChild(summary);
  const list = document.createElement('ul');
  for (const item of report.items) {
    const li = document.createElement('li');
    li.textContent = item;
    list.appendChild(li);
  }
  card.appendChild(list);

  const rec = extras && extras.recording;
  const hasActions = Boolean(rec && rec.steps && rec.steps.length) || Boolean(extras && extras.onRerecordAi);
  if (hasActions) {
    const actions = document.createElement('div');
    actions.className = 'turn-report__actions';
    if (extras.autoSavedCase) {
      const saved = document.createElement('span');
      saved.className = 'turn-report__saved';
      saved.textContent = `⚡ Saved as 0-AI Replay (${rec.steps.length} step${rec.steps.length === 1 ? '' : 's'})`;
      actions.appendChild(saved);
    } else if (rec && rec.steps && rec.steps.length && extras.saveCaseTarget) {
      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'btn-small btn-small--replay';
      saveBtn.textContent = '⚡ Save 0-AI Replay';
      saveBtn.addEventListener('click', async () => {
        await saveDeterministicRecordingForCase(extras.saveCaseTarget.suiteId, extras.saveCaseTarget.id, rec);
        saveBtn.textContent = '✔ Saved';
        saveBtn.disabled = true;
      });
      actions.appendChild(saveBtn);
    }
    if (extras.onRerecordAi) {
      const reBtn = document.createElement('button');
      reBtn.type = 'button';
      reBtn.className = 'btn-small';
      reBtn.textContent = '🔄 Re-record with AI';
      reBtn.addEventListener('click', () => extras.onRerecordAi());
      actions.appendChild(reBtn);
    }
    if (rec && rec.steps && rec.steps.length && PWG) {
      const specBtn = document.createElement('button');
      specBtn.type = 'button';
      specBtn.className = 'btn-small';
      specBtn.textContent = '🎭 .spec.ts';
      specBtn.title = 'Download deterministic Playwright test';
      specBtn.addEventListener('click', () => {
        const spec = PWG.generatePlaywrightSpec(rec);
        downloadTextFile(`${PWG.slugify(rec.title)}.spec.ts`, spec, 'text/typescript;charset=utf-8');
      });
      actions.appendChild(specBtn);

      const jsonBtn = document.createElement('button');
      jsonBtn.type = 'button';
      jsonBtn.className = 'btn-small';
      jsonBtn.textContent = '⬇ .json';
      jsonBtn.title = 'Download RecordedWebMCPExecution JSON';
      jsonBtn.addEventListener('click', () => {
        downloadTextFile(`${PWG.slugify(rec.title)}.recording.json`, JSON.stringify(rec, null, 2), 'application/json;charset=utf-8');
      });
      actions.appendChild(jsonBtn);
    }
    card.appendChild(actions);
  }

  // Problems open by default; a clean "Done" stays a one-liner.
  card.open = report.level === 'fail' || report.level === 'warn' || Boolean(extras && extras.autoSavedCase);
  if (!report.items.length && !hasActions) card.classList.add('turn-report--bare');
  els.chat.appendChild(card);
  scrollToBottom();
}

/** "12 credits ($0.12)" for the turn, or '' when GitHub's balance has not moved (yet). */
async function turnQuotaText(before) {
  const Copilot = globalThis.__WebMCPCopilotService;
  const after = before ? await loadCopilotQuota().catch(() => null) : null;
  const spent = Copilot && Copilot.quotaSpent(before, after);
  if (!spent || spent <= 0) return '';
  const amount = Math.round(spent * 100) / 100;
  return after.unit === 'credits'
    ? amount + ' credits ($' + (spent / 100).toFixed(2) + ')'
    : amount + ' premium request(s)';
}

/** Characters of the system message that came from the catalog, for the trace's split. */
function catalogChars() {
  return state.activeSystemContext ? systemMessageContent().length - SYSTEM_PROMPT.length : 0;
}

/** One turn into the agent trace (lib/agent-trace.js), kept across panel restarts. */
function recordTrace(watch, report, end, extras = {}) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const userPrompt = extras.userPrompt || lastUserRequest();
  const entry = {
    sessionId: state.currentSessionId,
    mode: extras.mode || 'ai',
    tabUrl: state.tabUrl || '',
    initialUrl: watch.initialUrl || state.tabUrl || '',
    submitForms: Boolean(extras.submitForms !== undefined ? extras.submitForms : state.submitForms),
    ...(extras.testCase ? { testCase: extras.testCase } : {}),
    ...(extras.finalDomSummary ? { finalDomSummary: extras.finalDomSummary } : {}),
    ...(extras.contractDiagnostic ? { contractDiagnostic: extras.contractDiagnostic } : {}),
    at: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`,
    model: extras.model || state.model,
    userPrompt,
    goal: extras.goal || currentGoal || userPrompt,
    request: userPrompt,
    end,
    verdict: report.level + ' "' + report.title + '"',
    nudges: watch.nudges,
    tools: watch.tools.length,
    toolCalls: watch.tools.slice(0, 50),
    pageErrors: watch.pageErrors.filter((e) => e.level !== 'warn').length,
    errors: watch.pageErrors.slice(0, TURN_ERRORS_MAX),
    rounds: watch.rounds,
  };
  state.agentTrace = AT.appendTurn(state.agentTrace, entry);
  chrome.storage.local.set({
    agentTrace: state.agentTrace,
    extensionLogs: extensionLogEntries.slice(-300),
  }).catch(() => {});
  return entry;
}

async function captureFinalDomSummary() {
  try {
    const answer = await Promise.race([bridge('dom-summary', null), sleep(800)]);
    return answer && answer.result ? answer.result : null;
  } catch (_) {
    return null;
  }
}

async function runAgentLoop(signal) {
  const turn = U.emptyTurn();
  const activeCase = state.activeTestCase;
  state.activeTestCase = null;
  turnWatch = { tabId: state.tabId, initialUrl: state.tabUrl || '', tools: [], pageErrors: [], rounds: [], nudges: 0 };
  // Copilot bills credits per token: the balance before and after the turn is what it really
  // cost. Asked in parallel, so it never delays the first model call.
  const quotaBefore = state.model.startsWith('copilot:') ? loadCopilotQuota().catch(() => null) : null;
  // Waited for, so an error thrown by the very first tool is caught; bounded, because the
  // bridge can take seconds on a tab that is reloading.
  await Promise.race([syncConsoleCapture(), sleep(1000)]);
  let end = 'provider-error';
  try {
    end = await agentRounds(signal, turn);
  } finally {
    systemLocked = false;
    if (!signal.aborted) await sleep(TURN_ERRORS_GRACE_MS);
    const watch = turnWatch;
    turnWatch = null;
    syncConsoleCapture();
    const finalDomSummary = !signal.aborted ? await captureFinalDomSummary() : null;
    const last = [...state.messages].reverse().find((m) => m.role === 'assistant');
    const report = TR.buildTurnReport({
      end: signal.aborted ? 'stopped' : end,
      reply: (last && last.content) || '',
      tools: watch.tools,
      pageErrors: watch.pageErrors,
      limit: state.maxToolSteps,
    });
    const answered = watch.rounds.filter((r) => r.usage);
    state.threadUsage = U.addTurnToThread(state.threadUsage, turn,
      answered.length ? answered[answered.length - 1].usage.input : null);
    renderUsageBar();
    let usageText = U.formatTurn(turn);
    if (quotaBefore) usageText = [usageText, await turnQuotaText(await quotaBefore)].filter(Boolean).join(' \u00b7 ');

    const traceEntry = recordTrace(watch, report, end, {
      mode: 'ai',
      testCase: activeCase,
      finalDomSummary,
      submitForms: state.submitForms,
    });

    let compiledRecording = null;
    let autoSavedCase = false;
    const hasPageTools = watch.tools.some((t) => t.name !== 'wait');
    if (TE && hasPageTools) {
      compiledRecording = TE.compileExecutionToRecording({
        turn: traceEntry,
        testCase: activeCase,
        domSummary: finalDomSummary,
        submitForms: state.submitForms,
      });
      if (state.autoRecordReplay && activeCase && report.level === 'ok' && compiledRecording.steps.length) {
        await saveDeterministicRecordingForCase(activeCase.suiteId, activeCase.id, compiledRecording);
        autoSavedCase = true;
      }
    }

    renderTurnReport(report, usageText, {
      recording: compiledRecording,
      autoSavedCase,
      saveCaseTarget: (!autoSavedCase && activeCase && compiledRecording && compiledRecording.steps.length) ? activeCase : null,
    });
    console.log('[Agent] Turn report: ' + TR.formatReport(report).replace(/\n\s*/g, ' | ')
      + (usageText ? ' | tokens: ' + usageText : ''));
    logSession('internal', 'turn report: ' + TR.formatReport(report));
    if (usageText) logSession('internal', 'tokens: ' + usageText);
  }
}

async function navigateTabAndWait(url, signal) {
  if (!state.tabId || !url) return;
  let sameDocument = false;
  try {
    const cur = new URL(state.tabUrl || '');
    const next = new URL(url);
    sameDocument = cur.origin === next.origin && cur.pathname === next.pathname && cur.search === next.search;
  } catch (_) { /* full load */ }
  await chrome.tabs.update(state.tabId, { url });
  if (sameDocument) {
    await sleep(300, signal);
    state.tabUrl = url;
    return;
  }
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      if (signal) signal.removeEventListener('abort', done);
      clearTimeout(timer);
      resolve();
    };
    const onUpdated = (tabId, changeInfo) => {
      if (tabId === state.tabId && changeInfo.status === 'complete') done();
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    if (signal) signal.addEventListener('abort', done, { once: true });
    const timer = setTimeout(done, 15000);
  });
  state.tabUrl = url;
}

/**
 * Runs a saved RecordedWebMCPExecution deterministically with ZERO LLM calls.
 */
async function runDeterministicCase(suite, tc, recording) {
  if (state.busy || !DRN || !recording) return;
  setTab('chat');
  clearSuggestions();
  state.busy = true;
  agentAbort = new AbortController();
  const signal = agentAbort.signal;
  updateSendState();

  const headerText = `⚡ Deterministic Replay (0 AI): ${tc.title}`;
  addMessage('user', headerText);
  state.messages.push({ role: 'user', content: headerText });

  const startedAt = Date.now();
  turnWatch = {
    tabId: state.tabId,
    initialUrl: (recording.environment && recording.environment.initialUrl) || state.tabUrl || '',
    tools: [],
    pageErrors: [],
    rounds: [],
    nudges: 0,
  };
  await Promise.race([syncConsoleCapture(), sleep(1000)]);

  const activeCards = new Map();
  let result = null;
  let replayException = null;
  try {
    await currentTabId();
    const replayBridge = {
      async getTabUrl() {
        await currentTabId();
        return state.tabUrl || '';
      },
      async navigate(url) {
        await navigateTabAndWait(url, signal);
        await sleep(300, signal);
      },
      async listTools() {
        const answer = await bridge('list', null);
        if (!answer || answer.error) return [];
        const tools = S.toolsFromListing(answer.result);
        state.tools = tools;
        return tools;
      },
      async executeTool({ name, args, origin, submitForms }) {
        return bridge('execute', { name, args, origin, submitForms: Boolean(submitForms) });
      },
      async getDomSummary() {
        return captureFinalDomSummary();
      },
      async getConsoleErrors() {
        return turnWatch ? turnWatch.pageErrors.slice() : [];
      },
    };

    result = await DRN.runDeterministicRecording({
      recording,
      bridge: replayBridge,
      signal,
      onGoal: (text) => announceGoal(text),
      onStepStart: async (step, resolvedArgs, idx) => {
        const card = createToolCard(step.toolName, resolvedArgs);
        activeCards.set(idx, card);
        if (state.showVirtualCursor) {
          const hudId = ++hudSeq;
          card._hudId = hudId;
          await bridge('hud', { phase: 'start', id: hudId, tool: step.toolName, args: previewArgs(resolvedArgs), corner: state.overlayCorner });
          await sleep(HUD_BEAT_MS, signal);
        }
      },
      onStepEnd: async (step, callRecord, idx) => {
        const card = activeCards.get(idx);
        if (card) {
          if (callRecord.note === 'STOPPED') card.cancelled(callRecord.output);
          else if (callRecord.ok) card.done(callRecord.output);
          else card.fail(callRecord.output);
          if (card._hudId) bridge('hud', { phase: 'end', id: card._hudId, ok: callRecord.ok });
        }
        if (turnWatch) turnWatch.tools.push(callRecord);
        recordExecution({
          tool: callRecord.name,
          origin: 'replay-0ai',
          args: callRecord.args,
          ok: callRecord.ok,
          output: callRecord.output,
          ms: callRecord.ms,
        });
        const entry = SL.toolEntry({
          name: callRecord.name,
          args: callRecord.args,
          ok: callRecord.ok,
          output: callRecord.output,
          ms: callRecord.ms,
          note: callRecord.note,
        });
        logSession('tool', entry.text, undefined, entry.detail);
      },
      options: { sleep },
    });
  } catch (err) {
    replayException = String((err && err.message) || err);
    console.error('[Replay 0-AI] Error:', replayException);
  } finally {
    announceGoal('');
    if (!signal.aborted) await sleep(TURN_ERRORS_GRACE_MS);
    const watch = turnWatch;
    turnWatch = null;
    syncConsoleCapture();

    const end = signal.aborted ? 'stopped' : (result ? result.end : 'answered');
    const report = TR.buildTurnReport({
      end,
      reply: '',
      tools: watch.tools,
      pageErrors: watch.pageErrors,
      limit: recording.steps.length,
    });
    if (replayException) {
      report.level = 'fail';
      report.title = 'Replay error: ' + replayException.slice(0, 80);
      report.items.push(replayException);
    }

    if (result && Array.isArray(result.assertionResults)) {
      const failedAssertions = result.assertionResults.filter((a) => !a.skipped && !a.ok);
      for (const a of result.assertionResults) {
        if (a.skipped) continue;
        report.items.push((a.ok ? '✔ ' : '✖ ') + a.message);
      }
      if (failedAssertions.length && report.level === 'ok') {
        report.level = 'fail';
        report.title = 'Assertion failed: ' + failedAssertions[0].message;
      }
    }

    if (result && result.contractDiagnostic && result.contractDiagnostic.schemaDiff) {
      report.items.push('🔍 Contract Triage: ' + result.contractDiagnostic.schemaDiff.summary);
    }

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1) + 's';
    const usageText = `0 tokens (0-AI Replay · ${elapsedSec})`;
    const testCaseMeta = { suiteId: suite.id, ...tc };

    recordTrace(watch, report, end, {
      mode: 'replay-0ai',
      model: 'deterministic-0ai',
      userPrompt: headerText,
      goal: `0-AI Replay: ${tc.title}`,
      testCase: testCaseMeta,
      finalDomSummary: result && result.finalDom,
      contractDiagnostic: (result && result.contractDiagnostic) || null,
      submitForms: Boolean(recording.environment && recording.environment.submitForms),
    });

    renderTurnReport(report, usageText, {
      recording,
      onRerecordAi: report.level !== 'ok' ? () => {
        state.activeTestCase = testCaseMeta;
        useSuggestion(tc.prompt, { shiftKey: true });
      } : null,
    });

    const summaryLine = report.level === 'ok'
      ? `⚡ 0-AI Replay passed (${watch.tools.length}/${recording.steps.length} steps in ${elapsedSec}, 0 LLM tokens).`
      : `⚠️ 0-AI Replay finished with status "${report.title}" (${watch.tools.length}/${recording.steps.length} steps).`;
    addMessage('assistant', summaryLine);
    state.messages.push({ role: 'assistant', content: summaryLine });
    saveCurrentChatSession();

    state.busy = false;
    agentAbort = null;
    updateSendState();
    renderCatalogStudio();
    els.input.focus();
  }
}

async function agentRounds(signal, turn) {
  const isCopilot = state.model.startsWith('copilot:');
  syncSystemMessage();
  systemLocked = true;

  const maxSteps = state.limitRounds ? state.maxToolSteps : Infinity;
  const request = lastUserRequest();
  let lastRound = [];
  let nudges = 0;
  let previousTool = ''; // the step before the one being announced: why a `wait` waits
  let afterNudge = false; // the next model call answers a nudge, for the trace
  let beforeRound = null; // the page's tools before the last round's calls, for settleTools
  for (let step = 0; step < maxSteps; step++) {
    // After a tool ran, the page may still be mounting the next view.
    if (lastRound.length) await settleTools(signal, beforeRound);
    else await detectPageTools();
    if (signal.aborted) return 'stopped';
    const tools = state.tools.map(toOllamaTool);
    tools.unshift(NATIVE_WAIT_TOOL);

    const bubble = createAssistantBubble();
    let reply;
    let usage = null;
    let choices = 1;
    const options = { signal, onUsage: (u, meta) => { usage = u; choices = (meta && meta.choices) || 1; } };
    const parts = AT.measurePrompt(state.messages, tools, catalogChars());
    const roundStarted = performance.now();
    try {
      if (isCopilot) {
        reply = await copilotChat(state.messages, tools, (kind, delta) => bubble.append(kind, delta), options);
      } else {
        reply = await ollamaChat(state.messages, tools, (kind, delta) => bubble.append(kind, delta), options);
      }
    } catch (err) {
      // A call that never answered still cost time (a local model loading, a slow provider):
      // it goes in the trace as its own line instead of the turn reading "0 call(s)".
      if (turnWatch) {
        turnWatch.rounds.push({ ms: Math.round(performance.now() - roundStarted), usage: null, parts, choices: 1,
          nudge: afterNudge, reply: signal.aborted ? 'stopped before the answer' : 'error: ' + AT.clip((err && err.message) || err, 80) });
      }
      if (signal.aborted) {
        bubble.stop();
        return 'stopped';
      }
      if (err && err.status === 403) showStatus(CORS_HINT);
      bubble.fail('Failed to reach AI provider: ' + String((err && err.message) || err));
      return 'provider-error';
    }
    U.addCall(turn, usage);
    if (turnWatch) {
      turnWatch.rounds.push({ ms: Math.round(performance.now() - roundStarted), usage, parts, choices,
        nudge: afterNudge, reply: AT.describeReply(reply) });
    }
    afterNudge = false;

    bubble.finish(reply);
    state.messages.push(reply);

    if (!reply.tool_calls || !reply.tool_calls.length) {
      // A multi-step request answered with plain text right after a success usually
      // means the model reported progress instead of continuing. Push it once per
      // step, bounded; anything else (a question, a failure) ends the turn.
      if (!S.shouldNudge({ request, reply, lastRound, nudges, maxNudges: MAX_NUDGES })) {
        console.log('[Agent] Turn ended with text (round ' + (step + 1) + ', nudges used ' + nudges + '/' + MAX_NUDGES + ').');
        return 'answered';
      }
      nudges++;
      afterNudge = true;
      if (turnWatch) turnWatch.nudges = nudges;
      console.log('[Agent] Nudge ' + nudges + '/' + MAX_NUDGES + ' after round ' + (step + 1) + ': multi-step request, last round succeeded, reply had no question and no tool call.');
      logSession('internal', `nudge ${nudges}/${MAX_NUDGES}: asked the model to continue after round ${step + 1}`);
      state.messages.push({ role: 'user', synthetic: true, content: NUDGE_TEXT });
      lastRound = [];
      continue;
    }
    lastRound = [];
    beforeRound = toolSnapshot();
    for (const call of reply.tool_calls) {
      // After a Stop every remaining call still gets its answer, without running.
      if (signal.aborted) {
        state.messages.push(toolResultMessage(call, STOPPED_BEFORE_CALL));
        continue;
      }
      announceGoal(goalForCall(reply, call, request, previousTool));
      previousTool = (call.function && call.function.name) || previousTool;
      const result = await runToolCall(call, signal);
      lastRound.push(result);
      state.messages.push(result);
    }
    if (signal.aborted) return 'stopped';
  }

  addMessage('note', 'Reached the limit of ' + maxSteps + ' tool rounds. You can change it in Settings → Agent Limits.');
  return 'limit';
}

function stopAgent() {
  if (!agentAbort || agentAbort.signal.aborted) return;
  console.log('[Agent] Stop requested by the user.');
  agentAbort.abort();
  updateSendState();
}

async function sendMessage() {
  const text = els.input.value.trim();
  if (!text || state.busy || !state.model) return;

  clearSuggestions();
  state.busy = true;
  agentAbort = new AbortController();
  const signal = agentAbort.signal;
  els.input.value = '';
  autoGrow();
  updateSendState();

  addMessage('user', text);
  state.messages.push({ role: 'user', content: text });

  try {
    await detectPageTools();
    await runAgent(signal);
  } finally {
    saveCurrentChatSession();
    state.busy = false;
    agentAbort = null;
    updateSendState();
    renderCatalogStudio();
    els.input.focus();
  }

  // The turn just ended: offer contextual follow-ups. generatePromptSuggestions()
  // already no-ops cleanly when autoSuggest/Ollama/tools are not ready, so this
  // is safe to call unconditionally rather than duplicating its readiness checks.
  generatePromptSuggestions();
}

// --- Events ----------------------------------------------------------------

function autoGrow() {
  els.input.style.height = 'auto';
  els.input.style.height = Math.min(els.input.scrollHeight, 160) + 'px';
}

for (const button of document.querySelectorAll('.tab')) {
  button.addEventListener('click', () => setTab(button.dataset.tab));
}

els.input.addEventListener('input', () => { autoGrow(); updateSendState(); });
els.input.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && agentAbort) {
    event.preventDefault();
    stopAgent();
    return;
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    sendMessage();
  }
});
els.send.addEventListener('click', () => (agentAbort ? stopAgent() : sendMessage()));

els.refreshModels.addEventListener('click', async () => {
  await fetchRemoteCopilotModels();
  await fetchLocalModels();
});
els.modelSelect.addEventListener('change', () => {
  state.model = els.modelSelect.value;
  chrome.storage.local.set({ selectedModel: state.model });
  updateSendState();
  renderUsageBar();
  if (state.model.startsWith('copilot:') && Date.now() - state.copilotQuotaAt > QUOTA_STALE_MS) loadCopilotQuota();
  if (state.autoSuggest && state.tools.length > 0) {
    generatePromptSuggestions();
  } else {
    clearSuggestions();
  }
});

if (els.sendOnChipToggle) {
  els.sendOnChipToggle.addEventListener('change', () => {
    state.sendOnChipClick = els.sendOnChipToggle.checked;
    chrome.storage.local.set({ sendOnChipClick: state.sendOnChipClick });
    renderSuggestions(); // the tooltips describe the current behaviour
  });
}

if (els.autoSuggestToggle) {
  els.autoSuggestToggle.addEventListener('change', () => {
    state.autoSuggest = els.autoSuggestToggle.checked;
    chrome.storage.local.set({ autoSuggest: state.autoSuggest });
    if (state.autoSuggest && state.tools.length > 0) {
      generatePromptSuggestions();
    } else {
      clearSuggestions();
    }
  });
}

if (els.resetChatOnTabToggle) {
  els.resetChatOnTabToggle.addEventListener('change', () => {
    state.resetChatOnTabSwitch = els.resetChatOnTabToggle.checked;
    chrome.storage.local.set({ resetChatOnTabSwitch: state.resetChatOnTabSwitch });
  });
}

if (els.catalogSourceNone && els.catalogSourceDemo && els.catalogSourceRemote) {
  const toggleSourceFields = () => {
    const isRemote = els.catalogSourceRemote.checked;
    const isLocal = Boolean(els.catalogSourceLocal && els.catalogSourceLocal.checked);
    if (els.catalogRemoteFields) els.catalogRemoteFields.hidden = !isRemote;
    if (els.catalogLocalFields) els.catalogLocalFields.hidden = !isLocal;
    syncCatalog();
  };
  els.catalogSourceNone.addEventListener('change', toggleSourceFields);
  els.catalogSourceDemo.addEventListener('change', toggleSourceFields);
  if (els.catalogSourceLocal) els.catalogSourceLocal.addEventListener('change', toggleSourceFields);
  els.catalogSourceRemote.addEventListener('change', toggleSourceFields);
}

if (els.catalogDropzone && els.catalogFileInput) {
  els.catalogDropzone.addEventListener('click', () => els.catalogFileInput.click());
  els.catalogDropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      els.catalogFileInput.click();
    }
  });
  els.catalogDropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    els.catalogDropzone.classList.add('is-dragover');
  });
  els.catalogDropzone.addEventListener('dragleave', () => {
    els.catalogDropzone.classList.remove('is-dragover');
  });
  els.catalogDropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    els.catalogDropzone.classList.remove('is-dragover');
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) loadLocalCatalogFile(file);
  });
  els.catalogFileInput.addEventListener('change', () => {
    const file = els.catalogFileInput.files && els.catalogFileInput.files[0];
    if (file) loadLocalCatalogFile(file);
    els.catalogFileInput.value = '';
  });
}

if (els.openCatalogTabBtn) {
  els.openCatalogTabBtn.addEventListener('click', () => setTab('catalog'));
}

if (els.catalogStudioSearch) {
  els.catalogStudioSearch.addEventListener('input', renderCatalogStudio);
}
if (els.catalogAddSuiteBtn) {
  els.catalogAddSuiteBtn.addEventListener('click', () => openSuiteEditor(null));
}
if (els.catalogAddCaseBtn) {
  els.catalogAddCaseBtn.addEventListener('click', () => {
    const rules = ensureEditableCatalog().rules;
    const suite = rules.find((r) => r.id === state.selectedSuiteId);
    if (suite) openCaseEditor(suite, -1);
  });
}
if (els.catalogEditSuiteBtn) {
  els.catalogEditSuiteBtn.addEventListener('click', () => {
    const rules = ensureEditableCatalog().rules;
    const suite = rules.find((r) => r.id === state.selectedSuiteId);
    if (suite) openSuiteEditor(suite);
  });
}
if (els.catalogDeleteSuiteBtn) {
  els.catalogDeleteSuiteBtn.addEventListener('click', async () => {
    const catalog = ensureEditableCatalog();
    const idx = catalog.rules.findIndex((r) => r.id === state.selectedSuiteId);
    if (idx < 0) return;
    catalog.rules.splice(idx, 1);
    state.selectedSuiteId = catalog.rules.length ? catalog.rules[0].id : null;
    await persistCatalogEdits();
  });
}
if (els.catalogExportBtn) {
  els.catalogExportBtn.addEventListener('click', () => {
    if (!C) return;
    const json = C.exportCatalogJson(state.catalogData);
    const filename = state.catalogLocalName && state.catalogLocalName.endsWith('.json')
      ? state.catalogLocalName
      : 'catalog.json';
    downloadTextFile(filename, json, 'application/json;charset=utf-8');
  });
}
if (els.catalogExportPortableBtn) {
  els.catalogExportPortableBtn.addEventListener('click', () => {
    if (!C) return;
    const json = C.exportCatalogJson(state.catalogData, {
      recordings: state.deterministicRecordings,
      includeRecordings: true,
    });
    const base = state.catalogLocalName && state.catalogLocalName.endsWith('.json')
      ? state.catalogLocalName.replace(/\.json$/i, '')
      : 'webmcp-catalog';
    downloadTextFile(`${base}-with-0ai.json`, json, 'application/json;charset=utf-8');
  });
}
if (els.catalogExport0aiBtn) {
  els.catalogExport0aiBtn.addEventListener('click', () => {
    if (!C) return;
    const count = Object.keys(state.deterministicRecordings || {}).length;
    if (!count) {
      showStatus('No 0-AI recordings saved yet. Run a catalog test case with AI (or load the Demo Catalog) first.');
      return;
    }
    const json = C.exportRecordingsBundle(state.deterministicRecordings);
    downloadTextFile('webmcp-0ai-recordings.json', json, 'application/json;charset=utf-8');
  });
}
if (els.catalogImport0aiBtn && els.catalogImport0aiInput) {
  els.catalogImport0aiBtn.addEventListener('click', () => els.catalogImport0aiInput.click());
  els.catalogImport0aiInput.addEventListener('change', async () => {
    const file = els.catalogImport0aiInput.files && els.catalogImport0aiInput.files[0];
    els.catalogImport0aiInput.value = '';
    if (!file || !C) return;
    try {
      const text = await file.text();
      const parsed = C.parseRecordingsBundle(text, { defaultSuiteId: state.selectedSuiteId || '' });
      if (!parsed.ok) {
        showStatus('Import 0-AI failed: ' + parsed.error);
        return;
      }
      const merged = C.mergeRecordings(state.deterministicRecordings, parsed.recordings, { overwrite: true });
      state.deterministicRecordings = merged.merged;
      await C.saveAllRecordings(merged.merged);
      renderCatalogStudio();
      const orig = els.catalogImport0aiBtn.textContent;
      els.catalogImport0aiBtn.textContent = `✔ +${merged.added + merged.updated}`;
      setTimeout(() => { els.catalogImport0aiBtn.textContent = orig; }, 1800);
    } catch (err) {
      showStatus('Import 0-AI failed: ' + String((err && err.message) || err));
    }
  });
}
if (els.catalogCopyBtn) {
  els.catalogCopyBtn.addEventListener('click', async () => {
    if (!C) return;
    const json = C.exportCatalogJson(state.catalogData);
    try {
      await navigator.clipboard.writeText(json);
      const orig = els.catalogCopyBtn.textContent;
      els.catalogCopyBtn.textContent = '✔ Copied';
      setTimeout(() => { els.catalogCopyBtn.textContent = orig; }, 1400);
    } catch (_) {}
  });
}

if (els.catalogEditorClose) els.catalogEditorClose.addEventListener('click', closeCatalogEditor);
if (els.catalogEditorBackdrop) els.catalogEditorBackdrop.addEventListener('click', closeCatalogEditor);
if (els.editSuiteCancel) els.editSuiteCancel.addEventListener('click', closeCatalogEditor);
if (els.editCaseCancel) els.editCaseCancel.addEventListener('click', closeCatalogEditor);

if (els.catalogSuiteForm) {
  els.catalogSuiteForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const catalog = ensureEditableCatalog();
    const id = els.editSuiteId.value.trim() || `suite-${catalog.rules.length + 1}`;
    const name = els.editSuiteName.value.trim() || id;
    const urlPattern = els.editSuiteUrl.value.trim();
    const requiredTools = els.editSuiteTools.value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const systemContext = els.editSuiteContext.value.trim();

    const match = {};
    if (urlPattern) match.urlPattern = urlPattern;
    if (requiredTools.length) match.requiredTools = requiredTools;

    if (editorState.suite) {
      editorState.suite.id = id;
      editorState.suite.name = name;
      editorState.suite.match = Object.keys(match).length ? match : undefined;
      if (systemContext) editorState.suite.systemContext = systemContext;
      else delete editorState.suite.systemContext;
    } else {
      const created = {
        id,
        name,
        ...(Object.keys(match).length ? { match } : {}),
        ...(systemContext ? { systemContext } : {}),
        suggestedPrompts: [],
      };
      catalog.rules.push(created);
    }
    state.selectedSuiteId = id;
    closeCatalogEditor();
    await persistCatalogEdits();
  });
}

if (els.catalogCaseForm) {
  els.catalogCaseForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!editorState.suite || !C) return;
    if (!Array.isArray(editorState.suite.suggestedPrompts)) {
      editorState.suite.suggestedPrompts = [];
    }
    const tags = els.editCaseTags.value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const serialized = C.serializeTestCase({
      id: els.editCaseId.value.trim(),
      priority: els.editCasePriority.value,
      title: els.editCaseTitle.value.trim(),
      tags,
      prompt: els.editCasePrompt.value,
      expectedResult: els.editCaseExpected.value.trim(),
    });
    if (editorState.caseIndex >= 0) {
      editorState.suite.suggestedPrompts[editorState.caseIndex] = serialized;
    } else {
      editorState.suite.suggestedPrompts.push(serialized);
    }
    closeCatalogEditor();
    await persistCatalogEdits();
  });
}

if (els.catalogSyncBtn) {
  els.catalogSyncBtn.addEventListener('click', syncCatalog);
}

els.refreshTools.addEventListener('click', detectPageTools);
els.toolsBadge.addEventListener('click', () => setTab('tools'));

els.execJson.addEventListener('input', syncFormFromJson);
els.execRun.addEventListener('click', executeSelectedTool);

els.historyClear.addEventListener('click', () => {
  state.history = [];
  chrome.storage.local.set({ history: [] });
  renderHistory();
  renderInChatHistoryDrawer();
});

els.clearChat.addEventListener('click', () => {
  resetConversation();

  // Back to a blank conversation: re-offer the same starting suggestions a
  // fresh page load would show, not stale follow-ups from the cleared chat.
  generatePromptSuggestions();
});

/**
 * One-shot question to whichever provider is selected. The tool-calling loop
 * lives in runAgent(); this is for the small side questions (suggestions,
 * conversation titles) that only need text back.
 */
async function askModel(prompt, signal) {
  if (!state.model) throw new Error('No model selected.');

  if (state.model.startsWith('copilot:')) {
    const reply = await copilotChat([{ role: 'user', content: prompt }], undefined, () => {}, { signal });
    return (reply && reply.content) || '';
  }

  const response = await fetch(state.host + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: state.model,
      messages: [{ role: 'user', content: prompt }],
      stream: false,
    }),
    signal,
  });
  if (!response.ok) {
    throw new Error('Model provider responded ' + response.status + '.');
  }
  const data = await response.json();
  return (data.message && data.message.content) || '';
}

function currentDomain() {
  try {
    return state.tabUrl ? new URL(state.tabUrl).hostname : '';
  } catch (_) {
    return '';
  }
}

function currentSession() {
  return (state.chatSessions || []).find((s) => s.id === state.currentSessionId) || null;
}

/** Title and origin of the thread on screen. */
function renderChatHeader() {
  const session = currentSession();
  const domain = currentDomain();

  // Never overwrite the input the user is typing a new name into.
  if (els.chatThreadTitle && els.chatThreadTitle.dataset.renaming !== '1') {
    els.chatThreadTitle.textContent = (session && session.title) || 'New conversation';
  }
  if (els.chatThreadDomain) {
    els.chatThreadDomain.textContent = (session && session.domain) || domain || '';
  }
  if (els.threadsDomain) {
    els.threadsDomain.textContent = domain || 'this page';
  }
  if (els.chatDebugBtn) {
    const recCount = (state.recordingsIndex || []).filter((r) => r.sessionId === state.currentSessionId).length;
    els.chatDebugBtn.textContent = recCount > 0 ? `🩺 🎬${recCount}` : '🩺';
  }
}

async function openDebugDashboard(sessionId) {
  saveCurrentChatSession();
  await chrome.storage.local.set({ extensionLogs: extensionLogEntries.slice(-300) }).catch(() => {});
  const qs = sessionId ? '?sessionId=' + encodeURIComponent(sessionId) : '';
  await chrome.tabs.create({ url: chrome.runtime.getURL('debug.html' + qs) });
}

/**
 * Renames a thread in place: the title becomes an input until Enter or blur
 * saves it, Escape cancels.
 */
function renameSessionInline(el, session, inputClass, afterSave) {
  if (!session || !el || el.dataset.renaming === '1') return;
  el.dataset.renaming = '1';

  const previous = session.title || '';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = inputClass;
  input.value = previous;
  input.maxLength = 80;
  el.textContent = '';
  el.appendChild(input);
  input.focus();
  input.select();

  let settled = false;
  const finish = (save) => {
    if (settled) return;
    settled = true;
    delete el.dataset.renaming;
    const next = input.value.trim();
    if (save && next && next !== previous) {
      applySessionTitle(session, next);
    }
    if (afterSave) afterSave();
  };

  input.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Enter') {
      event.preventDefault();
      finish(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', (event) => event.stopPropagation());
  input.addEventListener('dblclick', (event) => event.stopPropagation());
}

/**
 * A title the user chose — by hand or by asking the model — outranks the one
 * derived from the first message, which saveCurrentChatSession() rewrites on
 * every save and would otherwise undo the rename on the next message.
 */
function applySessionTitle(session, title) {
  session.title = title;
  session.titleCustom = true;
  session.updatedAt = Date.now();
  chrome.storage.local.set({ chatSessions: state.chatSessions });
  renderChatHeader();
}

/** Asks the model for a short name for a thread. */
async function generateSessionTitle(session, button) {
  const turns = (session.messages || [])
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content && !m.synthetic)
    .slice(0, 8)
    .map((m) => `${m.role}: ${String(m.content).slice(0, 300)}`)
    .join('\n');

  if (!turns) {
    showStatus('That conversation has nothing to summarize yet.');
    return;
  }
  if (!state.model) {
    showStatus('Pick a model first: the title is written by the model.');
    return;
  }

  const label = button ? button.textContent : null;
  if (button) {
    button.disabled = true;
    button.textContent = '⏳';
  }

  const prompt = 'Below is a conversation between a user and a web agent.\n\n'
    + turns
    + '\n\nWrite a title for it: at most 6 words, no quotes, no trailing period, '
    + 'in the same language the user is writing in. Answer with the title alone and nothing else.';

  try {
    const raw = await askModel(prompt);
    const title = String(raw)
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)[0] || '';
    const clean = title.replace(/^["'\s]+/, '').replace(/["'\s.]+$/, '').slice(0, 60);
    if (!clean) {
      showStatus('The model returned no usable title.');
      return;
    }
    applySessionTitle(session, clean);
    renderChatThreadsView();
  } catch (err) {
    showStatus('Could not generate a title: ' + String((err && err.message) || err));
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = label || '✨';
    }
  }
}

/**
 * Leaves the current thread saved and starts a genuinely new one.
 *
 * resetConversation() only clears the messages: keeping the same
 * currentSessionId meant the next message overwrote the thread you had just
 * left instead of creating one beside it.
 */
function startNewSession() {
  if (blockThreadSwitch()) return;
  saveCurrentChatSession();
  state.currentSessionId = 'session-' + Date.now();
  resetConversation();
  renderChatHeader();
  logSession('chat', 'Started a new thread.');
  generatePromptSuggestions();
  setChatSubView('chat');
}

/**
 * The agent writes into state.messages and the chat DOM until its turn ends, and the turn's
 * finally saves into whatever currentSessionId is by then. Switching threads mid-turn sent
 * the rest of the run (and its save) into the thread you switched to. A recording is not
 * affected by switching while idle: in "session" mode it keeps running across threads, and
 * the .log marks the switch.
 */
function blockThreadSwitch() {
  if (!state.busy) return false;
  showStatus('The agent is still working in this conversation. Wait for it to answer before switching threads.');
  return true;
}

function saveCurrentChatSession() {
  const userMsgs = (state.messages || []).filter((m) => m.role === 'user' && !m.synthetic);
  if (userMsgs.length === 0) return;

  const firstMsg = userMsgs[0].content;
  const title = firstMsg.slice(0, 45).replace(/\n/g, ' ');
  let domain = 'local';
  try {
    if (state.tabUrl) domain = new URL(state.tabUrl).hostname;
  } catch (_) { /* invalid url */ }

  let session = (state.chatSessions || []).find((s) => s.id === state.currentSessionId);
  if (session) {
    if (!session.titleCustom) session.title = title;
    session.messages = [...state.messages];
    session.usage = state.threadUsage;
    session.updatedAt = Date.now();
    session.url = state.tabUrl;
    session.domain = domain;
  } else {
    session = {
      id: state.currentSessionId,
      title,
      messages: [...state.messages],
      usage: state.threadUsage,
      updatedAt: Date.now(),
      url: state.tabUrl,
      domain,
    };
    state.chatSessions.unshift(session);
  }

  chrome.storage.local.set({ chatSessions: state.chatSessions });
  renderChatHeader();
}

/**
 * Redraws a saved thread the way it looked live: reasoning folded, the model's text, and
 * each tool call as its card with the result that answered it. It used to print every
 * message as a plain bubble, so a reply that was only reasoning or only tool calls came
 * back blank, tool results appeared as loose text and the internal nudges showed up as
 * if the user had typed them. Turn reports and token lines are not stored, so they do
 * not come back.
 */
function replayConversation(messages) {
  const list = messages || [];
  const answered = new Set();
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (!m || m.role === 'system' || m.synthetic) continue;
    if (m.role === 'user') {
      addMessage('user', m.content);
    } else if (m.role === 'assistant') {
      if (m.thinking || m.content) {
        const bubble = createAssistantBubble();
        if (m.thinking) bubble.append('thinking', m.thinking);
        if (m.content) bubble.append('content', m.content);
        bubble.finish({ content: m.content || '' });
      }
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      for (const call of calls) {
        const fn = call.function || {};
        const card = createToolCard(fn.name || '(unnamed)', parseArguments(fn.arguments));
        // The result that answered this call: by id (Copilot), else the next unused one by name.
        const j = list.findIndex((r, k) => k > i && !answered.has(k) && r && r.role === 'tool'
          && (call.id ? r.tool_call_id === call.id : r.tool_name === fn.name));
        if (j < 0) { card.cancelled('No result was saved for this call.'); continue; }
        answered.add(j);
        const text = String(list[j].content || '');
        if (/^Error:/.test(text)) card.fail(text.replace(/^Error:\s*/, ''));
        else if (/^(The user (cancelled|stopped)|Not run:)/.test(text)) card.cancelled(text);
        else card.done(text);
      }
    } else if (m.role === 'tool') {
      if (!answered.has(i)) addMessage('note', 'Tool result: ' + String(m.content || '').slice(0, 300));
    } else {
      addMessage(m.role, m.content);
    }
  }
}

function loadChatSession(session) {
  if (session.id !== state.currentSessionId && blockThreadSwitch()) return;
  if (session.id !== state.currentSessionId) logSession('chat', 'Switched to thread "' + (session.title || 'Untitled') + '".');
  state.currentSessionId = session.id;
  state.messages = [...session.messages];
  state.threadUsage = session.usage || null;
  renderUsageBar();

  els.chat.textContent = '';
  replayConversation(session.messages);

  renderChatHeader();
  setChatSubView('chat');
}

function setChatSubView(subView) {
  state.chatSubView = subView;
  renderChatHeader();
  if (subView === 'threads') {
    if (els.chatThreadsView) els.chatThreadsView.hidden = false;
    if (els.chatActiveView) els.chatActiveView.hidden = true;
    if (els.composer) els.composer.hidden = true;
    renderChatThreadsView();
  } else {
    if (els.chatThreadsView) els.chatThreadsView.hidden = true;
    if (els.chatActiveView) els.chatActiveView.hidden = false;
    if (els.composer) els.composer.hidden = false;
  }
}

function renderChatThreadsView() {
  if (!els.chatThreadsList) return;
  els.chatThreadsList.textContent = '';

  saveCurrentChatSession();

  let domain = '';
  try {
    if (state.tabUrl) domain = new URL(state.tabUrl).hostname;
  } catch (_) { /* invalid url */ }

  const sessions = (state.chatSessions || []).filter((s) => !domain || s.domain === domain || (s.url && s.url.includes(domain)));

  if (sessions.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.style.padding = '24px 12px';
    const h1 = document.createElement('h1');
    h1.style.fontSize = '15px';
    h1.textContent = 'No past conversations for this page';
    const p = document.createElement('p');
    p.textContent = 'Click "➕ New Chat" to start a thread on this page.';
    empty.append(h1, p);
    els.chatThreadsList.appendChild(empty);
    return;
  }

  for (const s of sessions) {
    const card = document.createElement('div');
    card.className = 'thread-card';
    if (s.id === state.currentSessionId) card.classList.add('is-active');

    const info = document.createElement('div');
    info.className = 'thread-card__info';

    const titleEl = document.createElement('div');
    titleEl.className = 'thread-card__title';
    titleEl.textContent = s.title || 'Untitled Thread';
    titleEl.title = 'Double-click to rename';
    titleEl.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      renameSessionInline(titleEl, s, 'thread-card__rename', renderChatThreadsView);
    });

    const metaEl = document.createElement('div');
    metaEl.className = 'thread-card__meta';
    const msgCount = (s.messages || []).filter((m) => m.role !== 'system').length;
    const time = new Date(s.updatedAt || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    // The domain is what makes a thread recognizable once you have several from
    // different pages; it has been stored all along but never shown.
    if (s.domain) {
      const domainEl = document.createElement('span');
      domainEl.className = 'thread-card__domain';
      domainEl.textContent = s.domain;
      metaEl.append(domainEl, document.createTextNode(` · ${msgCount} msg${msgCount === 1 ? '' : 's'} · ${time}`));
    } else {
      metaEl.textContent = `${msgCount} msg${msgCount === 1 ? '' : 's'} · ${time}`;
    }

    const recCount = (state.recordingsIndex || []).filter((r) => r.sessionId === s.id).length;
    const errCount = (state.pageConsoleHistory || []).filter((e) => e.sessionId === s.id && e.level !== 'warn').length;
    const totalTok = s.usage ? ((s.usage.input || 0) + (s.usage.output || 0)) : 0;
    if (recCount || errCount || totalTok) {
      const badges = document.createElement('span');
      badges.className = 'thread-card__badges';
      if (recCount) {
        const p = document.createElement('span');
        p.className = 'thread-pill thread-pill--rec';
        p.textContent = `🎬 ${recCount}`;
        badges.appendChild(p);
      }
      if (totalTok && DR) {
        const p = document.createElement('span');
        p.className = 'thread-pill';
        p.textContent = `📊 ${DR.formatCompact(totalTok)}`;
        badges.appendChild(p);
      }
      if (errCount) {
        const p = document.createElement('span');
        p.className = 'thread-pill thread-pill--err';
        p.textContent = `⚠️ ${errCount}`;
        badges.appendChild(p);
      }
      metaEl.appendChild(badges);
    }

    info.append(titleEl, metaEl);

    const debugBtn = document.createElement('button');
    debugBtn.type = 'button';
    debugBtn.className = 'thread-card__debug';
    debugBtn.textContent = '🩺';
    debugBtn.title = 'Open Debug Dashboard for this conversation';
    debugBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      openDebugDashboard(s.id);
    });

    const genBtn = document.createElement('button');
    genBtn.type = 'button';
    genBtn.className = 'thread-card__gen';
    genBtn.textContent = '✨';
    genBtn.title = 'Name this conversation with the model';
    genBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      generateSessionTitle(s, genBtn);
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'thread-card__del';
    delBtn.textContent = '🗑';
    delBtn.title = 'Delete thread';
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (state.currentSessionId === s.id && blockThreadSwitch()) return;
      state.chatSessions = state.chatSessions.filter((item) => item.id !== s.id);
      chrome.storage.local.set({ chatSessions: state.chatSessions });
      if (state.currentSessionId === s.id) {
        // A fresh id too, or the next message re-creates the thread that was just deleted.
        state.currentSessionId = 'session-' + Date.now();
        resetConversation();
      }
      renderChatThreadsView();
    });

    const actions = document.createElement('div');
    actions.className = 'thread-card__actions';
    actions.append(debugBtn, genBtn, delBtn);

    card.append(info, actions);
    card.addEventListener('click', () => loadChatSession(s));
    els.chatThreadsList.appendChild(card);
  }
}

if (els.chatBackBtn) {
  els.chatBackBtn.addEventListener('click', () => setChatSubView('threads'));
}

if (els.chatNewBtn) {
  els.chatNewBtn.addEventListener('click', startNewSession);
}

if (els.threadsNewBtn) {
  els.threadsNewBtn.addEventListener('click', startNewSession);
}

if (els.catalogActive) {
  els.catalogActive.addEventListener('click', () => setTab('settings'));
}

if (els.chatThreadTitle) {
  els.chatThreadTitle.addEventListener('dblclick', () => {
    const session = currentSession();
    if (!session) {
      showStatus('Send a message first: an empty conversation has nothing to name yet.');
      return;
    }
    renameSessionInline(els.chatThreadTitle, session, 'chat-header__rename', renderChatHeader);
  });
}

function normalizeMaxSteps(value) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 1000) : DEFAULT_MAX_TOOL_STEPS;
}
function syncLimitControls() {
  if (els.maxRoundsInput) els.maxRoundsInput.disabled = !state.limitRounds;
}
if (els.submitFormsToggle) {
  els.submitFormsToggle.addEventListener('change', () => {
    state.submitForms = els.submitFormsToggle.checked;
    chrome.storage.local.set({ submitForms: state.submitForms });
  });
}
if (els.autoRecordReplayToggle) {
  els.autoRecordReplayToggle.addEventListener('change', () => {
    state.autoRecordReplay = els.autoRecordReplayToggle.checked;
    chrome.storage.local.set({ autoRecordReplay: state.autoRecordReplay });
  });
}
if (els.ollamaDisableThinkingToggle) {
  els.ollamaDisableThinkingToggle.addEventListener('change', () => {
    state.ollamaDisableThinking = els.ollamaDisableThinkingToggle.checked;
    chrome.storage.local.set({ ollamaDisableThinking: state.ollamaDisableThinking });
  });
}

if (els.limitRoundsToggle) {
  els.limitRoundsToggle.addEventListener('change', () => {
    state.limitRounds = els.limitRoundsToggle.checked;
    chrome.storage.local.set({ limitRounds: state.limitRounds });
    syncLimitControls();
  });
}
if (els.maxRoundsInput) {
  els.maxRoundsInput.addEventListener('change', () => {
    state.maxToolSteps = normalizeMaxSteps(els.maxRoundsInput.value);
    els.maxRoundsInput.value = state.maxToolSteps;
    chrome.storage.local.set({ maxToolSteps: state.maxToolSteps });
  });
}

function bindRecordingSetting(el, key, read) {
  if (!el) return;
  el.addEventListener('change', () => {
    state[key] = read(el);
    chrome.storage.local.set({ [key]: state[key] });
    if (key === 'recordSession' || key === 'recordMode') recordingDeclined = false;
    if (key === 'showVirtualCursor' && !state.showVirtualCursor) bridge('hud', { phase: 'goal', text: '' });
    syncRecordingControls();
  });
}
function syncRecordingControls() {
  const off = !state.recordSession;
  if (els.recordQuality) els.recordQuality.disabled = off;
  if (els.recordMode) els.recordMode.disabled = off;
  if (els.overlayCorner) els.overlayCorner.disabled = !state.showVirtualCursor;
  updateRecButton();
}
bindRecordingSetting(els.recordSessionToggle, 'recordSession', (el) => el.checked);
bindRecordingSetting(els.showCursorToggle, 'showVirtualCursor', (el) => el.checked);
bindRecordingSetting(els.recordQuality, 'recordQuality', (el) => el.value);
bindRecordingSetting(els.recordMode, 'recordMode', (el) => el.value);
bindRecordingSetting(els.overlayCorner, 'overlayCorner', (el) => el.value);

els.confirmTools.addEventListener('change', () => {
  chrome.storage.local.set({ confirmTools: els.confirmTools.checked });
});

chrome.tabs.onActivated.addListener(() => detectPageToolsTwice());
// Coming back to the panel after it was hidden: the active tab may have moved
// on without us.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) detectPageTools();
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (tabId === state.tabId && changeInfo.status === 'complete') detectPageTools();
});
chrome.runtime.onMessage.addListener((message) => {
  if (!message) return;
  if (message.type === 'REC_ENDED') {
    captureEndedOnItsOwn(null);
    return;
  }
  if (message.type === 'PAGE_LOG') {
    const entry = message.entry || {};
    const level = entry.level === 'warn' ? 'warn' : 'error';
    const text = String(entry.text || '');
    if (message.tabId === (sessionLog && sessionLog.tabId)) {
      logSession(level, text, entry.t);
    }
    if (turnWatch && message.tabId === turnWatch.tabId && turnWatch.pageErrors.length < TURN_ERRORS_MAX) {
      turnWatch.pageErrors.push({ level, text });
    }
    if (message.tabId === state.tabId || (turnWatch && message.tabId === turnWatch.tabId)) {
      state.pageConsoleHistory = [
        ...(state.pageConsoleHistory || []),
        {
          sessionId: state.currentSessionId,
          at: entry.t || Date.now(),
          tabId: message.tabId,
          level,
          text: text.slice(0, 1500),
        },
      ].slice(-200);
      chrome.storage.local.set({ pageConsoleHistory: state.pageConsoleHistory }).catch(() => {});
    }
    return;
  }
  if (message.type === 'tools-changed' && message.tabId === state.tabId) {
    detectPageTools();
    return;
  }
  // The service worker tells us the front tab changed. It knows before we do,
  // and by the time it says so its bridge to that tab is reachable.
  // Auth runs in the service worker, whose console the panel cannot see.
  if (message.type === 'BG_LOG') {
    appendLog(message.level || 'INFO', message.message);
    return;
  }
  if (message.type === 'active-tab') {
    if (state.isDetached) {
      if (message.tabId) {
        chrome.tabs.get(message.tabId).then((t) => {
          if (t && t.url && !t.url.startsWith('chrome-extension://')) {
            state.targetTabId = t.id;
            detectPageToolsTwice();
          }
        }).catch(() => {});
      }
      return;
    }
    if (message.windowId != null && state.windowId != null
        && message.windowId !== state.windowId) {
      return; // another window's side panel owns that one
    }
    detectPageToolsTwice();
  }
});

// --- GitHub Copilot Device Flow Auth Controller -----------------------------

function renderCopilotStatus() {
  if (!els.copilotStatusBox) return;

  if (state.copilotConnected) {
    if (els.copilotDisconnectedView) els.copilotDisconnectedView.hidden = true;
    if (els.copilotPendingView) els.copilotPendingView.hidden = true;
    if (els.copilotConnectedView) els.copilotConnectedView.hidden = false;
    if (els.copilotErrorMsg) els.copilotErrorMsg.hidden = true;
    if (!state.copilotQuota) loadCopilotQuota();
  } else if (state.copilotDeviceCode) {
    if (els.copilotDisconnectedView) els.copilotDisconnectedView.hidden = true;
    if (els.copilotPendingView) els.copilotPendingView.hidden = false;
    if (els.copilotConnectedView) els.copilotConnectedView.hidden = true;
  } else {
    if (els.copilotDisconnectedView) els.copilotDisconnectedView.hidden = false;
    if (els.copilotPendingView) els.copilotPendingView.hidden = true;
    if (els.copilotConnectedView) els.copilotConnectedView.hidden = true;
  }
}

const QUOTA_STALE_MS = 60 * 1000;

/**
 * The line under the composer: the Copilot allowance (only with a Copilot model) and the
 * open thread's tokens. Derived from state on every call, never written from one place:
 * the quota, the model and the thread each change on their own.
 */
function renderUsageBar() {
  if (!els.usageBar) return;
  const Copilot = globalThis.__WebMCPCopilotService;
  const isCopilot = Boolean(state.model && state.model.startsWith('copilot:'));
  const bar = isCopilot && Copilot ? Copilot.quotaBar(state.copilotQuota) : null;
  els.usageQuota.hidden = !bar;
  if (bar) {
    els.usageQuotaText.textContent = bar.text;
    const hasBar = bar.percentLeft !== null;
    els.usageQuotaFill.parentElement.hidden = !hasBar;
    if (hasBar) {
      els.usageQuotaFill.style.width = bar.percentLeft.toFixed(1) + '%';
      els.usageQuotaFill.dataset.level = bar.level;
    }
    els.usageQuota.title = 'Monthly usage: ' + (Copilot.formatCopilotQuota(state.copilotQuota) || 'no figures')
      + (state.copilotQuota.plan ? ' \u00b7 plan ' + state.copilotQuota.plan : '') + '\nClick to open Settings.';
  }
  const tokens = U.formatThreadUsage(state.threadUsage);
  els.usageTokens.hidden = !tokens;
  els.usageTokens.textContent = tokens;
  els.usageBar.hidden = !bar && !tokens;
}

/**
 * The monthly allowance, asked of GitHub (see fetchCopilotQuota() in background.js). Resolves
 * to the parsed quota or null: a failure here must never get in the way of chatting.
 */
async function loadCopilotQuota() {
  const Copilot = globalThis.__WebMCPCopilotService;
  if (!state.copilotConnected || !Copilot) return null;
  const answer = await chrome.runtime.sendMessage({ type: 'COPILOT_QUOTA' }).catch((err) => ({ error: String(err) }));
  if (!answer || !answer.success) {
    if (els.copilotQuota) els.copilotQuota.textContent = 'Monthly usage unavailable: ' + ((answer && answer.error) || 'no answer');
    return null;
  }
  const quota = Copilot.parseCopilotQuota(answer.raw);
  state.copilotQuota = quota;
  state.copilotQuotaAt = Date.now();
  renderUsageBar();
  if (els.copilotQuota) {
    els.copilotQuota.textContent = quota
      ? 'Monthly usage: ' + (Copilot.formatCopilotQuota(quota) || 'no figures reported') + (quota.plan ? ' · plan ' + quota.plan : '')
      : 'Monthly usage: GitHub reported no quota for this account.';
  }
  return quota;
}

if (els.copilotQuotaRefresh) els.copilotQuotaRefresh.addEventListener('click', () => loadCopilotQuota());

function showCopilotError(message) {
  if (els.copilotErrorMsg) {
    els.copilotErrorMsg.textContent = message;
    els.copilotErrorMsg.hidden = false;
  }
  console.error('[Copilot] ' + message);
}

async function checkCopilotStatus() {
  const stored = await chrome.storage.local.get(['github_oauth_token', 'copilot_session_token']);
  if (!stored.github_oauth_token) {
    state.copilotConnected = false;
    renderCopilotStatus();
    renderModelOptions();
    return;
  }

  // The GitHub token outlives the Copilot session token, which expires in
  // ~25 minutes. Holding only the former is the normal state after a while, not
  // a disconnection: try the exchange before declaring us logged out.
  if (!stored.copilot_session_token) {
    const tokenRes = await new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'GET_OR_REFRESH_COPILOT_TOKEN', forceRefresh: true }, resolve);
    });
    if (!tokenRes || !tokenRes.success || !tokenRes.token) {
      state.copilotConnected = false;
      renderCopilotStatus();
      renderModelOptions();
      showCopilotError((tokenRes && tokenRes.error) || 'The stored GitHub token could not be exchanged for a Copilot session.');
      return;
    }
  }

  state.copilotConnected = true;
  renderCopilotStatus();
  await fetchRemoteCopilotModels();
}

async function startCopilotFlow() {
  if (els.copilotErrorMsg) els.copilotErrorMsg.hidden = true;
  if (els.copilotConnectBtn) els.copilotConnectBtn.disabled = true;

  try {
    const res = await new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'START_COPILOT_AUTH' }, resolve);
    });

    if (!res || !res.success) {
      throw new Error((res && res.error) || 'Failed to start GitHub device flow.');
    }

    state.copilotDeviceCode = res.device_code;
    state.copilotDeviceExpiresAt = Date.now() + ((res.expires_in || 900) * 1000);
    console.log('[Copilot] Device flow started. Enter ' + res.user_code + ' at ' + (res.verification_uri || 'https://github.com/login/device'));
    if (els.copilotUserCode) els.copilotUserCode.textContent = res.user_code;
    if (els.copilotVerifyLink) els.copilotVerifyLink.href = res.verification_uri || 'https://github.com/login/device';

    renderCopilotStatus();

    chrome.tabs.create({ url: res.verification_uri || 'https://github.com/login/device' }).catch(() => {});

    pollCopilotFlow(res.device_code, res.interval || 5);
  } catch (err) {
    showCopilotError(String(err.message || err));
  } finally {
    if (els.copilotConnectBtn) els.copilotConnectBtn.disabled = false;
  }
}

function cancelCopilotFlow() {
  if (state.copilotPollingTimer) {
    clearTimeout(state.copilotPollingTimer);
    state.copilotPollingTimer = null;
  }
  state.copilotDeviceCode = null;
  state.copilotDeviceExpiresAt = 0;
  renderCopilotStatus();
}

function pollCopilotFlow(deviceCode, intervalSec) {
  if (state.copilotPollingTimer) clearTimeout(state.copilotPollingTimer);

  state.copilotPollingTimer = setTimeout(async () => {
    if (!state.copilotDeviceCode || state.copilotDeviceCode !== deviceCode) return;

    if (state.copilotDeviceExpiresAt && Date.now() > state.copilotDeviceExpiresAt) {
      cancelCopilotFlow();
      showCopilotError('The device code expired before GitHub authorized it. Press Connect to get a new one.');
      return;
    }

    const res = await new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'POLL_COPILOT_AUTH', device_code: deviceCode }, resolve);
    });

    // res.success only says the worker answered. Whether GitHub is done is
    // res.status: 'pending' | 'success' | 'error'.
    if (!res || !res.success) {
      cancelCopilotFlow();
      showCopilotError((res && res.error) || 'The service worker did not answer the polling request.');
      return;
    }

    if (res.status === 'pending') {
      const wait = (res.interval || intervalSec) + (res.error === 'slow_down' ? 5 : 0);
      if (els.copilotPollingText) {
        els.copilotPollingText.textContent = res.error === 'slow_down'
          ? 'GitHub asked us to slow down; retrying in ' + wait + 's…'
          : 'Waiting for GitHub approval…';
      }
      pollCopilotFlow(deviceCode, wait);
      return;
    }

    if (res.status !== 'success') {
      cancelCopilotFlow();
      showCopilotError(res.error_description || res.error || 'Authorization failed.');
      return;
    }

    cancelCopilotFlow();
    state.copilotConnected = true;
    if (els.copilotErrorMsg) els.copilotErrorMsg.hidden = true;
    console.log('[Copilot] Device flow completed; session token stored.');
    renderCopilotStatus();
    await fetchRemoteCopilotModels();
    fetchLocalModels();
  }, intervalSec * 1000);
}

async function disconnectCopilot() {
  await new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'REVOKE_COPILOT_AUTH' }, resolve);
  });
  state.copilotConnected = false;
  state.copilotModels = [];
  state.copilotQuota = null;
  renderCopilotStatus();
  renderModelOptions();
}

if (els.copilotConnectBtn) {
  els.copilotConnectBtn.addEventListener('click', startCopilotFlow);
}
if (els.copilotCancelBtn) {
  els.copilotCancelBtn.addEventListener('click', cancelCopilotFlow);
}
if (els.copilotDisconnectBtn) {
  els.copilotDisconnectBtn.addEventListener('click', disconnectCopilot);
}
if (els.copilotCopyCodeBtn) {
  els.copilotCopyCodeBtn.addEventListener('click', () => {
    if (els.copilotUserCode && els.copilotUserCode.textContent) {
      navigator.clipboard.writeText(els.copilotUserCode.textContent.trim());
      els.copilotCopyCodeBtn.textContent = '✔ Copied!';
      setTimeout(() => {
        if (els.copilotCopyCodeBtn) els.copilotCopyCodeBtn.textContent = '📋 Copy Code';
      }, 2000);
    }
  });
}

// --- Bootstrap -------------------------------------------------------------

(async function init() {
  try {
    const window_ = await chrome.windows.getCurrent();
    state.windowId = window_ ? window_.id : null;
  } catch (_) { /* fall back to reacting to every window */ }

  await checkCopilotStatus();
  if (els.usageQuota) els.usageQuota.addEventListener('click', () => setTab('settings'));

  const stored = await chrome.storage.local.get([
    'confirmTools',
    'activeTab',
    'autoSuggest',
    'sendOnChipClick',
    'limitRounds',
    'submitForms',
    'autoRecordReplay',
    'ollamaDisableThinking',
    'maxToolSteps',
    'recordSession',
    'showVirtualCursor',
    'recordQuality',
    'recordMode',
    'overlayCorner',
    'resetChatOnTabSwitch',
    'catalogSourceMode',
    'catalogLocalName',
    'catalogUrl',
    'catalogToken',
    'catalogSyncedAt',
    'webmcp_catalog_cache',
    'webmcp_recordings_v1',
    'chatSessions',
    'agentTrace',
    'recordingsIndex',
    'pageConsoleHistory',
    'updateCheckCache',
    'dismissedUpdateVersion',
  ]);

  state.chatSessions = Array.isArray(stored.chatSessions) ? stored.chatSessions : [];
  state.agentTrace = Array.isArray(stored.agentTrace) ? stored.agentTrace : [];
  state.recordingsIndex = Array.isArray(stored.recordingsIndex) ? stored.recordingsIndex : [];
  state.pageConsoleHistory = Array.isArray(stored.pageConsoleHistory) ? stored.pageConsoleHistory : [];
  state.deterministicRecordings = (stored.webmcp_recordings_v1 && typeof stored.webmcp_recordings_v1 === 'object' && !Array.isArray(stored.webmcp_recordings_v1))
    ? stored.webmcp_recordings_v1 : {};
  state.updateCheckCache = stored.updateCheckCache || null;
  state.dismissedUpdateVersion = stored.dismissedUpdateVersion || '';
  els.confirmTools.checked = Boolean(stored.confirmTools);
  state.autoSuggest = Boolean(stored.autoSuggest);
  state.limitRounds = stored.limitRounds !== false;
  state.submitForms = stored.submitForms === true;
  if (els.submitFormsToggle) els.submitFormsToggle.checked = state.submitForms;
  state.autoRecordReplay = stored.autoRecordReplay !== false;
  if (els.autoRecordReplayToggle) els.autoRecordReplayToggle.checked = state.autoRecordReplay;
  state.ollamaDisableThinking = stored.ollamaDisableThinking === true;
  if (els.ollamaDisableThinkingToggle) els.ollamaDisableThinkingToggle.checked = state.ollamaDisableThinking;
  state.maxToolSteps = normalizeMaxSteps(stored.maxToolSteps);
  if (els.limitRoundsToggle) els.limitRoundsToggle.checked = state.limitRounds;
  if (els.maxRoundsInput) els.maxRoundsInput.value = state.maxToolSteps;
  syncLimitControls();
  state.recordSession = Boolean(stored.recordSession);
  // On unless the user turned it off: it is useful live, not only when recording.
  state.showVirtualCursor = stored.showVirtualCursor !== false;
  state.recordQuality = stored.recordQuality || 'standard';
  if (els.recordSessionToggle) els.recordSessionToggle.checked = state.recordSession;
  if (els.showCursorToggle) els.showCursorToggle.checked = state.showVirtualCursor;
  state.recordMode = stored.recordMode === 'session' ? 'session' : 'turn';
  if (els.recordMode) els.recordMode.value = state.recordMode;
  state.overlayCorner = ['top-right', 'top-left', 'bottom-right', 'bottom-left'].includes(stored.overlayCorner)
    ? stored.overlayCorner : 'top-right';
  if (els.overlayCorner) els.overlayCorner.value = state.overlayCorner;
  if (els.recordQuality) els.recordQuality.value = state.recordQuality;
  syncRecordingControls();
  renderRecordingsFolder();
  if (els.autoSuggestToggle) els.autoSuggestToggle.checked = state.autoSuggest;
  state.sendOnChipClick = Boolean(stored.sendOnChipClick);
  if (els.sendOnChipToggle) els.sendOnChipToggle.checked = state.sendOnChipClick;
  state.resetChatOnTabSwitch = Boolean(stored.resetChatOnTabSwitch);
  if (els.resetChatOnTabToggle) els.resetChatOnTabToggle.checked = state.resetChatOnTabSwitch;

  state.catalogSourceMode = stored.catalogSourceMode || 'none';
  state.catalogLocalName = stored.catalogLocalName || '';
  state.catalogUrl = stored.catalogUrl || '';
  state.catalogToken = stored.catalogToken || '';
  state.catalogSyncedAt = stored.catalogSyncedAt || 0;

  if (els.catalogRemoteFields) els.catalogRemoteFields.hidden = state.catalogSourceMode !== 'remote';
  if (els.catalogLocalFields) els.catalogLocalFields.hidden = state.catalogSourceMode !== 'local';

  if (els.catalogSourceRemote && state.catalogSourceMode === 'remote') {
    els.catalogSourceRemote.checked = true;
  } else if (els.catalogSourceLocal && state.catalogSourceMode === 'local') {
    els.catalogSourceLocal.checked = true;
  } else if (els.catalogSourceDemo && state.catalogSourceMode === 'demo') {
    els.catalogSourceDemo.checked = true;
  } else if (els.catalogSourceNone) {
    els.catalogSourceNone.checked = true;
  }

  if (els.catalogLocalFilename) {
    els.catalogLocalFilename.textContent = state.catalogLocalName || 'No file selected';
  }
  if (els.catalogUrl) els.catalogUrl.value = state.catalogUrl;
  if (els.catalogToken) els.catalogToken.value = state.catalogToken;

  if (stored.webmcp_catalog_cache) {
    state.catalogData = stored.webmcp_catalog_cache;
  } else if (state.catalogSourceMode === 'demo' && C) {
    state.catalogData = JSON.parse(JSON.stringify(C.DEMO_SAMPLE_CATALOG));
  } else if (C) {
    state.catalogData = C.EMPTY_CATALOG;
  }
  if (state.catalogData && Array.isArray(state.catalogData.rules) && state.catalogData.rules.length) {
    state.selectedSuiteId = state.catalogData.rules[0].id;
  }
  await hydrateEmbeddedRecordings(state.catalogData);
  if (state.catalogSourceMode === 'demo' && C) {
    await hydrateEmbeddedRecordings(C.DEMO_SAMPLE_CATALOG);
  }

  renderCatalogStatus();
  renderCatalogRulesInspector();
  renderChatHeader();
  setTab(stored.activeTab || 'chat');

  await loadHistory();
  await fetchLocalModels();
  await detectPageTools();
  renderUpdateUi();
  checkForUpdates({ force: false });
  els.input.focus();
})();

// --- Extension Release Update Checker ---------------------------------------

function currentManifestVersion() {
  try {
    return (chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest().version) || '0.0.0';
  } catch (_) {
    return '0.0.0';
  }
}

function renderUpdateUi(errorMessage = '') {
  if (!UC) return;
  const current = currentManifestVersion();
  if (els.appVersionLabel) els.appVersionLabel.textContent = 'v' + current;

  const cache = state.updateCheckCache;
  const latest = cache && cache.latest ? cache.latest : null;
  const available = Boolean(latest && UC.isNewerVersion(latest.version, current));

  if (els.updateBanner) {
    const dismissed = Boolean(latest && state.dismissedUpdateVersion === latest.version);
    els.updateBanner.hidden = !available || dismissed;
    if (available && !dismissed && latest) {
      els.updateBannerText.textContent = `⬆ Update available: v${latest.version} (you have v${current})`;
      if (els.updateDownloadLink) {
        els.updateDownloadLink.href = latest.zipUrl || latest.htmlUrl || UC.RELEASES_PAGE_URL;
        els.updateDownloadLink.hidden = false;
      }
      if (els.updateReleaseLink) {
        els.updateReleaseLink.href = latest.htmlUrl || UC.RELEASES_PAGE_URL;
      }
    }
  }

  if (els.updateStatusText) {
    if (errorMessage) {
      els.updateStatusText.textContent = 'Check failed: ' + errorMessage;
    } else if (available && latest) {
      els.updateStatusText.textContent = `Update available: v${latest.version} (unzip & Reload in chrome://extensions)`;
    } else if (cache && cache.checkedAt) {
      const when = new Date(cache.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      els.updateStatusText.textContent = `Up to date (v${current}) · checked ${when}`;
    } else {
      els.updateStatusText.textContent = `Installed: v${current}`;
    }
  }

  if (els.updateSettingsLink) {
    els.updateSettingsLink.hidden = !available || !latest;
    if (available && latest) {
      els.updateSettingsLink.href = latest.zipUrl || latest.htmlUrl || UC.RELEASES_PAGE_URL;
      els.updateSettingsLink.textContent = `⬇ v${latest.version} (.zip)`;
    }
  }
}

async function checkForUpdates({ force = false } = {}) {
  if (!UC) return;
  const now = Date.now();
  if (!UC.shouldFetchUpdate(state.updateCheckCache, now, force)) {
    renderUpdateUi();
    return;
  }
  if (force && els.updateCheckBtn) {
    els.updateCheckBtn.disabled = true;
    els.updateCheckBtn.textContent = 'Checking…';
  }
  try {
    const res = await UC.checkLatestRelease(fetch, currentManifestVersion());
    if (res.ok && res.latest) {
      state.updateCheckCache = { checkedAt: Date.now(), latest: res.latest };
      await chrome.storage.local.set({ updateCheckCache: state.updateCheckCache }).catch(() => {});
      renderUpdateUi();
    } else if (force) {
      renderUpdateUi(res.error || 'Unknown error');
    } else {
      renderUpdateUi();
    }
  } finally {
    if (force && els.updateCheckBtn) {
      els.updateCheckBtn.disabled = false;
      els.updateCheckBtn.textContent = '🔄 Check now';
    }
  }
}

if (els.updateCheckBtn) {
  els.updateCheckBtn.addEventListener('click', () => checkForUpdates({ force: true }));
}

if (els.updateDismissBtn) {
  els.updateDismissBtn.addEventListener('click', async () => {
    const latest = state.updateCheckCache && state.updateCheckCache.latest;
    if (!latest) return;
    state.dismissedUpdateVersion = latest.version;
    await chrome.storage.local.set({ dismissedUpdateVersion: latest.version }).catch(() => {});
    renderUpdateUi();
  });
}

// --- Logs & Debug System ---------------------------------------------------

const logLines = [];
const extensionLogEntries = [];

function appendLog(type, message) {
  const now = Date.now();
  const time = new Date(now).toLocaleTimeString();
  const line = `[${time}] [${type}] ${message}\n`;
  logLines.push(line);
  if (logLines.length > 300) logLines.shift();
  extensionLogEntries.push({
    sessionId: state.currentSessionId || null,
    at: now,
    line: line.trimEnd(),
  });
  if (extensionLogEntries.length > 400) extensionLogEntries.shift();
  if (els.logsOutput) {
    els.logsOutput.textContent = logLines.join('');
    els.logsOutput.scrollTop = els.logsOutput.scrollHeight;
  }
}

const rawLog = console.log;
const rawWarn = console.warn;
const rawError = console.error;

console.log = function (...args) {
  rawLog.apply(console, args);
  const msg = args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
  appendLog('INFO', msg);
};

console.warn = function (...args) {
  rawWarn.apply(console, args);
  const msg = args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
  appendLog('WARN', msg);
};

console.error = function (...args) {
  rawError.apply(console, args);
  const msg = args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
  appendLog('ERROR', msg);
};

if (els.chatDebugBtn) {
  els.chatDebugBtn.addEventListener('click', () => openDebugDashboard(state.currentSessionId));
}

if (els.openDebugDashboardBtn) {
  els.openDebugDashboardBtn.addEventListener('click', () => openDebugDashboard(state.currentSessionId));
}

if (els.traceCopyBtn) {
  els.traceCopyBtn.addEventListener('click', async () => {
    const text = AT.formatTrace(state.agentTrace) || 'No agent turns recorded yet.';
    try {
      await navigator.clipboard.writeText(text);
      els.traceCopyBtn.textContent = '\u2714 Copied!';
    } catch (_) {
      appendLog('INFO', 'Agent trace:\n' + text);
      els.traceCopyBtn.textContent = 'Shown below';
    }
    setTimeout(() => { if (els.traceCopyBtn) els.traceCopyBtn.textContent = '\u{1F9ED} Copy agent trace'; }, 1600);
  });
}

if (els.logsCopyBtn) {
  els.logsCopyBtn.addEventListener('click', () => {
    if (els.logsOutput) {
      navigator.clipboard.writeText(els.logsOutput.textContent);
      els.logsCopyBtn.textContent = '✔ Copied!';
      setTimeout(() => {
        if (els.logsCopyBtn) els.logsCopyBtn.textContent = '📋 Copy Logs';
      }, 1500);
    }
  });
}

if (els.logsClearBtn) {
  els.logsClearBtn.addEventListener('click', () => {
    logLines.length = 0;
    extensionLogEntries.length = 0;
    if (els.logsOutput) els.logsOutput.textContent = 'Logs cleared.\n';
    chrome.storage.local.set({ extensionLogs: [] }).catch(() => {});
  });
}
