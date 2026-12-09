/**
 * WebMCP Local Agent - catalog-service.js
 *
 * Catalog Service: Download, storage, validation, context resolution, and UI rendering helpers
 * for Knowledge Rules and Suggested Prompts.
 */
'use strict';

(function (exports) {
  const STORAGE_KEY = 'webmcp_catalog_cache';
  const RECORDINGS_STORAGE_KEY = 'webmcp_recordings_v1';
  const RECORDINGS_BUNDLE_SCHEMA = 'webmcp-recordings-bundle/1.0';

  function recordingKey(suiteId, testCaseId) {
    const s = String(suiteId || '').trim();
    const c = String(testCaseId || '').trim();
    if (s && c) return `${s}::${c}`;
    return c || s || 'default';
  }

  function isValidRecording(rec) {
    return Boolean(
      rec
      && typeof rec === 'object'
      && !Array.isArray(rec)
      && Array.isArray(rec.steps)
      && rec.steps.length > 0
      && rec.steps.every((s) => s && typeof s === 'object' && typeof s.toolName === 'string' && s.toolName.trim())
    );
  }

  async function loadRecordings() {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return {};
    const stored = await chrome.storage.local.get(RECORDINGS_STORAGE_KEY);
    const map = stored && stored[RECORDINGS_STORAGE_KEY];
    return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
  }

  async function saveAllRecordings(recordingsMap) {
    const clean = recordingsMap && typeof recordingsMap === 'object' && !Array.isArray(recordingsMap)
      ? recordingsMap
      : {};
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      await chrome.storage.local.set({ [RECORDINGS_STORAGE_KEY]: clean });
    }
    return clean;
  }

  async function saveRecording(suiteId, testCaseId, recording) {
    const key = recordingKey(suiteId, testCaseId);
    const all = await loadRecordings();
    all[key] = recording;
    return saveAllRecordings(all);
  }

  async function deleteRecording(suiteId, testCaseId) {
    const key = recordingKey(suiteId, testCaseId);
    const all = await loadRecordings();
    delete all[key];
    return saveAllRecordings(all);
  }

  const EMPTY_CATALOG = {
    version: '1.0',
    rules: []
  };

  /**
   * The sample catalog. demo/catalog-sample.json is the same data, for people who want a file
   * to copy or host; tests/catalog.test.js fails if the two drift apart.
   */
  const DEMO_SAMPLE_CATALOG = {
    "version": "1.0",
    "description": "WebMCP Local Agent sample catalog: an end-to-end rule for Google's hotel-chain WebMCP demo, plus per-country business rules for the contacts demo.",
    "rules": [
      {
        "id": "chromelabs-hotel-chain",
        "name": "Chrome Labs · Hotel chain (E2E)",
        "match": {
          "urlPattern": "googlechromelabs\\.github\\.io/webmcp-tools/demos/hotel-chain"
        },
        "systemContext": "Google Chrome Labs WebMCP hotel-chain demo (\"L'Atelier\"). Hash routes: #/ (home), #/search?q=<city>, #/hotel/<id>, #/book/<id>.\nTools by page: on EVERY page search_location(query, checkin_date YYYY-MM-DD, nights, adults, kids, pets), view_hotel(hotel_name_or_id) and lookup_amenity(hotel_id, amenity). On #/search also get_hotel_search_results(), filter_search_results(max_price, amenities[]) and reset_filters(). On #/hotel/<id> also start_booking(). On #/book/<id> the declarative form complete_booking(firstName, lastName, email).\nEnd-to-end order: search_location -> get_hotel_search_results -> view_hotel -> lookup_amenity (if the user asks about a service) -> start_booking -> complete_booking. Each step navigates; the next page's tools appear a moment later.\nDates: send checkin_date as YYYY-MM-DD and the stay as nights (check-out minus check-in). Guests: adults/kids/pets as numbers. The search, dates and guests carry over to the booking page.\nHotels in Paris: \"Le Champs-Élysées\" (id champs, $420/night, amenities spa, dining, wifi) and \"Montmartre Suites\" (id montmartre). Pass the id to view_hotel and lookup_amenity: a name only matches with its exact accents. Amenity values: gym, spa, dining, wifi, breakfast, rooftop bar, bar, laundry, late checkout, free parking, washer.\nWhat the site does NOT have: room categories (no Suite choice), meal plans or add-ons to select, a phone field, a terms/cancellation checkbox, and a confirmation number. lookup_amenity only shows information, it adds nothing to the booking. When the user asks for any of these, say plainly that the site does not offer it and carry on with the rest; never invent a value, a code or a tool.\nPrice: total = price per night x nights x 1.1 (10% taxes and fees), shown in USD. Le Champs-Élysées for 3 nights: $1260 + $126 = $1386.\ncomplete_booking is a form that waits for a person: unless the panel setting \"Submit forms that wait for review\" is on, it is only filled in and its result says NOT submitted. Then nothing is booked: say so and ask the user to press Confirm Reservation. Success: the complete_booking result says the form was submitted and the page replaced it (the page then shows \"Reservation Confirmed\"); a native browser may answer \"Reservation confirmed successfully.\" instead. If it says the form is still on the page, the booking was rejected: report the invalid fields. Report that, the hotel, the dates, the guests and the total; say that the site issues no confirmation code.",
        "suggestedPrompts": [
          {
            "title": "E2E · Full booking script (ES) — asks for things the site lacks",
            "prompt": "Actúa como mi asistente de viajes y completa el proceso de reserva en la web siguiendo este flujo paso a paso:\n\n1. Búsqueda y Selección de Hotel:\n   - Destino: París\n   - Fechas: Entrada el 16 de octubre de 2026 y salida el 19 de octubre de 2026 (3 noches)\n   - Huéspedes: 2 adultos\n   - Selecciona el hotel \"Le Champs-Élysées\".\n\n2. Inspección y Configuración de Habitación:\n   - Consulta los detalles y servicios de \"Le Champs-Élysées\".\n   - Elige una habitación de categoría \"Suite\".\n   - Asegúrate de incluir el régimen con desayuno y de añadir el extra/acceso a Spa si está disponible como opción.\n\n3. Formalización de la Reserva (Checkout):\n   - Rellena el formulario de reserva con estos datos:\n     * Nombre: Carlos\n     * Apellidos: Mendoza Ramos\n     * Email: carlos.mendoza.demo@example.com\n     * Teléfono: +34 612 345 678\n   - Acepta los términos y la política de cancelación.\n   - Envía el formulario para confirmar la reserva.\n\n4. Resultado Final:\n   - Muéstrame el resumen final que incluya el número o código de confirmación de la reserva y el precio total.",
            "recording": {
              "schemaVersion": "1.0.0",
              "suiteId": "chromelabs-hotel-chain",
              "testCaseId": "TC-01",
              "title": "E2E · Full booking script (ES) — asks for things the site lacks",
              "recordedAt": "2026-12-09T00:00:00.000Z",
              "sourceMode": "ai-agent",
              "environment": {
                "initialUrl": "https://googlechromelabs.github.io/webmcp-tools/demos/hotel-chain/",
                "viewport": { "width": 1280, "height": 800 },
                "submitForms": true
              },
              "steps": [
                {
                  "index": 0,
                  "toolName": "search_location",
                  "toolType": "javascript",
                  "submitForm": false,
                  "args": {
                    "query": "Paris",
                    "checkin_date": "{{fn:daysFromToday:14}}",
                    "nights": 3,
                    "adults": 2
                  },
                  "urlBefore": "https://googlechromelabs.github.io/webmcp-tools/demos/hotel-chain/",
                  "urlAfter": "https://googlechromelabs.github.io/webmcp-tools/demos/hotel-chain/#/search?q=Paris"
                },
                {
                  "index": 1,
                  "toolName": "get_hotel_search_results",
                  "toolType": "javascript",
                  "submitForm": false,
                  "args": {},
                  "urlBefore": "https://googlechromelabs.github.io/webmcp-tools/demos/hotel-chain/#/search?q=Paris",
                  "urlAfter": "https://googlechromelabs.github.io/webmcp-tools/demos/hotel-chain/#/search?q=Paris"
                },
                {
                  "index": 2,
                  "toolName": "view_hotel",
                  "toolType": "javascript",
                  "submitForm": false,
                  "args": {
                    "hotel_name_or_id": "{{steps.1.result.hotels.0.id}}"
                  },
                  "urlBefore": "https://googlechromelabs.github.io/webmcp-tools/demos/hotel-chain/#/search?q=Paris",
                  "urlAfter": "https://googlechromelabs.github.io/webmcp-tools/demos/hotel-chain/#/hotel/champs"
                },
                {
                  "index": 3,
                  "toolName": "lookup_amenity",
                  "toolType": "javascript",
                  "submitForm": false,
                  "args": {
                    "hotel_id": "{{steps.1.result.hotels.0.id}}",
                    "amenity": "spa"
                  },
                  "urlBefore": "https://googlechromelabs.github.io/webmcp-tools/demos/hotel-chain/#/hotel/champs",
                  "urlAfter": "https://googlechromelabs.github.io/webmcp-tools/demos/hotel-chain/#/hotel/champs?amenity=spa"
                },
                {
                  "index": 4,
                  "toolName": "start_booking",
                  "toolType": "javascript",
                  "submitForm": false,
                  "args": {},
                  "urlBefore": "https://googlechromelabs.github.io/webmcp-tools/demos/hotel-chain/#/hotel/champs?amenity=spa",
                  "urlAfter": "https://googlechromelabs.github.io/webmcp-tools/demos/hotel-chain/#/book/champs"
                },
                {
                  "index": 5,
                  "toolName": "complete_booking",
                  "toolType": "declarative",
                  "submitForm": true,
                  "args": {
                    "firstName": "Carlos",
                    "lastName": "Mendoza Ramos",
                    "email": "{{fn:uniqueEmail:carlos.mendoza.demo}}"
                  },
                  "urlBefore": "https://googlechromelabs.github.io/webmcp-tools/demos/hotel-chain/#/book/champs",
                  "urlAfter": "https://googlechromelabs.github.io/webmcp-tools/demos/hotel-chain/#/book/champs"
                }
              ],
              "assertions": [
                { "type": "allStepsSucceeded" },
                { "type": "lastResultFieldTruthy", "path": "submitted" },
                { "type": "domTextIncludes", "value": "Reservation Confirmed", "caseInsensitive": true },
                { "type": "zeroConsoleErrors" }
              ]
            }
          },
          {
            "title": "Book Le Champs-Élysées · 3 nights · 2 adults",
            "prompt": "Book Le Champs-Élysées in Paris for 2 adults, check-in 2026-10-16, check-out 2026-10-19 (3 nights). Guest: Carlos Mendoza Ramos, carlos.mendoza.demo@example.com. Then give me the hotel, dates, guests and total price."
          },
          {
            "title": "Search Paris · list prices and amenities",
            "prompt": "Search hotels in Paris for 2 adults from 2026-10-16 for 3 nights and list them with their price per night and amenities."
          },
          {
            "title": "Spa details of Le Champs-Élysées",
            "prompt": "Show me the spa details of Le Champs-Élysées."
          },
          {
            "title": "Filter: spa under $500/night",
            "prompt": "Filter the current results to hotels with spa under $500 per night and list them."
          }
        ]
      },
      {
        "id": "contacts-za",
        "name": "South Africa Localization (ZA)",
        "match": {
          "urlPattern": ".*(\\.za|/za/|region=za).*",
          "requiredTools": [
            "create_contact"
          ]
        },
        "systemContext": "ZA business rules: Only South African contacts (country='ZA') are permitted on this regional portal. Requires a 13-digit South African ID and 4-digit postal code.",
        "suggestedPrompts": [
          "Create a contact for South Africa with a 13-digit ID",
          "Validate a South African address and postal code"
        ]
      },
      {
        "id": "contacts-es",
        "name": "Spain Localization (ES)",
        "match": {
          "urlPattern": ".*(\\.es|/es/|region=es).*",
          "requiredTools": [
            "create_contact"
          ]
        },
        "systemContext": "ES business rules: Only Spanish contacts (country='ES') are permitted on this regional portal. Requires a valid DNI/NIE/NIF document and a 5-digit Spanish postal code (CP).",
        "suggestedPrompts": [
          "Create a contact for Spain with a valid DNI/NIF",
          "Validate an address and postal code in Spain"
        ]
      },
      {
        "id": "contacts-ca",
        "name": "Canada Localization (CA)",
        "match": {
          "urlPattern": ".*(\\.ca|/ca/|region=ca).*",
          "requiredTools": [
            "create_contact"
          ]
        },
        "systemContext": "CA business rules: Only Canadian contacts (country='CA') are permitted on this regional portal. Requires a Social Insurance Number (9-digit SIN) and an alphanumeric postal code (A1A 1A1).",
        "suggestedPrompts": [
          "Create a contact for Canada with a SIN and GST/HST",
          "Validate a Canadian postal code format (A1A 1A1)"
        ]
      }
    ]
  };

  /** Validates raw JSON object against catalog schema rules. */
  function validateCatalogSchema(data) {
    if (!data || typeof data !== 'object') {
      return { valid: false, error: 'Catalog content is not a valid JSON object.' };
    }
    if (!Array.isArray(data.rules)) {
      return { valid: false, error: 'Catalog JSON missing "rules" array property.' };
    }
    for (let i = 0; i < data.rules.length; i++) {
      const rule = data.rules[i];
      if (!rule || typeof rule !== 'object') {
        return { valid: false, error: `Rule at index ${i} is not an object.` };
      }
      if (!rule.id || typeof rule.id !== 'string') {
        return { valid: false, error: `Rule at index ${i} is missing a string "id".` };
      }
      if (!rule.name || typeof rule.name !== 'string') {
        return { valid: false, error: `Rule at index ${i} ("${rule.id}") is missing a string "name".` };
      }
    }
    return { valid: true, error: null };
  }

  /** Performs authenticated fetch to a public or private repository URL. */
  async function fetchCatalog(url, token) {
    if (!url || typeof url !== 'string' || !url.trim()) {
      return { ok: false, error: 'URL field is empty.', data: null };
    }
    const cleanUrl = url.trim();
    const headers = { 'Accept': 'application/json, application/vnd.github.raw+json, text/plain' };

    if (token && typeof token === 'string' && token.trim()) {
      const cleanToken = token.trim();
      headers['Authorization'] = cleanToken.includes(' ') ? cleanToken : `Bearer ${cleanToken}`;
      headers['X-GitHub-Api-Version'] = '2022-11-28';
    }

    try {
      const response = await fetch(cleanUrl, { headers, cache: 'no-store' });
      if (response.status === 401 || response.status === 403) {
        return { ok: false, error: `HTTP ${response.status}: Authentication failed. Check your Auth Token / PAT.`, data: null };
      }
      if (response.status === 404) {
        return { ok: false, error: 'HTTP 404: Catalog JSON file not found at the specified URL.', data: null };
      }
      if (!response.ok) {
        return { ok: false, error: `HTTP ${response.status}: Failed to fetch catalog.`, data: null };
      }

      const text = await response.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch (err) {
        return { ok: false, error: 'Failed to parse JSON response: ' + err.message, data: null };
      }

      const validation = validateCatalogSchema(json);
      if (!validation.valid) {
        return { ok: false, error: 'Invalid Catalog Schema: ' + validation.error, data: null };
      }

      return { ok: true, error: null, data: json };
    } catch (err) {
      return { ok: false, error: 'Network error while fetching catalog: ' + String((err && err.message) || err), data: null };
    }
  }

  /**
   * Whether one rule applies to this URL and these tool names. A rule without `match` never
   * applies; inside `match`, a missing criterion is not a restriction. Shared by
   * resolveContext (what travels with each message) and browsePrompts (what the picker marks
   * as "this page"), so the two can never disagree.
   */
  function ruleMatches(rule, currentUrl, toolNames) {
    if (!rule || !rule.match) return false;
    let urlMatched = true;
    let toolsMatched = true;

    // 1. URL pattern check (if pattern provided)
    if (rule.match.urlPattern) {
      urlMatched = false;
      if (currentUrl) {
        try {
          const rx = new RegExp(rule.match.urlPattern, 'i');
          if (rx.test(currentUrl)) {
            urlMatched = true;
          }
        } catch (_) {
          if (currentUrl.toLowerCase().includes(rule.match.urlPattern.toLowerCase())) {
            urlMatched = true;
          }
        }
      }
    }

    // 2. Required tools check (if requiredTools provided)
    if (Array.isArray(rule.match.requiredTools) && rule.match.requiredTools.length > 0) {
      toolsMatched = rule.match.requiredTools.every(req => toolNames.includes(req));
    }

    return urlMatched && toolsMatched;
  }

  /**
   * Resolves active catalog context based on current URL and active WebMCP tools.
   */
  function resolveContext(currentUrl, discoveredTools, catalogData) {
    const catalog = catalogData || EMPTY_CATALOG;
    if (!catalog || !Array.isArray(catalog.rules) || !discoveredTools || !discoveredTools.length) {
      return { matchedRules: [], suggestedPrompts: [], testCases: [], systemContext: '' };
    }

    const toolNames = Array.isArray(discoveredTools)
      ? discoveredTools.map(t => (typeof t === 'string' ? t : t.name))
      : [];

    const matchedRules = [];
    const promptSet = new Set();
    const testCases = [];
    const systemContexts = [];

    for (const rule of catalog.rules) {
      if (!ruleMatches(rule, currentUrl, toolNames)) continue;
      matchedRules.push(rule);
      for (const entry of listRulePrompts(rule)) {
        if (!entry.valid || promptSet.has(entry.text)) continue;
        promptSet.add(entry.text);
        testCases.push({ title: entry.title, text: entry.text });
      }
      if (rule.systemContext && typeof rule.systemContext === 'string') {
        systemContexts.push(rule.systemContext);
      }
    }

    return {
      matchedRules,
      suggestedPrompts: Array.from(promptSet),
      testCases,
      systemContext: systemContexts.join('\n\n')
    };
  }

  const TITLE_MAX = 80;

  /** A short name for a prompt that has none: its first line, clipped. */
  function caseTitle(text) {
    const first = String(text || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
    return first.length > TITLE_MAX ? first.slice(0, TITLE_MAX - 1).trimEnd() + '\u2026' : first;
  }

  /**
   * The test cases of one rule. A catalog is a QA's list of things to run on a page, so each
   * `suggestedPrompts` entry is a case: either the prompt as a string, or
   * `{ "title": "Book 3 nights", "prompt": "..." }` when the prompt is a long script that
   * deserves a short name. A string gets its first line as title. Anything else is reported
   * as invalid (the schema check does not look inside), instead of reaching a chip as
   * "[object Object]".
   */
  function listRulePrompts(rule) {
    const raw = rule && Array.isArray(rule.suggestedPrompts) ? rule.suggestedPrompts : [];
    return raw.map((entry) => {
      if (typeof entry === 'string') {
        return { title: caseTitle(entry), text: entry, valid: Boolean(entry.trim()) };
      }
      if (entry && typeof entry === 'object' && typeof entry.prompt === 'string' && entry.prompt.trim()) {
        const title = typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : caseTitle(entry.prompt);
        return { title, text: entry.prompt, valid: true };
      }
      let text;
      try { text = JSON.stringify(entry); } catch (_) { text = String(entry); }
      text = text === undefined ? String(entry) : text;
      return { title: caseTitle(text), text, valid: false };
    });
  }

  /**
   * The picker's search box. Plain text matches as a case-insensitive substring; text written
   * as /pattern/flags is a regular expression, so a QA can type /hotel|booking/ or
   * /^chromelabs-/. An invalid expression comes back as `error`, never as "no results".
   */
  function parseQuery(query) {
    const raw = String(query || '').trim();
    if (!raw) return { test: () => true, empty: true, error: null };
    const rx = /^\/(.+)\/([a-z]*)$/i.exec(raw);
    if (rx) {
      try {
        const flags = rx[2].replace(/[gy]/g, '');
        const re = new RegExp(rx[1], flags.includes('i') ? flags : flags + 'i');
        return { test: (text) => re.test(String(text || '')), empty: false, error: null, regex: true };
      } catch (err) {
        return { test: () => false, empty: false, error: String(err.message || err), regex: true };
      }
    }
    const needle = raw.toLowerCase();
    return { test: (text) => String(text || '').toLowerCase().includes(needle), empty: false, error: null };
  }

  /** The rule names this site in its urlPattern and the URL matches, whatever tools are up now. */
  function ruleTargetsUrl(rule, url) {
    const pattern = rule && rule.match && rule.match.urlPattern;
    return Boolean(pattern && url && ruleMatches({ match: { urlPattern: pattern } }, url, []));
  }

  /**
   * Everything the catalog offers, for a picker the user browses. Unlike resolveContext it
   * does not hide rules that do not match the current tab unless asked to: the user decides
   * what to use, and each group says whether it applies to this page so a rule's context is
   * not a surprise. Groups that apply come first.
   *
   * - `query` filters by rule name, id or urlPattern, or by prompt text (see parseQuery).
   * - `scope: 'page'` keeps only the rules for this page: the ones that apply now (`matches`)
   *   and the ones whose urlPattern names this URL even if the tools they need are not up
   *   yet (`here`), which is the normal state of a multi-page E2E flow before its last page.
   * Entries that are not usable text are left out (the Rules Inspector flags them).
   */
  function browsePrompts(catalogData, { url = '', tools = [], query = '', scope = 'all' } = {}) {
    const rules = catalogData && Array.isArray(catalogData.rules) ? catalogData.rules : [];
    const toolNames = (tools || []).map((t) => (typeof t === 'string' ? t : t && t.name)).filter(Boolean);
    const q = parseQuery(query);
    if (q.error) return [];
    const groups = [];
    rules.forEach((rule, index) => {
      const cases = listRulePrompts(rule).filter((p) => p.valid);
      if (!cases.length) return;
      const matches = ruleMatches(rule, url, toolNames);
      const here = matches || ruleTargetsUrl(rule, url);
      if (scope === 'page' && !here) return;
      // Each field on its own, so an anchored /^contacts-/ can match the id.
      const fields = [rule.name, rule.id, rule.match && rule.match.urlPattern].filter(Boolean);
      const ruleHit = !q.empty && fields.some((f) => q.test(f));
      const shownCases = q.empty || ruleHit ? cases : cases.filter((c) => q.test(c.title) || q.test(c.text));
      if (!shownCases.length) return;
      groups.push({
        id: rule.id,
        name: rule.name || rule.id,
        matches,
        here,
        hasContext: Boolean(rule.systemContext),
        prompts: shownCases.map((c) => c.text),
        cases: shownCases.map((c) => ({ title: c.title, text: c.text })),
        index,
      });
    });
    // Stable: matching groups first, then the ones for this site, catalog order otherwise.
    groups.sort((a, b) => (b.matches - a.matches) || (b.here - a.here) || (a.index - b.index));
    return groups;
  }

  /** Parses and validates a local JSON catalog string. */
  function parseLocalCatalogText(text) {
    if (typeof text !== 'string' || !text.trim()) {
      return { ok: false, error: 'Catalog file is empty.', data: null };
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch (err) {
      return { ok: false, error: 'Failed to parse JSON: ' + err.message, data: null };
    }
    const validation = validateCatalogSchema(json);
    if (!validation.valid) {
      return { ok: false, error: 'Invalid Catalog Schema: ' + validation.error, data: null };
    }
    return { ok: true, error: null, data: json };
  }

  /**
   * Normalizes one suggestedPrompts entry into an Azure DevOps-style test case record
   * while remaining compatible with plain strings and { title, prompt } objects.
   */
  function normalizeTestCase(entry, index = 0) {
    const defaultId = `TC-${String(index + 1).padStart(2, '0')}`;
    if (typeof entry === 'string') {
      const valid = Boolean(entry.trim());
      return {
        id: defaultId,
        title: caseTitle(entry),
        prompt: entry,
        expectedResult: '',
        priority: 'P2',
        tags: [],
        valid
      };
    }
    if (entry && typeof entry === 'object') {
      const prompt = typeof entry.prompt === 'string' ? entry.prompt : '';
      const valid = Boolean(prompt.trim());
      const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : defaultId;
      const title = typeof entry.title === 'string' && entry.title.trim()
        ? entry.title.trim()
        : caseTitle(prompt || JSON.stringify(entry));
      const expectedResult = typeof entry.expectedResult === 'string' ? entry.expectedResult : '';
      const priority = typeof entry.priority === 'string' && ['P1', 'P2', 'P3'].includes(entry.priority.trim().toUpperCase())
        ? entry.priority.trim().toUpperCase()
        : 'P2';
      const tags = Array.isArray(entry.tags)
        ? entry.tags.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim())
        : [];
      const rec = isValidRecording(entry.recording) ? entry.recording : null;
      return { id, title, prompt, expectedResult, priority, tags, valid, ...(rec ? { recording: rec } : {}) };
    }
    let raw;
    try { raw = JSON.stringify(entry); } catch (_) { raw = String(entry); }
    raw = raw === undefined ? String(entry) : raw;
    return {
      id: defaultId,
      title: caseTitle(raw),
      prompt: raw,
      expectedResult: '',
      priority: 'P2',
      tags: [],
      valid: false
    };
  }

  /** Serializes a test case record back to catalog JSON format. */
  function serializeTestCase(tc) {
    const out = {
      title: String((tc && tc.title) || '').trim() || caseTitle(tc && tc.prompt),
      prompt: String((tc && tc.prompt) || '')
    };
    if (tc && typeof tc.id === 'string' && tc.id.trim()) {
      out.id = tc.id.trim();
    }
    if (tc && typeof tc.priority === 'string' && tc.priority.trim() && tc.priority.trim() !== 'P2') {
      out.priority = tc.priority.trim().toUpperCase();
    }
    if (tc && Array.isArray(tc.tags) && tc.tags.length) {
      out.tags = tc.tags.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim());
    }
    if (tc && typeof tc.expectedResult === 'string' && tc.expectedResult.trim()) {
      out.expectedResult = tc.expectedResult.trim();
    }
    if (tc && isValidRecording(tc.recording)) {
      out.recording = tc.recording;
    }
    return out;
  }

  /**
   * Extracts any embedded 0-AI recordings from catalog rules/test cases into a
   * flat `{ [recordingKey(suiteId, caseId)]: recording }` map.
   */
  function extractEmbeddedRecordings(catalogData) {
    const out = {};
    const rules = catalogData && Array.isArray(catalogData.rules) ? catalogData.rules : [];
    for (const rule of rules) {
      if (!rule || !rule.id || !Array.isArray(rule.suggestedPrompts)) continue;
      rule.suggestedPrompts.forEach((entry, idx) => {
        const tc = normalizeTestCase(entry, idx);
        if (tc.recording && isValidRecording(tc.recording)) {
          out[recordingKey(rule.id, tc.id)] = tc.recording;
        }
      });
    }
    return out;
  }

  /**
   * Returns a cloned catalog with matching 0-AI recordings embedded into each
   * test case so one `catalog.json` file can be shared across a team for 0-token replay.
   */
  function embedRecordingsInCatalog(catalogData, recordingsMap) {
    const base = catalogData && typeof catalogData === 'object'
      ? JSON.parse(JSON.stringify(catalogData))
      : JSON.parse(JSON.stringify(EMPTY_CATALOG));
    const map = recordingsMap && typeof recordingsMap === 'object' ? recordingsMap : {};
    if (!Array.isArray(base.rules)) base.rules = [];
    for (const rule of base.rules) {
      if (!rule || !rule.id || !Array.isArray(rule.suggestedPrompts)) continue;
      rule.suggestedPrompts = rule.suggestedPrompts.map((entry, idx) => {
        const tc = normalizeTestCase(entry, idx);
        const rec = map[recordingKey(rule.id, tc.id)] || tc.recording || null;
        if (!rec || !isValidRecording(rec)) return entry;
        if (typeof entry === 'string') {
          return { id: tc.id, title: tc.title, prompt: entry, recording: JSON.parse(JSON.stringify(rec)) };
        }
        return Object.assign({}, entry, { recording: JSON.parse(JSON.stringify(rec)) });
      });
    }
    return base;
  }

  /** Merges incoming 0-AI recordings into an existing map. */
  function mergeRecordings(existingMap, incomingMap, { overwrite = false } = {}) {
    const merged = Object.assign({}, existingMap && typeof existingMap === 'object' ? existingMap : {});
    let added = 0;
    let updated = 0;
    let skipped = 0;
    for (const [key, rec] of Object.entries(incomingMap || {})) {
      if (!isValidRecording(rec)) continue;
      if (!Object.prototype.hasOwnProperty.call(merged, key)) {
        merged[key] = rec;
        added++;
      } else if (overwrite) {
        merged[key] = rec;
        updated++;
      } else {
        skipped++;
      }
    }
    return { merged, added, updated, skipped };
  }

  /** Serializes all 0-AI recordings into a portable bundle JSON string. */
  function exportRecordingsBundle(recordingsMap) {
    const clean = {};
    for (const [key, rec] of Object.entries(recordingsMap || {})) {
      if (isValidRecording(rec)) clean[key] = rec;
    }
    return JSON.stringify({
      schemaVersion: RECORDINGS_BUNDLE_SCHEMA,
      exportedAt: new Date().toISOString(),
      count: Object.keys(clean).length,
      recordings: clean,
    }, null, 2);
  }

  /**
   * Smart 3-format importer for 0-AI recordings:
   *   1. `webmcp-recordings-bundle/1.0` (`{ recordings: { key: rec } }`)
   *   2. Portable `catalog.json` (`{ rules: [...] }` with embedded `recording`)
   *   3. Single `RecordedWebMCPExecution` exported from `debug.html` (`{ steps: [...] }`)
   */
  function parseRecordingsBundle(text, { defaultSuiteId = '' } = {}) {
    if (typeof text !== 'string' || !text.trim()) {
      return { ok: false, error: 'Recordings file is empty.', recordings: {}, count: 0, format: null };
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch (err) {
      return { ok: false, error: 'Failed to parse JSON: ' + err.message, recordings: {}, count: 0, format: null };
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      return { ok: false, error: 'File must contain a JSON object.', recordings: {}, count: 0, format: null };
    }

    // Format 1: Recordings bundle
    if (json.recordings && typeof json.recordings === 'object' && !Array.isArray(json.recordings)) {
      const valid = {};
      for (const [k, rec] of Object.entries(json.recordings)) {
        if (isValidRecording(rec)) valid[k] = rec;
      }
      const count = Object.keys(valid).length;
      if (!count) return { ok: false, error: 'Bundle contains no valid 0-AI recordings.', recordings: {}, count: 0, format: 'bundle' };
      return { ok: true, error: null, recordings: valid, count, format: 'bundle' };
    }

    // Format 2: Portable catalog with embedded recordings
    if (Array.isArray(json.rules)) {
      const extracted = extractEmbeddedRecordings(json);
      const count = Object.keys(extracted).length;
      if (!count) return { ok: false, error: 'Catalog JSON has no embedded 0-AI recordings.', recordings: {}, count: 0, format: 'catalog' };
      return { ok: true, error: null, recordings: extracted, count, format: 'catalog' };
    }

    // Format 3: Single RecordedWebMCPExecution JSON
    if (isValidRecording(json)) {
      const suiteId = json.suiteId || (json.testCase && json.testCase.suiteId) || defaultSuiteId || '';
      const caseId = json.testCaseId || (json.testCase && json.testCase.id) || 'TC-01';
      const key = recordingKey(suiteId, caseId);
      return { ok: true, error: null, recordings: { [key]: json }, count: 1, format: 'single' };
    }

    return {
      ok: false,
      error: 'Unrecognized format. Expected a 0-AI recordings bundle, a portable catalog.json, or a .recording.json file.',
      recordings: {},
      count: 0,
      format: null,
    };
  }

  /** Formats a catalog object as pretty-printed JSON for download/export. */
  function exportCatalogJson(catalogData, { recordings = null, includeRecordings = false } = {}) {
    const source = includeRecordings && recordings
      ? embedRecordingsInCatalog(catalogData, recordings)
      : (catalogData && typeof catalogData === 'object' ? catalogData : EMPTY_CATALOG);
    return JSON.stringify({
      version: source.version || '1.0',
      ...(source.description ? { description: source.description } : {}),
      rules: Array.isArray(source.rules) ? source.rules : []
    }, null, 2);
  }

  exports.ruleMatches = ruleMatches;
  exports.browsePrompts = browsePrompts;
  exports.parseQuery = parseQuery;
  exports.ruleTargetsUrl = ruleTargetsUrl;
  exports.listRulePrompts = listRulePrompts;
  exports.caseTitle = caseTitle;
  exports.parseLocalCatalogText = parseLocalCatalogText;
  exports.normalizeTestCase = normalizeTestCase;
  exports.serializeTestCase = serializeTestCase;
  exports.exportCatalogJson = exportCatalogJson;
  exports.EMPTY_CATALOG = EMPTY_CATALOG;
  exports.DEMO_SAMPLE_CATALOG = DEMO_SAMPLE_CATALOG;
  exports.validateCatalogSchema = validateCatalogSchema;
  exports.fetchCatalog = fetchCatalog;
  exports.resolveContext = resolveContext;
  exports.STORAGE_KEY = STORAGE_KEY;
  exports.RECORDINGS_STORAGE_KEY = RECORDINGS_STORAGE_KEY;
  exports.RECORDINGS_BUNDLE_SCHEMA = RECORDINGS_BUNDLE_SCHEMA;
  exports.recordingKey = recordingKey;
  exports.isValidRecording = isValidRecording;
  exports.loadRecordings = loadRecordings;
  exports.saveAllRecordings = saveAllRecordings;
  exports.saveRecording = saveRecording;
  exports.deleteRecording = deleteRecording;
  exports.extractEmbeddedRecordings = extractEmbeddedRecordings;
  exports.embedRecordingsInCatalog = embedRecordingsInCatalog;
  exports.mergeRecordings = mergeRecordings;
  exports.exportRecordingsBundle = exportRecordingsBundle;
  exports.parseRecordingsBundle = parseRecordingsBundle;
})(typeof module !== 'undefined' && module.exports ? module.exports : (globalThis.__WebMCPCatalogService = {}));
