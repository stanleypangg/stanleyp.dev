import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

beforeEach(async () => {
  mockFetch.mockReset();
  (await import('./listenbrainz')).clearListensCache();
});

const USERNAME = 'test_user';

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const noContent = () => ({ ok: true, status: 204, json: async () => { throw new Error('no body'); } });
const fail = (status: number) => ({ ok: false, status });

describe('getTopArtists', () => {
  it('returns parsed artist stats and requests the mapped range', async () => {
    mockFetch.mockResolvedValueOnce(ok({
      payload: {
        artists: [
          { artist_name: 'Radiohead', artist_mbid: 'a74b1b7f-71a5-4011-9441-d0b5e4122711', listen_count: 42 },
        ],
      },
    }));

    const { getTopArtists } = await import('./listenbrainz');
    const result = await getTopArtists('7day', 10, USERNAME);

    expect(result).toEqual([
      { name: 'Radiohead', playcount: 42, url: 'https://musicbrainz.org/artist/a74b1b7f-71a5-4011-9441-d0b5e4122711' },
    ]);

    const url = new URL(mockFetch.mock.calls[0][0]);
    expect(url.origin + url.pathname).toBe(`https://api.listenbrainz.org/1/stats/user/${USERNAME}/artists`);
    expect(url.searchParams.get('range')).toBe('week');
    expect(url.searchParams.get('count')).toBe('10');
  });

  it('maps every period to a ListenBrainz range', async () => {
    const { getTopArtists } = await import('./listenbrainz');
    const expected = { '7day': 'week', '1month': 'month', '12month': 'this_year', overall: 'all_time' } as const;
    for (const [period, range] of Object.entries(expected)) {
      mockFetch.mockResolvedValueOnce(ok({ payload: { artists: [] } }));
      await getTopArtists(period as keyof typeof expected, 10, USERNAME);
      expect(new URL(mockFetch.mock.lastCall![0]).searchParams.get('range')).toBe(range);
    }
  });

  it('falls back to a MusicBrainz search link when the artist has no MBID', async () => {
    mockFetch.mockResolvedValueOnce(ok({
      payload: { artists: [{ artist_name: 'Sigur Rós', artist_mbid: null, listen_count: 3 }] },
    }));
    const { getTopArtists } = await import('./listenbrainz');
    const [artist] = await getTopArtists('overall', 10, USERNAME);
    expect(artist.url).toBe('https://musicbrainz.org/search?type=artist&query=Sigur%20R%C3%B3s');
  });

  it('returns an empty list when stats are 204 and there are no listens', async () => {
    mockFetch.mockResolvedValueOnce(noContent());                         // stats
    mockFetch.mockResolvedValueOnce(ok({ payload: { listens: [] } }));    // fallback listens
    const { getTopArtists } = await import('./listenbrainz');
    await expect(getTopArtists('7day', 10, USERNAME)).resolves.toEqual([]);
  });

  it('URL-encodes the username', async () => {
    mockFetch.mockResolvedValueOnce(ok({ payload: { artists: [] } }));
    const { getTopArtists } = await import('./listenbrainz');
    await getTopArtists('7day', 10, 'a b/c');
    expect(mockFetch.mock.calls[0][0]).toContain('/stats/user/a%20b%2Fc/artists');
  });

  it('throws on non-ok response', async () => {
    mockFetch.mockResolvedValueOnce(fail(429));
    const { getTopArtists } = await import('./listenbrainz');
    await expect(getTopArtists('7day', 10, USERNAME)).rejects.toThrow();
  });
});

