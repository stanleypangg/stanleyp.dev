import { describe, it, expect, vi } from 'vitest';
import {
  FatalError, chunk, dedupeScrobbles, fetchJson, isImportable, parseArgs, parseRecentTracksPage,
  recentTracksUrl, toCsv, toListen,
} from './core.mjs';

const MBID = '4ae36ade-1798-48c4-b06b-cc68b7d3d83f';

const track = (name, uts, extra = {}) => ({
  name,
  artist: { '#text': 'Porter Robinson', mbid: MBID },
  album: { '#text': 'SMILE! :D', mbid: '' },
  mbid: '',
  url: `https://www.last.fm/music/Porter+Robinson/_/${encodeURIComponent(name)}`,
  ...(uts ? { date: { uts: String(uts), '#text': '' } } : {}),
  ...extra,
});

const page = (tracks, attr = { page: '1', totalPages: '3', total: '450' }) =>
  ({ recenttracks: { track: tracks, '@attr': attr } });

describe('parseRecentTracksPage', () => {
  it('parses scrobbles and paging info', () => {
    const result = parseRecentTracksPage(page([track('Cheerleader', 1700000000)]));
    expect(result).toMatchObject({ page: 1, totalPages: 3, total: 450 });
    expect(result.scrobbles).toEqual([{
      listened_at: 1700000000,
      track: 'Cheerleader',
      artist: 'Porter Robinson',
      album: 'SMILE! :D',
      track_mbid: null,       // empty string → null
      artist_mbid: MBID,
      album_mbid: null,
      url: 'https://www.last.fm/music/Porter+Robinson/_/Cheerleader',
    }]);
  });

  it('drops the now-playing entry', () => {
    const result = parseRecentTracksPage(page([
      track('Now', null, { '@attr': { nowplaying: 'true' } }),
      track('Before', 1700000000),
    ]));
    expect(result.scrobbles.map((s) => s.track)).toEqual(['Before']);
  });

  it('handles a single track returned as an object, and an empty page', () => {
    expect(parseRecentTracksPage(page(track('Solo', 1))).scrobbles).toHaveLength(1);
    expect(parseRecentTracksPage(page([])).scrobbles).toEqual([]);
  });

  it('rejects malformed MBIDs and empty albums', () => {
    const [s] = parseRecentTracksPage(page([track('X', 1, { mbid: 'not-a-uuid', album: { '#text': '' } })])).scrobbles;
    expect(s.track_mbid).toBeNull();
    expect(s.album).toBeNull();
  });

  it('throws on an unexpected response', () => {
    expect(() => parseRecentTracksPage({})).toThrow();
  });
});

describe('recentTracksUrl', () => {
  it('requests 200 per page with a fixed end time', () => {
    const url = new URL(recentTracksUrl({ user: 'u', apiKey: 'k', page: 4, to: 1800000000 }));
    expect(Object.fromEntries(url.searchParams)).toEqual({
      method: 'user.getrecenttracks', user: 'u', api_key: 'k', format: 'json', limit: '200', page: '4', to: '1800000000',
    });
  });
});

describe('dedupeScrobbles', () => {
  it('removes repeats across pages and sorts newest first', () => {
    const a = { listened_at: 1, artist: 'A', track: 'T' };
    const b = { listened_at: 2, artist: 'A', track: 'T' };
    expect(dedupeScrobbles([a, b, { ...a }, { ...a, artist: 'a' }])).toEqual([b, a]);
  });
});

describe('toCsv', () => {
  it('quotes cells with commas, quotes and newlines', () => {
    const csv = toCsv([{ listened_at: 0, artist: 'Porter Robinson, Madeon', album: null, track: 'Say "hi"\nok', url: null }]);
    const [header, row] = csv.split('\n');
    expect(header).toBe('listened_at,date_utc,artist,album,track,artist_mbid,album_mbid,track_mbid,url');
    expect(csv).toContain('0,1970-01-01T00:00:00.000Z,"Porter Robinson, Madeon",,"Say ""hi""\nok",,,,');
    expect(row.startsWith('0,')).toBe(true);
  });
});

