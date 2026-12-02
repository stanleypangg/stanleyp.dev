// Import a Last.fm export (from scripts/lastfm-export.mjs) into ListenBrainz.
//
//   pnpm lb:import --dry-run    # show what would be imported, send nothing
//   pnpm lb:import              # import
//
// Options:
//   --file <path>     export to read (default exports/lastfm/<PUBLIC_LASTFM_USERNAME>/scrobbles.json)
//   --before <date>   only import scrobbles before this ISO date or unix time.
//                     Default: your oldest ListenBrainz listen, so plays that
//                     Spotify already sent to both services aren't doubled.
//   --all             import everything (ignore --before and the default cutoff)
//   --dry-run         don't submit anything
//
// Needs LISTENBRAINZ_TOKEN (listenbrainz.org/settings → User token) in .env.local.
// Progress is saved next to the export; re-running resumes.

import fs from 'node:fs';
import path from 'node:path';
import { FatalError, LB_API, chunk, fetchJson, isImportable, parseArgs, toListen } from './lastfm/core.mjs';

const BATCH = 500;  // ListenBrainz accepts up to 1000 listens per request

const args = parseArgs(process.argv.slice(2));
const token = process.env.LISTENBRAINZ_TOKEN;
const lfmUser = process.env.LASTFM_USERNAME ?? process.env.PUBLIC_LASTFM_USERNAME;
const file = path.resolve(args.file ?? `exports/lastfm/${lfmUser}/scrobbles.json`);
const dryRun = Boolean(args['dry-run']);

const day = (ts) => new Date(ts * 1000).toISOString().slice(0, 10);

function parseWhen(v) {
  if (/^\d+$/.test(v)) return Number(v);
  const ms = Date.parse(v);
  if (Number.isNaN(ms)) throw new FatalError(`--before: can't parse "${v}"`);
  return Math.floor(ms / 1000);
}

async function main() {
  if (!token) throw new FatalError('Missing LISTENBRAINZ_TOKEN. Copy your user token from https://listenbrainz.org/settings/ into .env.local.');
  if (!fs.existsSync(file)) throw new FatalError(`No export at ${file}. Run "pnpm lastfm:export" first, or pass --file.`);

  const auth = { Authorization: `Token ${token}` };
  const { body: who } = await fetchJson(`${LB_API}/validate-token`, { init: { headers: auth }, label: 'validate token' });
  if (!who?.valid) throw new FatalError('ListenBrainz says LISTENBRAINZ_TOKEN is invalid.');
  const lbUser = who.user_name;
  console.log(`ListenBrainz user: ${lbUser}`);

  // Default cutoff: the oldest listen already in ListenBrainz.
  let cutoff = null;
  if (args.before) cutoff = parseWhen(args.before);
  else if (!args.all) {
    const { body } = await fetchJson(`${LB_API}/user/${encodeURIComponent(lbUser)}/listens?min_ts=1&count=100`, { label: 'oldest listen' });
    const listens = body?.payload?.listens ?? [];
    if (listens.length) cutoff = Math.min(...listens.map((l) => l.listened_at));
  }

  const scrobbles = JSON.parse(fs.readFileSync(file, 'utf8'));
  const importable = scrobbles.filter(isImportable);
  const selected = importable
    .filter((s) => cutoff === null || s.listened_at < cutoff)
    .sort((a, b) => a.listened_at - b.listened_at);  // oldest first: stable batches for resuming

  console.log(`Export: ${scrobbles.length.toLocaleString()} scrobbles (${(scrobbles.length - importable.length).toLocaleString()} missing artist/track, skipped)`);
  if (cutoff !== null) {
    console.log(`Cutoff: before ${new Date(cutoff * 1000).toISOString()}${args.before ? ' (--before)' : ' (your oldest ListenBrainz listen)'}`);
    console.log(`  ${(importable.length - selected.length).toLocaleString()} scrobbles at or after it are already covered and won't be sent`);
  }
  if (!selected.length) return console.log('Nothing to import.');
  console.log(`To import: ${selected.length.toLocaleString()} listens, ${day(selected[0].listened_at)} → ${day(selected.at(-1).listened_at)}`);

  const batches = chunk(selected, BATCH);
  const progressPath = path.join(path.dirname(file), 'listenbrainz-import.json');
  const fingerprint = { lbUser, cutoff, count: selected.length, first: selected[0].listened_at, last: selected.at(-1).listened_at };
  let progress = fs.existsSync(progressPath) ? JSON.parse(fs.readFileSync(progressPath, 'utf8')) : null;
  const sameRun = progress && JSON.stringify(progress.fingerprint) === JSON.stringify(fingerprint);
  let doneBatches = sameRun ? progress.doneBatches : 0;
  if (sameRun && doneBatches > 0) console.log(`Resuming: ${doneBatches}/${batches.length} batches already sent`);
  if (doneBatches >= batches.length) return console.log('Already imported.');

  if (dryRun) {
    console.log(`\nDry run: would send ${batches.length - doneBatches} batch(es) of up to ${BATCH}. Sample listen:`);
    console.log(JSON.stringify(toListen(selected[0]), null, 2));
    return;
  }

  for (let i = doneBatches; i < batches.length; i++) {
    const { headers } = await fetchJson(`${LB_API}/submit-listens`, {
      init: {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ listen_type: 'import', payload: batches[i].map(toListen) }),
      },
      label: `batch ${i + 1}`,
    });
    doneBatches = i + 1;
    fs.writeFileSync(progressPath, JSON.stringify({ fingerprint, doneBatches, updatedAt: new Date().toISOString() }));
    process.stdout.write(`\r  sent ${doneBatches}/${batches.length} batches (${Math.min(doneBatches * BATCH, selected.length).toLocaleString()} listens)   `);

    // Respect ListenBrainz's rate limit before it has to tell us with a 429.
    if (headers.get('X-RateLimit-Remaining') === '0') {
      const wait = (Number(headers.get('X-RateLimit-Reset-In')) || 10) + 1;
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
  }
  console.log(`\nDone. ListenBrainz processes imports in the background; listens can take a while to appear,`);
  console.log('and your stats are recalculated on its usual schedule (roughly daily).');
}

main().catch((err) => {
  console.error(`\n${err instanceof FatalError ? 'Error' : 'Unexpected error'}: ${err.message}`);
  process.exit(1);
});
