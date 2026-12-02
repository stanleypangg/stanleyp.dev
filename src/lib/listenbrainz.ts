// ListenBrainz client for the /music page (replaced the Last.fm client after
// Last.fm put its API behind a Pro subscription on 2026-12-01).
// Returns the same shapes the page already renders (ArtistStat, AlbumStat, TrackStat, Track).
// The ListenBrainz API is public: no API key is required for reads.

export type Period = '7day' | '1month' | '12month' | 'overall';

export interface ArtistStat {
  name: string;
  playcount: number;
  url: string;
}

export interface AlbumStat {
  name: string;
  artist: string;
  playcount: number;
  url: string;
  imageUrl: string | null;
  // Spotify album URL/ID when the listens came from Spotify. Lets the page fill
  // missing covers via /api/album-images.
  spotifyId?: string;
}

export interface Track {
  name: string;
  artist: string;
  url: string;
  timestamp: number | null;  // Unix timestamp, null means now-playing
}

export interface TrackStat {
  name: string;
  artist: string;
  playcount: number;
  url: string;
}

export interface UserInfo {
  name: string;
  playcount: number;
}

const BASE = 'https://api.listenbrainz.org/1';
const MB = 'https://musicbrainz.org';
const COVER_SIZE = 500;  // Cover Art Archive thumbnail sizes: 250 | 500 | 1200

// ListenBrainz stats are calendar-based, not rolling windows.
//   week  = the last complete Mon–Sun week
//   month = the last complete calendar month
//   this_year = Jan 1 → now (`year` would be the previous calendar year)
export const RANGE: Record<Period, string> = {
  '7day':    'week',
  '1month':  'month',
  '12month': 'this_year',
  'overall': 'all_time',
};

/**
 * GET a ListenBrainz endpoint. Returns null on 204, which ListenBrainz sends
 * when stats for a range haven't been calculated yet (or the user has none).
 */
async function get<T>(path: string, params: Record<string, string> = {}): Promise<T | null> {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url.toString(), { signal: controller.signal });
    if (res.status === 204) return null;
    if (!res.ok) throw new Error(`ListenBrainz ${path} failed: ${res.status}`);
    return res.json() as Promise<T>;
  } finally {
    clearTimeout(id);
  }
}

const userPath = (user: string) => encodeURIComponent(user);

function searchUrl(type: 'artist' | 'release_group' | 'recording', query: string): string {
  return `${MB}/search?type=${type}&query=${encodeURIComponent(query)}`;
}

function coverUrl(releaseMbid?: string | null, caaId?: number | null): string | null {
  if (!releaseMbid || !caaId) return null;
  return `https://coverartarchive.org/release/${releaseMbid}/${caaId}-${COVER_SIZE}.jpg`;
}

// ── Stats ─────────────────────────────────────────────────────────────────
// Each top-* function tries ListenBrainz's precomputed stats first. Those are
// recalculated on a schedule (roughly daily), so a new account, or a range
// that hasn't been processed yet, returns 204. In that case we count the
// user's raw listens over a rolling window instead, so the page still has data.

interface LbArtist {
  artist_name: string;
  artist_mbid?: string | null;
  listen_count: number;
}

export async function getTopArtists(period: Period, limit: number, user: string): Promise<ArtistStat[]> {
  const data = await get<{ payload: { artists: LbArtist[] } }>(
    `/stats/user/${userPath(user)}/artists`,
    { range: RANGE[period], count: String(limit) },
  );
  if (!data) return topFromListens(await listensForPeriod(period, user), limit).artists;
  return data.payload.artists.map((a) => ({
    name: a.artist_name,
    playcount: a.listen_count,
    url: artistUrl(a.artist_name, a.artist_mbid),
  }));
}

interface LbReleaseGroup {
  release_group_name: string;
  release_group_mbid?: string | null;
  artist_name: string;
  listen_count: number;
  caa_id?: number | null;
  caa_release_mbid?: string | null;
}

