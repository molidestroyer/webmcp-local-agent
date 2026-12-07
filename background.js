/**
 * WebMCP Local Agent - background.js (MV3 service worker)
 *
 * Routes side panel requests to each tab's content script and keeps the
 * tabId -> port map. Also opens the side panel when the toolbar icon is clicked.
 */

const BRIDGE_TIMEOUT_MS = 35000;
const BADGE_COLOR = '#10B981';
// The page registers its tools a moment after the bridge connects.
const BADGE_SETTLE_MS = 800;
// A worker restart wipes `ports`; the content scripts reconnect ~1s later.
const PORT_WAIT_ATTEMPTS = 40;
const PORT_WAIT_STEP_MS = 50;

/** @type {Map<number, chrome.runtime.Port>} */
const ports = new Map();
/** @type {Map<string, (message: object) => void>} */
const waiting = new Map();
let seq = 0;

function enableSidePanelOnActionClick() {
  if (!chrome.sidePanel || !chrome.sidePanel.setPanelBehavior) return;
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

enableSidePanelOnActionClick();
chrome.runtime.onInstalled.addListener(enableSidePanelOnActionClick);

// --- Toolbar badge ---------------------------------------------------------

/** The hook answers `list` with { tools, errors }; older ones with a bare array. */
function toolCount(result) {
  if (Array.isArray(result)) return result.length;
  if (result && Array.isArray(result.tools)) return result.tools.length;
  return 0;
}

/** Per-tab badge, so switching tabs shows the right count with no extra work. */
function setBadge(tabId, count) {
  chrome.action.setBadgeText({ tabId, text: count > 0 ? String(count) : '' }).catch(() => {});
  if (count > 0) {
    chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLOR }).catch(() => {});
  }
}

/** Asks the page for its tools just to refresh the badge. */
async function refreshBadge(tabId) {
  if (!ports.has(tabId)) return;
  const answer = await bridge(tabId, 'list', null);
  if (answer && !answer.error) setBadge(tabId, toolCount(answer.result));
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // A navigation invalidates whatever we knew about that tab.
  if (changeInfo.status === 'loading') setBadge(tabId, 0);
  else if (changeInfo.status === 'complete') {
    refreshBadge(tabId);
    announceActiveTab(tabId, null);
  }
});

/**
 * Tells the side panel which tab is in front now.
 *
 * The panel used to watch chrome.tabs itself, which left it a beat behind: the
 * worker may still be waking up and its port map still empty when the panel
 * asks. Pushing from here — the same shape the upstream inspector uses — means
 * the panel reacts once the bridge is actually reachable.
 */
function announceActiveTab(tabId, windowId) {
  chrome.runtime.sendMessage({ type: 'active-tab', tabId, windowId }).catch(() => {});
}

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  refreshBadge(tabId);
  announceActiveTab(tabId, windowId);
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'webmcp-bridge') return;
  const tabId = port.sender && port.sender.tab && port.sender.tab.id;
  if (typeof tabId !== 'number') return;

  ports.set(tabId, port);
  // A navigation builds a fresh page-hook with capturing off; switch it back on.
  if (tabId === consoleCaptureTab) bridge(tabId, 'console-capture', { enabled: true }).catch(() => {});
  // Badge the icon without waiting for the side panel to be opened.
  setTimeout(() => refreshBadge(tabId), BADGE_SETTLE_MS);

  port.onMessage.addListener((message) => {
    if (!message) return;
    if (message.type === 'response') {
      const resolver = waiting.get(message.id);
      if (resolver) {
        waiting.delete(message.id);
        resolver(message);
      }
    } else if (message.type === 'event' && message.event === 'tools-changed') {
      refreshBadge(tabId);
      chrome.runtime.sendMessage({ type: 'tools-changed', tabId }).catch(() => {});
    } else if (message.type === 'event' && message.event === 'console' && tabId === consoleCaptureTab) {
      chrome.runtime.sendMessage({ type: 'PAGE_LOG', tabId, entry: message.entry }).catch(() => {});
    }
  });

  port.onDisconnect.addListener(() => {
    if (ports.get(tabId) === port) ports.delete(tabId);
  });
});

