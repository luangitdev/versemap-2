/**
 * Spotify Web API client for VerseMap2.
 *
 * Provides:
 *   - Client Credentials auth (auto-renew)
 *   - Track search by title + artist
 *   - Audio Features  → { bpm, key, mode, time_signature }
 *   - Audio Analysis  → { sections[] with start/duration/loudness/tempo }
 *
 * Required env vars:
 *   SPOTIFY_CLIENT_ID
 *   SPOTIFY_CLIENT_SECRET
 *
 * Optional:
 *   SPOTIFY_ENABLED=false  → disables the client entirely (default: true when credentials present)
 */

const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token';
const SPOTIFY_API_BASE  = 'https://api.spotify.com/v1';

// In-memory token cache
let _tokenCache = null; // { accessToken, expiresAt }

function isEnabled() {
  const clientId     = process.env.SPOTIFY_CLIENT_ID     || '';
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET || '';
  const explicitFlag = process.env.SPOTIFY_ENABLED;
  if (explicitFlag === 'false') return false;
  return Boolean(clientId && clientSecret);
}

async function getAccessToken() {
  const clientId     = process.env.SPOTIFY_CLIENT_ID     || '';
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET || '';

  if (!clientId || !clientSecret) {
    throw new Error('SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET must be set.');
  }

  // Return cached token if still valid (with 60s buffer)
  if (_tokenCache && Date.now() < _tokenCache.expiresAt - 60_000) {
    return _tokenCache.accessToken;
  }

  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const res = await fetch(SPOTIFY_TOKEN_URL, {
    method : 'POST',
    headers: {
      Authorization  : `Basic ${credentials}`,
      'Content-Type' : 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(`Spotify auth failed: ${data?.error_description || data?.error || `HTTP ${res.status}`}`);
  }

  _tokenCache = {
    accessToken: data.access_token,
    expiresAt  : Date.now() + (data.expires_in ?? 3600) * 1000,
  };
  return _tokenCache.accessToken;
}

async function spotifyGet(path, _attempt = 0) {
  const token = await getAccessToken();
  const res   = await fetch(`${SPOTIFY_API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (res.status === 429) {
    if (_attempt >= 4) throw new Error(`Spotify rate-limited after ${_attempt + 1} attempts: ${path}`);
    // Respect Retry-After header; add exponential backoff on top
    const retryAfter = parseInt(res.headers.get('Retry-After') || '1', 10);
    const backoff    = retryAfter * 1000 + Math.pow(2, _attempt) * 500;
    await new Promise(r => setTimeout(r, backoff));
    return spotifyGet(path, _attempt + 1);
  }

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(`Spotify API error ${res.status}: ${body?.error?.message || path}`);
  }

  return res.json();
}

// Palavras que indicam versão ao vivo / acústica / alternativa sem audio-features confiável
const LIVE_KEYWORDS = /\b(ao vivo|live|acustico|acústico|unplugged|playback|instrumental|remix|cover)\b/i;

/**
 * Returns true if the track name/album looks like a live/acoustic version.
 */
function isLikelyLive(track) {
  const name  = String(track?.name  || '');
  const album = String(track?.album?.name || '');
  return LIVE_KEYWORDS.test(name) || LIVE_KEYWORDS.test(album);
}

/**
 * Search for a track on Spotify using progressive fallback strategies.
 *
 * Strategy order:
 *   1. Structured: track:{title} artist:{artist}   (most precise)
 *   2. Free-text:  {title} {artist}                (tolerates label/channel names)
 *   3. Title-only: track:{title}                   (last resort)
 *
 * Within each strategy, studio versions are preferred over live/acoustic.
 * Returns the best-matching track object or null.
 */
async function searchTrack(title, artist) {
  // Strip live/acoustic decorations from the title before querying —
  // helps when the YouTube title is e.g. "Há um Lugar (Ao Vivo)" but we
  // want the studio track on Spotify.
  const cleanTitle = title.replace(LIVE_KEYWORDS, '').replace(/\s*[-–()\[\]]+\s*$/, '').trim() || title;

  const strategies = [
    // 1. Structured with clean title
    `/search?q=${encodeURIComponent(`track:${cleanTitle} artist:${artist}`)}&type=track&limit=8&market=BR`,
    // 2. Free-text (tolerates artist being a label/channel name)
    `/search?q=${encodeURIComponent(`${cleanTitle} ${artist}`)}&type=track&limit=8&market=BR`,
    // 3. Title-only clean (last resort)
    `/search?q=${encodeURIComponent(`track:${cleanTitle}`)}&type=track&limit=8&market=BR`,
  ];

  const artistNorm = String(artist || '').toLowerCase().trim();

  for (const path of strategies) {
    let data;
    try {
      data = await spotifyGet(path);
    } catch {
      continue;
    }

    const items = data?.tracks?.items ?? [];
    if (!items.length) continue;

    // Score each result: prefer artist match + prefer studio over live
    const scored = items.map(item => {
      const artistMatch = Array.isArray(item.artists) &&
        item.artists.some(a => String(a.name || '').toLowerCase().trim() === artistNorm);
      const liveFlag = isLikelyLive(item);
      return { item, score: (artistMatch ? 2 : 0) + (liveFlag ? 0 : 1) };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored[0].item;
  }

  return null;
}

/**
 * Main entry point.
 *
 * Given one or more title+artist pairs (extracted from YouTube oEmbed),
 * tries each pair in order until a Spotify track is found.
 *
 * `candidates` is an array of { title, artist } objects (at least one required).
 *
 * NOTE: /audio-features and /audio-analysis are officially deprecated in the Spotify
 * OpenAPI spec and have been removed. This function returns only track metadata.
 * BPM and key must be obtained via a separate source (e.g. librosa audio analysis).
 *
 * Returns { trackId, spotifyTrack } or null if disabled / not found.
 */
async function getTrackInfo(candidates) {
  if (!isEnabled()) return null;

  // Accept legacy (title, artist) signature for backwards compatibility
  if (typeof candidates === 'string') {
    const artist = arguments[1] || '';
    candidates = [{ title: candidates, artist }];
  }

  if (!Array.isArray(candidates) || !candidates.length) return null;

  let track = null;
  for (const { title, artist } of candidates) {
    if (!title) continue;
    try {
      track = await searchTrack(title, artist || '');
    } catch (err) {
      console.warn('[spotify] search failed for', title, '/', artist, ':', err.message);
    }
    if (track) break;
  }

  if (!track?.id) return null;

  // Note: /audio-features and /audio-analysis are deprecated per the Spotify OpenAPI spec.
  // We only use the non-deprecated /search result here.
  // BPM and key must be obtained via another source (e.g. librosa).
  return {
    trackId: track.id,
    spotifyTrack: {
      id          : track.id,
      name        : track.name,
      artists     : (track.artists ?? []).map(a => a.name),
      album       : track.album?.name ?? '',
      duration_ms : track.duration_ms ?? 0,
      isrc        : track.external_ids?.isrc ?? null,
      external_url: track.external_urls?.spotify ?? '',
    },
  };
}

export { isEnabled, getTrackInfo, searchTrack };
