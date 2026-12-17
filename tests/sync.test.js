const { test } = require('node:test');
const assert = require('node:assert');
const P = require('../grimmory-shelf-sync.crosspoint-plugin/plugin.js');

const SERVER = 'http://grim.test';
const KB = 1024;
const SEGMENT = 256 * KB;
const offsets = (size, from = 0) => { const o = []; for (let x = from; x < size; x += SEGMENT) o.push(x); return o; };

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const jwt = (claims) => 'h.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.sig';

function mockGrimmory({ shelves, books, details = {}, accessTtl = Infinity, pageSkips = [], me = { canDownload: true, admin: false },
  issuedAgo = 10 * MIN, tick = 0 }) {
  const calls = [];
  let clock = Date.UTC(2026, 11, 17, 12, 0, 0);
  let tokenNo = 0;
  let refresh, access, accessUses, refreshClaims, accessClaims;
  const json = (status, body) => ({ status, headers: [], body: JSON.stringify(body) });
  const issue = (at) => {
    tokenNo++;
    const iat = Math.floor(at / 1000);
    accessClaims = { jti: 'at' + tokenNo, iat, exp: iat + 2 * 60 * 60 };
    refreshClaims = { jti: 'rt' + tokenNo, iat, nbf: iat + 120, exp: iat + 30 * 24 * 60 * 60 };
    access = jwt(accessClaims);
    refresh = jwt(refreshClaims);
    accessUses = 0;
  };
  const mint = () => { issue(clock); return json(200, { accessToken: access, refreshToken: refresh, expires: 7200 }); };
  issue(clock - issuedAgo);
  const authed = (h) => h.Authorization === 'Bearer ' + access && clock < accessClaims.exp * 1000 && accessUses++ < accessTtl;
  const allBooks = () => Object.values(books).flat();

  async function relay(method, url, headers, body) {
    assert.ok(url.startsWith(SERVER), url);
    clock += tick;
    const u = new URL(url);
    calls.push(method + ' ' + u.pathname + u.search);
    if (u.pathname === '/api/v1/auth/login') {
      const b = JSON.parse(body);
      return b.username === 'me' && b.password === 'pw' ? mint() : json(401, { message: 'Invalid credentials' });
    }
    if (u.pathname === '/api/v1/auth/refresh') {
      const ok = JSON.parse(body).refreshToken === refresh &&
        clock >= refreshClaims.nbf * 1000 && clock < refreshClaims.exp * 1000;
      return ok ? mint() : json(401, { message: 'Invalid or expired refresh token' });
    }
    if (!authed(headers)) return json(401, { message: 'Unauthorized' });
    if (u.pathname === '/api/v1/app/users/me') return json(200, me);
    if (u.pathname === '/api/v1/app/shelves') return json(200, shelves);
    if (u.pathname === '/api/v1/app/books/ids') {
      assert.strictEqual(u.searchParams.get('fileType'), 'EPUB');
      return json(200, (books[u.searchParams.get('shelfId')] || []).map((b) => b.id));
    }
    if (u.pathname === '/api/v1/app/books') {
      assert.strictEqual(u.searchParams.get('fileType'), 'EPUB');
      const all = (books[u.searchParams.get('shelfId')] || []).filter((b) => !pageSkips.includes(b.id));
      const page = +u.searchParams.get('page'), size = +u.searchParams.get('size');
      const content = all.slice(page * size, page * size + size);
      const totalPages = Math.ceil(all.length / size);
      return json(200, { content, page, size, totalElements: all.length, totalPages, hasNext: page < totalPages - 1 });
    }
    const m = u.pathname.match(/^\/api\/v1\/app\/books\/(\d+)$/);
    if (m) return details[m[1]] ? json(200, details[m[1]]) : json(404, { message: 'not found' });
    return json(404, { message: 'no route ' + u.pathname });
  }

  function serve(url, headers, rangeStart) {
    const u = new URL(url);
    calls.push('FILE ' + u.pathname + u.search + (rangeStart ? ' Range=' + rangeStart : ''));
    if (!authed(headers)) return { status: 401 };
    const m = u.pathname.match(/^\/api\/v1\/books\/(\d+)\/content$/);
    assert.ok(m, 'file route ' + u.pathname);
    assert.strictEqual(u.searchParams.get('bookType'), 'EPUB');
    const b = allBooks().find((x) => x.id === +m[1]);
    if (!b) return { status: 404 };
    const size = b.realSize ?? (b.fileSizeKb ? b.fileSizeKb * KB : 600 * KB);
    return { status: rangeStart ? 206 : 200, size };
  }

  return {
    relay, serve, calls,
    get refreshToken() { return refresh; },
    get accessToken() { return access; },
    now: () => clock,
    advance: (ms) => { clock += ms; },
    revoke: () => { refresh = null; },
  };
}