export async function getTopAlbums(period: Period, limit: number, user: string): Promise<AlbumStat[]> {
  const data = await get<{ payload: { release_groups: LbReleaseGroup[] } }>(
    `/stats/user/${userPath(user)}/release-groups`,
    { range: RANGE[period], count: String(limit) },
  );
  if (!data) return topFromListens(await listensForPeriod(period, user), limit).albums;
  return data.payload.release_groups.map((r) => ({
    name: r.release_group_name,
    artist: r.artist_name,
    playcount: r.listen_count,
    url: albumUrl(r.release_group_name, r.artist_name, r.release_group_mbid),
    imageUrl: coverUrl(r.caa_release_mbid, r.caa_id),
  }));
}

interface LbRecording {
  track_name: string;
  artist_name: string;
  recording_mbid?: string | null;
  listen_count: number;
}

export async function getTopTracks(period: Period, limit: number, user: string): Promise<TrackStat[]> {
  const data = await get<{ payload: { recordings: LbRecording[] } }>(
    `/stats/user/${userPath(user)}/recordings`,
    { range: RANGE[period], count: String(limit) },
  );
  if (!data) return topFromListens(await listensForPeriod(period, user), limit).tracks;
  return data.payload.recordings.map((r) => ({
    name: r.track_name,
    artist: r.artist_name,
    playcount: r.listen_count,
    url: recordingUrl(r.track_name, r.artist_name, r.recording_mbid),
  }));
}

function artistUrl(name: string, mbid?: string | null): string {
  return mbid ? `${MB}/artist/${mbid}` : searchUrl('artist', name);
}

function albumUrl(name: string, artist: string, mbid?: string | null): string {
  return mbid ? `${MB}/release-group/${mbid}` : searchUrl('release_group', `${name} ${artist}`);
}

function recordingUrl(track: string, artist: string, mbid?: string | null): string {
  return mbid ? `${MB}/recording/${mbid}` : searchUrl('recording', `${track} ${artist}`);
}

// ── Fallback: aggregate raw listens ───────────────────────────────────────

const DAY = 24 * 60 * 60;
// Rolling windows used by the fallback, in seconds. null = no lower bound.
export const FALLBACK_WINDOW: Record<Period, number | null> = {
  '7day':    7 * DAY,
  '1month':  30 * DAY,
  '12month': 365 * DAY,
  'overall': null,
};
const PAGE_SIZE = 1000;  // ListenBrainz maximum per request
const MAX_PAGES = 5;     // cap the fallback at 5,000 listens per period

// The page requests artists, albums and tracks for a period in parallel, so
// the three fallbacks share one in-flight listens fetch.
const listensInFlight = new Map<string, Promise<LbListen[]>>();

/** For tests: forget any shared listens fetch. */
export function clearListensCache(): void {
  listensInFlight.clear();
}

function listensForPeriod(period: Period, user: string): Promise<LbListen[]> {
  const key = `${user}|${period}`;
  let p = listensInFlight.get(key);
  if (!p) {
    p = fetchListensSince(user, FALLBACK_WINDOW[period]);
    listensInFlight.set(key, p);
    // Drop it shortly after so later loads fetch fresh listens (and a failed
    // fetch isn't reused).
    p.finally(() => setTimeout(() => listensInFlight.delete(key), 10_000)).catch(() => {});
  }
  return p;
}

/** All listens newer than the window, newest first, paging back via max_ts. */
async function fetchListensSince(user: string, windowSecs: number | null): Promise<LbListen[]> {
  const minTs = windowSecs === null ? 0 : Math.floor(Date.now() / 1000) - windowSecs;
  const all: LbListen[] = [];
  let maxTs: number | null = null;

  for (let page = 0; page < MAX_PAGES; page++) {
    const params: Record<string, string> = { count: String(PAGE_SIZE) };
    if (maxTs !== null) params.max_ts = String(maxTs);
    const data = await get<{ payload: { listens: LbListen[] } }>(`/user/${userPath(user)}/listens`, params);
    const listens = data?.payload.listens ?? [];

    for (const l of listens) {
      if ((l.listened_at ?? 0) < minTs) return all;
      all.push(l);
    }
    if (listens.length < PAGE_SIZE) break;
    maxTs = listens[listens.length - 1].listened_at ?? null;
    if (maxTs === null) break;
  }
  return all;
}

interface Tally<T> { item: T; playcount: number }

function tally<T>(map: Map<string, Tally<T>>, key: string, make: () => T): Tally<T> {
  let t = map.get(key);
  if (t) t.playcount++;
  else map.set(key, (t = { item: make(), playcount: 1 }));
  return t;
}