describe('getTopAlbums', () => {
  it('returns parsed album stats with a Cover Art Archive image', async () => {
    mockFetch.mockResolvedValueOnce(ok({
      payload: {
        release_groups: [
          {
            release_group_name: 'OK Computer',
            release_group_mbid: 'b1392450-e666-3926-a536-22c65f834433',
            artist_name: 'Radiohead',
            listen_count: 20,
            caa_id: 829521842,
            caa_release_mbid: '0b6b4ba0-d36f-47bd-b4ea-6a5b91842d29',
          },
        ],
      },
    }));

    const { getTopAlbums } = await import('./listenbrainz');
    const result = await getTopAlbums('1month', 10, USERNAME);

    expect(result).toEqual([{
      name: 'OK Computer',
      artist: 'Radiohead',
      playcount: 20,
      url: 'https://musicbrainz.org/release-group/b1392450-e666-3926-a536-22c65f834433',
      imageUrl: 'https://coverartarchive.org/release/0b6b4ba0-d36f-47bd-b4ea-6a5b91842d29/829521842-500.jpg',
    }]);
    expect(mockFetch.mock.calls[0][0]).toContain('/release-groups?');
  });

  it('sets imageUrl to null when there is no cover art', async () => {
    mockFetch.mockResolvedValueOnce(ok({
      payload: {
        release_groups: [
          { release_group_name: 'Album', release_group_mbid: null, artist_name: 'Artist', listen_count: 1, caa_id: null, caa_release_mbid: null },
        ],
      },
    }));
    const { getTopAlbums } = await import('./listenbrainz');
    const [album] = await getTopAlbums('7day', 10, USERNAME);
    expect(album.imageUrl).toBeNull();
    expect(album.url).toBe('https://musicbrainz.org/search?type=release_group&query=Album%20Artist');
  });

  it('returns an empty list when stats are 204 and there are no listens', async () => {
    mockFetch.mockResolvedValueOnce(noContent());
    mockFetch.mockResolvedValueOnce(noContent());  // listens endpoint can also 204
    const { getTopAlbums } = await import('./listenbrainz');
    await expect(getTopAlbums('7day', 10, USERNAME)).resolves.toEqual([]);
  });

  it('throws on non-ok response', async () => {
    mockFetch.mockResolvedValueOnce(fail(500));
    const { getTopAlbums } = await import('./listenbrainz');
    await expect(getTopAlbums('7day', 10, USERNAME)).rejects.toThrow();
  });
});

describe('getTopTracks', () => {
  it('returns parsed track stats', async () => {
    mockFetch.mockResolvedValueOnce(ok({
      payload: {
        recordings: [
          { track_name: 'Karma Police', artist_name: 'Radiohead', recording_mbid: 'rec-1', listen_count: 99 },
        ],
      },
    }));

    const { getTopTracks } = await import('./listenbrainz');
    const result = await getTopTracks('12month', 10, USERNAME);

    expect(result).toEqual([
      { name: 'Karma Police', artist: 'Radiohead', playcount: 99, url: 'https://musicbrainz.org/recording/rec-1' },
    ]);
    const url = new URL(mockFetch.mock.calls[0][0]);
    expect(url.pathname).toBe(`/1/stats/user/${USERNAME}/recordings`);
    expect(url.searchParams.get('range')).toBe('this_year');
  });

  it('returns an empty list when stats are 204 and there are no listens', async () => {
    mockFetch.mockResolvedValueOnce(noContent());
    mockFetch.mockResolvedValueOnce(ok({ payload: { listens: [] } }));
    const { getTopTracks } = await import('./listenbrainz');
    await expect(getTopTracks('7day', 10, USERNAME)).resolves.toEqual([]);
  });

  it('throws on non-ok response', async () => {
    mockFetch.mockResolvedValueOnce(fail(500));
    const { getTopTracks } = await import('./listenbrainz');
    await expect(getTopTracks('7day', 10, USERNAME)).rejects.toThrow();
  });
});