function fakeCard(grimServer, initial = {}) {
  const files = new Map(Object.entries(initial));
  const parts = new Map();
  const downloads = [];
  const deletes = [];
  const fetchRequests = [];
  const card = { api: { name: 'grimmory-shelf-sync' }, files, parts, downloads, deletes, fetchRequests, onFetch: null, failListings: 0 };
  const reply = (status, obj) => ({ ok: status === 200, status, text: async () => ' \n' + JSON.stringify(obj) });

  card.fetchFn = async function (path, init) {
    const u = new URL(path, 'http://reader');
    if (u.pathname === '/api/files') {
      if (card.failListings > 0) { card.failListings--; return { ok: false, status: 503, json: async () => ({}) }; }
      const dir = u.searchParams.get('path');
      const names = [...files.keys()].filter((p) => p.slice(0, p.lastIndexOf('/')) === dir)
        .map((p) => ({ name: p.slice(p.lastIndexOf('/') + 1), size: 1, isDirectory: false, isEpub: true }));
      return { ok: true, status: 200, json: async () => names };
    }
    if (u.pathname === '/delete') {
      const p = new URLSearchParams(init.body).get('path');
      deletes.push(p);
      const ok = files.delete(p) || (p.endsWith('.part') && parts.delete(p.slice(0, -5)));
      return { ok, status: ok ? 200 : 400, text: async () => (ok ? 'Deleted' : 'Item not found') };
    }
    if (u.pathname === '/api/fetch') {
      const req = JSON.parse(init.body);
      fetchRequests.push(req);
      assert.strictEqual(req.plugin, 'grimmory-shelf-sync');
      assert.strictEqual(req.maxBytes, SEGMENT);
      if (req.offset === 0) parts.set(req.dest, 0);
      else if (parts.get(req.dest) !== req.offset) return reply(409, { error: 'offset mismatch', bytes: parts.get(req.dest) || 0 });
      if (card.onFetch) {
        const forced = card.onFetch(req);
        if (forced) { parts.delete(req.dest); return reply(200, forced); }
      }
      const up = grimServer.serve(req.url, req.headers, req.offset);
      if (up.status !== 200 && up.status !== 206) {
        parts.delete(req.dest);
        return reply(200, { status: up.status, bytes: 0, complete: false, error: 'http status' });
      }
      const end = Math.min(up.size, req.offset + req.maxBytes);
      if (end < up.size) {
        parts.set(req.dest, end);
        return reply(200, { status: up.status, bytes: end, complete: false, total: up.size });
      }
      parts.delete(req.dest);
      files.set(req.dest, 'epub:' + req.url);
      downloads.push({ url: req.url, dest: req.dest, auth: req.headers.Authorization });
      return reply(200, { status: up.status, bytes: up.size, complete: true, total: up.size });
    }
    throw new Error('unexpected fetch ' + path);
  };
  return card;
}

const book = (id, title, author, extra = {}) => Object.assign({ id, title, authors: author ? [author] : [], primaryFileType: 'EPUB' }, extra);

async function run(grimServer, card, state, opts = {}) {
  const auth = opts.auth || { refreshToken: grimServer.refreshToken, accessToken: grimServer.accessToken };
  const grim = P.makeGrimmory(grimServer.relay, SERVER, auth, opts.onTokens, opts.now || grimServer.now);
  const lines = [];
  const events = [];
  const summary = await P.syncShelf({
    grim, sd: P.makeSd(card.api, card.fetchFn), state,
    shelf: opts.shelf, destDir: opts.destDir, cancelled: opts.cancelled, log: (l) => lines.push(l), progress: (p) => events.push(p),
  });
  return { summary, lines, events, auth };
}

const shelf7 = (n) => [{ id: 7, name: 'crosspoint', bookCount: n }];

test('downloads every EPUB on the shelf, across pages, through the Range-capable content route', async () => {
  const many = Array.from({ length: 45 }, (_, i) => book(100 + i, 'Book ' + i, 'Ann', { fileSizeKb: 100 }));
  const g = mockGrimmory({
    shelves: [{ id: 1, name: 'Favourites', bookCount: 3 }, { id: 7, name: 'CrossPoint', bookCount: 46 }],
    books: { 7: [...many, book(5, 'Mixed', 'Bo', { primaryFileType: 'PDF', fileSizeKb: 900 })] },
  });
  const card = fakeCard(g);
  const state = {};
  const { summary } = await run(g, card, state);

  assert.deepStrictEqual(summary, { added: 46, kept: 0, removed: 0, failed: 0, noEpub: 0 });
  assert.strictEqual(g.calls.filter((c) => c.startsWith('GET /api/v1/app/books?')).length, 3);
  const byDest = Object.fromEntries(card.downloads.map((d) => [d.dest, d.url]));
  assert.strictEqual(byDest['/books/grimmory/Book 0 - Ann.epub'], SERVER + '/api/v1/books/100/content?bookType=EPUB');
  assert.strictEqual(byDest['/books/grimmory/Mixed - Bo.epub'], SERVER + '/api/v1/books/5/content?bookType=EPUB');
  assert.ok(card.downloads.every((d) => d.auth === 'Bearer ' + g.accessToken));
  assert.strictEqual(Object.keys(state.books).length, 46);
});

