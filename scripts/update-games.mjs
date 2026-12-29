import { writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const outputPath = fileURLToPath(new URL('../src/generated-games.json', import.meta.url));
const maxGames = 6000;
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

function validPage(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const entries = Object.values(payload);
  return entries.length > 0 && entries.every((game) =>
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
        if (!validPage(payload)) throw new Error('unexpected catalog response shape');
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

export async function refreshCatalog({ check = false, path = outputPath, load = loadGames } = {}) {
  const games = await load();
  if (games.length < 2000) throw new Error(`Only ${games.length} unique games were found; 2000 are required.`);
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