/**
 * Injects the hook and the bridge into tabs that were already open before the
 * extension was installed or reloaded. Relies on activeTab, granted when the
 * user clicks the extension icon.
 */
async function ensureInjected(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['lib/webmcp-schema.js', 'page-hook.js'],
      world: 'MAIN',
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['virtual-cursor.js', 'content.js'],
      world: 'ISOLATED',
    });
  } catch (_) {
    // No activeTab grant for this tab, or an unscriptable page. Failing here is
    // NOT a reason to give up: this map lives in the service worker's memory,
    // so a worker restart empties it while the content scripts are still alive.
    // They notice their port died and reconnect about a second later, and
    // waiting for that is the difference between "0 tools until you press
    // refresh" and it just working.
  }

  for (let attempt = 0; attempt < PORT_WAIT_ATTEMPTS; attempt++) {
    if (ports.has(tabId)) return true;
    await new Promise((resolve) => setTimeout(resolve, PORT_WAIT_STEP_MS));
  }
  return ports.has(tabId);
}

/**
 * Every distinct origin loaded in the tab, subframes included.
 *
 * getTools() with no options only reports the tools of the document it is
 * asked on. Tools registered inside an iframe — which is where a lot of app
 * shells put their forms — need their origin listed explicitly in
 * `fromOrigins`, so gather them all and let the page filter.
 */
async function frameOrigins(tabId) {
  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    const origins = (frames || [])
      .map((frame) => {
        try {
          return new URL(frame.url).origin;
        } catch (_) {
          return null;
        }
      })
      .filter((origin) => origin && origin !== 'null');
    return [...new Set(origins)];
  } catch (_) {
    return [];
  }
}

async function bridge(tabId, action, payload) {
  if (typeof tabId !== 'number') {
    return { result: null, error: 'There is no active tab.' };
  }

  if (action === 'list' && !(payload && payload.fromOrigins)) {
    payload = Object.assign({}, payload, { fromOrigins: await frameOrigins(tabId) });
  }

  if (!ports.has(tabId)) await ensureInjected(tabId);
  const port = ports.get(tabId);
  if (!port) {
    return {
      result: null,
      error: 'Could not connect to the tab. Reload it (F5) and try again. '
        + 'Chrome internal pages and the Chrome Web Store do not allow extensions.',
    };
  }

  const id = Date.now() + '-' + (++seq);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      resolve({ result: null, error: 'The tab did not respond in time.' });
    }, BRIDGE_TIMEOUT_MS);

    waiting.set(id, (message) => {
      clearTimeout(timer);
      const out = { result: message.result, error: message.error || null };
      if (message.meta !== undefined && message.meta !== null) out.meta = message.meta;
      resolve(out);
    });

    try {
      port.postMessage({ type: 'request', id, action, payload });
    } catch (err) {
      clearTimeout(timer);
      waiting.delete(id);
      resolve({ result: null, error: String((err && err.message) || err) });
    }
  });
}


// --- Session recording -----------------------------------------------------

const QUALITY = {
  standard: { fps: 30, bitrate: 2_500_000 },
  high: { fps: 30, bitrate: 6_000_000 },
  smooth: { fps: 60, bitrate: 8_000_000 },
};

/** One recording at a time: the offscreen document holds a single recorder. */
let recording = null; // { tabId, label, fileStem, showCursor }
/** Tab whose cursor the side panel asked for while it records on its own. */
let panelCursorTab = null;
/** Tab whose page console errors the side panel wants while a session records. */
let consoleCaptureTab = null;

async function ensureOffscreen() {
  const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (existing.length) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: 'Record the active tab while the agent runs, when the user enabled it in Settings.',
  });
}

function toOffscreen(message) {
  return chrome.runtime.sendMessage({ target: 'offscreen', ...message });
}