test('a large book is fetched in 256 KB segments, each resuming where the last stopped', async () => {
  const g = mockGrimmory({ shelves: shelf7(1), books: { 7: [book(1, 'Big', 'A', { fileSizeKb: 700 })] } });
  const card = fakeCard(g);
  await run(g, card, {});
  assert.deepStrictEqual(card.fetchRequests.map((r) => r.offset), offsets(700 * KB));
  assert.strictEqual(card.fetchRequests.length, 3);
  assert.ok(g.calls.includes('FILE /api/v1/books/1/content?bookType=EPUB Range=' + SEGMENT));
  assert.strictEqual(card.files.get('/books/grimmory/Big - A.epub'), 'epub:' + SERVER + '/api/v1/books/1/content?bookType=EPUB');
});

test('progress: per book and total, rising to 100%, with sizes corrected by the real file size', async () => {
  const g = mockGrimmory({
    shelves: shelf7(2),
    books: { 7: [
      book(1, 'One', 'A', { fileSizeKb: 600 }),
      book(2, 'Two', 'B', { primaryFileType: 'PDF', fileSizeKb: 5000, realSize: 300 * KB }),
    ] },
  });
  const card = fakeCard(g);
  const { events } = await run(g, card, {});

  const first = events[0];
  assert.deepStrictEqual([first.index, first.count, first.title, first.bytes, first.total], [0, 2, 'One', 0, 600 * KB]);
  assert.strictEqual(first.allBytes, 5600 * KB);

  const one = events.filter((e) => e.index === 0).map((e) => e.bytes);
  assert.deepStrictEqual(one, [0, ...offsets(600 * KB).slice(1), 600 * KB]);

  const twoStart = events.find((e) => e.index === 1 && e.bytes > 0);
  assert.strictEqual(twoStart.total, 300 * KB);
  assert.strictEqual(twoStart.allBytes, 900 * KB);

  const done = events.map((e) => e.doneBytes);
  assert.ok(done.every((v, i) => i === 0 || v >= done[i - 1]), 'total never goes backwards');
  const last = events[events.length - 1];
  assert.deepStrictEqual([last.index, last.count, last.doneBytes, last.allBytes], [2, 2, 900 * KB, 900 * KB]);
});

test('no progress events when there is nothing to download', async () => {
  const g = mockGrimmory({ shelves: shelf7(1), books: { 7: [book(1, 'A', 'B')] } });
  const card = fakeCard(g, { '/books/grimmory/A - B.epub': 'x' });
  const { events } = await run(g, card, { books: { 1: { path: '/books/grimmory/A - B.epub' } } });
  assert.deepStrictEqual(events, []);
});

test('removes only tracked books that left the shelf; keeps the rest and foreign files', async () => {
  const g = mockGrimmory({ shelves: shelf7(2), books: { 7: [book(1, 'Stays', 'A'), book(3, 'New', 'C')] } });
  const card = fakeCard(g, {
    '/books/grimmory/Stays - A.epub': 'x',
    '/books/grimmory/Gone - B.epub': 'x',
    '/books/grimmory/My own book.epub': 'x',
  });
  const state = { books: {
    1: { path: '/books/grimmory/Stays - A.epub', title: 'Stays' },
    2: { path: '/books/grimmory/Gone - B.epub', title: 'Gone' },
    9: { path: '/books/grimmory/Already deleted by hand.epub', title: 'x' },
  } };
  const { summary } = await run(g, card, state);

  assert.deepStrictEqual(summary, { added: 1, kept: 1, removed: 1, failed: 0, noEpub: 0 });
  assert.deepStrictEqual(card.deletes, ['/books/grimmory/Gone - B.epub']);
  assert.ok(card.files.has('/books/grimmory/My own book.epub'));
  assert.ok(card.files.has('/books/grimmory/New - C.epub'));
  assert.deepStrictEqual(Object.keys(state.books).sort(), ['1', '3']);
});