describe('fallback when stats are not calculated (204)', () => {
  const NOW = 1_800_000_000;
  const DAY = 86_400;

  const mapped = (track: string, artist: string, album: string, ts: number, ids: { rec: string; rg: string; art: string; caa?: [string, number] }) => ({
    listened_at: ts,
    track_metadata: {
      track_name: track,
      artist_name: artist,
      release_name: album,
      mbid_mapping: {
        recording_mbid: ids.rec,
        release_group_mbid: ids.rg,
        artist_mbids: [ids.art],
        ...(ids.caa ? { caa_release_mbid: ids.caa[0], caa_id: ids.caa[1] } : {}),
      },
    },
  });

  const SMILE = { rg: 'rg-smile', art: 'art-porter' };
  const listens = [
    mapped('Knock Yourself Out XD', 'Porter Robinson', 'SMILE! :D', NOW - 100, { ...SMILE, rec: 'rec-kyo' }),             // no cover on newest
    mapped('Cheerleader', 'Porter Robinson', 'SMILE! :D', NOW - 200, { ...SMILE, rec: 'rec-cheer', caa: ['rel-smile', 42] }),
    mapped('Knock Yourself Out XD', 'Porter Robinson', 'SMILE! :D', NOW - 300, { ...SMILE, rec: 'rec-kyo' }),
    { listened_at: NOW - 400, track_metadata: { track_name: 'Wish U Well', artist_name: 'underscores', release_name: 'U' } },  // unmapped
    mapped('Old Song', 'Old Artist', 'Old Album', NOW - 10 * DAY, { rec: 'rec-old', rg: 'rg-old', art: 'art-old' }),         // outside 7d
  ];

  // Stats endpoints 204; the listens endpoint returns `listens`.
  function route(body = listens) {
    mockFetch.mockImplementation(async (u: string) =>
      u.includes('/stats/') ? noContent() : ok({ payload: { listens: body } }));
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW * 1000);
  });
  afterEach(() => vi.useRealTimers());

  it('counts top artists from listens in the rolling window', async () => {
    route();
    const { getTopArtists } = await import('./listenbrainz');
    expect(await getTopArtists('7day', 10, USERNAME)).toEqual([
      { name: 'Porter Robinson', playcount: 3, url: 'https://musicbrainz.org/artist/art-porter' },
      { name: 'underscores', playcount: 1, url: 'https://musicbrainz.org/search?type=artist&query=underscores' },
    ]);
  });

  it('counts top albums and takes cover art from any listen that has it', async () => {
    route();
    const { getTopAlbums } = await import('./listenbrainz');
    const albums = await getTopAlbums('7day', 10, USERNAME);
    expect(albums[0]).toEqual({
      name: 'SMILE! :D',
      artist: 'Porter Robinson',
      playcount: 3,
      url: 'https://musicbrainz.org/release-group/rg-smile',
      imageUrl: 'https://coverartarchive.org/release/rel-smile/42-500.jpg',
    });
    expect(albums[1]).toMatchObject({ name: 'U', playcount: 1, imageUrl: null });
  });

  it('counts top tracks, ranked by plays then recency', async () => {
    route();
    const { getTopTracks } = await import('./listenbrainz');
    const tracks = await getTopTracks('7day', 2, USERNAME);
    expect(tracks).toEqual([
      { name: 'Knock Yourself Out XD', artist: 'Porter Robinson', playcount: 2, url: 'https://musicbrainz.org/recording/rec-kyo' },
      { name: 'Cheerleader', artist: 'Porter Robinson', playcount: 1, url: 'https://musicbrainz.org/recording/rec-cheer' },
    ]);
  });

  it('includes older listens for longer periods', async () => {
    route();
    const { getTopArtists } = await import('./listenbrainz');
    const names = (await getTopArtists('1month', 10, USERNAME)).map((a) => a.name);
    expect(names).toContain('Old Artist');
  });

  it('shares one listens fetch across artists, albums and tracks', async () => {
    route();
    const lb = await import('./listenbrainz');
    await Promise.all([
      lb.getTopArtists('7day', 10, USERNAME),
      lb.getTopAlbums('7day', 10, USERNAME),
      lb.getTopTracks('7day', 10, USERNAME),
    ]);
    const listenCalls = mockFetch.mock.calls.filter(([u]) => u.includes('/listens'));
    expect(listenCalls).toHaveLength(1);
  });

  it('pages back with max_ts until it passes the window', async () => {
    const page1 = Array.from({ length: 1000 }, (_, i) => mapped('T', 'A', 'B', NOW - 10 - i, { rec: 'r', rg: 'g', art: 'a' }));
    const page2 = [mapped('T', 'A', 'B', NOW - 2000, { rec: 'r', rg: 'g', art: 'a' })];
    mockFetch.mockImplementation(async (u: string) => {
      if (u.includes('/stats/')) return noContent();
      return ok({ payload: { listens: new URL(u).searchParams.has('max_ts') ? page2 : page1 } });
    });

    const { getTopArtists } = await import('./listenbrainz');
    const [top] = await getTopArtists('overall', 10, USERNAME);

    expect(top.playcount).toBe(1001);
    const second = new URL(mockFetch.mock.calls.filter(([u]) => u.includes('/listens'))[1][0]);
    expect(second.searchParams.get('max_ts')).toBe(String(NOW - 10 - 999));
  });

  it('does not use the fallback when stats exist', async () => {
    mockFetch.mockResolvedValueOnce(ok({ payload: { artists: [{ artist_name: 'X', artist_mbid: null, listen_count: 5 }] } }));
    const { getTopArtists } = await import('./listenbrainz');
    await getTopArtists('7day', 10, USERNAME);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('throws if the fallback listens fetch fails', async () => {
    mockFetch.mockImplementation(async (u: string) => (u.includes('/stats/') ? noContent() : fail(503)));
    const { getTopArtists } = await import('./listenbrainz');
    await expect(getTopArtists('7day', 10, USERNAME)).rejects.toThrow();
  });
});

