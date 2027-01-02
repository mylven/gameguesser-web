import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePageFetcher, loadGames, refreshCatalog } from './update-games.mjs';

const game = { appid: 42, name: 'Example Game', positive: 12, negative: 0 };
const json = (payload) => Response.json(payload);

function mockFetcher(responses) {
  let time = 0;
  const calls = [];
  const warnings = [];
  const fetchPage = makePageFetcher({
    now: () => time,
    sleep: async (ms) => { time += ms; },
    warn: (message) => warnings.push(message),
    fetchImpl: async (url, opts) => {
      calls.push({ page: new URL(url).searchParams.get('page'), time, signal: opts.signal });
      const result = responses.shift();
      if (result instanceof Error) throw result;
      assert.ok(result, 'unexpected extra request');
      return result;
    },
  });
  return { fetchPage, calls, warnings };
}

test('retries an HTTP-200 non-JSON response and respects poll intervals across pages', async () => {
  const mock = mockFetcher([new Response('Connection error'), json({ 42: game }), json({ 42: game })]);
  assert.deepEqual(await mock.fetchPage(0), [game]);
  assert.deepEqual(await mock.fetchPage(1), [game]);
  assert.deepEqual(mock.calls.map(({ page, time }) => [page, time]), [
    ['0', 0], ['0', 60_000], ['1', 120_000],
  ]);
  assert.match(mock.warnings[0], /page 0.*invalid JSON/);
  assert.ok(mock.calls.every(({ signal }) => signal instanceof AbortSignal));
});

test('honors Retry-After and retries a network error, but rejects persistent failure', async () => {
  const mock = mockFetcher([
    new Response('rate limited', { status: 429, headers: { 'Retry-After': '120' } }),
    new Error('network timeout'),
    new Response('bad response', { status: 503 }),
  ]);
  await assert.rejects(mock.fetchPage(3), /page 3, attempt 3\/3: HTTP 503/);
  assert.deepEqual(mock.calls.map(({ time }) => time), [0, 120_000, 180_000]);
});

test('rejects JSON error objects and malformed records', async () => {
  const mock = mockFetcher([json({ error: 'Connection error' }), json({ notAGame: 'error' }), json({ 42: { appid: 42 } })]);
  await assert.rejects(mock.fetchPage(2), /page 2, attempt 3\/3: unexpected catalog response shape/);
  assert.equal(mock.calls.length, 3);
});

test('uses all ten pages and preserves filtering, deduplication and alphabetical sorting', async () => {
  const pages = [];
  const games = await loadGames(async (page) => {
    pages.push(page);
    return [
      { appid: page + 100, name: 'Game ' + String(9 - page), positive: 20, developer: ' Studio ' },
      { appid: 42, name: 'Example Game', positive: 12 },
      { appid: 1234 + page, name: 'Game soundtrack', positive: 100 },
      { appid: 5555 + page, name: 'No reviews', positive: 1 },
      ...Array.from({ length: 996 }, () => ({ appid: 42, name: 'Example Game', positive: 12 })),
    ];
  });
  assert.deepEqual(pages, Array.from({ length: 10 }, (_, i) => i));
  assert.equal(games.length, 11);
  assert.equal(games[0].title, 'Example Game');
  assert.equal(games[1].title, 'Game 0');
  assert.equal(games[1].developer, 'Studio');
});

test('leaves the existing catalog unchanged on errors, undersized catalogs and check mode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gameguesser-'));
  const path = join(dir, 'catalog.json');
  try {
    const old = JSON.stringify([{ appId: 8888, title: 'Old game', developer: '' }]);
    await writeFile(path, old);
    const mock = mockFetcher([new Response('Connection'), new Response('Connection'), new Response('Connection')]);
    await assert.rejects(refreshCatalog({ path, load: () => loadGames(mock.fetchPage) }), /invalid JSON/);
    assert.equal(await readFile(path, 'utf8'), old);
    await assert.rejects(refreshCatalog({ path, load: async () => [] }), /1000 are required/);
    assert.equal(await readFile(path, 'utf8'), old);
    const games = Array.from({ length: 2000 }, (_, i) => ({ appId: i + 1, title: 'Game ' + i, developer: '' }));
    await refreshCatalog({ path, check: true, load: async () => games });
    assert.equal(await readFile(path, 'utf8'), old);
    await refreshCatalog({ path, load: async () => games });
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), games);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('stops at a short final page without trying an invalid subsequent page', async () => {
  const calls = [];
  const games = await loadGames(async (page) => {
    calls.push(page);
    const count = page === 0 ? 1000 : 224;
    return Array.from({ length: count }, (_, i) => ({
      appid: page * 1000 + i + 1, name: 'Game ' + (page * 1000 + i), positive: 10, negative: 0,
    }));
  });
  assert.deepEqual(calls, [0, 1]);
  assert.equal(games.length, 1224);
});