test('a book the paged listing misses is still kept, not deleted', async () => {
  const g = mockGrimmory({
    shelves: shelf7(2),
    books: { 7: [book(1, 'Seen', 'A'), book(2, 'Missed', 'B')] },
    details: { 2: book(2, 'Missed', 'B') },
    pageSkips: [2],
  });
  const card = fakeCard(g, { '/books/grimmory/Missed - B.epub': 'x' });
  const state = { books: { 2: { path: '/books/grimmory/Missed - B.epub', title: 'Missed' } } };
  const { summary } = await run(g, card, state);
  assert.deepStrictEqual(summary, { added: 1, kept: 1, removed: 0, failed: 0, noEpub: 0 });
  assert.deepStrictEqual(card.deletes, []);
  assert.ok(g.calls.includes('GET /api/v1/app/books/2'));
});

test('if a missed book cannot be read, the sync stops before deleting anything', async () => {
  const g = mockGrimmory({ shelves: shelf7(1), books: { 7: [book(2, 'Missed', 'B')] }, pageSkips: [2] });
  const card = fakeCard(g, { '/books/grimmory/Old.epub': 'x' });
  const state = { books: { 9: { path: '/books/grimmory/Old.epub', title: 'Old' } } };
  await assert.rejects(run(g, card, state), /Reading book 2 failed \(HTTP 404\)/);
  assert.deepStrictEqual(card.deletes, []);
});

test('an account without the download permission is refused before anything changes', async () => {
  const g = mockGrimmory({ shelves: shelf7(0), books: { 7: [] }, me: { canDownload: false, admin: false } });
  const card = fakeCard(g, { '/books/grimmory/A.epub': 'x' });
  const state = { books: { 1: { path: '/books/grimmory/A.epub' } } };
  await assert.rejects(run(g, card, state), /not allowed to download/);
  assert.deepStrictEqual(card.deletes, []);
  assert.deepStrictEqual(card.fetchRequests, []);
});

test('an admin may download even without the explicit permission', async () => {
  const g = mockGrimmory({ shelves: shelf7(1), books: { 7: [book(1, 'A', 'B')] }, me: { canDownload: false, admin: true } });
  const { summary } = await run(g, fakeCard(g), {});
  assert.strictEqual(summary.added, 1);
});

test('a second sync with nothing changed does nothing', async () => {
  const g = mockGrimmory({ shelves: shelf7(1), books: { 7: [book(1, 'A', 'B')] } });
  const card = fakeCard(g);
  const state = {};
  await run(g, card, state);
  const { summary } = await run(g, card, state);
  assert.deepStrictEqual(summary, { added: 0, kept: 1, removed: 0, failed: 0, noEpub: 0 });
  assert.strictEqual(card.downloads.length, 1);
});

test('re-downloads a tracked book that was deleted from the card while still on the shelf', async () => {
  const g = mockGrimmory({ shelves: shelf7(1), books: { 7: [book(1, 'A', 'B')] } });
  const card = fakeCard(g);
  const state = { books: { 1: { path: '/books/grimmory/A - B.epub', title: 'A' } } };
  const { summary } = await run(g, card, state);
  assert.strictEqual(summary.added, 1);
  assert.strictEqual(card.downloads[0].dest, '/books/grimmory/A - B.epub');
});

test('a missing shelf throws before anything is deleted', async () => {
  const g = mockGrimmory({ shelves: [{ id: 1, name: 'Other' }], books: {} });
  const card = fakeCard(g, { '/books/grimmory/Gone.epub': 'x' });
  const state = { books: { 2: { path: '/books/grimmory/Gone.epub', title: 'Gone' } } };
  await assert.rejects(run(g, card, state), /No shelf named "crosspoint"/);
  assert.deepStrictEqual(card.deletes, []);
  assert.ok(state.books[2]);
});

test('an emptied shelf removes every tracked book', async () => {
  const g = mockGrimmory({ shelves: shelf7(0), books: { 7: [] } });
  const card = fakeCard(g, { '/books/grimmory/A.epub': 'x', '/books/grimmory/B.epub': 'x' });
  const state = { books: { 1: { path: '/books/grimmory/A.epub' }, 2: { path: '/books/grimmory/B.epub' } } };
  const { summary } = await run(g, card, state);
  assert.strictEqual(summary.removed, 2);
  assert.strictEqual(card.files.size, 0);
});

test('same title and author get distinct files; an untracked file with the exact name is adopted', async () => {
  const g = mockGrimmory({
    shelves: shelf7(3),
    books: { 7: [book(1, 'Dune', 'Frank Herbert'), book(2, 'Dune', 'Frank Herbert'), book(3, 'Emma', 'Jane Austen')] },
  });
  const card = fakeCard(g, { '/books/grimmory/Emma - Jane Austen.epub': 'x' });
  const state = {};
  const { summary } = await run(g, card, state);
  assert.deepStrictEqual(summary, { added: 2, kept: 1, removed: 0, failed: 0, noEpub: 0 });
  assert.deepStrictEqual(card.downloads.map((d) => d.dest),
    ['/books/grimmory/Dune - Frank Herbert.epub', '/books/grimmory/Dune - Frank Herbert [2].epub']);
  assert.strictEqual(state.books[3].path, '/books/grimmory/Emma - Jane Austen.epub');
});

