import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const outputPath = fileURLToPath(new URL('../src/generated-games.json', import.meta.url));
const maxGames = 6000;
const steamSpyPageSize = 1000;
const excludedTitle = /soundtrack|dedicated server|benchmark|test server|wallpaper|editor|\bsdk\b|server|\bdemo\b|mod tools|blender|steamvr|soundpad|filmmaker|hentai|nude|porn|erotic|genital|huniecam|dating simulator|driver booster/i;

function normalizedKey(title) {
  return title
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .replace(/\b(?:legacy|enhanced|complete|definitive|remastered|remaster|goty|game of the year|director's cut|deluxe|ultimate) edition\b/gi, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

// SteamSpy documents one "all" request per 60 seconds and daily data refreshes.
// https://steamspy.com/api.php
const minRequestIntervalMs = 60_000;
const maxAttempts = 3;
const requestTimeoutMs = 30_000;

function validPage(payload, page) {
  if (!payload || typeof payload !== 'object') return false;
  const entries = Object.values(payload);
  return (page > 0 || entries.length > 0) && entries.length <= steamSpyPageSize && entries.every((game) =>
    game && typeof game === 'object'
    && Number.isInteger(Number(game.appid)) && Number(game.appid) > 0
    && typeof game.name === 'string'
    && game.positive != null && Number.isFinite(Number(game.positive))
    && game.negative != null && Number.isFinite(Number(game.negative)));
}

// Share the rate limiter between pages and retries, not just successful requests.
export function makePageFetcher({
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  warn = console.warn,
} = {}) {
  let nextRequestAt = 0;
  return async function fetchPage(page) {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const waitMs = nextRequestAt - now();
      if (waitMs > 0) await sleep(waitMs);
      nextRequestAt = now() + minRequestIntervalMs;
      try {
        const response = await fetchImpl(`https://steamspy.com/api.php?request=all&page=${page}`, {
          headers: { 'user-agent': 'GameGuesserWeb/1.0 (game catalog build)', accept: 'application/json' },
          signal: AbortSignal.timeout(requestTimeoutMs),
        });
        if (!response.ok) {
          const retryAfter = response.headers.get('retry-after');
          if (retryAfter) {
            const seconds = Number(retryAfter);
            const retryAt = Number.isFinite(seconds) ? now() + seconds * 1000 : Date.parse(retryAfter);
            if (Number.isFinite(retryAt)) nextRequestAt = Math.max(nextRequestAt, retryAt);
          }
          await response.body?.cancel();
          throw new Error(`HTTP ${response.status}`);
        }
        let payload;
        try {
          payload = await response.json();
        } catch {
          throw new Error(`invalid JSON (content type: ${response.headers.get('content-type') || 'unknown'})`);
        }
        if (!validPage(payload, page)) throw new Error('unexpected catalog response shape');
        return Object.values(payload);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const message = `SteamSpy page ${page}, attempt ${attempt}/${maxAttempts}: ${detail}`;
        if (attempt === maxAttempts) throw new Error(message, { cause: error });
        warn(message + '; retrying after the rate-limit interval.');
      }
    }
  };
}

export async function loadGames(fetchPage = makePageFetcher()) {
  const results = [];
  for (let page = 0; page < 10; page += 1) {
    const entries = await fetchPage(page);
    results.push(entries);
    console.log(`SteamSpy page ${page}: ${entries.length} entries.`);
    // The final page can contain fewer than 1,000 entries. Do not fetch beyond it.
    if (entries.length < steamSpyPageSize) break;
  }

  const candidates = results.flat().filter((game) => {
    const title = typeof game.name === 'string' ? game.name.trim() : '';
    const reviewCount = Number(game.positive || 0) + Number(game.negative || 0);
    return Number.isInteger(Number(game.appid))
      && title.length > 1
      && !excludedTitle.test(title)
      && reviewCount >= 5;
  }).sort((left, right) => (
    Number(right.positive || 0) + Number(right.negative || 0)
    - Number(left.positive || 0) - Number(left.negative || 0)
  ));

  const seenTitles = new Set();
  const seenAppIds = new Set();
  const games = [];
  for (const game of candidates) {
    const title = game.name.trim().replace(/\s+/g, ' ');
    const key = normalizedKey(title);
    const appId = Number(game.appid);
    if (!key || seenTitles.has(key) || seenAppIds.has(appId)) continue;
    seenTitles.add(key);
    seenAppIds.add(appId);
    games.push({
      appId,
      title,
      developer: typeof game.developer === 'string' ? game.developer.trim().slice(0, 120) : '',
    });
    if (games.length >= maxGames) break;
  }
  return games.sort((left, right) => left.title.localeCompare(right.title, 'en'));
}

async function keepExistingGames(freshGames, path) {
  let previous;
  try {
    previous = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return freshGames;
    throw error;
  }
  if (!Array.isArray(previous) || !previous.every((game) => game && Number.isInteger(game.appId) && game.appId > 0 && typeof game.title === 'string')) {
    throw new Error('Existing catalog has an unexpected shape; leaving it unchanged.');
  }
  const targetSize = Math.min(maxGames, previous.length);
  if (freshGames.length >= targetSize) return freshGames;
  const combined = [...freshGames];
  const seenIds = new Set(freshGames.map((game) => game.appId));
  const seenTitles = new Set(freshGames.map((game) => normalizedKey(game.title)));
  // Choose retained games by a stable title-independent priority. The stored
  // file is alphabetized for display, not ranked by importance.
  const retainedCandidates = previous.map((game) => ({
    game,
    priority: createHash('sha256').update('gameguesser:retain:v1:' + game.appId).digest('hex'),
  })).sort((left, right) => (
    (left.priority < right.priority ? -1 : left.priority > right.priority ? 1 : 0)
    || left.game.appId - right.game.appId
  ));
  for (const { game } of retainedCandidates) {
    const key = normalizedKey(game.title);
    if (!key || seenIds.has(game.appId) || seenTitles.has(key) || excludedTitle.test(game.title)) continue;
    combined.push(game);
    seenIds.add(game.appId);
    seenTitles.add(key);
    if (combined.length >= targetSize) break;
  }
  if (combined.length < targetSize) throw new Error('Could not preserve the size of the existing catalog.');
  console.log(`SteamSpy returned ${freshGames.length} unique games; retained ${combined.length - freshGames.length} previously cataloged games.`);
  return combined.sort((left, right) => left.title.localeCompare(right.title, 'en'));
}

export async function refreshCatalog({ check = false, path = outputPath, load = loadGames } = {}) {
  const freshGames = await load();
  // A reduced upstream catalog may still provide useful updates, but must never
  // replace the existing selection with a tiny or empty snapshot.
  if (freshGames.length < 1000) throw new Error(`Only ${freshGames.length} fresh unique games were found; 1000 are required for an incremental refresh.`);
  const games = await keepExistingGames(freshGames, path);
  if (games.length < 2000) throw new Error(`Only ${games.length} unique games were found in the combined catalog; 2000 are required.`);
  if (check) {
    console.log(`Catalog check passed: ${games.length} unique Steam games.`);
  } else {
    await writeFile(path, `${JSON.stringify(games)}\n`, 'utf8');
    console.log(`Generated ${games.length} Steam game entries.`);
  }
  return games;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await refreshCatalog({ check: process.argv.includes('--check') });
  } catch (error) {
    console.error(`Could not refresh the Steam catalog: ${error instanceof Error ? error.message : String(error)}`);
    console.warn('The existing checked-in catalog was left unchanged.');
    if (process.env.CI === 'true' || process.argv.includes('--check')) process.exitCode = 1;
  }
}
