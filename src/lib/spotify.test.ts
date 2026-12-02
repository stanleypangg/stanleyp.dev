import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// Reset both the global fetch mock and module-level caches before each test
beforeEach(async () => {
  mockFetch.mockReset();
  const { _resetCaches } = await import('./spotify');
  _resetCaches();
});

describe('getArtistData', () => {
  it('returns the smallest image at or above 300px width', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        artists: {
          items: [{
            name: 'Radiohead',
            images: [
              { url: 'https://img/640.jpg', width: 640, height: 640 },
              { url: 'https://img/300.jpg', width: 300, height: 300 },
              { url: 'https://img/64.jpg',  width: 64,  height: 64  },
            ],
            external_urls: { spotify: 'https://open.spotify.com/artist/test' },
          }],
        },
      }),
    });

    const { getArtistData } = await import('./spotify');
    const result = await getArtistData('Radiohead', 'tok');
    expect(result.imageUrl).toBe('https://img/300.jpg');
    expect(result.spotifyUrl).toBe('https://open.spotify.com/artist/test');
  });

  it('falls back to the largest available image when none is >= 300px', async () => {
    // sorted ascending: [50, 100] → none >= 300 → fallback = last = 100px
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        artists: {
          items: [{
            name: 'Tiny',
            images: [
              { url: 'https://img/100.jpg', width: 100, height: 100 },
              { url: 'https://img/50.jpg',  width: 50,  height: 50  },
            ],
            external_urls: { spotify: 'https://open.spotify.com/artist/tiny' },
          }],
        },
      }),
    });

    const { getArtistData } = await import('./spotify');
    const result = await getArtistData('Tiny', 'tok');
    // sorted ascending: [50px, 100px]; last entry = 100px (largest available)
    expect(result.imageUrl).toBe('https://img/100.jpg');
    expect(result.spotifyUrl).toBe('https://open.spotify.com/artist/tiny');
  });

  it('handles null width entries by treating them as 0', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        artists: {
          items: [{
            name: 'Artist',
            images: [
              { url: 'https://img/a.jpg', width: null, height: null },
              { url: 'https://img/b.jpg', width: 300,  height: 300  },
            ],
            external_urls: { spotify: 'https://open.spotify.com/artist/artist' },
          }],
        },
      }),
    });

    const { getArtistData } = await import('./spotify');
    const result = await getArtistData('Artist', 'tok');
    expect(result.imageUrl).toBe('https://img/b.jpg');
    expect(result.spotifyUrl).toBe('https://open.spotify.com/artist/artist');
  });

  it('returns null fields when artist not found', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ artists: { items: [] } }),
    });
    const { getArtistData } = await import('./spotify');
    expect(await getArtistData('Ghost', 'tok')).toEqual({ imageUrl: null, spotifyUrl: null });
  });

  it('returns null fields on HTTP 429', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 429 });
    const { getArtistData } = await import('./spotify');
    expect(await getArtistData('X', 'tok')).toEqual({ imageUrl: null, spotifyUrl: null });
  });

  it('returns null imageUrl but spotifyUrl when images array is empty', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        artists: { items: [{ name: 'Y', images: [], external_urls: { spotify: 'https://open.spotify.com/artist/y' } }] },
      }),
    });
    const { getArtistData } = await import('./spotify');
    const result = await getArtistData('Y', 'tok');
    expect(result.imageUrl).toBeNull();
    expect(result.spotifyUrl).toBe('https://open.spotify.com/artist/y');
  });

  it('URL-encodes the artist name', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ artists: { items: [] } }),
    });
    const { getArtistData } = await import('./spotify');
    await getArtistData('AC/DC', 'tok');
    const called = mockFetch.mock.calls[0][0] as string;
    expect(called).toContain('AC%2FDC');
  });

  it('returns null fields when response body is not valid JSON', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => { throw new SyntaxError('Unexpected token'); },
    });
    const { getArtistData } = await import('./spotify');
    expect(await getArtistData('Artist', 'tok')).toEqual({ imageUrl: null, spotifyUrl: null });
  });

  it('returns cached result on second call without hitting fetch', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        artists: {
          items: [{
            name: 'Cached Artist',
            images: [{ url: 'https://img/300.jpg', width: 300, height: 300 }],
            external_urls: { spotify: 'https://open.spotify.com/artist/cached' },
          }],
        },
      }),
    });

    const { getArtistData } = await import('./spotify');
    const first  = await getArtistData('Cached Artist', 'tok');
    const second = await getArtistData('Cached Artist', 'tok');

    expect(first).toEqual(second);
    expect(mockFetch).toHaveBeenCalledTimes(1); // second call served from cache
  });

  it('cache lookup is case-insensitive', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        artists: {
          items: [{
            name: 'Pink Floyd',
            images: [{ url: 'https://img/300.jpg', width: 300, height: 300 }],
            external_urls: { spotify: 'https://open.spotify.com/artist/pf' },
          }],
        },
      }),
    });

    const { getArtistData } = await import('./spotify');
    await getArtistData('Pink Floyd', 'tok');
    await getArtistData('pink floyd', 'tok'); // different casing

    expect(mockFetch).toHaveBeenCalledTimes(1); // second call hits cache
  });

  it('caches null results to avoid re-fetching missing artists', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ artists: { items: [] } }),
    });

    const { getArtistData } = await import('./spotify');
    await getArtistData('Unknown Artist', 'tok');
    await getArtistData('Unknown Artist', 'tok');

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe('getClientToken', () => {
  it('returns the access token on success', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'my-token', expires_in: 3600 }),
    });

    const { getClientToken } = await import('./spotify');
    const token = await getClientToken('id', 'secret');
    expect(token).toBe('my-token');
  });

  it('returns null on HTTP error', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 401 });
    const { getClientToken } = await import('./spotify');
    expect(await getClientToken('id', 'secret')).toBeNull();
  });

  it('returns cached token on second call without hitting fetch', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'cached-token', expires_in: 3600 }),
    });

    const { getClientToken } = await import('./spotify');
    const first  = await getClientToken('id', 'secret');
    const second = await getClientToken('id', 'secret');

    expect(first).toBe('cached-token');
    expect(second).toBe('cached-token');
    expect(mockFetch).toHaveBeenCalledTimes(1); // second call served from cache
  });
});