test('an access token that expires mid-download is refreshed and the book restarted', async () => {
  const g = mockGrimmory({ shelves: shelf7(1), books: { 7: [book(1, 'A', '', { fileSizeKb: 600 })] }, accessTtl: 5 });
  const card = fakeCard(g);
  const { summary, auth } = await run(g, card, {});
  assert.deepStrictEqual(summary, { added: 1, kept: 0, removed: 0, failed: 0, noEpub: 0 });
  assert.deepStrictEqual(card.fetchRequests.map((r) => r.offset), [0, SEGMENT, ...offsets(600 * KB)]);
  assert.strictEqual(auth.refreshToken, g.refreshToken);
});

test('an API call that gets 401 refreshes once and retries', async () => {
  const g = mockGrimmory({ shelves: shelf7(1), books: { 7: [book(1, 'A', 'B', { fileSizeKb: 30 })] }, accessTtl: 1, tick: 3 * MIN });
  const { summary } = await run(g, fakeCard(g), {});
  assert.strictEqual(summary.added, 1);
});

test('a failed download is reported, not tracked, and dropped from the total', async () => {
  const g = mockGrimmory({ shelves: shelf7(2), books: { 7: [book(1, 'A', '', { fileSizeKb: 100 }), book(2, 'B', '', { fileSizeKb: 100 })] } });
  const card = fakeCard(g);
  card.onFetch = (req) => (req.dest.endsWith('/A.epub') ? { status: -1, bytes: 0, complete: false, error: 'transport failure' } : null);
  const state = {};
  const { summary, lines, events } = await run(g, card, state);
  assert.deepStrictEqual(summary, { added: 1, kept: 0, removed: 0, failed: 1, noEpub: 0 });
  assert.ok(!state.books[1] && state.books[2]);
  assert.ok(lines.some((l) => /Could not download "A": download failed: transport failure/.test(l)));
  const last = events[events.length - 1];
  assert.deepStrictEqual([last.doneBytes, last.allBytes], [100 * KB, 100 * KB]);
});

const refreshes = (g) => g.calls.filter((c) => c.startsWith('POST /api/v1/auth/refresh')).length;

test('sign in, sync, change the shelf, sync again within 2 minutes: no refresh, no sign-out', async () => {
  const books = { 7: [book(1, 'A', 'B')] };
  const g = mockGrimmory({ shelves: shelf7(1), books });
  const auth = { refreshToken: null, accessToken: null };
  await P.makeGrimmory(g.relay, SERVER, auth, null, g.now).login('me', 'pw');
  const card = fakeCard(g);
  const state = {};
  const saved = [];
  const opts = { auth, now: g.now, onTokens: async (rt, at) => saved.push([rt, at]) };

  const first = await run(g, card, state, opts);
  assert.strictEqual(first.summary.added, 1);
  books[7].length = 0;
  g.advance(MIN);
  const second = await run(g, card, state, opts);

  assert.strictEqual(second.summary.removed, 1);
  assert.deepStrictEqual(card.deletes, ['/books/grimmory/A - B.epub']);
  assert.strictEqual(refreshes(g), 0);
  assert.deepStrictEqual(saved, []);
  assert.strictEqual(auth.refreshToken, g.refreshToken);
});

test('an expired access token is renewed with the refresh token, and both are saved', async () => {
  const g = mockGrimmory({ shelves: shelf7(1), books: { 7: [book(1, 'A', 'B')] } });
  const saved = [];
  g.advance(3 * 60 * MIN);
  const { summary, auth } = await run(g, fakeCard(g), {}, { onTokens: async (rt, at) => saved.push([rt, at]) });
  assert.strictEqual(summary.added, 1);
  assert.strictEqual(refreshes(g), 1);
  assert.deepStrictEqual(saved, [[g.refreshToken, g.accessToken]]);
  assert.strictEqual(auth.refreshToken, g.refreshToken);
});

test('a refresh token in its first 2 minutes is kept, with a time to retry', async () => {
  const g = mockGrimmory({ shelves: shelf7(0), books: { 7: [] }, issuedAgo: 30 * 1000 });
  const saved = [];
  const auth = { refreshToken: g.refreshToken, accessToken: null };
  const grim = P.makeGrimmory(g.relay, SERVER, auth, async (rt, at) => saved.push([rt, at]), g.now);
  await assert.rejects(grim.refresh(), (e) => !e.needSignIn && /Try again in 90 s\./.test(e.message));
  assert.strictEqual(refreshes(g), 0);
  assert.deepStrictEqual(saved, []);
  assert.strictEqual(auth.refreshToken, g.refreshToken);
});