function setCursor(tabId, enabled) {
  return bridge(tabId, 'cursor', { enabled }).catch(() => {});
}

/**
 * tabCapture only works on a tab the extension was "invoked" on (activeTab), and
 * Chrome drops that grant on every navigation or tab switch. When it is missing
 * this throws with `needsPicker`, and the side panel — a real window that still
 * holds the user gesture from pressing Send — opens Chrome's picker and calls back
 * with the stream id. The picker cannot be opened from here: a service worker has
 * no window to anchor it to and it came back empty instantly. Other tabCapture
 * errors propagate untouched.
 */
async function captureStreamId(tabId, picked) {
  if (picked && picked.streamId) return { streamId: picked.streamId, source: picked.source || 'desktop' };
  try {
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    return { streamId, source: 'tab' };
  } catch (err) {
    if (!/not been invoked|activeTab/i.test(String((err && err.message) || err))) throw err;
    diag('INFO', 'tabCapture not granted for this tab; asking the side panel to open the picker.', 'Rec/SW');
    const needs = new Error('tabCapture is not granted for this tab.');
    needs.needsPicker = true;
    throw needs;
  }
}

async function startRecording({ tabId, label, fileStem, quality, showCursor, streamId: pickedId, source: pickedSource }) {
  if (recording) await stopRecording().catch(() => {});
  if (typeof tabId !== 'number') throw new Error('There is no active tab to record.');
  const preset = QUALITY[quality] || QUALITY.standard;
  const { streamId, source } = await captureStreamId(tabId, { streamId: pickedId, source: pickedSource });
  diag('INFO', `Starting capture (source=${source}, id length=${String(streamId || '').length}).`, 'Rec/SW');
  await ensureOffscreen();
  const answer = await toOffscreen({ type: 'REC_START', streamId, source, ...preset });
  if (!answer || !answer.success) throw new Error((answer && answer.error) || 'The recorder did not start.');
  recording = { tabId, label: label || 'session', fileStem: fileStem || null, showCursor: Boolean(showCursor) };
  if (recording.showCursor) await setCursor(tabId, true);
  diag('INFO', `Recording started on tab ${tabId} (${preset.fps} fps).`, 'Rec/SW');
}

async function stopRecording({ download = true } = {}) {
  if (!recording) return { skipped: true };
  const { tabId, label, fileStem, showCursor } = recording;
  recording = null;
  if (showCursor) await setCursor(tabId, false);
  const answer = await toOffscreen({ type: 'REC_STOP' });
  if (!answer || !answer.success) throw new Error((answer && answer.error) || 'The recorder did not stop cleanly.');
  // The panel picks the stem so the video and its .log sit side by side with one name.
  let stem = fileStem && String(fileStem).replace(/[^\w-]+/g, '_').slice(0, 80);
  if (!stem) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    stem = `${stamp}-${String(label).replace(/[^\w-]+/g, '_').slice(0, 40)}`;
  }
  // Give whoever reads the blob (the download, or the panel) time before it is revoked.
  setTimeout(() => chrome.offscreen.closeDocument().catch(() => {}), 60000);
  if (!download) {
    // The panel writes it into the user's recordings folder; the blob URL is same-origin.
    diag('INFO', `Recording ready for the panel (${Math.round(answer.size / 1024)} KB).`, 'Rec/SW');
    return { size: answer.size, url: answer.url, stem };
  }
  const downloadId = await chrome.downloads.download({ url: answer.url, filename: `webmcp-agent/${stem}.webm`, saveAs: false });
  diag('INFO', `Recording saved (${Math.round(answer.size / 1024)} KB).`, 'Rec/SW');
  return { size: answer.size, stem, downloadId };
}

// A navigation wipes the content script's state; put the cursor back.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  const wanted = (recording && recording.tabId === tabId && recording.showCursor) || panelCursorTab === tabId;
  if (changeInfo.status === 'complete' && wanted) {
    setCursor(tabId, true);
  }
});

