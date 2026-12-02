// ── Token cache ───────────────────────────────────────────────────────────────
// Client credentials tokens last 3600s. Cache them in module scope so warm
// Vercel instances reuse the same token instead of hitting the token endpoint
// on every /api/artist-images request. Mirrors the pattern in now-playing.ts.
let cachedClientToken: string | null = null;
let clientTokenExpiresAt = 0;

export async function getClientToken(
  clientId: string,
  clientSecret: string,
): Promise<string | null> {
  if (cachedClientToken && Date.now() < clientTokenExpiresAt) return cachedClientToken;

  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ grant_type: 'client_credentials' }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    const token = (data.access_token as string) ?? null;
    if (token) {
      cachedClientToken = token;
      // Refresh 60s before expiry to avoid using an expired token
      const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : 3600;
      clientTokenExpiresAt = Date.now() + expiresIn * 1000 - 60_000;
    }
    return token;
  } catch {
    return null;
  } finally {
    clearTimeout(id);
  }
}

interface SpotifyImage {
  url: string;
  width: number | null;
  height: number | null;
}

export interface ArtistData {
  imageUrl: string | null;
  spotifyUrl: string | null;
}

// ── Artist result cache ───────────────────────────────────────────────────────
// Artist images change rarely (months/years). Cache results in module scope so
// the same artist isn't re-fetched across different time periods or CDN misses.
const ARTIST_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours
const MAX_ARTIST_CACHE = 500;
const artistCache = new Map<string, { data: ArtistData; ts: number }>();

export async function getArtistData(
  artistName: string,
  accessToken: string,
): Promise<ArtistData> {
  const key = artistName.toLowerCase().trim();
  const cached = artistCache.get(key);
  if (cached && Date.now() - cached.ts < ARTIST_CACHE_TTL) return cached.data;

  const encoded = encodeURIComponent(artistName);
  const url = `https://api.spotify.com/v1/search?q=${encoded}&type=artist&limit=1`;

  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    });

    if (!res.ok) return { imageUrl: null, spotifyUrl: null };

    const data = await res.json();
    const items: Array<{ images: SpotifyImage[]; external_urls: { spotify: string } }> =
      data?.artists?.items ?? [];
    if (items.length === 0) {
      artistCache.set(key, { data: { imageUrl: null, spotifyUrl: null }, ts: Date.now() });
      return { imageUrl: null, spotifyUrl: null };
    }

    const images = items[0].images;
    const spotifyUrl = items[0].external_urls?.spotify ?? null;

    let result: ArtistData;
    if (images.length === 0) {
      result = { imageUrl: null, spotifyUrl };
    } else {
      const sorted = [...images].sort((a, b) => (a.width ?? 0) - (b.width ?? 0));
      const target = sorted.find((img) => (img.width ?? 0) >= 300);
      result = { imageUrl: (target ?? sorted[sorted.length - 1]).url, spotifyUrl };
    }

    // Evict oldest entries if at capacity
    if (artistCache.size >= MAX_ARTIST_CACHE) {
      const entries = [...artistCache.entries()].sort((a, b) => a[1].ts - b[1].ts);
      for (let i = 0; i < 100; i++) artistCache.delete(entries[i][0]);
    }
    artistCache.set(key, { data: result, ts: Date.now() });
    return result;
  } catch {
    return { imageUrl: null, spotifyUrl: null };
  } finally {
    clearTimeout(id);
  }
}

// ── Album covers ──────────────────────────────────────────────────────────────
// Used to fill in album art that Cover Art Archive doesn't have. Looks the
// album up by Spotify ID when ListenBrainz gave us one, otherwise searches by
// album + artist name.

export interface AlbumQuery {
  spotifyId?: string | null;
  name: string;
  artist: string;
}

export interface AlbumData {
  imageUrl: string | null;
  spotifyUrl: string | null;
}

const NO_ALBUM: AlbumData = { imageUrl: null, spotifyUrl: null };
const ALBUM_HIT_TTL  = 7 * 24 * 60 * 60 * 1000; // covers almost never change
const ALBUM_MISS_TTL = 60 * 60 * 1000;           // a miss may be a transient error
const MAX_ALBUM_CACHE = 500;
const albumCache = new Map<string, { data: AlbumData; ts: number }>();