describe('getRecentTracks', () => {
  // getRecentTracks fetches /listens and /playing-now in parallel; route by URL.
  function route(listens: unknown, playingNow: unknown) {
    mockFetch.mockImplementation(async (u: string) => (u.includes('/playing-now') ? playingNow : listens));
  }

  const listen = (name: string, ts: number, mbid: string | null = null) => ({
    listened_at: ts,
    track_metadata: {
      track_name: name,
      artist_name: 'Radiohead',
      ...(mbid ? { mbid_mapping: { recording_mbid: mbid } } : {}),
    },
  });

  it('returns parsed listens with timestamps', async () => {
    route(
      ok({ payload: { listens: [listen('Karma Police', 1700000000, 'rec-1')] } }),
      ok({ payload: { listens: [] } }),
    );

    const { getRecentTracks } = await import('./listenbrainz');
    const result = await getRecentTracks(10, USERNAME);

    expect(result).toEqual([{
      name: 'Karma Police',
      artist: 'Radiohead',
      url: 'https://musicbrainz.org/recording/rec-1',
      timestamp: 1700000000,
    }]);
    const listensUrl = new URL(mockFetch.mock.calls.find(([u]) => u.includes('/listens'))![0]);
    expect(listensUrl.searchParams.get('count')).toBe('10');
  });

  it('prepends the now-playing track with a null timestamp and respects the limit', async () => {
    route(
      ok({ payload: { listens: [listen('A', 3), listen('B', 2)] } }),
      ok({ payload: { listens: [{ track_metadata: { track_name: 'Now', artist_name: 'Radiohead' } }] } }),
    );

    const { getRecentTracks } = await import('./listenbrainz');
    const result = await getRecentTracks(2, USERNAME);

    expect(result.map((t) => [t.name, t.timestamp])).toEqual([['Now', null], ['A', 3]]);
  });

  it('uses additional_info.recording_mbid when there is no mbid_mapping', async () => {
    route(
      ok({ payload: { listens: [{ listened_at: 1, track_metadata: { track_name: 'X', artist_name: 'Y', additional_info: { recording_mbid: 'rec-2' } } }] } }),
      ok({ payload: { listens: [] } }),
    );
    const { getRecentTracks } = await import('./listenbrainz');
    const [track] = await getRecentTracks(10, USERNAME);
    expect(track.url).toBe('https://musicbrainz.org/recording/rec-2');
  });

  it('ignores a failed now-playing lookup', async () => {
    route(ok({ payload: { listens: [listen('A', 1)] } }), fail(500));
    const { getRecentTracks } = await import('./listenbrainz');
    const result = await getRecentTracks(10, USERNAME);
    expect(result.map((t) => t.name)).toEqual(['A']);
  });

  it('throws when the listens lookup fails', async () => {
    route(fail(500), ok({ payload: { listens: [] } }));
    const { getRecentTracks } = await import('./listenbrainz');
    await expect(getRecentTracks(10, USERNAME)).rejects.toThrow();
  });
});

describe('getUserInfo', () => {
  it('returns the total listen count', async () => {
    mockFetch.mockResolvedValueOnce(ok({ payload: { count: 12345 } }));
    const { getUserInfo } = await import('./listenbrainz');
    await expect(getUserInfo(USERNAME)).resolves.toEqual({ name: USERNAME, playcount: 12345 });
    expect(mockFetch.mock.calls[0][0]).toBe(`https://api.listenbrainz.org/1/user/${USERNAME}/listen-count`);
  });

  it('throws on non-ok response', async () => {
    mockFetch.mockResolvedValueOnce(fail(404));
    const { getUserInfo } = await import('./listenbrainz');
    await expect(getUserInfo(USERNAME)).rejects.toThrow();
  });
});

describe('spotifyId on fallback albums', () => {
  it('carries the Spotify album ID from listens', async () => {
    mockFetch.mockImplementation(async (u: string) => (u.includes('/stats/') ? noContent() : ok({
      payload: {
        listens: [{
          listened_at: Math.floor(Date.now() / 1000) - 60,
          track_metadata: {
            track_name: 'Echo', artist_name: 'Frost Children', release_name: 'Echo',
            additional_info: { spotify_album_id: 'https://open.spotify.com/album/7qx3Q51nfQvkEHIREiTRCO' },
          },
        }],
      },
    })));
    const { getTopAlbums } = await import('./listenbrainz');
    const [album] = await getTopAlbums('7day', 10, USERNAME);
    expect(album).toMatchObject({ name: 'Echo', imageUrl: null, spotifyId: 'https://open.spotify.com/album/7qx3Q51nfQvkEHIREiTRCO' });
  });
});
