// Export your full Last.fm scrobble history.
//
//   pnpm lastfm:export                    # uses PUBLIC_LASTFM_USERNAME / PUBLIC_LASTFM_API_KEY from .env.local
//   pnpm lastfm:export --user someone --out exports/lastfm
//
// Writes to <out>/<user>/:
//   pages/0001.json …   raw parsed pages (lets an interrupted run resume)
//   scrobbles.json      every scrobble, newest first
//   scrobbles.csv       same, as CSV
//   meta.json           export window and counts
//
// Needs an API key whose owner has Last.fm Pro (required since 2026-12-01),
// and "Hide recent listening information" turned off in Last.fm privacy settings.
// Re-running continues where it left off; pass --fresh to start over.

import fs from 'node:fs';
import path from 'node:path';
import {
  FatalError, PAGE_SIZE, dedupeScrobbles, fetchJson, parseArgs, parseRecentTracksPage, recentTracksUrl, toCsv,
} from './lastfm/core.mjs';

const args = parseArgs(process.argv.slice(2));
const user = args.user ?? process.env.LASTFM_USERNAME ?? process.env.PUBLIC_LASTFM_USERNAME;
const apiKey = args.key ?? process.env.LASTFM_API_KEY ?? process.env.PUBLIC_LASTFM_API_KEY;
const outRoot = path.resolve(args.out ?? 'exports/lastfm');
const CONCURRENCY = 3;        // parallel page requests
const MIN_INTERVAL_MS = 250;  // ≤ ~4 requests/second overall, inside Last.fm's guidance

if (!user || !apiKey) {
  console.error('Missing Last.fm username or API key. Set PUBLIC_LASTFM_USERNAME and PUBLIC_LASTFM_API_KEY in .env.local, or pass --user and --key.');
  process.exit(1);
}

const dir = path.join(outRoot, user);
const pagesDir = path.join(dir, 'pages');
const metaPath = path.join(dir, 'meta.json');
if (args.fresh) fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(pagesDir, { recursive: true });

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const writeJson = (p, v) => {
  // Write to a temp file then rename, so a crash never leaves a half-written page.
  fs.writeFileSync(`${p}.tmp`, JSON.stringify(v));
  fs.renameSync(`${p}.tmp`, p);
};
const pagePath = (n) => path.join(pagesDir, `${String(n).padStart(4, '0')}.json`);

// Rate limiter shared by all workers.
let nextSlot = 0;
async function throttle() {
  const now = Date.now();
  const wait = Math.max(0, nextSlot - now);
  nextSlot = Math.max(now, nextSlot) + MIN_INTERVAL_MS;
  if (wait) await new Promise((r) => setTimeout(r, wait));
}

async function fetchPage(page, to) {
  await throttle();
  const { body } = await fetchJson(recentTracksUrl({ user, apiKey, page, to }), { label: `page ${page}` });
  return parseRecentTracksPage(body);
}

async function main() {
  // Pin the end of the window on the first run so pages don't shift as new
  // scrobbles arrive, including across resumed runs.
  let meta = fs.existsSync(metaPath) ? readJson(metaPath) : null;
  if (meta && meta.user !== user) throw new FatalError(`${metaPath} belongs to ${meta.user}; use --fresh or another --out`);
  const to = meta?.to ?? Math.floor(Date.now() / 1000);

  console.log(`Exporting Last.fm scrobbles for "${user}" up to ${new Date(to * 1000).toISOString()}`);
  const first = await fetchPage(1, to);
  writeJson(pagePath(1), first.scrobbles);
  meta = { user, to, total: first.total, totalPages: first.totalPages, startedAt: meta?.startedAt ?? new Date().toISOString() };
  writeJson(metaPath, meta);
  console.log(`  ${first.total.toLocaleString()} scrobbles across ${first.totalPages.toLocaleString()} pages`);

  const todo = [];
  for (let p = 2; p <= first.totalPages; p++) if (!fs.existsSync(pagePath(p))) todo.push(p);
  const already = first.totalPages - 1 - todo.length;
  if (already > 0) console.log(`  resuming: ${already} pages already downloaded`);

  let done = first.totalPages - todo.length;
  const started = Date.now();
  const progress = () => {
    const rate = (done - (first.totalPages - todo.length)) / ((Date.now() - started) / 1000 || 1);
    const left = first.totalPages - done;
    const eta = rate > 0 ? `${Math.ceil(left / rate / 60)} min left` : '';
    process.stdout.write(`\r  page ${done}/${first.totalPages}  ${eta}        `);
  };

  const queue = [...todo];
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (queue.length) {
      const page = queue.shift();
      const result = await fetchPage(page, to);
      writeJson(pagePath(page), result.scrobbles);
      done++;
      progress();
    }
  }));
  if (todo.length) process.stdout.write('\n');

  // Last.fm occasionally returns a page with fewer than 200 items. Every page
  // but the last should be full, so refetch short ones (up to 3 times).
  for (let round = 1; round <= 3; round++) {
    const short = [];
    for (let p = 1; p < first.totalPages; p++) if (readJson(pagePath(p)).length < PAGE_SIZE) short.push(p);
    if (!short.length) break;
    console.log(`  refetching ${short.length} short page(s) (attempt ${round}/3)`);
    for (const page of short) {
      const result = await fetchPage(page, to);
      if (result.scrobbles.length >= readJson(pagePath(page)).length) writeJson(pagePath(page), result.scrobbles);
    }
  }

  // Combine.
  const all = [];
  for (let p = 1; p <= first.totalPages; p++) all.push(...readJson(pagePath(p)));
  const scrobbles = dedupeScrobbles(all);

  writeJson(path.join(dir, 'scrobbles.json'), scrobbles);
  fs.writeFileSync(path.join(dir, 'scrobbles.csv'), toCsv(scrobbles));
  meta = { ...meta, exported: scrobbles.length, duplicatesRemoved: all.length - scrobbles.length, finishedAt: new Date().toISOString() };
  writeJson(metaPath, meta);

  const oldest = scrobbles.at(-1), newest = scrobbles[0];
  console.log(`\nDone: ${scrobbles.length.toLocaleString()} scrobbles → ${path.relative(process.cwd(), dir)}`);
  if (oldest) console.log(`  ${new Date(oldest.listened_at * 1000).toISOString().slice(0, 10)} → ${new Date(newest.listened_at * 1000).toISOString().slice(0, 10)}`);
  const missing = first.total - scrobbles.length;
  if (missing > 0) {
    console.log(`  Note: Last.fm reported ${first.total.toLocaleString()}; ${missing.toLocaleString()} fewer exported.`);
    console.log('  A small gap is normal (repeats removed, or Last.fm counting scrobbles it never returns).');
    console.log('  If it is large, re-run: short pages are refetched each time.');
  }
}

main().catch((err) => {
  console.error(`\n${err instanceof FatalError ? 'Error' : 'Unexpected error'}: ${err.message}`);
  console.error('Progress is saved; re-run the same command to resume.');
  process.exit(1);
});