test('a refusal just after the 2 minutes (server clock behind) keeps the token', async () => {
  const g = mockGrimmory({ shelves: shelf7(0), books: { 7: [] }, issuedAgo: 30 * 1000 });
  const auth = { refreshToken: g.refreshToken, accessToken: null };
  const ahead = () => g.now() + 2 * MIN;
  const grim = P.makeGrimmory(g.relay, SERVER, auth, null, ahead);
  await assert.rejects(grim.refresh(), (e) => !e.needSignIn && /Try again in a few minutes/.test(e.message));
  assert.strictEqual(refreshes(g), 1);
  assert.strictEqual(auth.refreshToken, g.refreshToken);
});

test('a refresh token past its 30 days signs out with the expiry message', async () => {
  const g = mockGrimmory({ shelves: shelf7(0), books: { 7: [] } });
  g.advance(31 * DAY);
  const saved = [];
  const auth = { refreshToken: g.refreshToken, accessToken: g.accessToken };
  const grim = P.makeGrimmory(g.relay, SERVER, auth, async (rt, at) => saved.push([rt, at]), g.now);
  await assert.rejects(grim.findShelf('crosspoint'), (e) => e.needSignIn && /expired \(30 days without a sync\)/.test(e.message));
  assert.deepStrictEqual(saved, [[null, null]]);
});

test('a revoked refresh token signs out with the refused message', async () => {
  const g = mockGrimmory({ shelves: shelf7(0), books: { 7: [] } });
  g.revoke();
  const auth = { refreshToken: 'h.' + Buffer.from('{"nbf":1,"exp":9999999999}').toString('base64url') + '.s', accessToken: null };
  const grim = P.makeGrimmory(g.relay, SERVER, auth, null, g.now);
  await assert.rejects(grim.refresh(), (e) => e.needSignIn && /refused the saved session/.test(e.message));
  assert.strictEqual(auth.refreshToken, null);
});

test('login: good and bad credentials; both tokens are kept', async () => {
  const g = mockGrimmory({ shelves: [], books: {} });
  const auth = { refreshToken: null, accessToken: null };
  const saved = [];
  const grim = P.makeGrimmory(g.relay, SERVER, auth, async (rt, at) => saved.push([rt, at]), g.now);
  await assert.rejects(grim.login('me', 'nope'), /Sign-in refused/);
  await grim.login('me', 'pw');
  assert.strictEqual(auth.refreshToken, g.refreshToken);
  assert.strictEqual(auth.accessToken, g.accessToken);
  assert.deepStrictEqual(saved, [[g.refreshToken, g.accessToken]]);
});

test('file names are safe for FAT and the Library', () => {
  assert.strictEqual(P.bookFileName({ id: 1, title: 'What? A: "Story" / Part 1', authors: ['Ann <B>'] }),
    'What_ A_ _Story_ _ Part 1 - Ann _B_.epub');
  assert.strictEqual(P.bookFileName({ id: 2, title: '...Hidden', authors: [] }), 'Hidden.epub');
  assert.strictEqual(P.bookFileName({ id: 3, title: '   ', authors: [] }), 'book-3.epub');
  assert.strictEqual(P.bookFileName({ id: 4, title: 'x'.repeat(200), authors: [] }), 'x'.repeat(90) + '.epub');
  assert.strictEqual(P.bookFileName({ id: 5, title: 'Café', authors: ['Zoë'] }), 'Café - Zoë.epub');
  assert.strictEqual(P.normDir('Books/Grim/'), '/Books/Grim');
  assert.strictEqual(P.normDir(''), '/books/grimmory');
});

test('counts read naturally: 1 book, 2 books, 0 books', async () => {
  assert.strictEqual(P.countOf(1, 'book'), '1 book');
  assert.strictEqual(P.countOf(2, 'book'), '2 books');
  assert.strictEqual(P.countOf(0, 'EPUB book'), '0 EPUB books');
  const one = mockGrimmory({ shelves: shelf7(1), books: { 7: [book(1, 'A', 'B')] } });
  const { lines } = await run(one, fakeCard(one), {});
  assert.ok(lines.includes('Shelf "crosspoint": 1 EPUB book.'), lines.join(' | '));
  assert.ok(lines.includes('Downloading 1 book...'));
  const two = mockGrimmory({ shelves: shelf7(2), books: { 7: [book(1, 'A', 'B'), book(2, 'C', 'D')] } });
  const r2 = await run(two, fakeCard(two), {});
  assert.ok(r2.lines.includes('Shelf "crosspoint": 2 EPUB books.'));
  assert.ok(r2.lines.includes('Downloading 2 books...'));
  assert.ok(!r2.lines.concat(lines).some((l) => l.includes('(s)')));
});