describe('toListen', () => {
  it('builds a ListenBrainz listen with MBIDs where known', () => {
    const [s] = parseRecentTracksPage(page([track('Cheerleader', 1700000000)])).scrobbles;
    expect(toListen(s)).toEqual({
      listened_at: 1700000000,
      track_metadata: {
        artist_name: 'Porter Robinson',
        track_name: 'Cheerleader',
        release_name: 'SMILE! :D',
        additional_info: {
          submission_client: 'stanleyp.dev lastfm-export',
          music_service: 'last.fm',
          artist_mbids: [MBID],
          origin_url: 'https://www.last.fm/music/Porter+Robinson/_/Cheerleader',
        },
      },
    });
  });

  it('omits release_name when there is no album', () => {
    expect(toListen({ listened_at: 1, artist: 'A', track: 'T', album: null }).track_metadata).not.toHaveProperty('release_name');
  });
});

describe('isImportable', () => {
  it('requires artist, track and a timestamp', () => {
    expect(isImportable({ listened_at: 1, artist: 'A', track: 'T' })).toBe(true);
    expect(isImportable({ listened_at: 1, artist: ' ', track: 'T' })).toBe(false);
    expect(isImportable({ listened_at: 1, artist: 'A', track: '' })).toBe(false);
    expect(isImportable({ listened_at: 0, artist: 'A', track: 'T' })).toBe(false);
  });
});

describe('chunk / parseArgs', () => {
  it('chunks', () => expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]));
  it('parses flags', () => {
    expect(parseArgs(['--user', 'x', '--out=dir', '--dry-run', '--before', '2026-01-01'])).toEqual({
      user: 'x', out: 'dir', 'dry-run': true, before: '2026-01-01',
    });
  });
});

describe('fetchJson', () => {
  const res = (status, body, headers = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    headers: new Headers(headers),
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  });
  const noSleep = vi.fn(async () => {});

  it('returns the body on success', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(res(200, { ok: 1 }));
    await expect(fetchJson('u', { fetchFn, sleepFn: noSleep })).resolves.toMatchObject({ body: { ok: 1 } });
  });

  it('retries 5xx, 429 and Last.fm transient errors, then succeeds', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(res(503, { message: 'down' }))
      .mockResolvedValueOnce(res(429, { error: 29, message: 'Rate limit' }))
      .mockResolvedValueOnce(res(200, { error: 8, message: 'Operation failed' }))  // Last.fm can error with HTTP 200
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce(res(200, { ok: 1 }));
    await expect(fetchJson('u', { fetchFn, sleepFn: noSleep })).resolves.toMatchObject({ body: { ok: 1 } });
    expect(fetchFn).toHaveBeenCalledTimes(5);
  });

  it('waits for ListenBrainz X-RateLimit-Reset-In on 429', async () => {
    const sleepFn = vi.fn(async () => {});
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(res(429, { code: 429 }, { 'X-RateLimit-Reset-In': '7' }))
      .mockResolvedValueOnce(res(200, {}));
    await fetchJson('u', { fetchFn, sleepFn });
    expect(sleepFn).toHaveBeenCalledWith(8000);
  });

  it('fails fast with a hint when the key needs Pro', async () => {
    const fetchFn = vi.fn().mockResolvedValue(res(403, { error: 33, message: 'Pro Required' }));
    const err = await fetchJson('u', { fetchFn, sleepFn: noSleep }).catch((e) => e);
    expect(err).toBeInstanceOf(FatalError);
    expect(err.message).toMatch(/Pro/);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('explains a private profile (error 17)', async () => {
    const fetchFn = vi.fn().mockResolvedValue(res(403, { error: 17, message: 'Login: User required to be logged in' }));
    await expect(fetchJson('u', { fetchFn, sleepFn: noSleep })).rejects.toThrow(/Hide recent listening/);
  });

  it('gives up after the retry limit', async () => {
    const fetchFn = vi.fn().mockResolvedValue(res(500, {}));
    await expect(fetchJson('u', { fetchFn, sleepFn: noSleep, retries: 2 })).rejects.toThrow(/3 attempts/);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });
});