test('smaller valid upstream results retain previous games instead of shrinking the catalog', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gameguesser-'));
  const path = join(dir, 'catalog.json');
  try {
    const previous = Array.from({ length: 6000 }, (_, i) => ({ appId: i + 1, title: 'Game ' + i, developer: '' }));
    const fresh = Array.from({ length: 1844 }, (_, i) => ({ appId: i + 5001, title: 'Game ' + (i + 5000), developer: 'Updated' }));
    await writeFile(path, JSON.stringify(previous));
    const result = await refreshCatalog({ path, check: true, load: async () => fresh });
    assert.equal(result.length, 6000);
    assert.equal(new Set(result.map((game) => game.appId)).size, 6000);
    assert.ok(result.some((game) => game.appId === 6844));
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), previous);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('rejects an empty first page but accepts an empty final page', async () => {
  const mock = mockFetcher([json({}), json([]), json({}), json([])]);
  await assert.rejects(mock.fetchPage(0), /unexpected catalog response shape/);
  assert.deepEqual(await mock.fetchPage(1), []);
});

test('requires 2,000 final games when no usable previous catalog exists', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gameguesser-'));
  const path = join(dir, 'catalog.json');
  try {
    const fresh = Array.from({ length: 1844 }, (_, i) => ({ appId: i + 1, title: 'Game ' + i, developer: '' }));
    await assert.rejects(refreshCatalog({ path, load: async () => fresh }), /2000 are required/);
    await assert.rejects(readFile(path), { code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('short upstream selection is independent of prior title order and prefers fresh metadata', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gameguesser-'));
  const path = join(dir, 'catalog.json');
  try {
    const previous = Array.from({ length: 6000 }, (_, i) => ({
      appId: i + 1,
      title: (i < 3000 ? 'A game ' : 'Z game ') + (i + 1),
      developer: 'Previous',
    }));
    const fresh = [
      ...previous.slice(0, 1000).map((game) => ({ ...game, developer: 'Fresh' })),
      ...Array.from({ length: 844 }, (_, i) => ({ appId: 6001 + i, title: 'Fresh game ' + i, developer: 'Fresh' })),
    ];
    // A different app ID with the same title must not create a duplicate.
    fresh[1000].title = previous[5999].title;

    await writeFile(path, JSON.stringify(previous));
    const ordered = await refreshCatalog({ path, check: true, load: async () => fresh });
    const reverse = [...previous].reverse();
    await writeFile(path, JSON.stringify(reverse));
    const reversed = await refreshCatalog({ path, check: true, load: async () => fresh });

    assert.equal(ordered.length, 6000);
    assert.ok(JSON.stringify(reversed) === JSON.stringify(ordered), 'selection changed when retained rows were reversed');
    assert.equal(new Set(ordered.map((game) => game.appId)).size, 6000);
    assert.equal(new Set(ordered.map((game) => game.title.toLowerCase())).size, 6000);
    assert.equal(ordered.find((game) => game.appId === 1).developer, 'Fresh');
    assert.ok(ordered.some((game) => game.appId === 6001));
    assert.ok(!ordered.some((game) => game.appId === 6000));
    const retainedIds = new Set(ordered.map((game) => game.appId));
    // Both eligible halves must contain retained and replaced entries.
    for (const half of [previous.slice(1000, 3000), previous.slice(3000, 5999)]) {
      assert.ok(half.some((game) => retainedIds.has(game.appId)));
      assert.ok(half.some((game) => !retainedIds.has(game.appId)));
    }
    assert.ok(ordered.every((game, i) => i === 0 || ordered[i - 1].title.localeCompare(game.title, 'en') <= 0));
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), reverse);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('changing only existing titles does not change retained IDs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gameguesser-'));
  const path = join(dir, 'catalog.json');
  try {
    const previous = Array.from({ length: 6000 }, (_, i) => ({ appId: i + 1, title: 'Old game ' + i, developer: '' }));
    const fresh = Array.from({ length: 1200 }, (_, i) => ({ appId: i + 6001, title: 'New game ' + i, developer: '' }));
    const ids = (games) => games.map((game) => game.appId).sort((a, b) => a - b);
    await writeFile(path, JSON.stringify(previous));
    const first = await refreshCatalog({ path, check: true, load: async () => fresh });
    const renamed = previous.map((game, i) => ({ ...game, title: 'Renamed game ' + (6000 - i) }))
      .sort((a, b) => a.title.localeCompare(b.title, 'en'));
    await writeFile(path, JSON.stringify(renamed));
    const second = await refreshCatalog({ path, check: true, load: async () => fresh });
    assert.ok(JSON.stringify(ids(first)) === JSON.stringify(ids(second)), 'renaming titles changed selection');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