test('progress text keeps a fixed width: padded percentages, sizes and book numbers', () => {
  const FS = '\u2007';
  const MB = 1024 * 1024;
  const ev = (o) => Object.assign({ index: 0, count: 12, title: 'Dune', bytes: 0, total: 2.6 * MB, doneBytes: 0, allBytes: 49 * MB }, o);
  assert.strictEqual(P.progressText(ev({})),
    `Book ${FS}1 of 12: Dune, ${FS}${FS}0% (0.0 MB / 2.6 MB)\nTotal: ${FS}${FS}0% (${FS}0.0 MB / 49.0 MB)`);
  assert.strictEqual(P.progressText(ev({ index: 9, bytes: 1.2 * MB, doneBytes: 14.8 * MB })),
    `Book 10 of 12: Dune, ${FS}46% (1.2 MB / 2.6 MB)\nTotal: ${FS}30% (14.8 MB / 49.0 MB)`);
  assert.strictEqual(P.progressText(ev({ index: 12, doneBytes: 49 * MB })),
    'All books downloaded.\nTotal: 100% (49.0 MB / 49.0 MB)');
  assert.strictEqual(P.progressText(ev({ total: 0 })).split('\n')[0], `Book ${FS}1 of 12: Dune, ${FS}${FS}0%`);
  const widths = [0, 0.5, 1, 2.6].map((b) => P.progressText(ev({ bytes: b * MB })).split('\n')[0].length);
  assert.strictEqual(new Set(widths).size, 1, String(widths));
});

test('a failed folder listing is an error, not an empty folder: nothing is forgotten or downloaded again', async () => {
  const g = mockGrimmory({ shelves: shelf7(1), books: { 7: [book(1, 'Kept', 'A')] } });
  const kept = '/books/grimmory/Kept - A.epub', gone = '/books/grimmory/Gone - B.epub';
  const card = fakeCard(g, { [kept]: 'x', [gone]: 'x' });
  const state = { books: { 1: { path: kept, title: 'Kept' }, 2: { path: gone, title: 'Gone' } } };
  card.failListings = 1;
  const r = await run(g, card, state);
  assert.strictEqual(r.summary.failed, 1);
  assert.ok(state.books[2], 'the book that left the shelf is still tracked');
  assert.strictEqual(card.downloads.length, 0);
  await run(g, card, state);
  assert.ok(!card.files.has(gone) && !state.books[2]);
});

test('an untracked file whose name differs only in case is adopted, not overwritten (FAT ignores case)', async () => {
  const g = mockGrimmory({ shelves: shelf7(1), books: { 7: [book(1, 'Dune', 'Frank Herbert')] } });
  const card = fakeCard(g, { '/books/grimmory/dune - frank herbert.epub': 'mine' });
  const state = { books: {} };
  const r = await run(g, card, state);
  assert.strictEqual(card.downloads.length, 0);
  assert.strictEqual(r.summary.kept, 1);
  assert.strictEqual(card.files.get('/books/grimmory/dune - frank herbert.epub'), 'mine');
});

test('the cross-page sync lock holds for 15 minutes either side of its start', () => {
  const t = Date.UTC(2026, 11, 17, 12, 0, 0);
  const at = (min) => ({ sync_started: new Date(t + min * MIN).toISOString() });
  assert.strictEqual(P.syncBusy({}, t), false);
  assert.strictEqual(P.syncBusy({ sync_started: null }, t), false);
  assert.strictEqual(P.syncBusy(at(-14), t), true);
  assert.strictEqual(P.syncBusy(at(-16), t), false);
  assert.strictEqual(P.syncBusy(at(16), t), false);
});

async function pageSync(g, card, config, onRelay) {
  const files = { 'config.json': JSON.stringify(config) };
  const saved = { fetch: globalThis.fetch, window: globalThis.window };
  globalThis.window = globalThis;
  globalThis.fetch = async (url, init) => {
    const u = new URL(url, 'http://reader');
    if (u.pathname !== '/plugin') return card.fetchFn(url, init);
    const body = files[u.searchParams.get('file')];
    return body === undefined ? { ok: false, status: 404 } : { ok: true, status: 200, text: async () => body };
  };
  const api = {
    name: 'grimmory-shelf-sync', dir: '/plugins/grimmory-shelf-sync',
    pluginFile: (f) => '/plugin?name=grimmory-shelf-sync&file=' + f,
    writeFile: async (p, b64) => { files[p.slice(p.lastIndexOf('/') + 1)] = Buffer.from(b64, 'base64').toString('utf8'); },
    relay: async (...a) => { if (onRelay) onRelay(files); return g.relay(...a); },
  };
  try {
    const error = await P.runSync(api, () => {}).then(() => null, (e) => e);
    return { error, config: JSON.parse(files['config.json']), files };
  } finally {
    globalThis.fetch = saved.fetch;
    globalThis.window = saved.window;
  }
}