const COPILOT_CLIENT_ID = 'Iv1.b507a08c87ecfe98';

// Device-flow errors that mean "keep polling"; everything else is terminal.
// Treating them as success is what made the panel report a connection after the
// very first poll, before GitHub had seen the user's code at all.
const COPILOT_PENDING_ERRORS = new Set(['authorization_pending', 'slow_down']);

/**
 * Mirrors a worker-side diagnostic into the side panel's Logs tab.
 *
 * The auth fetches happen here, in the service worker, so their console output
 * lands in the worker's own devtools window and not in the panel. Without this
 * the Logs tab can only ever show half of an auth failure.
 */
function diag(level, message, tag = 'Copilot/SW') {
  const line = `[${tag}] ` + message;
  if (level === 'ERROR') console.error(line);
  else if (level === 'WARN') console.warn(line);
  else console.log(line);
  chrome.runtime.sendMessage({ type: 'BG_LOG', level, message: line }).catch(() => {});
}

/** Reads a response as JSON but keeps the raw body for the error message. */
async function readJson(res, what) {
  const raw = await res.text().catch(() => '');
  try {
    return { data: JSON.parse(raw), raw };
  } catch (_) {
    throw new Error(`${what} did not return JSON (${res.status} ${res.statusText}): ${raw.slice(0, 300)}`);
  }
}

async function startCopilotAuth() {
  const res = await fetch('https://github.com/login/device/code', {
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      client_id: COPILOT_CLIENT_ID,
      scope: 'read:user',
    }),
  });
  const { data } = await readJson(res, 'Device code request');
  // GitHub answers 200 with an { error } body for a bad client_id or an app
  // without device flow enabled, so the status alone proves nothing.
  if (data.error) {
    throw new Error(`Device code request rejected: ${data.error}${data.error_description ? ' - ' + data.error_description : ''}`);
  }
  if (!res.ok || !data.device_code || !data.user_code) {
    throw new Error(`Failed to request device code: ${res.status} ${res.statusText}`);
  }
  diag('INFO', `Device code issued (user_code ${data.user_code}, interval ${data.interval || 5}s, expires in ${data.expires_in || '?'}s).`);
  return {
    device_code: data.device_code,
    user_code: data.user_code,
    verification_uri: data.verification_uri,
    expires_in: data.expires_in,
    interval: data.interval || 5,
  };
}

async function pollCopilotAuth(deviceCode) {
  const res = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      client_id: COPILOT_CLIENT_ID,
      device_code: deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }),
  });
  const { data } = await readJson(res, 'Device flow polling');

  // The three outcomes are distinct on purpose: 'pending' keeps the panel
  // polling, 'error' stops it with a message, and 'success' is the only one
  // that may flip the UI to connected.
  if (data.error) {
    const pending = COPILOT_PENDING_ERRORS.has(data.error);
    diag(pending ? 'INFO' : 'ERROR', `Poll: ${data.error}${data.error_description ? ' - ' + data.error_description : ''}`);
    return {
      status: pending ? 'pending' : 'error',
      error: data.error,
      error_description: data.error_description,
      interval: data.interval,
    };
  }

  if (!res.ok) {
    throw new Error(`Polling request failed: ${res.status} ${res.statusText}`);
  }

  if (data.access_token) {
    await chrome.storage.local.set({ github_oauth_token: data.access_token });
    diag('INFO', 'GitHub OAuth token received; exchanging it for a Copilot session token.');
    try {
      const tokenInfo = await getOrRefreshCopilotToken(true);
      diag('INFO', `Copilot session token obtained (expires_at ${tokenInfo.expires_at}, endpoints: ${tokenInfo.endpoints ? Object.keys(tokenInfo.endpoints).join(', ') : 'none'}).`);
      return { status: 'success', access_token: data.access_token, tokenInfo };
    } catch (tokenErr) {
      // The GitHub side worked; only the Copilot entitlement check failed. Say
      // so, or this reads as "the code you typed was wrong".
      diag('ERROR', 'Copilot token exchange failed: ' + tokenErr.message);
      return {
        status: 'error',
        error: 'copilot_subscription_error',
        error_description: 'GitHub authorized the extension, but the Copilot token exchange failed: ' + tokenErr.message,
      };
    }
  }

  diag('ERROR', 'Poll returned neither an error nor an access_token: ' + JSON.stringify(data).slice(0, 300));
  return { status: 'error', error: 'unexpected_response', error_description: 'GitHub returned an unexpected device flow response.' };
}

