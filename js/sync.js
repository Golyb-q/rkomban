'use strict';

/* Один адресуемый Nostr event на всю доску. Ключ и метаданные не входят в экспорт. */
var kanbanSync = (function () {
  var META = 'rkomban-nostr-sync-v1';
  var BACKUP = 'rkomban-nostr-backup-v1';
  var RELAYS = 'rkomban-nostr-relays-v1';
  var KIND = 30078, TAG = 'rkomban-board-v1';
  var DEFAULTS = ['wss://nos.lol/', 'wss://nostr.oxtr.dev/', 'wss://relay.nostr.com/', 'wss://nostr.mom/'];
  var config = null, relays = DEFAULTS.slice(), libPromise, ui = {}, timer, busy = false;
  var conflict = null, lastSeen = null, applying = false, ready = false, paused = false;
  var relayRows = new Map();
  var encoder = new TextEncoder();

  function read(key) { try { return JSON.parse(localStorage.getItem(key)); } catch (_) { return null; } }
  function saveConfig() { localStorage.setItem(META, JSON.stringify(config)); }
  function snapshot() {
    var data = JSON.parse(JSON.stringify(state));
    // Навигация не является изменением доски.
    data.currentId = data.rootId;
    return JSON.stringify(data);
  }
  function status(message, tone) {
    if (!ui.syncStatus) return;
    ui.syncStatus.textContent = message;
    ui.syncStatus.dataset.tone = tone || '';
    ui.syncIndicator.dataset.tone = tone || (config && relays.length ? 'pending' : '');
    ui.syncIndicator.title = message;
    ui.syncIndicator.setAttribute('aria-label', message);
    ui.syncBtn.title = message;
  }
  function feedback(el, message) {
    el.textContent = message || '';
    el.hidden = !message;
  }
  function renderRelays() {
    relayRows.clear();
    var list = ui.syncRelayList;
    list.replaceChildren();
    if (!relays.length) {
      var empty = document.createElement('li');
      empty.textContent = 'Нет сохранённых релеев.';
      list.append(empty);
      return;
    }
    relays.forEach(function (url) {
      var row = document.createElement('li');
      var address = document.createElement('strong');
      address.textContent = url;
      var readState = document.createElement('span');
      readState.textContent = 'Чтение — ещё не проверено';
      var writeState = document.createElement('span');
      writeState.textContent = 'Последняя запись — ещё не проверена';
      row.append(address, readState, writeState);
      list.append(row);
      relayRows.set(url, { read: readState, write: writeState });
    });
  }
  function relayStatus(url, writing, result) {
    var field = relayRows.get(url)[writing ? 'write' : 'read'];
    var label = writing ? 'Последняя запись' : 'Чтение';
    field.dataset.tone = result ? (result.ok ? 'ok' : 'error') : 'pending';
    field.textContent = label + ' — ' + (result ? (result.ok ? 'успешно' : 'сбой · ' + result.reason) : 'проверяем…');
  }
  function relayQuorum() { return Math.min(2, relays.length); }
  function refresh() {
    ui.syncConnected.hidden = !config;
    ui.syncDisconnected.hidden = !!config;
    ui.syncConflict.hidden = !conflict;
    ui.syncUseRemote.hidden = !conflict || !conflict.remote;
    ui.syncConflictText.textContent = conflict ? conflict.message : '';
    ui.syncKeyDisplay.value = config ? config.key : '';
    ui.syncBackup.hidden = !localStorage.getItem(BACKUP);
    ui.syncCheckRelays.hidden = !!config;
    ['syncCreate','syncConnect','syncNow','syncDisconnect','syncUseRemote','syncUseLocal','syncSaveRelays','syncCheckRelays'].forEach(function (id) { ui[id].disabled = busy || paused; });
    if (!relays.length) ui.syncCheckRelays.disabled = ui.syncNow.disabled = true;
  }
  function library() {
    // Для полностью локальной зависимости замените URL на ./vendor/nostr-tools.js (README).
    if (!libPromise) {
      libPromise = import('https://esm.sh/nostr-tools@2.17.0?bundle').catch(function (err) {
        libPromise = null;
        throw new Error('Не удалось загрузить библиотеку Nostr: ' + err.message);
      });
    }
    return libPromise;
  }
  function credentials(lib, key) {
    var decoded = lib.nip19.decode(key.trim());
    if (decoded.type !== 'nsec' || !(decoded.data instanceof Uint8Array) || decoded.data.length !== 32) throw new Error('Нужен секретный ключ nsec.');
    var pk = lib.getPublicKey(decoded.data);
    return { lib: lib, sk: decoded.data, pk: pk, enc: lib.nip44.v2.utils.getConversationKey(decoded.data, pk) };
  }
  function b64(bytes) {
    var s = ''; for (var i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    return btoa(s);
  }
  async function pack(text) {
    var raw = 'json:' + text;
    if (typeof CompressionStream !== 'undefined') {
      var zipped = new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
      var compressed = 'gzip:' + b64(zipped);
      if (encoder.encode(compressed).length < encoder.encode(raw).length) raw = compressed;
    }
    if (encoder.encode(raw).length > 65535) throw new Error('Доска превышает лимит NIP-44 (65 535 байт после упаковки). Экспортируй JSON; синхронизация не выполнена.');
    return raw;
  }
  async function unpack(text) {
    if (text.startsWith('json:')) return text.slice(5);
    if (!text.startsWith('gzip:')) throw new Error('Неизвестный формат сетевой доски.');
    if (typeof DecompressionStream === 'undefined') throw new Error('Браузер не поддерживает распаковку gzip.');
    var bytes = Uint8Array.from(atob(text.slice(5)), function (c) { return c.charCodeAt(0); });
    var reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    var parts = [], size = 0;
    try {
      while (true) {
        var part = await reader.read(); if (part.done) break;
        size += part.value.length;
        if (size > 5 * 1024 * 1024) throw new Error('Слишком большая распакованная доска.');
        parts.push(part.value);
      }
    } finally { await reader.cancel().catch(function () {}); }
    return new TextDecoder('utf-8', {fatal: true}).decode(await new Blob(parts).arrayBuffer());
  }
  function isBoard(data) {
    return data && typeof data === 'object' && typeof data.rootId === 'string' && data.tasks && !Array.isArray(data.tasks) && typeof data.tasks === 'object' && Object.prototype.hasOwnProperty.call(data.tasks, data.rootId) && Array.isArray(data.columns);
  }
  function newer(a, b) { return !b || a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id); }
  function validEvent(event, auth) {
    try { return event && event.kind === KIND && event.pubkey === auth.pk && Number.isSafeInteger(event.created_at) && event.created_at >= 0 && Array.isArray(event.tags) && event.tags.find(function (t) { return t[0] === 'd'; })?.[1] === TAG && auth.lib.verifyEvent(event); } catch (_) { return false; }
  }

  // Отдельное соединение на каждый запрос: различаем пустой ответ (EOSE) и сбой.
  function request(url, auth, event) {
    return new Promise(function (resolve) {
      var ws, done = false, best = null, authId = null, retried = false, awaitingAuth = false;
      var sub = 'rkomban';
      var filter = { kinds: [KIND], '#d': [TAG], limit: auth ? 1 : 0 };
      if (auth) filter.authors = [auth.pk];
      var timeout = setTimeout(function () { finish(false, 'тайм-аут'); }, 9000);
      function finish(ok, reason) {
        if (done) return; done = true; clearTimeout(timeout);
        if (ws) { try { ws.close(); } catch (_) {} }
        resolve({ url: url, ok: ok, event: best, reason: reason || '' });
      }
      function send(payload) { ws.send(JSON.stringify(payload)); }
      function start() {
        if (event) send(['EVENT', event]);
        else send(['REQ', sub, filter]);
      }
      try { ws = new WebSocket(url); } catch (_) { finish(false, 'ошибка WebSocket'); return; }
      ws.onopen = start;
      ws.onerror = function () { finish(false, 'ошибка соединения'); };
      ws.onclose = function () { finish(false, 'соединение закрыто'); };
      ws.onmessage = function (msg) {
        if (done || typeof msg.data !== 'string') return;
        try {
          var m = JSON.parse(msg.data); if (!Array.isArray(m)) return;
          if (auth && m[0] === 'AUTH' && typeof m[1] === 'string' && !authId && !retried) {
            var signed = auth.lib.finalizeEvent({ kind: 22242, created_at: Math.floor(Date.now()/1000), tags: [['relay', url], ['challenge', m[1]]], content: '' }, auth.sk);
            authId = signed.id; send(['AUTH', signed]); return;
          }
          if (m[0] === 'OK' && authId && m[1] === authId) {
            if (!m[2]) { finish(false, 'AUTH: ' + m[3]); return; }
            authId = null; retried = true; awaitingAuth = false;
            start(); return;
          }
          if (auth && !event && m[0] === 'EVENT' && m[1] === sub && validEvent(m[2], auth) && newer(m[2], best)) best = m[2];
          if (!event && m[0] === 'EOSE' && m[1] === sub && !awaitingAuth && !authId) finish(true);
          if ((!event && m[0] === 'CLOSED' && m[1] === sub) || (event && m[0] === 'OK' && m[1] === event.id)) {
            if (event && m[2] === true) { finish(true); return; }
            var reason = String((event ? m[3] : m[2]) || 'запрос отклонён');
            if (auth && reason.startsWith('auth-required:') && !retried) { awaitingAuth = true; return; }
            finish(false, reason);
          }
        } catch (_) { finish(false, 'некорректный ответ релея'); }
      };
    });
  }
  async function network(auth, event) {
    var urls = relays.slice(), results = [], next = 0;
    var writing = !!event;
    urls.forEach(function (url) { relayStatus(url, writing, null); });
    // Ограничиваем одновременные соединения, обрабатывая весь список.
    await Promise.all(Array.from({ length: Math.min(8, urls.length) }, async function () {
      while (next < urls.length) {
        var url = urls[next++];
        var result = await request(url, auth, event);
        results.push(result);
        relayStatus(url, writing, result);
      }
    }));
    var good = results.filter(function (r) { return r.ok; });
    var best = null;
    // Даже от релея без EOSE могло прийти валидное более новое событие.
    results.forEach(function (r) { if (r.event && newer(r.event, best)) best = r.event; });
    return { good: good.length, best: best, copies: best ? good.filter(function (r) { return r.event && r.event.id === best.id; }).length : 0 };
  }
  function backup() {
    localStorage.setItem(BACKUP, JSON.stringify(state));
    ui.syncBackup.hidden = false;
  }
  function setConflict(remote, message) { conflict = { remote: remote, message: message }; status(message, 'error'); refresh(); }
  function setBase(event, data) {
    var next = Object.assign({}, config, { base: { event: event, data: data }, pending: null, joining: false });
    localStorage.setItem(META, JSON.stringify(next)); config = next;
  }
  async function decode(event, auth) {
    var data = await unpack(auth.lib.nip44.v2.decrypt(event.content, auth.enc));
    if (!isBoard(JSON.parse(data))) throw new Error('Сетевой JSON не похож на доску rKomban.');
    return data;
  }
  function apply(event, data) {
    if (draggingId) throw new Error('Заверши перетаскивание карточки и повтори синхронизацию.');
    var previous = state, current = state.currentId;
    backup(); applying = true;
    try {
      var parsed = JSON.parse(data); parsed.currentId = current;
      state = normalizeState(parsed); persist();
      setBase(event, snapshot());
    } catch (err) {
      state = previous; persist(); throw err;
    } finally { applying = false; }
    updateBrowserHistory('replace'); render();
  }
  async function publish(auth, data, newest) {
    var text = await pack(data);
    var ts = Math.floor(Date.now()/1000);
    if (newest) ts = Math.max(ts, newest.created_at + 1);
    if (config.base) ts = Math.max(ts, config.base.event.created_at + 1);
    if (config.pending) ts = Math.max(ts, config.pending.event.created_at + 1);
    if (ts > Math.floor(Date.now()/1000) + 60) throw new Error('Часы устройства или сетевого события расходятся более чем на минуту.');
    var event = auth.lib.finalizeEvent({ kind: KIND, created_at: ts, tags: [['d', TAG]], content: auth.lib.nip44.v2.encrypt(text, auth.enc) }, auth.sk);
    config.pending = { event: event, data: data }; saveConfig();
    var result = await network(auth, event);
    if (paused) throw new Error('Другая вкладка изменила данные. Перезагрузи страницу.');
    if (result.good > 0) setBase(event, data);
    if (result.good < relayQuorum()) throw new Error('Запись подтвердили ' + result.good + ' из ' + relays.length + ' релеев. Повторим позже.');
    status('Синхронизировано · ' + result.good + '/' + relays.length + ' релеев · ' + new Date().toLocaleTimeString(), 'ok');
  }
  async function repair(auth, event, data) {
    var result = await network(auth, event);
    if (paused) throw new Error('Другая вкладка изменила данные. Перезагрузи страницу.');
    if (result.good > 0) setBase(event, data);
    if (result.good < relayQuorum()) throw new Error('Репликацию подтвердили ' + result.good + ' из ' + relays.length + ' релеев. Повторим позже.');
    status('Синхронизировано · ' + result.good + '/' + relays.length + ' релеев', 'ok');
  }
  async function sync(choice) {
    if (!config || busy || paused || (!choice && conflict)) return;
    if (!relays.length) { status('Нет настроенных релеев. Доска сохранена локально.'); return; }
    if (draggingId) {
      if (!conflict) {
        status('Синхронизация продолжится после перетаскивания.');
        schedule(1000);
      }
      return;
    }
    busy = true; refresh(); status('Проверяем сетевую версию…');
    try {
      var auth = credentials(await library(), config.key);
      var result = await network(auth, null);
      if (paused) throw new Error('Другая вкладка изменила доску. Перезагрузи страницу.');
      if (result.good < relayQuorum()) throw new Error('Ответили только ' + result.good + ' из ' + relays.length + ' релеев. Доска сохранена локально.');
      var remote = result.best, data = snapshot(), base = config.base, pending = config.pending;
      var remoteData = remote ? await decode(remote, auth) : null;
      if (paused) throw new Error('Другая вкладка изменила доску. Перезагрузи страницу.');
      data = snapshot();
      if (choice) {
        if (!conflict || (remote && remote.id) !== (conflict.remote && conflict.remote.id)) { setConflict(remote, 'Сетевая версия изменилась. Проверь выбор ещё раз.'); return; }
        if (choice === 'remote') {
          if (!remote) throw new Error('Сетевая версия отсутствует.');
          apply(remote, remoteData); conflict = null;
          if (result.copies < relayQuorum()) await repair(auth, remote, snapshot());
          else status('Сетевая версия принята.', 'ok');
        } else {
          backup(); conflict = null; await publish(auth, data, remote);
        }
        return;
      }
      if (pending && remote && remote.id === pending.event.id) {
        setBase(remote, pending.data); base = config.base; pending = null;
      }
      if (base && remote && remote.id !== base.event.id && !newer(remote, base.event)) {
        // Нельзя заменить локально известное новое состояние старой репликой.
        if (pending) { setConflict(remote, 'Есть незавершённая запись и устаревшая сетевая копия. Выбери версию.'); return; }
        await repair(auth, base.event, base.data); return;
      }
      if (pending && (!remote || !newer(remote, pending.event))) {
        // Повторяем ровно то же подписанное событие, не генерируя новую версию.
        await repair(auth, pending.event, pending.data); return;
      }
      if (!remote) {
        if (base) { await repair(auth, base.event, base.data); return; }
        if (config.joining) { setConflict(null, 'На ответивших релеях нет доски для этого ключа. Можно явно опубликовать локальную версию.'); return; }
        await publish(auth, data, null); return;
      }
      if (!base || remote.id !== base.event.id) {
        if (data === remoteData) { setBase(remote, data); }
        else if (base && data === base.data && !pending) { apply(remote, remoteData); }
        else { setConflict(remote, 'Локальная и сетевая доски различаются. Выбери, какую сохранить; предыдущая локальная доска будет доступна для скачивания.'); return; }
        if (result.copies < relayQuorum()) await repair(auth, remote, snapshot());
        else status('Сетевая версия получена · ' + result.copies + ' релеев', 'ok');
        return;
      }
      if (data !== base.data) { await publish(auth, data, remote); return; }
      if (result.copies < relayQuorum()) await repair(auth, remote, base.data);
      else status('Синхронизировано · ' + result.copies + '/' + relays.length + ' релеев', 'ok');
    } catch (err) { status(err.message || String(err), 'error'); }
    finally {
      busy = false; refresh(); lastSeen = snapshot();
      // Изменения, сделанные пока шёл запрос, не теряются и будут отправлены позднее.
      if (config && !conflict && !paused) {
        var dirty = config.base && lastSeen !== config.base.data;
        if (dirty && ui.syncStatus.dataset.tone === 'ok') status('Есть новые локальные изменения; ожидают отправки.');
        schedule(dirty ? 10000 : 60000);
      }
    }
  }
  function schedule(ms) { clearTimeout(timer); if (config && relays.length && !conflict && !paused) timer = setTimeout(function () { sync(); }, ms); }
  function onPersist() {
    if (!ready || applying) return;
    var current = snapshot(); if (current === lastSeen) return;
    lastSeen = current;
    if (config && relays.length && !conflict && !paused) { status('Изменения сохранены локально; ожидают синхронизации.'); schedule(5000); }
  }
  async function connect(create) {
    if (busy || config || paused) return;
    busy = true; refresh();
    status('Подключаем синхронизацию…', 'pending');
    try {
      var lib = await library();
      var key = create ? lib.nip19.nsecEncode(lib.generateSecretKey()) : ui.syncKeyInput.value.trim();
      credentials(lib, key);
      config = { key: key, joining: !create, base: null, pending: null };
      try { saveConfig(); } catch (err) { config = null; throw err; }
      ui.syncKeyInput.value = ''; lastSeen = snapshot(); conflict = null;
      renderRelays();
      feedback(ui.syncRelayFeedback);
    } catch (err) { status(err.message || String(err), 'error'); }
    finally { busy = false; refresh(); }
    if (config) await sync();
  }
  async function checkRelays() {
    if (config || busy || paused || !relays.length) return;
    busy = true; refresh();
    feedback(ui.syncRelayFeedback, 'Проверяем чтение на сохранённых релеях…');
    try {
      var result = await network(null, null);
      feedback(ui.syncRelayFeedback, 'На чтение ответили ' + result.good + ' из ' + relays.length + ' релеев.');
    } finally { busy = false; refresh(); }
  }
  function init() {
    ['syncBtn','syncDialog','syncClose','syncStatus','syncIndicator','syncDisconnected','syncCreate','syncKeyInput','syncConnect','syncConnected','syncKeyDisplay','syncReveal','syncCopy','syncKeyFeedback','syncConflict','syncConflictText','syncUseRemote','syncUseLocal','syncNow','syncDisconnect','syncRelays','syncSaveRelays','syncCheckRelays','syncRelayDetails','syncRelayList','syncRelayFeedback','syncBackup'].forEach(function (id) { ui[id] = document.getElementById(id); });
    config = read(META); if (!config || typeof config.key !== 'string') config = null;
    var stored = read(RELAYS); if (Array.isArray(stored)) relays = stored;
    ui.syncRelays.value = relays.join('\n'); renderRelays(); lastSeen = snapshot(); ready = true; refresh();
    ui.syncBtn.onclick = function () { els.menu.classList.remove('open'); ui.syncDialog.showModal(); };
    ui.syncIndicator.onclick = function () { ui.syncRelayDetails.open = true; ui.syncBtn.onclick(); };
    ui.syncClose.onclick = function () { ui.syncDialog.close(); };
    ui.syncDialog.addEventListener('close', function () { ui.syncKeyDisplay.type = 'password'; ui.syncReveal.textContent = 'Показать'; ui.syncKeyInput.value = ''; feedback(ui.syncKeyFeedback); });
    ui.syncCreate.onclick = function () { connect(true); };
    ui.syncConnect.onclick = function () { connect(false); };
    ui.syncNow.onclick = function () { if (conflict) { conflict = null; refresh(); } sync(); };
    ui.syncUseRemote.onclick = function () { if (confirm('Заменить локальную доску сетевой? Будет создана локальная резервная копия.')) sync('remote'); };
    ui.syncUseLocal.onclick = function () { if (confirm('Опубликовать локальную доску вместо сетевой? Сетевая версия может быть потеряна.')) sync('local'); };
    ui.syncReveal.onclick = function () { var show = ui.syncKeyDisplay.type === 'password'; ui.syncKeyDisplay.type = show ? 'text' : 'password'; ui.syncReveal.textContent = show ? 'Скрыть' : 'Показать'; };
    ui.syncCopy.onclick = async function () { try { await navigator.clipboard.writeText(config.key); feedback(ui.syncKeyFeedback, 'Ключ скопирован. Не передавай его посторонним.'); } catch (_) { feedback(ui.syncKeyFeedback, 'Не удалось скопировать автоматически. Покажи ключ и скопируй вручную.'); } };
    ui.syncDisconnect.onclick = function () { if (confirm('Отключить синхронизацию и удалить ключ из браузера? Локальная доска и сетевые записи останутся.')) { localStorage.removeItem(META); config = null; conflict = null; clearTimeout(timer); renderRelays(); feedback(ui.syncKeyFeedback); feedback(ui.syncRelayFeedback); refresh(); status('Синхронизация отключена.'); } };
    ui.syncSaveRelays.onclick = function () {
      try {
        var urls = Array.from(new Set(ui.syncRelays.value.split(/\s+/).filter(Boolean).map(function (x) { var u = new URL(x); if (u.protocol !== 'wss:' || u.username || u.password || u.hash) throw new Error('Нужны WSS-адреса без логина, пароля и фрагмента.'); return u.href; })));
        localStorage.setItem(RELAYS, JSON.stringify(urls)); relays = urls;
        ui.syncRelays.value = urls.join('\n'); conflict = null; renderRelays(); refresh();
        feedback(ui.syncRelayFeedback, 'Адреса сохранены.');
        if (config) { clearTimeout(timer); sync(); }
      } catch (err) { feedback(ui.syncRelayFeedback, err.message); }
    };
    ui.syncCheckRelays.onclick = checkRelays;
    ui.syncBackup.onclick = function () { var raw = localStorage.getItem(BACKUP); if (!raw) return; var url = URL.createObjectURL(new Blob([raw], {type: 'application/json'})); var a = document.createElement('a'); a.href = url; a.download = 'rkomban-before-sync.json'; a.click(); setTimeout(function () { URL.revokeObjectURL(url); }, 1000); };
    window.addEventListener('online', function () { schedule(0); });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) schedule(0); });
    window.addEventListener('storage', function (e) { if (e.key === STORAGE_KEY || e.key === META || e.key === RELAYS || e.key === null) { if (!config && e.key === STORAGE_KEY) return; paused = true; clearTimeout(timer); status('Другая вкладка изменила данные. Перезагрузи эту вкладку перед продолжением работы.', 'error'); refresh(); } });
    if (config && relays.length) { status('Подключено. Проверяем сеть…'); schedule(0); }
    else if (config) sync();
  }
  return { init: init, onPersist: onPersist };
})();