const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;

/** Accepts a bare Spotify album ID or an open.spotify.com/album/... URL. */
export function parseSpotifyAlbumId(value?: string | null): string | null {
  if (!value) return null;
  const id = value.match(/album[/:]([A-Za-z0-9]{22})/)?.[1] ?? value;
  return SPOTIFY_ID.test(id) ? id : null;
}

function pickImage(images: SpotifyImage[] | undefined): string | null {
  if (!images?.length) return null;
  const sorted = [...images].sort((a, b) => (a.width ?? 0) - (b.width ?? 0));
  return (sorted.find((img) => (img.width ?? 0) >= 300) ?? sorted[sorted.length - 1]).url;
}

async function spotifyGet(url: string, accessToken: string): Promise<any | null> {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(id);
  }
}

/** Case-, accent- and punctuation-insensitive form for comparing names. */
function normalize(s: string): string {
  const n = s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  return n || s.trim().toLowerCase();  // symbol-only names like "♡" compare as-is
}

/** "ISOxo, Madeon" / "A & B" / "A feat. B" → normalized individual names. */
function splitArtists(credit: string): Set<string> {
  const parts = credit.split(/\s*(?:,|&|\band\b|\bx\b|\bfeat\.?|\bft\.?|\bwith\b)\s*/i);
  return new Set([credit, ...parts].map(normalize).filter(Boolean));
}

type SpotifyAlbum ={ images?: SpotifyImage[]; external_urls?: { spotify?: string } } | null | undefined;

function toAlbumData(album: SpotifyAlbum): AlbumData {
  if (!album) return NO_ALBUM;
  return { imageUrl: pickImage(album.images), spotifyUrl: album.external_urls?.spotify ?? null };
}

export async function getAlbumData(query: AlbumQuery, accessToken: string): Promise<AlbumData> {
  const id = parseSpotifyAlbumId(query.spotifyId);
  const key = id ? `id:${id}` : `q:${query.name}\u0000${query.artist}`.toLowerCase().trim();
  const cached = albumCache.get(key);
  if (cached && Date.now() - cached.ts < (cached.data.imageUrl ? ALBUM_HIT_TTL : ALBUM_MISS_TTL)) {
    return cached.data;
  }

  let result = NO_ALBUM;
  if (id) {
    result = toAlbumData(await spotifyGet(`https://api.spotify.com/v1/albums/${id}`, accessToken));
  }
  if (!result.imageUrl) {
    // Spotify's album:/artist: field filters return nothing for this app, so
    // do a plain search and only accept an exact name + artist match. A
    // missing cover is better than the wrong one.
    const q = encodeURIComponent(`${query.name} ${query.artist}`);
    const data = await spotifyGet(`https://api.spotify.com/v1/search?q=${q}&type=album&limit=10`, accessToken);
    const items: Array<SpotifyAlbum & { name?: string; artists?: Array<{ name?: string }> }> = data?.albums?.items ?? [];
    const wantName = normalize(query.name);
    const wantArtists = splitArtists(query.artist);
    const match = items.find((a) =>
      a && normalize(a.name ?? '') === wantName &&
      (a.artists ?? []).some((ar) => wantArtists.has(normalize(ar.name ?? ''))));
    const found = toAlbumData(match);
    if (found.imageUrl) result = found;
  }

  if (albumCache.size >= MAX_ALBUM_CACHE) {
    const entries = [...albumCache.entries()].sort((a, b) => a[1].ts - b[1].ts);
    for (let i = 0; i < 100; i++) albumCache.delete(entries[i][0]);
  }
  albumCache.set(key, { data: result, ts: Date.now() });
  return result;
}

// ── Test helper ───────────────────────────────────────────────────────────────
// Exported for test isolation only. Not intended for production use.
export function _resetCaches(): void {
  cachedClientToken = null;
  clientTokenExpiresAt = 0;
  artistCache.clear();
  albumCache.clear();
}