describe('parseSpotifyAlbumId', () => {
  it('accepts bare IDs, open.spotify.com URLs and spotify: URIs', async () => {
    const { parseSpotifyAlbumId } = await import('./spotify');
    const id = '7qx3Q51nfQvkEHIREiTRCO';
    expect(parseSpotifyAlbumId(id)).toBe(id);
    expect(parseSpotifyAlbumId(`https://open.spotify.com/album/${id}`)).toBe(id);
    expect(parseSpotifyAlbumId(`spotify:album:${id}`)).toBe(id);
  });

  it('rejects anything else', async () => {
    const { parseSpotifyAlbumId } = await import('./spotify');
    expect(parseSpotifyAlbumId(null)).toBeNull();
    expect(parseSpotifyAlbumId('')).toBeNull();
    expect(parseSpotifyAlbumId('../../me')).toBeNull();
    expect(parseSpotifyAlbumId('https://open.spotify.com/track/7qx3Q51nfQvkEHIREiTRCO')).toBeNull();
  });
});

describe('getAlbumData', () => {
  const ID = '7qx3Q51nfQvkEHIREiTRCO';
  const album = (url: string) => ({
    images: [
      { url: `${url}-640`, width: 640, height: 640 },
      { url: `${url}-300`, width: 300, height: 300 },
      { url: `${url}-64`, width: 64, height: 64 },
    ],
    external_urls: { spotify: `https://open.spotify.com/album/${ID}` },
  });
  const ok = (body: unknown) => ({ ok: true, json: async () => body });

  it('looks the album up by Spotify ID and picks the 300px image', async () => {
    mockFetch.mockResolvedValueOnce(ok(album('https://i.scdn.co/smile')));
    const { getAlbumData } = await import('./spotify');
    const result = await getAlbumData({ spotifyId: `https://open.spotify.com/album/${ID}`, name: 'SMILE! :D', artist: 'Porter Robinson' }, 'tok');

    expect(result).toEqual({ imageUrl: 'https://i.scdn.co/smile-300', spotifyUrl: `https://open.spotify.com/album/${ID}` });
    expect(mockFetch.mock.calls[0][0]).toBe(`https://api.spotify.com/v1/albums/${ID}`);
    expect(mockFetch.mock.calls[0][1].headers.Authorization).toBe('Bearer tok');
  });

  const hit = (name: string, artists: string[], img: string) => ({
    ...album(img), name, artists: artists.map((n) => ({ name: n })),
  });

  it('searches by name and takes the first exact album + artist match', async () => {
    mockFetch.mockResolvedValueOnce(ok({
      albums: {
        items: [
          hit('Echo', ['Jin'], 'https://i.scdn.co/wrong-artist'),
          hit('Echoes', ['Ecco2k'], 'https://i.scdn.co/wrong-album'),
          hit('ECHO', ['Ecco2k'], 'https://i.scdn.co/echo'),
        ],
      },
    }));
    const { getAlbumData } = await import('./spotify');
    const result = await getAlbumData({ name: 'Echo', artist: 'Ecco2k' }, 'tok');

    expect(result.imageUrl).toBe('https://i.scdn.co/echo-300');
    const url = new URL(mockFetch.mock.calls[0][0]);
    expect(url.pathname).toBe('/v1/search');
    expect(url.searchParams.get('q')).toBe('Echo Ecco2k');
    expect(url.searchParams.get('type')).toBe('album');
  });

  it('matches one artist out of a multi-artist credit, ignoring accents and punctuation', async () => {
    mockFetch.mockResolvedValueOnce(ok({ albums: { items: [hit('HARDCORE DIVA', ['Madeon'], 'https://i.scdn.co/diva')] } }));
    const { getAlbumData } = await import('./spotify');
    const result = await getAlbumData({ name: 'Hardcore Diva!', artist: 'ISOxo, Madéon' }, 'tok');
    expect(result.imageUrl).toBe('https://i.scdn.co/diva-300');
  });

  it('matches symbol-only album names exactly', async () => {
    mockFetch.mockResolvedValueOnce(ok({
      albums: { items: [hit('☆', ['Jane Remover'], 'https://i.scdn.co/star'), hit('♡', ['Jane Remover'], 'https://i.scdn.co/heart')] },
    }));
    const { getAlbumData } = await import('./spotify');
    const result = await getAlbumData({ name: '♡', artist: 'Jane Remover' }, 'tok');
    expect(result.imageUrl).toBe('https://i.scdn.co/heart-300');
  });

  it('returns nulls rather than a wrong cover when nothing matches exactly', async () => {
    mockFetch.mockResolvedValueOnce(ok({ albums: { items: [hit('Wild Child', ['Skarn Echo'], 'https://i.scdn.co/nope')] } }));
    const { getAlbumData } = await import('./spotify');
    await expect(getAlbumData({ name: 'Echo', artist: 'Frost Children' }, 'tok'))
      .resolves.toEqual({ imageUrl: null, spotifyUrl: null });
  });

  it('falls back to search when the ID lookup fails', async () => {
    mockFetch
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce(ok({ albums: { items: [hit('X', ['Y'], 'https://i.scdn.co/found')] } }));
    const { getAlbumData } = await import('./spotify');
    const result = await getAlbumData({ spotifyId: ID, name: 'X', artist: 'Y' }, 'tok');
    expect(result.imageUrl).toBe('https://i.scdn.co/found-300');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('returns nulls when nothing is found', async () => {
    mockFetch.mockResolvedValueOnce(ok({ albums: { items: [] } }));
    const { getAlbumData } = await import('./spotify');
    await expect(getAlbumData({ name: 'Nope', artist: 'Nobody' }, 'tok'))
      .resolves.toEqual({ imageUrl: null, spotifyUrl: null });
  });

  it('caches hits', async () => {
    mockFetch.mockResolvedValueOnce(ok(album('https://i.scdn.co/smile')));
    const { getAlbumData } = await import('./spotify');
    await getAlbumData({ spotifyId: ID, name: 'A', artist: 'B' }, 'tok');
    await getAlbumData({ spotifyId: ID, name: 'A', artist: 'B' }, 'tok');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('retries misses after an hour', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      mockFetch.mockResolvedValue(ok({ albums: { items: [] } }));
      const { getAlbumData } = await import('./spotify');
      await getAlbumData({ name: 'A', artist: 'B' }, 'tok');
      await getAlbumData({ name: 'A', artist: 'B' }, 'tok');
      expect(mockFetch).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(61 * 60 * 1000);
      await getAlbumData({ name: 'A', artist: 'B' }, 'tok');
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
