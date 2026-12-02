export const prerender = false;

import { getAlbumData, getClientToken, parseSpotifyAlbumId, type AlbumQuery } from '../../lib/spotify';

const MAX_ALBUMS = 20;
const MAX_LEN = 200;

/**
 * Album covers from Spotify, for albums Cover Art Archive has no art for.
 *
 *   GET /api/album-images?albums=[{"spotifyId":"…","name":"…","artist":"…"}, …]
 *
 * Responds with an array of { imageUrl, spotifyUrl } in the same order.
 */
export async function GET({ url }: { url: URL }) {
  const json = (body: unknown, status = 200, cache = false) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        'Content-Type': 'application/json',
        // Same policy as /api/artist-images: CDN 1h, browser 5m, stale up to 2h.
        ...(cache ? { 'Cache-Control': 'public, max-age=300, s-maxage=3600, stale-while-revalidate=7200' } : {}),
      },
    });

  let albums: AlbumQuery[];
  try {
    const parsed: unknown = JSON.parse(url.searchParams.get('albums') ?? '[]');
    if (!Array.isArray(parsed)) throw new Error();
    albums = parsed.map((a) => {
      if (typeof a?.name !== 'string' || typeof a?.artist !== 'string') throw new Error();
      if (a.name.length > MAX_LEN || a.artist.length > MAX_LEN) throw new Error();
      return {
        name: a.name,
        artist: a.artist,
        spotifyId: typeof a.spotifyId === 'string' ? parseSpotifyAlbumId(a.spotifyId) : null,
      };
    });
  } catch {
    return json({ error: 'albums must be a JSON array of { name, artist, spotifyId? }' }, 400);
  }

  if (albums.length === 0) return json([]);
  if (albums.length > MAX_ALBUMS) return json({ error: `Too many albums (max ${MAX_ALBUMS})` }, 400);

  const token = await getClientToken(
    import.meta.env.SPOTIFY_CLIENT_ID,
    import.meta.env.SPOTIFY_CLIENT_SECRET,
  );
  if (!token) return json(albums.map(() => ({ imageUrl: null, spotifyUrl: null })));

  const results = await Promise.all(albums.map((a) => getAlbumData(a, token)));
  return json(results, 200, true);
}
