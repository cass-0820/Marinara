// ==UserScript==
// @name         Crack → Marinara JSONL 내보내기
// @namespace    https://crack.wrtn.ai/
// @version      0.1.1
// @description  현재 Crack 채팅을 Marinara Engine에서 가져올 수 있는 JSONL로 저장합니다.
// @match        https://crack.wrtn.ai/*
// @run-at       document-start
// @sandbox      raw
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  const EVENT_CAPTURE = '__CM_CAPTURE__';
  const EVENT_REQUEST = '__CM_EXPORT_REQUEST__';
  const EVENT_RESPONSE = '__CM_EXPORT_RESPONSE__';
  const SETTINGS_KEY = '__cm_exporter_settings_v1';
  const BUTTON_ID = '__cm_export_button';
  const MAX_PAGES = 500;
  const PAGE_LIMIT = 100;

  const state = {
    chatId: null,
    baseUrl: null,
    button: null,
    exporting: false,
    pending: new Map(),
  };

  injectPageBridge();
  installBridgeListeners();
  installUiWhenReady();

  function injectPageBridge() {
    if (window.__CM_PAGE_BRIDGE_INSTALLED__) return;
    window.__CM_PAGE_BRIDGE_INSTALLED__ = true;

    const messageRe = /^https:\/\/crack-api\.wrtn\.ai\/crack-gen\/v3\/chats\/([^/?#]+)\/messages(?:[?#]|$)/i;
    const nativeFetch = window.fetch.bind(window);
    let latestRequest = null;

    const forbiddenHeaders = new Set([
      'accept-encoding', 'connection', 'content-length', 'cookie', 'host',
      'if-none-match', 'origin', 'priority', 'referer', 'user-agent',
    ]);

    const dispatch = (name, value) => {
      window.dispatchEvent(new CustomEvent(name, { detail: JSON.stringify(value) }));
    };

    const toHeaderObject = (headersLike) => {
      const result = {};
      if (!headersLike) return result;
      try {
        new Headers(headersLike).forEach((value, key) => {
          result[String(key).toLowerCase()] = String(value);
        });
      } catch (_) {}
      return result;
    };

    const mergeHeaders = (input, init) => {
      const merged = {};
      try {
        if (input instanceof Request) Object.assign(merged, toHeaderObject(input.headers));
      } catch (_) {}
      Object.assign(merged, toHeaderObject(init && init.headers));
      return merged;
    };

    const safeHeaders = (headers) => {
      const result = {};
      for (const [rawKey, value] of Object.entries(headers || {})) {
        const key = rawKey.toLowerCase();
        if (forbiddenHeaders.has(key) || key.startsWith('sec-')) continue;
        result[key] = value;
      }
      return result;
    };

    const capture = (urlValue, headers) => {
      try {
        const absolute = new URL(String(urlValue), location.href);
        const match = absolute.href.match(messageRe);
        if (!match) return;

        absolute.search = '';
        absolute.hash = '';
        latestRequest = {
          chatId: match[1],
          baseUrl: absolute.href,
          headers: safeHeaders(headers),
        };
        dispatch(EVENT_CAPTURE, {
          chatId: latestRequest.chatId,
          baseUrl: latestRequest.baseUrl,
        });
      } catch (_) {}
    };

    window.fetch = function patchedFetch(input, init) {
      try {
        const url = input instanceof Request ? input.url : input;
        capture(url, mergeHeaders(input, init));
      } catch (_) {}
      return nativeFetch(input, init);
    };

    const xhrOpen = XMLHttpRequest.prototype.open;
    const xhrSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
    const xhrSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function patchedOpen(method, url) {
      this.__cmUrl = url;
      this.__cmHeaders = {};
      return xhrOpen.apply(this, arguments);
    };

    XMLHttpRequest.prototype.setRequestHeader = function patchedSetRequestHeader(name, value) {
      try { this.__cmHeaders[String(name).toLowerCase()] = String(value); } catch (_) {}
      return xhrSetRequestHeader.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function patchedSend() {
      try { capture(this.__cmUrl, this.__cmHeaders); } catch (_) {}
      return xhrSend.apply(this, arguments);
    };

    window.addEventListener(EVENT_REQUEST, async (event) => {
      let request;
      try { request = JSON.parse(event.detail); } catch (_) { return; }
      const requestId = request && request.requestId;

      const respond = (payload) => dispatch(EVENT_RESPONSE, {
        requestId,
        ...payload,
      });

      if (!latestRequest) {
        respond({ ok: false, status: 0, error: '채팅 API 인증 요청을 아직 감지하지 못했습니다.' });
        return;
      }

      try {
        const response = await nativeFetch(request.url, {
          method: 'GET',
          headers: latestRequest.headers,
          credentials: 'include',
          mode: 'cors',
          cache: 'no-store',
        });
        const text = await response.text();
        respond({
          ok: response.ok,
          status: response.status,
          statusText: response.statusText,
          text,
        });
      } catch (error) {
        respond({
          ok: false,
          status: 0,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }

  function installBridgeListeners() {
    window.addEventListener(EVENT_CAPTURE, (event) => {
      try {
        const detail = JSON.parse(event.detail);
        state.chatId = detail.chatId;
        state.baseUrl = detail.baseUrl;
        refreshButton();
      } catch (_) {}
    });

    window.addEventListener(EVENT_RESPONSE, (event) => {
      let detail;
      try { detail = JSON.parse(event.detail); } catch (_) { return; }
      const pending = state.pending.get(detail.requestId);
      if (!pending) return;
      state.pending.delete(detail.requestId);
      clearTimeout(pending.timer);
      pending.resolve(detail);
    });
  }

  function bridgeFetch(url, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const requestId = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
      const timer = setTimeout(() => {
        state.pending.delete(requestId);
        reject(new Error('API 응답 시간이 초과되었습니다.'));
      }, timeoutMs);

      state.pending.set(requestId, { resolve, reject, timer });
      window.dispatchEvent(new CustomEvent(EVENT_REQUEST, {
        detail: JSON.stringify({ requestId, url }),
      }));
    });
  }

  function installUiWhenReady() {
    const install = () => {
      if (!document.body) return false;
      ensureButton();
      return true;
    };

    if (!install()) {
      document.addEventListener('DOMContentLoaded', install, { once: true });
    }

    setInterval(() => {
      if (document.body && !document.getElementById(BUTTON_ID)) ensureButton();
    }, 2000);
  }

  function ensureButton() {
    if (document.getElementById(BUTTON_ID)) return;

    const button = document.createElement('button');
    button.id = BUTTON_ID;
    button.type = 'button';
    button.addEventListener('click', exportCurrentChat);
    Object.assign(button.style, {
      position: 'fixed',
      right: '22px',
      bottom: '92px',
      zIndex: '2147483647',
      minWidth: '166px',
      height: '42px',
      padding: '0 15px',
      border: '1px solid rgba(255,255,255,.18)',
      borderRadius: '13px',
      background: 'linear-gradient(135deg, #ff6c46, #ff3f7f)',
      color: '#fff',
      fontSize: '13px',
      fontWeight: '800',
      letterSpacing: '-0.02em',
      boxShadow: '0 10px 28px rgba(0,0,0,.35)',
      cursor: 'pointer',
      userSelect: 'none',
    });
    button.title = '현재 채팅을 Marinara Engine용 JSONL로 저장';
    document.body.appendChild(button);
    state.button = button;
    refreshButton();
  }

  function refreshButton(label) {
    const button = state.button || document.getElementById(BUTTON_ID);
    if (!button) return;
    state.button = button;

    if (label) {
      button.textContent = label;
      return;
    }

    button.disabled = state.exporting;
    button.style.opacity = state.exporting ? '0.72' : '1';
    button.textContent = state.chatId
      ? '📥 Marinara JSONL 저장'
      : '📡 대화를 한 번 다시 열어줘';
  }

  async function exportCurrentChat() {
    if (state.exporting) return;
    if (!state.chatId || !state.baseUrl) {
      alert('아직 현재 채팅의 API 요청을 잡지 못했어.\n\n왼쪽에서 다른 채팅을 눌렀다가, 저장할 채팅을 다시 한 번 열어줘.');
      return;
    }

    const settings = loadSettings();
    const userName = prompt('Marinara에서 사용할 사용자 이름', settings.userName || 'user');
    if (userName === null) return;

    const characterName = prompt('캐릭터 이름을 입력해줘', settings.characterName || '');
    if (characterName === null) return;
    if (!characterName.trim()) {
      alert('캐릭터 이름은 비워둘 수 없어.');
      return;
    }

    const defaultFilename = makeFilename(characterName.trim(), state.chatId);
    const filenameInput = prompt(
      '저장할 파일 이름을 입력해줘.\n\n.jsonl 확장자는 생략해도 자동으로 붙어.',
      defaultFilename,
    );
    if (filenameInput === null) return;

    const filename = normalizeFilename(filenameInput);
    if (!filename) {
      alert('파일 이름은 비워둘 수 없어.');
      return;
    }

    saveSettings({ userName: userName.trim() || 'User', characterName: characterName.trim() });

    state.exporting = true;
    refreshButton('⏳ 대화 불러오는 중…');

    try {
      const fetched = await fetchAllMessages();
      refreshButton('🧵 순서 정리 중…');

      const orderedResult = orderCurrentBranch(fetched.messages);
      const jsonl = convertToMarinaraJsonl({
        messages: orderedResult.messages,
        userName: userName.trim() || 'User',
        characterName: characterName.trim(),
        chatId: state.chatId,
      });

      downloadText(filename, jsonl);

      const branchNote = orderedResult.dropped > 0
        ? `\n현재 분기 밖의 재생성/분기 메시지 ${orderedResult.dropped}개는 제외했어.`
        : '';
      alert(`저장 완료! 🎉\n\n메시지 ${orderedResult.messages.length}개\nAPI 페이지 ${fetched.pages}개${branchNote}\n\n이제 Marinara의 채팅 JSONL 가져오기로 불러오면 돼.`);
    } catch (error) {
      console.error('[Crack → Marinara Exporter]', error);
      alert(`내보내기에 실패했어.\n\n${error instanceof Error ? error.message : String(error)}\n\n채팅을 다시 한 번 클릭한 뒤 재시도해줘.`);
    } finally {
      state.exporting = false;
      refreshButton();
    }
  }

  async function fetchAllMessages() {
    const all = [];
    const seenIds = new Set();
    const seenCursors = new Set();
    let cursor = null;
    let previousSignature = null;
    let preferredCursorMode = null;
    let pages = 0;

    while (pages < MAX_PAGES) {
      refreshButton(`⏳ 불러오는 중… ${all.length}개`);

      let page;
      if (pages === 0) {
        page = { data: await fetchPage(makePageUrl(null, null)), cursorMode: null };
      } else {
        page = await fetchNextPage(cursor, previousSignature, preferredCursorMode, seenIds);
        preferredCursorMode = page.cursorMode;
      }

      const data = page.data;
      const pageMessages = Array.isArray(data.messages) ? data.messages : [];
      if (!Array.isArray(data.messages)) {
        throw new Error('API 응답에서 messages 배열을 찾지 못했습니다.');
      }

      for (const message of pageMessages) {
        const key = message.id || `${message.turnId || ''}|${message.parentTurnId || ''}|${message.role || ''}|${message.content || ''}`;
        if (seenIds.has(key)) continue;
        seenIds.add(key);
        all.push(message);
      }

      pages += 1;
      previousSignature = pageSignature(pageMessages, data.nextCursor);

      if (!data.hasNext) {
        return { messages: all, pages };
      }

      cursor = data.nextCursor;
      if (cursor === null || cursor === undefined || cursor === '') {
        throw new Error('hasNext는 true인데 nextCursor가 비어 있습니다.');
      }

      const cursorKey = stableStringify(cursor);
      if (seenCursors.has(cursorKey)) {
        throw new Error('같은 nextCursor가 반복되어 무한 반복을 중단했습니다.');
      }
      seenCursors.add(cursorKey);
    }

    throw new Error(`페이지가 ${MAX_PAGES}개를 넘어 안전을 위해 중단했습니다.`);
  }

  async function fetchNextPage(cursor, previousSignature, preferredMode, seenIds) {
    const modes = cursorModes(cursor, preferredMode);
    const errors = [];

    for (const mode of modes) {
      try {
        const data = await fetchPage(makePageUrl(cursor, mode));
        const messages = Array.isArray(data.messages) ? data.messages : [];
        const signature = pageSignature(messages, data.nextCursor);
        const hasNewMessage = messages.some((message) => {
          const key = message.id || `${message.turnId || ''}|${message.parentTurnId || ''}|${message.role || ''}|${message.content || ''}`;
          return !seenIds.has(key);
        });

        if (signature !== previousSignature && (hasNewMessage || !data.hasNext)) {
          return { data, cursorMode: mode };
        }
        errors.push(`${mode}: 같은 페이지가 다시 반환됨`);
      } catch (error) {
        errors.push(`${mode}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    throw new Error(`다음 페이지 커서 형식을 판별하지 못했습니다.\n${errors.join('\n')}`);
  }

  function cursorModes(cursor, preferredMode) {
    const modes = [];
    if (preferredMode) modes.push(preferredMode);
    modes.push('cursor', 'nextCursor');
    if (cursor && typeof cursor === 'object' && !Array.isArray(cursor)) modes.push('flat');
    return [...new Set(modes)];
  }

  function makePageUrl(cursor, mode) {
    const url = new URL(state.baseUrl);
    url.searchParams.set('limit', String(PAGE_LIMIT));

    if (cursor !== null && cursor !== undefined && mode) {
      const value = typeof cursor === 'string' ? cursor : JSON.stringify(cursor);
      if (mode === 'flat' && cursor && typeof cursor === 'object' && !Array.isArray(cursor)) {
        for (const [key, item] of Object.entries(cursor)) {
          if (item !== undefined && item !== null) url.searchParams.set(key, String(item));
        }
      } else {
        url.searchParams.set(mode, value);
      }
    }
    return url.href;
  }

  async function fetchPage(url) {
    const response = await bridgeFetch(url);
    if (!response.ok) {
      let message = response.error || `${response.status} ${response.statusText || ''}`.trim();
      try {
        const parsed = JSON.parse(response.text || '{}');
        message = parsed.message || parsed.error || message;
      } catch (_) {}
      throw new Error(`API 요청 실패: ${message}`);
    }

    let payload;
    try {
      payload = JSON.parse(response.text);
    } catch (_) {
      throw new Error('API 응답이 JSON 형식이 아닙니다.');
    }

    const data = payload && payload.data ? payload.data : payload;
    if (!data || typeof data !== 'object') {
      throw new Error('API 응답의 data 구조를 읽지 못했습니다.');
    }
    return data;
  }

  function pageSignature(messages, nextCursor) {
    const ids = messages.slice(0, 3).concat(messages.slice(-3)).map((message) => message.id || message.turnId || '');
    return `${messages.length}|${ids.join(',')}|${stableStringify(nextCursor)}`;
  }

  function orderCurrentBranch(rawMessages) {
    const messages = rawMessages.filter((message) => message && typeof message.content === 'string');
    if (messages.length < 2) return { messages, dropped: 0 };

    let forward = 0;
    let reverse = 0;
    for (let i = 0; i < messages.length - 1; i += 1) {
      const a = messages[i];
      const b = messages[i + 1];
      if (b.parentTurnId && a.turnId && b.parentTurnId === a.turnId) forward += 1;
      if (a.parentTurnId && b.turnId && a.parentTurnId === b.turnId) reverse += 1;
    }

    const chronological = reverse > forward ? [...messages].reverse() : [...messages];

    const byTurnId = new Map();
    let duplicateTurnId = false;
    for (const message of chronological) {
      if (!message.turnId) continue;
      if (byTurnId.has(message.turnId)) duplicateTurnId = true;
      byTurnId.set(message.turnId, message);
    }

    if (duplicateTurnId || byTurnId.size < 2) {
      return { messages: chronological, dropped: 0 };
    }

    const latest = chronological[chronological.length - 1];
    if (!latest.turnId) return { messages: chronological, dropped: 0 };

    const chainNewestFirst = [];
    const visited = new Set();
    let current = latest;

    while (current && current.turnId && !visited.has(current.turnId)) {
      chainNewestFirst.push(current);
      visited.add(current.turnId);
      current = current.parentTurnId ? byTurnId.get(current.parentTurnId) : null;
    }

    const chain = chainNewestFirst.reverse();
    const minimumUsefulCoverage = Math.max(2, Math.floor(chronological.length * 0.55));
    if (chain.length >= minimumUsefulCoverage) {
      return {
        messages: chain,
        dropped: chronological.length - chain.length,
      };
    }

    return { messages: chronological, dropped: 0 };
  }

  function convertToMarinaraJsonl({ messages, userName, characterName, chatId }) {
    const now = new Date();
    const timestamps = buildTimestamps(messages, now);
    const lines = [];

    lines.push(JSON.stringify({
      user_name: userName,
      character_name: characterName,
      create_date: now.toISOString(),
      chat_metadata: {
        source: 'crack.wrtn.ai',
        source_chat_id: chatId,
        exported_at: now.toISOString(),
        exporter: 'Crack → Marinara JSONL Exporter 0.1.1',
      },
    }));

    messages.forEach((message, index) => {
      const role = String(message.role || '').toLowerCase();
      const isUser = role === 'user';
      const isSystem = role === 'system';
      lines.push(JSON.stringify({
        name: isSystem ? 'System' : (isUser ? userName : characterName),
        is_user: isUser,
        is_system: isSystem,
        mes: message.content,
        send_date: timestamps[index].toISOString(),
      }));
    });

    return `${lines.join('\n')}\n`;
  }

  function buildTimestamps(messages, now) {
    const parsed = messages.map((message) => parseTimestampFromContent(message.content));
    const fallbackStart = new Date(now.getTime() - Math.max(messages.length, 1) * 1000);
    const result = new Array(messages.length);

    for (let i = 0; i < messages.length; i += 1) {
      if (parsed[i]) {
        result[i] = parsed[i];
        continue;
      }

      if (i + 1 < messages.length && parsed[i + 1]) {
        result[i] = new Date(parsed[i + 1].getTime() - 1000);
      } else if (i > 0 && result[i - 1]) {
        result[i] = new Date(result[i - 1].getTime() + 1000);
      } else {
        result[i] = new Date(fallbackStart.getTime() + i * 1000);
      }
    }

    for (let i = 1; i < result.length; i += 1) {
      if (result[i].getTime() <= result[i - 1].getTime()) {
        result[i] = new Date(result[i - 1].getTime() + 1000);
      }
    }
    return result;
  }

  function parseTimestampFromContent(content) {
    if (typeof content !== 'string') return null;
    const match = content.match(/(20\d{2})\.\s*(\d{1,2})\.\s*(\d{1,2}).{0,80}?(AM|PM|오전|오후)\s*(\d{1,2}):(\d{2})/is);
    if (!match) return null;

    let hour = Number(match[5]);
    const minute = Number(match[6]);
    const marker = match[4].toUpperCase();
    if ((marker === 'PM' || marker === '오후') && hour < 12) hour += 12;
    if ((marker === 'AM' || marker === '오전') && hour === 12) hour = 0;

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+09:00`);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function makeFilename(characterName, chatId) {
    const safeName = characterName.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim() || 'character';
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    return `${safeName}_${chatId.slice(0, 8)}_${stamp}.jsonl`;
  }

  function normalizeFilename(value) {
    let filename = String(value || '').trim();
    if (!filename) return '';

    filename = filename
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, ' ')
      .replace(/[. ]+$/g, '')
      .trim();

    if (!filename) return '';
    if (!/\.jsonl$/i.test(filename)) filename += '.jsonl';
    return filename;
  }

  function downloadText(filename, text) {
    const blob = new Blob([text], { type: 'application/x-ndjson;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function loadSettings() {
    try {
      return JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    } catch (_) {
      return {};
    }
  }

  function saveSettings(settings) {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (_) {}
  }

  function stableStringify(value) {
    if (value === undefined) return 'undefined';
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
})();