async function fetchCopilotToken(oauthToken) {
  let res = await fetch('https://api.github.com/copilot_internal/v2/token', {
    method: 'GET',
    headers: {
      'Authorization': `token ${oauthToken}`,
      'Editor-Version': 'vscode/1.96.2',
      'Editor-Plugin-Version': 'copilot/1.250.0',
      'User-Agent': 'GitHubCopilot/1.250.0',
      'Accept': 'application/json',
    },
  });

  if (!res.ok) {
    const bearerRes = await fetch('https://api.github.com/copilot_internal/v2/token', {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${oauthToken}`,
        'Editor-Version': 'vscode/1.96.2',
        'Editor-Plugin-Version': 'copilot/1.250.0',
        'User-Agent': 'GitHubCopilot/1.250.0',
        'Accept': 'application/json',
      },
    });
    if (bearerRes.ok) {
      res = bearerRes;
    }
  }

  return res;
}

async function getOrRefreshCopilotToken(forceRefresh = false) {
  const stored = await chrome.storage.local.get(['github_oauth_token', 'copilot_session_token', 'copilot_token_expires_at', 'copilot_endpoints']);
  const oauthToken = stored.github_oauth_token;
  if (!oauthToken) {
    throw new Error('No GitHub OAuth token found. Please connect GitHub Copilot in Settings.');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (!forceRefresh && stored.copilot_session_token && stored.copilot_token_expires_at && stored.copilot_token_expires_at > (nowSec + 60)) {
    return {
      token: stored.copilot_session_token,
      oauthToken,
      expires_at: stored.copilot_token_expires_at,
      endpoints: stored.copilot_endpoints || null,
    };
  }

  diag('INFO', 'Exchanging GitHub OAuth token at api.github.com/copilot_internal/v2/token…');
  const res = await fetchCopilotToken(oauthToken);
  diag(res.ok ? 'INFO' : 'ERROR', 'Copilot token exchange responded ' + res.status + '.');

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    if (res.status === 401 || res.status === 403) {
      throw new Error(`GitHub Copilot API error (${res.status}): ${errText || 'Access denied. Please verify your GitHub account has an active Copilot subscription.'}`);
    }
    throw new Error(`Failed to exchange Copilot token (${res.status}): ${errText}`);
  }

  const data = await res.json();
  const token = data.token;
  const expiresAt = data.expires_at || (nowSec + 1500);
  const endpoints = data.endpoints || null;

  await chrome.storage.local.set({
    copilot_session_token: token,
    copilot_token_expires_at: expiresAt,
    copilot_endpoints: endpoints,
  });

  return { token, oauthToken, expires_at: expiresAt, endpoints };
}

/**
 * The monthly Copilot allowance, from the endpoint VS Code reads. It wants the GitHub OAuth
 * token (`token gho_...`), not the exchanged Copilot session token. Only the quota fields are
 * dumped to the Logs tab, once per panel session: the response also carries the login and
 * organisation names, which have no business in a log.
 */
let quotaDumped = false;
async function fetchCopilotQuota() {
  const { github_oauth_token: oauthToken } = await chrome.storage.local.get('github_oauth_token');
  if (!oauthToken) throw new Error('Copilot is not connected.');
  const headers = (auth) => ({
    'Authorization': auth,
    'Editor-Version': 'vscode/1.96.2',
    // The headers Win-CodexBar and CodexBar send to this endpoint.
    'Editor-Plugin-Version': 'copilot-chat/0.26.7',
    'User-Agent': 'GitHubCopilotChat/0.26.7',
    'X-Github-Api-Version': '2025-04-01',
    'Accept': 'application/json',
  });
  let res = await fetch('https://api.github.com/copilot_internal/user', { headers: headers(`token ${oauthToken}`) });
  if (!res.ok) {
    const bearer = await fetch('https://api.github.com/copilot_internal/user', { headers: headers(`Bearer ${oauthToken}`) });
    if (bearer.ok) res = bearer;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    diag('WARN', 'copilot_internal/user responded ' + res.status + ': ' + text.slice(0, 200));
    throw new Error('GitHub answered ' + res.status + ' for the Copilot quota.');
  }
  const data = await res.json();
  if (!quotaDumped) {
    quotaDumped = true;
    const { copilot_plan, access_type_sku, token_based_billing, quota_reset_date, quota_reset_date_utc,
      quota_snapshots, monthly_quotas, limited_user_quotas } = data || {};
    diag('INFO', 'copilot_internal/user quota fields: ' + JSON.stringify({ copilot_plan, access_type_sku,
      token_based_billing, quota_reset_date, quota_reset_date_utc, quota_snapshots, monthly_quotas,
      limited_user_quotas }).slice(0, 2000));
  }
  return data;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message) return undefined;

  if (message.type === 'COPILOT_QUOTA') {
    fetchCopilotQuota()
      .then((raw) => sendResponse({ success: true, raw }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === 'bridge') {
    bridge(message.tabId, message.action, message.payload).then((answer) => {
      if (message.action === 'list' && !answer.error) {
        setBadge(message.tabId, toolCount(answer.result));
      }
      sendResponse(answer);
    });
    return true; // async response
  }

  if (message.type === 'RECORDING_START') {
    startRecording(message)
      .then(() => sendResponse({ success: true }))
      .catch((err) => {
        recording = null;
        if (err && err.needsPicker) return sendResponse({ success: false, needsPicker: true, error: err.message });
        diag('ERROR', 'Could not start recording: ' + err.message, 'Rec/SW');
        sendResponse({ success: false, error: err.message });
      });
    return true;
  }

  // The side panel records picker streams itself; the worker only owns the cursor.
  if (message.type === 'PANEL_CURSOR') {
    panelCursorTab = message.enabled ? message.tabId : null;
    setCursor(message.tabId, Boolean(message.enabled)).then(() => sendResponse({ success: true }));
    return true;
  }

  if (message.type === 'CONSOLE_CAPTURE') {
    consoleCaptureTab = message.enabled ? message.tabId : null;
    bridge(message.tabId, 'console-capture', { enabled: Boolean(message.enabled) })
      .then((answer) => sendResponse({ success: !answer.error, error: answer.error }));
    return true;
  }

  if (message.type === 'RECORDING_STOP') {
    stopRecording({ download: message.download !== false })
      .then((data) => sendResponse({ success: true, ...data }))
      .catch((err) => {
        diag('ERROR', 'Could not save the recording: ' + err.message, 'Rec/SW');
        sendResponse({ success: false, error: err.message });
      });
    return true;
  }

  if (message.type === 'START_COPILOT_AUTH') {
    startCopilotAuth()
      .then((data) => sendResponse({ success: true, ...data }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === 'POLL_COPILOT_AUTH') {
    pollCopilotAuth(message.device_code)
      .then((data) => sendResponse({ success: true, ...data }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === 'GET_OR_REFRESH_COPILOT_TOKEN') {
    getOrRefreshCopilotToken(message.forceRefresh)
      .then((data) => sendResponse({ success: true, ...data }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === 'REVOKE_COPILOT_AUTH') {
    chrome.storage.local.remove(['github_oauth_token', 'copilot_session_token', 'copilot_token_expires_at', 'copilot_endpoints'])
      .then(() => sendResponse({ success: true }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  return undefined;
});
