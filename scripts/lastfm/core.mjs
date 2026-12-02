// Shared logic for scripts/lastfm-export.mjs and scripts/listenbrainz-import.mjs.
// Pure functions + a retrying fetch, kept separate so they can be unit tested.

// Overridable so the scripts can be exercised against a local mock server.
export const LASTFM_API = process.env.LASTFM_API_URL ?? 'https://ws.audioscrobbler.com/2.0/';
export const LB_API = process.env.LISTENBRAINZ_API_URL ?? 'https://api.listenbrainz.org/1';
export const PAGE_SIZE = 200;  // Last.fm maximum for user.getRecentTracks

// Last.fm error codes (https://www.last.fm/api/errorcodes)
const LASTFM_RETRYABLE = new Set([8, 11, 16, 29]);  // operation failed, offline, temporary, rate limited
const LASTFM_FATAL_HINTS = {
  6: 'User not found. Check the username.',
  10: 'Invalid API key.',
  17: 'Your listening history is private. Turn off "Hide recent listening information" in Last.fm privacy settings, then re-run.',
  26: 'This API key has been suspended.',
  33: 'This API key needs an active Last.fm Pro subscription on the account that owns it.',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const mbid = (v) => (typeof v === 'string' && UUID.test(v.trim()) ? v.trim().toLowerCase() : null);

export class FatalError extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * fetch + JSON with retries and exponential backoff. Retries network errors,
 * 429, 5xx and Last.fm's transient error codes; throws FatalError otherwise.
 */
export async function fetchJson(url, { init, retries = 6, fetchFn = fetch, sleepFn = sleep, label = 'request' } = {}) {
  for (let attempt = 0; ; attempt++) {
    let res, body, retryAfterMs;
    try {
      res = await fetchFn(url, init);
      const text = await res.text();
      body = text ? JSON.parse(text) : null;
    } catch (err) {
      if (attempt >= retries) throw new Error(`${label} failed after ${attempt + 1} attempts: ${err.message}`);
      await sleepFn(backoff(attempt));
      continue;
    }

    const lfmError = typeof body?.error === 'number' ? body.error : null;
    if (res.ok && lfmError === null) return { body, headers: res.headers };

    const retryable = res.status === 429 || res.status >= 500 || LASTFM_RETRYABLE.has(lfmError);
    if (!retryable) {
      const hint = LASTFM_FATAL_HINTS[lfmError];
      const msg = body?.message ?? body?.error ?? res.statusText;
      throw new FatalError(`${label}: HTTP ${res.status}${lfmError !== null ? `, error ${lfmError}` : ''}: ${msg}${hint ? `\n  → ${hint}` : ''}`);
    }
    if (attempt >= retries) throw new Error(`${label} still failing after ${attempt + 1} attempts: HTTP ${res.status} ${body?.message ?? ''}`);

    // ListenBrainz tells us how long to wait; otherwise back off.
    const resetIn = Number(res.headers.get?.('X-RateLimit-Reset-In'));
    retryAfterMs = Number.isFinite(resetIn) && resetIn > 0 ? (resetIn + 1) * 1000 : backoff(attempt);
    await sleepFn(retryAfterMs);
  }
}

const backoff = (attempt) => Math.min(60_000, 1000 * 2 ** attempt);

export function recentTracksUrl({ user, apiKey, page, to, from }) {
  const url = new URL(LASTFM_API);
  url.search = new URLSearchParams({
    method: 'user.getrecenttracks',
    user,
    api_key: apiKey,
    format: 'json',
    limit: String(PAGE_SIZE),
    page: String(page),
    to: String(to),
    ...(from ? { from: String(from) } : {}),
  }).toString();
  return url.toString();
}

/**
 * Parse one user.getRecentTracks page into plain scrobbles.
 * Drops the now-playing entry (it has no timestamp and isn't a scrobble yet).
 */
export function parseRecentTracksPage(json) {
  const rt = json?.recenttracks;
  if (!rt) throw new Error('Unexpected Last.fm response: no recenttracks');
  const attr = rt['@attr'] ?? {};
  // Last.fm returns a bare object instead of an array when there's one track.
  const raw = Array.isArray(rt.track) ? rt.track : rt.track ? [rt.track] : [];

  const scrobbles = [];
  for (const t of raw) {
    if (t['@attr']?.nowplaying === 'true' || !t.date?.uts) continue;
    scrobbles.push({
      listened_at: Number(t.date.uts),
      track: t.name,
      artist: t.artist?.['#text'] ?? t.artist?.name ?? '',
      album: t.album?.['#text'] || null,
      track_mbid: mbid(t.mbid),
      artist_mbid: mbid(t.artist?.mbid),
      album_mbid: mbid(t.album?.mbid),
      url: t.url ?? null,
    });
  }
  return {
    scrobbles,
    page: Number(attr.page ?? 1),
    totalPages: Number(attr.totalPages ?? 0),
    total: Number(attr.total ?? 0),
  };
}

const scrobbleKey = (s) => `${s.listened_at}\u0000${s.artist}\u0000${s.track}`.toLowerCase();

/** Remove exact repeats (Last.fm can repeat an item across page boundaries); newest first. */
export function dedupeScrobbles(scrobbles) {
  const seen = new Set();
  const out = [];
  for (const s of scrobbles) {
    const k = scrobbleKey(s);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out.sort((a, b) => b.listened_at - a.listened_at);
}

const csvCell = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsv(scrobbles) {
  const cols = ['listened_at', 'date_utc', 'artist', 'album', 'track', 'artist_mbid', 'album_mbid', 'track_mbid', 'url'];
  const rows = scrobbles.map((s) => [
    s.listened_at, new Date(s.listened_at * 1000).toISOString(), s.artist, s.album, s.track,
    s.artist_mbid, s.album_mbid, s.track_mbid, s.url,
  ].map(csvCell).join(','));
  return [cols.join(','), ...rows].join('\n') + '\n';
}

/** Convert a scrobble into a ListenBrainz listen (submit-listens payload item). */
export function toListen(s) {
  const additional_info = {
    submission_client: 'stanleyp.dev lastfm-export',
    music_service: 'last.fm',
    ...(s.track_mbid ? { recording_mbid: s.track_mbid } : {}),
    ...(s.album_mbid ? { release_mbid: s.album_mbid } : {}),
    ...(s.artist_mbid ? { artist_mbids: [s.artist_mbid] } : {}),
    ...(s.url ? { origin_url: s.url } : {}),
  };
  return {
    listened_at: s.listened_at,
    track_metadata: {
      artist_name: s.artist,
      track_name: s.track,
      ...(s.album ? { release_name: s.album } : {}),
      additional_info,
    },
  };
}

/** Scrobbles ListenBrainz will accept (it requires artist and track names). */
export function isImportable(s) {
  return Boolean(s.artist?.trim() && s.track?.trim() && s.listened_at > 0);
}

export function chunk(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Minimal --flag / --flag=value / --flag value parser. */
export function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const [k, v] = a.slice(2).split(/=(.*)/s, 2);
    if (v !== undefined) args[k] = v;
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) args[k] = argv[++i];
    else args[k] = true;
  }
  return args;
}