function ranked<T>(map: Map<string, Tally<T>>, limit: number): Array<T & { playcount: number }> {
  return [...map.values()]
    .sort((a, b) => b.playcount - a.playcount)  // stable sort: ties stay most-recent-first
    .slice(0, limit)
    .map((t) => ({ ...t.item, playcount: t.playcount }));
}

/** Count listens into top artists, albums and tracks (exported for tests). */
export function topFromListens(listens: LbListen[], limit: number) {
  const artists = new Map<string, Tally<Omit<ArtistStat, 'playcount'>>>();
  const albums  = new Map<string, Tally<Omit<AlbumStat, 'playcount'>>>();
  const tracks  = new Map<string, Tally<Omit<TrackStat, 'playcount'>>>();

  for (const l of listens) {
    const m = l.track_metadata;
    const mb = m.mbid_mapping;
    const artist = m.artist_name;

    tally(artists, artist.toLowerCase(), () => ({
      name: artist,
      // Only link an MBID when the credit is a single artist.
      url: artistUrl(artist, mb?.artist_mbids?.length === 1 ? mb.artist_mbids[0] : null),
    }));

    if (m.release_name) {
      const album = m.release_name;
      const key = mb?.release_group_mbid ?? `${album}|${artist}`.toLowerCase();
      const t = tally(albums, key, () => ({
        name: album,
        artist,
        url: albumUrl(album, artist, mb?.release_group_mbid),
        imageUrl: null,
      }));
      // Take cover art from any listen of the album that has it.
      t.item.imageUrl ??= coverUrl(mb?.caa_release_mbid, mb?.caa_id);
      const spotifyId = m.additional_info?.spotify_album_id;
      if (spotifyId && !t.item.spotifyId) t.item.spotifyId = spotifyId;
    }

    const recMbid = mb?.recording_mbid ?? m.additional_info?.recording_mbid;
    tally(tracks, recMbid ?? `${m.track_name}|${artist}`.toLowerCase(), () => ({
      name: m.track_name,
      artist,
      url: recordingUrl(m.track_name, artist, recMbid),
    }));
  }

  return {
    artists: ranked(artists, limit),
    albums:  ranked(albums, limit),
    tracks:  ranked(tracks, limit),
  };
}

// ── Listens ───────────────────────────────────────────────────────────────

interface LbListen {
  listened_at?: number;
  track_metadata: {
    track_name: string;
    artist_name: string;
    release_name?: string | null;
    additional_info?: { recording_mbid?: string | null; spotify_album_id?: string | null };
    mbid_mapping?: {
      recording_mbid?: string | null;
      release_group_mbid?: string | null;
      artist_mbids?: string[];
      caa_id?: number | null;
      caa_release_mbid?: string | null;
    };
  };
}

function toTrack(l: LbListen, timestamp: number | null): Track {
  const m = l.track_metadata;
  const mbid = m.mbid_mapping?.recording_mbid ?? m.additional_info?.recording_mbid;
  return {
    name: m.track_name,
    artist: m.artist_name,
    url: recordingUrl(m.track_name, m.artist_name, mbid),
    timestamp,
  };
}

/**
 * Most recent listens, newest first. If something is playing right now it is
 * prepended with timestamp null (matching Last.fm's now-playing behaviour).
 * A failed now-playing lookup is ignored; a failed listens lookup throws.
 */
export async function getRecentTracks(limit: number, user: string): Promise<Track[]> {
  const [listens, playingNow] = await Promise.all([
    get<{ payload: { listens: LbListen[] } }>(`/user/${userPath(user)}/listens`, { count: String(limit) }),
    get<{ payload: { listens: LbListen[] } }>(`/user/${userPath(user)}/playing-now`).catch(() => null),
  ]);

  const tracks = (listens?.payload.listens ?? []).map((l) => toTrack(l, l.listened_at ?? null));
  const now = playingNow?.payload.listens[0];
  if (!now) return tracks;
  return [toTrack(now, null), ...tracks].slice(0, limit);
}

export async function getUserInfo(user: string): Promise<UserInfo> {
  const data = await get<{ payload: { count: number } }>(
    `/user/${userPath(user)}/listen-count`,
  );
  return {
    name: user,
    playcount: data?.payload.count ?? 0,
  };
}
