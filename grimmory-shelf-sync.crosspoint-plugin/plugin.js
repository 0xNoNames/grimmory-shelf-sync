(function () {
  'use strict';

  var VERSION = '1.0.0';
  var PAGE_SIZE = 20;
  var MAX_PAGES = 200;
  var SEGMENT_BYTES = 256 * 1024;
  var DEFAULTS = { shelf: 'crosspoint', dest_dir: '/books/grimmory' };

  function trimServer(url) {
    return String(url || '').trim().replace(/\/+$/, '');
  }

  function normDir(dir) {
    var d = String(dir || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (!d) d = DEFAULTS.dest_dir;
    if (d.charAt(0) !== '/') d = '/' + d;
    return d;
  }

  function dirOf(path) {
    var i = path.lastIndexOf('/');
    return i <= 0 ? '/' : path.slice(0, i);
  }

  function baseName(path) {
    return path.slice(path.lastIndexOf('/') + 1);
  }

  function countOf(n, noun) {
    return n + ' ' + noun + (n === 1 ? '' : 's');
  }

  function sanitizeName(s) {
    var out = String(s || '')
      .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[.\s]+/, '')
      .replace(/[.\s]+$/, '');
    var chars = Array.from(out);
    if (chars.length > 90) out = chars.slice(0, 90).join('').trim();
    return out;
  }

  function bookFileName(book) {
    var author = Array.isArray(book.authors) && book.authors.length ? book.authors[0] : '';
    var stem = sanitizeName(author ? book.title + ' - ' + author : book.title);
    return (stem || 'book-' + book.id) + '.epub';
  }

  function httpError(what, status, body) {
    var detail = '';
    try {
      var j = JSON.parse(body);
      detail = j.message || j.error || '';
    } catch (e) {
      detail = String(body || '').slice(0, 120);
    }
    var err = new Error(what + ' failed (HTTP ' + status + ')' + (detail ? ': ' + detail : ''));
    err.status = status;
    return err;
  }

  function jwtClaims(token) {
    try {
      var part = String(token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      while (part.length % 4) part += '=';
      var c = JSON.parse(atob(part));
      return c && typeof c === 'object' ? c : null;
    } catch (e) {
      return null;
    }
  }

  function makeGrimmory(relay, server, auth, onTokens, now) {
    now = now || Date.now;
    var NBF_GRACE_MS = 5 * 60 * 1000;

    async function send(method, path, body, headers) {
      var h = Object.assign({ Accept: 'application/json' }, headers || {});
      if (body !== undefined) h['Content-Type'] = 'application/json';
      return relay(method, server + path, h, body === undefined ? '' : JSON.stringify(body));
    }

    async function save() {
      if (onTokens) await onTokens(auth.refreshToken || null, auth.accessToken || null);
    }

    async function takeTokens(r, what) {
      if (r.status < 200 || r.status >= 300) throw httpError(what, r.status, r.body);
      var t = JSON.parse(r.body);
      if (!t.accessToken || !t.refreshToken) throw new Error(what + ': no token in the answer');
      auth.accessToken = t.accessToken;
      auth.refreshToken = t.refreshToken;
      await save();
      return t;
    }

    async function login(username, password) {
      var r = await send('POST', '/api/v1/auth/login', { username: username, password: password });
      if (r.status === 401 || r.status === 403) throw new Error('Sign-in refused: check the username and password.');
      return takeTokens(r, 'Sign-in');
    }

    function accessValid() {
      var c = auth.accessToken ? jwtClaims(auth.accessToken) : null;
      return !!(c && c.exp && c.exp * 1000 > now() + 60 * 1000);
    }

    function tooSoon(nbfMs) {
      var wait = Math.max(1, Math.ceil((nbfMs - now()) / 1000));
      return new Error('Grimmory accepts a renewed session only 2 minutes after issuing it. Try again in ' +
        (nbfMs > now() ? wait + ' s.' : 'a few minutes (check the clocks of this device and the server).'));
    }

    async function refresh() {
      if (!auth.refreshToken) throw signedOut('You are not signed in to Grimmory. Sign in again.');
      var c = jwtClaims(auth.refreshToken);
      if (c && c.nbf && c.nbf * 1000 > now()) throw tooSoon(c.nbf * 1000);
      var r = await send('POST', '/api/v1/auth/refresh', { refreshToken: auth.refreshToken });
      if (r.status === 401 || r.status === 403 || r.status === 400) {
        if (c && c.nbf && now() < c.nbf * 1000 + NBF_GRACE_MS) throw tooSoon(c.nbf * 1000);
        var expired = !!(c && c.exp && c.exp * 1000 <= now());
        auth.refreshToken = null;
        auth.accessToken = null;
        await save();
        throw signedOut(expired
          ? 'Your Grimmory session expired (30 days without a sync). Sign in again.'
          : 'Grimmory refused the saved session (it was revoked, or used by another copy of this plugin). Sign in again.');
      }
      return takeTokens(r, 'Token refresh');
    }

    function signedOut(message) {
      var err = new Error(message);
      err.needSignIn = true;
      return err;
    }

    async function getJson(path, what) {
      if (!accessValid()) await refresh();
      var r = await send('GET', path, undefined, { Authorization: 'Bearer ' + auth.accessToken });
      if (r.status === 401) {
        await refresh();
        r = await send('GET', path, undefined, { Authorization: 'Bearer ' + auth.accessToken });
      }
      if (r.status < 200 || r.status >= 300) throw httpError(what, r.status, r.body);
      return JSON.parse(r.body);
    }

    return {
      login: login,
      refresh: refresh,
      authHeaders: function () { return { Authorization: 'Bearer ' + auth.accessToken }; },

      findShelf: async function (name) {
        var shelves = await getJson('/api/v1/app/shelves', 'Listing shelves');
        var want = String(name).trim().toLowerCase();
        for (var i = 0; i < shelves.length; i++) {
          if (String(shelves[i].name || '').trim().toLowerCase() === want) return shelves[i];
        }
        return null;
      },

      shelfEpubs: async function (shelfId) {
        var filter = 'shelfId=' + encodeURIComponent(shelfId) + '&fileType=EPUB';
        var ids = await getJson('/api/v1/app/books/ids?' + filter, 'Listing the shelf');
        if (!Array.isArray(ids)) throw new Error('Listing the shelf: unexpected answer');
        var byId = Object.create(null);
        for (var page = 0; page < MAX_PAGES; page++) {
          var res = await getJson('/api/v1/app/books?' + filter + '&sort=addedOn&dir=asc&page=' + page +
            '&size=' + PAGE_SIZE, 'Listing the shelf');
          var content = res.content || [];
          for (var i = 0; i < content.length; i++) byId[String(content[i].id)] = content[i];
          if (!res.hasNext || !content.length) break;
        }
        var books = [];
        for (var j = 0; j < ids.length; j++) {
          var b = byId[String(ids[j])];
          if (!b) b = await getJson('/api/v1/app/books/' + ids[j], 'Reading book ' + ids[j]);
          books.push(b);
        }
        return books;
      },

      epubUrl: function (book) {
        return server + '/api/v1/books/' + book.id + '/content?bookType=EPUB';
      },

      canDownload: async function () {
        var me = await getJson('/api/v1/app/users/me', 'Reading your account');
        return !!(me.canDownload || me.admin || me.isAdmin);
      }
    };
  }

  function makeSd(api, fetchFn) {
    var listings = Object.create(null);

    async function list(dir) {
      if (listings[dir]) return listings[dir];
      var r = await fetchFn('/api/files?path=' + encodeURIComponent(dir));
      var items = r.ok ? await r.json() : null;
      if (!Array.isArray(items)) throw new Error('listing ' + dir + ' failed (HTTP ' + r.status + ')');
      var names = new Set();
      for (var i = 0; i < items.length; i++) if (!items[i].isDirectory) names.add(String(items[i].name).toLowerCase());
      listings[dir] = names;
      return names;
    }

    function key(path) { return baseName(path).toLowerCase(); }

    return {
      exists: async function (path) { return (await list(dirOf(path))).has(key(path)); },
      download: async function (url, dest, headers, onProgress) {
        var offset = 0;
        for (;;) {
          var r = await fetchFn('/api/fetch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ plugin: api.name, url: url, dest: dest, headers: headers || {}, offset: offset, maxBytes: SEGMENT_BYTES })
          });
          var text = await r.text();
          var res;
          try { res = JSON.parse(text); } catch (e) { res = { error: text.trim().slice(0, 120) || 'no answer' }; }
          var err;
          if (!r.ok || res.error || (res.complete === false && !(res.bytes > offset))) {
            err = new Error('download failed' + (res.status > 0 ? ' (HTTP ' + res.status + ')' : '') +
              (res.error ? ': ' + res.error : res.complete === false ? ': no progress' : ''));
            err.result = res;
            throw err;
          }
          offset = res.bytes;
          if (onProgress) onProgress(offset, res.total || 0);
          if (res.complete !== false) break;
        }
        (await list(dirOf(dest))).add(key(dest));
      },
      remove: async function (path) {
        var r = await fetchFn('/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ path: path }).toString()
        });
        if (!r.ok) throw new Error('delete failed (HTTP ' + r.status + '): ' + (await r.text()).slice(0, 120));
        (await list(dirOf(path))).delete(key(path));
      }
    };
  }

  async function syncShelf(opts) {
    var grim = opts.grim, sd = opts.sd, state = opts.state, log = opts.log || function () {};
    var saveState = opts.saveState || async function () {};
    var progress = opts.progress || function () {};
    var stopIfCancelled = function () {
      if (!opts.cancelled || !opts.cancelled()) return;
      var err = new Error('Sync cancelled.');
      err.cancelled = true;
      throw err;
    };
    var shelfName = opts.shelf || DEFAULTS.shelf;
    var destDir = normDir(opts.destDir);
    var summary = { added: 0, kept: 0, removed: 0, failed: 0, noEpub: 0 };
    state.books = state.books || {};

    if (!(await grim.canDownload())) {
      throw new Error('Your Grimmory account is not allowed to download books. An admin can turn on its download permission.');
    }
    var shelf = await grim.findShelf(shelfName);
    if (!shelf) throw new Error('No shelf named "' + shelfName + '" in Grimmory.');
    var books = await grim.shelfEpubs(shelf.id);
    summary.noEpub = Math.max(0, (shelf.bookCount || 0) - books.length);
    log('Shelf "' + shelf.name + '": ' + countOf(books.length, 'EPUB book') + '.');
    stopIfCancelled();

    var wanted = Object.create(null);
    books.forEach(function (b) { wanted[String(b.id)] = b; });

    var ids = Object.keys(state.books);
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      if (wanted[id]) continue;
      stopIfCancelled();
      var entry = state.books[id];
      try {
        if (await sd.exists(entry.path)) {
          await sd.remove(entry.path);
          summary.removed++;
          log('Removed ' + entry.path);
        }
        delete state.books[id];
        await saveState();
      } catch (e) {
        summary.failed++;
        log('Could not remove ' + entry.path + ': ' + e.message);
      }
    }

    var claimed = new Set();
    Object.keys(state.books).forEach(function (k) { claimed.add(state.books[k].path.toLowerCase()); });

    var queue = [];
    for (var j = 0; j < books.length; j++) {
      var book = books[j];
      var key = String(book.id);
      var have = state.books[key];
      if (have && await sd.exists(have.path)) {
        summary.kept++;
        continue;
      }

      var dest = have ? have.path : destDir + '/' + bookFileName(book);
      if (!have && claimed.has(dest.toLowerCase())) dest = destDir + '/' + bookFileName(book).replace(/\.epub$/, ' [' + book.id + '].epub');
      claimed.add(dest.toLowerCase());

      if (!have && await sd.exists(dest)) {
        state.books[key] = { path: dest, title: book.title };
        await saveState();
        summary.kept++;
        log('Found ' + dest + ' already on the card.');
        continue;
      }
      queue.push({ book: book, dest: dest, size: (book.fileSizeKb || 0) * 1024 });
    }

    var doneBytes = 0;
    function report(index, bytes) {
      var allBytes = 0;
      for (var q = 0; q < queue.length; q++) allBytes += queue[q].size;
      var item = queue[index];
      progress({
        index: index, count: queue.length, title: item ? item.book.title : '',
        bytes: bytes, total: item ? item.size : 0,
        doneBytes: doneBytes + bytes, allBytes: allBytes
      });
    }
    if (queue.length) log('Downloading ' + countOf(queue.length, 'book') + '...');

    var full = false;
    for (let k = 0; k < queue.length; k++) {
      const item = queue[k];
      const onProgress = function (bytes, total) {
        if (total) item.size = total;
        report(k, bytes);
        stopIfCancelled();
      };
      stopIfCancelled();
      report(k, 0);
      try {
        var url = grim.epubUrl(item.book);
        try {
          await sd.download(url, item.dest, grim.authHeaders(), onProgress);
        } catch (e) {
          if (!(e.result && e.result.status === 401)) throw e;
          await grim.refresh();
          await sd.download(url, item.dest, grim.authHeaders(), onProgress);
        }
        state.books[String(item.book.id)] = { path: item.dest, title: item.book.title };
        await saveState();
        summary.added++;
        log('Downloaded "' + item.book.title + '".');
      } catch (e) {
        if (e.cancelled) {
          await sd.remove(item.dest + '.part').catch(function () {});
          throw e;
        }
        if (e.result && e.result.error === 'sd write failed') {
          full = true;
          summary.failed += queue.length - k;
          log('The card is full: ' + countOf(queue.length - k, 'book') + ' not downloaded. Free some space and sync again.');
          break;
        }
        summary.failed++;
        item.size = 0;
        log('Could not download "' + item.book.title + '": ' + e.message);
      }
      doneBytes += item.size;
    }
    if (queue.length && !full) report(queue.length, 0);

    log('Done: ' + summary.added + ' added, ' + summary.removed + ' removed, ' + summary.kept +
      ' already here' + (summary.failed ? ', ' + summary.failed + ' failed' : '') +
      (summary.noEpub ? ', ' + summary.noEpub + ' without an EPUB skipped' : '') + '.');
    return summary;
  }

  function makeStore(api) {
    async function readJson(file) {
      try {
        var r = await fetch(api.pluginFile(file), { cache: 'no-cache' });
        return r.ok ? JSON.parse(await r.text()) : null;
      } catch (e) { return null; }
    }
    async function writeJson(file, value) {
      await api.writeFile(api.dir + '/' + file, btoa(unescape(encodeURIComponent(JSON.stringify(value, null, 1)))));
    }
    return { readJson: readJson, writeJson: writeJson };
  }

  function signedIn(config) {
    return !!(config.refresh_token || config.access_token);
  }

  var running = false;

  var SYNC_LOCK_MS = 15 * 60 * 1000;
  function syncBusy(config, nowMs) {
    return Math.abs(nowMs - Date.parse(config.sync_started || '')) < SYNC_LOCK_MS;
  }

  async function runSync(api, log, progress, cancelled) {
    if (running) throw new Error('A sync is already running.');
    running = true;
    try {
      var store = makeStore(api);
      var config = Object.assign({}, DEFAULTS, (await store.readJson('config.json')) || {});
      if (!config.server || !signedIn(config)) throw new Error('Not signed in: open the Grimmory Shelf Sync card on the reader\'s Plugins page.');
      if (syncBusy(config, Date.now())) {
        throw new Error('Another page started a sync at ' + new Date(config.sync_started).toLocaleTimeString() +
          '. Wait for it to finish (after 15 minutes this check is skipped).');
      }
      var patch = async function (fields) {
        Object.assign(config, fields);
        await store.writeJson('config.json', Object.assign((await store.readJson('config.json')) || config, fields));
      };
      await patch({ sync_started: new Date().toISOString() });
      var done = {};
      try {
        var state = (await store.readJson('state.json')) || { books: {} };
        var auth = { refreshToken: config.refresh_token, accessToken: config.access_token };
        var grim = makeGrimmory(api.relay, trimServer(config.server), auth, function (rt, at) {
          return patch({ refresh_token: rt, access_token: at });
        });
        var summary = await syncShelf({
          grim: grim,
          sd: makeSd(api, fetch.bind(window)),
          state: state,
          shelf: config.shelf,
          destDir: config.dest_dir,
          log: log,
          progress: progress,
          cancelled: cancelled,
          saveState: function () { return store.writeJson('state.json', state); }
        });
        done.last_sync = new Date().toISOString();
        return summary;
      } finally {
        await patch(Object.assign({ sync_started: null }, done));
      }
    } finally {
      running = false;
    }
  }

  function el(tag, attrs, children) {
    var e = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'text') e.textContent = attrs[k];
      else if (k === 'style') e.style.cssText = attrs[k];
      else e.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) { if (c) e.appendChild(c); });
    return e;
  }

  function percent(done, total) {
    return total > 0 ? Math.min(100, Math.floor(done * 100 / total)) : 0;
  }

  var FIGURE_SPACE = '\u2007';

  function padNum(text, width) {
    text = String(text);
    while (text.length < width) text = FIGURE_SPACE + text;
    return text;
  }

  function padPercent(done, total) {
    return padNum(percent(done, total), 3) + '%';
  }

  function sizes(done, total) {
    var t = (total / (1024 * 1024)).toFixed(1);
    return '(' + padNum((done / (1024 * 1024)).toFixed(1), t.length) + ' MB / ' + t + ' MB)';
  }

  function progressText(p) {
    var overall = 'Total: ' + padPercent(p.doneBytes, p.allBytes) + ' ' + sizes(p.doneBytes, p.allBytes);
    if (p.index >= p.count) return 'All books downloaded.\n' + overall;
    return 'Book ' + padNum(p.index + 1, String(p.count).length) + ' of ' + p.count + ': ' + p.title + ', ' +
      padPercent(p.bytes, p.total) + (p.total ? ' ' + sizes(p.bytes, p.total) : '') + '\n' + overall;
  }

  function field(label, input) {
    return el('label', { style: 'display:block;margin:6px 0' }, [
      el('span', { text: label, style: 'display:block;font-size:0.9em' }), input
    ]);
  }

  async function renderCard(container, api) {
    var store = makeStore(api);
    var config = Object.assign({}, DEFAULTS, (await store.readJson('config.json')) || {});

    var inputStyle = 'width:100%;box-sizing:border-box';
    var server = el('input', { type: 'url', placeholder: 'http://192.168.1.10:6060', style: inputStyle });
    var user = el('input', { type: 'text', autocomplete: 'username', style: inputStyle });
    var pass = el('input', { type: 'password', autocomplete: 'current-password', style: inputStyle });
    var shelf = el('input', { type: 'text', style: inputStyle });
    var dest = el('input', { type: 'text', style: inputStyle });
    server.value = config.server || '';
    user.value = config.user || '';
    shelf.value = config.shelf;
    dest.value = config.dest_dir;

    var status = el('p', {});
    var out = el('pre', { style: 'white-space:pre-wrap;max-height:16em;overflow:auto;font-size:0.85em' });
    var saveBtn = el('button', { type: 'button' });
    var syncBtn = el('button', { type: 'button', text: 'Sync now' });
    var cancelBtn = el('button', { type: 'button', text: 'Cancel', style: 'display:none' });
    var cancelled = false;
    var signOutBtn = el('button', { type: 'button', text: 'Sign out' });
    var passRow = field('Password', pass);
    var label = el('div', { style: 'font-size:0.9em;margin-top:6px;white-space:pre-line;font-variant-numeric:tabular-nums' });
    var bar = el('progress', { max: '100', value: '0', style: 'width:100%;height:1.2em' });
    var bars = el('div', { style: 'display:none;margin:8px 0' }, [label, bar]);

    function showProgress(p) {
      bars.style.display = 'block';
      label.textContent = progressText(p);
      bar.value = p.index >= p.count ? 100 : percent(p.doneBytes, p.allBytes);
    }

    function log(line) {
      out.textContent += line + '\n';
      out.scrollTop = out.scrollHeight;
    }

    function refreshView() {
      var isIn = signedIn(config);
      passRow.style.display = isIn ? 'none' : 'block';
      server.disabled = user.disabled = isIn;
      saveBtn.textContent = isIn ? 'Save settings' : 'Sign in';
      syncBtn.disabled = signOutBtn.disabled = !isIn;
      status.textContent = isIn
        ? 'Signed in as ' + config.user + '. ' + (config.last_sync ? 'Last sync: ' + new Date(config.last_sync).toLocaleString() + '.' : 'Not synced yet.')
        : 'Sign in with your Grimmory account.';
    }

    function busy(on) {
      saveBtn.disabled = on;
      syncBtn.disabled = signOutBtn.disabled = on || !signedIn(config);
    }

    async function reloadConfig() {
      config = Object.assign({}, DEFAULTS, (await store.readJson('config.json')) || config);
    }

    saveBtn.addEventListener('click', async function () {
      busy(true);
      try {
        await reloadConfig();
        config.shelf = shelf.value.trim() || DEFAULTS.shelf;
        config.dest_dir = normDir(dest.value);
        dest.value = config.dest_dir;
        if (!signedIn(config)) {
          var srv = trimServer(server.value);
          if (!/^https?:\/\//i.test(srv)) throw new Error('The server address must start with http:// or https://');
          if (!user.value.trim() || !pass.value) throw new Error('Enter the username and password.');
          var auth = { refreshToken: null, accessToken: null };
          var grim = makeGrimmory(api.relay, srv, auth);
          await grim.login(user.value.trim(), pass.value);
          pass.value = '';
          config.server = srv;
          config.user = user.value.trim();
          config.refresh_token = auth.refreshToken;
          config.access_token = auth.accessToken;
          await store.writeJson('config.json', config);
          if (!(await grim.canDownload())) {
            log('Warning: this Grimmory account is not allowed to download books. An admin can turn on its download permission.');
          }
          var found = await grim.findShelf(config.shelf);
          log(found ? 'Signed in. Shelf "' + found.name + '" has ' + countOf(found.bookCount || 0, 'book') + '.'
            : 'Signed in, but there is no shelf named "' + config.shelf + '" yet.');
        } else {
          log('Settings saved.');
        }
        await store.writeJson('config.json', config);
      } catch (e) {
        log('Error: ' + e.message);
      }
      refreshView();
      busy(false);
    });

    cancelBtn.addEventListener('click', function () {
      cancelled = true;
      cancelBtn.disabled = true;
      log('Cancelling after the current step...');
    });

    syncBtn.addEventListener('click', async function () {
      busy(true);
      out.textContent = '';
      bars.style.display = 'none';
      cancelled = false;
      cancelBtn.disabled = false;
      cancelBtn.style.display = '';
      try {
        await runSync(api, log, showProgress, function () { return cancelled; });
      } catch (e) {
        log(e.cancelled ? e.message + ' Books downloaded so far are kept.' : 'Error: ' + e.message);
      }
      cancelBtn.style.display = 'none';
      await reloadConfig();
      refreshView();
      busy(false);
    });

    signOutBtn.addEventListener('click', async function () {
      busy(true);
      try {
        await reloadConfig();
        config.refresh_token = null;
        config.access_token = null;
        await store.writeJson('config.json', config);
        log('Signed out. Downloaded books stay on the card.');
      } catch (e) {
        log('Error: ' + e.message);
      }
      refreshView();
      busy(false);
    });

    container.replaceChildren(
      el('h2', { text: 'Grimmory Shelf Sync' }),
      el('p', { text: 'Keeps the folder below identical to one Grimmory shelf: new books on the shelf are downloaded, books removed from the shelf are deleted from the reader.' }),
      status,
      field('Grimmory server', server),
      field('Username', user),
      passRow,
      field('Shelf', shelf),
      field('Folder on the reader', dest),
      el('div', { style: 'margin-top:8px;display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap' }, [
        el('div', { style: 'display:flex;gap:6px' }, [syncBtn, cancelBtn]),
        el('div', { style: 'display:flex;gap:6px' }, [saveBtn, signOutBtn])
      ]),
      bars,
      out,
      el('p', { text: 'grimmory-shelf-sync ' + VERSION, style: 'font-size:0.75em;opacity:0.6' })
    );
    refreshView();
  }

  function render(container, api) {
    if (typeof location !== 'undefined' && location.pathname === '/plugins-run') {
      api.registerAction('sync', function () { return runSync(api, function () {}); });
    }
    return renderCard(container, api).catch(function (e) {
      container.replaceChildren(el('h2', { text: 'Grimmory Shelf Sync' }), el('p', { text: 'Error: ' + e.message }));
    });
  }

  var exported = {
    VERSION: VERSION, countOf: countOf, progressText: progressText, syncBusy: syncBusy, sanitizeName: sanitizeName, bookFileName: bookFileName, normDir: normDir,
    makeGrimmory: makeGrimmory, makeSd: makeSd, syncShelf: syncShelf, runSync: runSync
  };
  if (typeof module === 'object' && module && module.exports) module.exports = exported;
  if (typeof CrossPoint !== 'undefined') CrossPoint.registerPlugin(render);
})();