test('a failed sync clears its start time, so the next one is not refused', async () => {
  const g = mockGrimmory({ shelves: shelf7(1), books: { 7: [book(1, 'A', 'B')] } });
  const config = { server: SERVER, user: 'me', shelf: 'no such shelf', refresh_token: g.refreshToken, access_token: g.accessToken };
  const r = await pageSync(g, fakeCard(g), config);
  assert.match(r.error.message, /No shelf named/);
  assert.strictEqual(r.config.sync_started, null);
  assert.ok(!r.config.last_sync);
  assert.ok(!P.syncBusy(r.config, Date.now()));
});

test('a sign-out or settings change from another page during a sync is kept', async () => {
  const g = mockGrimmory({ shelves: shelf7(1), books: { 7: [book(1, 'Élan – ☃ 本', 'B')] } });
  const config = { server: SERVER, user: 'me', shelf: 'crosspoint', refresh_token: g.refreshToken, access_token: g.accessToken };
  let changed = false;
  const r = await pageSync(g, fakeCard(g), config, (files) => {
    if (changed) return;
    changed = true;
    const c = JSON.parse(files['config.json']);
    assert.ok(c.sync_started, 'the start time is written before Grimmory is called');
    files['config.json'] = JSON.stringify(Object.assign(c, { refresh_token: null, access_token: null, dest_dir: '/other' }));
  });
  assert.strictEqual(r.error, null);
  assert.strictEqual(r.config.refresh_token, null);
  assert.strictEqual(r.config.dest_dir, '/other');
  assert.strictEqual(r.config.sync_started, null);
  assert.ok(r.config.last_sync);
  assert.strictEqual(JSON.parse(r.files['state.json']).books[1].title, 'Élan – ☃ 本');
});

test('cancel: before deletions nothing is removed; mid-download it stops after the segment, keeping finished books', async () => {
  const books = [book(1, 'Small', 'A', { fileSizeKb: 100 }), book(2, 'Big', 'B', { fileSizeKb: 600 })];
  const g = mockGrimmory({ shelves: shelf7(2), books: { 7: books } });
  const gone = '/books/grimmory/Gone - C.epub';
  const card = fakeCard(g, { [gone]: 'x' });
  const state = { books: { 9: { path: gone, title: 'Gone' } } };
  const early = await run(g, card, state, { cancelled: () => true }).then(() => null, (e) => e);
  assert.ok(early && early.cancelled, String(early));
  assert.ok(card.files.has(gone) && state.books[9]);
  assert.strictEqual(card.fetchRequests.length, 0);

  let stop = false;
  const lines = [];
  const err = await P.syncShelf({
    grim: P.makeGrimmory(g.relay, SERVER, { refreshToken: g.refreshToken, accessToken: g.accessToken }, null, g.now),
    sd: P.makeSd(card.api, card.fetchFn), state, log: (l) => lines.push(l), cancelled: () => stop,
    progress: (p) => { if (p.index === 1 && p.bytes > 0) stop = true; },
  }).then(() => null, (e) => e);
  assert.ok(err && err.cancelled, String(err));
  assert.ok(!card.files.has(gone), 'deletions before the cancel happened');
  assert.deepStrictEqual(Object.keys(state.books), ['1'], 'the finished book is tracked, the cancelled one is not');
  assert.deepStrictEqual(card.fetchRequests.filter((r) => r.dest.includes('Big')).map((r) => r.offset), [0]);
  assert.ok(!lines.some((l) => l.startsWith('Could not download')), 'a cancel is not a failed book');
  assert.strictEqual(card.parts.size, 0, 'the cancelled book leaves no .part behind');
  assert.ok(card.deletes.includes('/books/grimmory/Big - B.epub.part'));
});

test('a full card stops the downloads at the first write failure, with one clear message', async () => {
  const books = [book(1, 'One', 'A'), book(2, 'Two', 'B'), book(3, 'Three', 'C')];
  const g = mockGrimmory({ shelves: shelf7(3), books: { 7: books } });
  const card = fakeCard(g);
  card.onFetch = (req) => (req.dest.includes('Two') ? { status: 200, bytes: 0, complete: false, error: 'sd write failed' } : null);
  const state = { books: {} };
  const r = await run(g, card, state);
  assert.deepStrictEqual(Object.keys(state.books), ['1']);
  assert.strictEqual(r.summary.failed, 2);
  assert.ok(!card.fetchRequests.some((q) => q.dest.includes('Three')), 'no attempt after the card is full');
  assert.ok(r.lines.includes('The card is full: 2 books not downloaded. Free some space and sync again.'), r.lines.join(' | '));
  assert.ok(!r.lines.some((l) => l.startsWith('Could not download')));
  assert.ok(!r.events.some((e) => e.index === e.count), 'no "All books downloaded." at the end');
});
