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

// Pitch class → note name mapping (Spotify returns 0–11, -1 = no key detected)
const PITCH_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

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

async function spotifyGet(path) {
  const token = await getAccessToken();
  const res   = await fetch(`${SPOTIFY_API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (res.status === 429) {
    const retryAfter = parseInt(res.headers.get('Retry-After') || '2', 10);
    await new Promise(r => setTimeout(r, retryAfter * 1000));
    return spotifyGet(path);
  }

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(`Spotify API error ${res.status}: ${body?.error?.message || path}`);
  }

  return res.json();
}

/**
 * Search for a track on Spotify using progressive fallback strategies.
 *
 * Strategy order:
 *   1. Structured: track:{title} artist:{artist}          (most precise)
 *   2. Free-text:  {title} {artist}                       (looser, handles label names)
 *   3. Title-only: track:{title}                          (last resort)
 *
 * Returns the best-matching track object or null.
 */
async function searchTrack(title, artist) {
  const strategies = [
    // 1. Structured query
    `/search?q=${encodeURIComponent(`track:${title} artist:${artist}`)}&type=track&limit=5&market=BR`,
    // 2. Free-text query (tolerates artist being a label/channel name)
    `/search?q=${encodeURIComponent(`${title} ${artist}`)}&type=track&limit=5&market=BR`,
    // 3. Title-only (last resort)
    `/search?q=${encodeURIComponent(`track:${title}`)}&type=track&limit=5&market=BR`,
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

    // Prefer exact artist name match; otherwise take first result
    const exact = items.find(item =>
      Array.isArray(item.artists) &&
      item.artists.some(a => String(a.name || '').toLowerCase().trim() === artistNorm)
    );
    return exact || items[0];
  }

  return null;
}

/**
 * Converts Spotify pitch class + mode into a key string like "G", "Am", "F#m".
 */
function decodeSpotifyKey(pitchClass, mode) {
  if (pitchClass === -1 || pitchClass == null) return '';
  const root = PITCH_NAMES[pitchClass] ?? '';
  // mode: 1 = major, 0 = minor
  return mode === 0 ? `${root}m` : root;
}

/**
 * Converts Spotify audio-analysis sections into the same shape as
 * inferSectionsFromTranscriptEntries() output used elsewhere in the project.
 *
 * Spotify sections have: { start (s), duration (s), loudness, tempo, key, mode }
 * We return:             { section, start_time, end_time, lyrics, notes }
 */
function convertSpotifySection(spotifySection, index, total) {
  const startMs = Math.round((spotifySection.start ?? 0) * 1000);
  const endMs   = Math.round(((spotifySection.start ?? 0) + (spotifySection.duration ?? 0)) * 1000);

  const formatTime = (ms) => {
    const s    = Math.round(ms / 1000);
    const mins = Math.floor(s / 60);
    const secs = s % 60;
    return `${mins}:${String(secs).padStart(2, '0')}`;
  };

  // Heuristic section naming based on position + loudness
  let sectionName;
  if (index === 0) {
    sectionName = 'Introdução';
  } else if (index === total - 1) {
    sectionName = 'Encerramento';
  } else {
    // Spotify sections don't have lyrical labels; use generic "Parte N"
    // The LLM will rename them based on transcript + lyrics later.
    sectionName = `Parte ${index + 1}`;
  }

  const sectionKey  = decodeSpotifyKey(spotifySection.key, spotifySection.mode);
  const sectionTempo = Math.round(spotifySection.tempo ?? 0);
  const notesParts  = [];
  if (sectionKey)   notesParts.push(`Tom: ${sectionKey}`);
  if (sectionTempo) notesParts.push(`Tempo: ${sectionTempo} BPM`);
  notesParts.push('Seção derivada da análise Spotify.');

  return {
    section   : sectionName,
    start_time: formatTime(startMs),
    end_time  : formatTime(endMs),
    lyrics    : '',
    notes     : notesParts.join(' | '),
  };
}

/**
 * Main entry point.
 *
 * Given one or more title+artist pairs (extracted from YouTube oEmbed),
 * tries each pair in order until a Spotify track is found.
 *
 * `candidates` is an array of { title, artist } objects (at least one required).
 *
 * Returns { trackId, bpm, key, key_confidence, bpm_confidence, sections, spotifyTrack }
 * or null if Spotify is disabled or no track is found for any candidate.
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

  const trackId = track.id;

  // Fetch audio-features and audio-analysis in parallel
  let features = null;
  let analysis = null;
  try {
    [features, analysis] = await Promise.all([
      spotifyGet(`/audio-features/${trackId}`).catch(() => null),
      spotifyGet(`/audio-analysis/${trackId}`).catch(() => null),
    ]);
  } catch (err) {
    console.warn('[spotify] audio data fetch failed:', err.message);
  }

  if (!features || features.tempo == null) {
    console.warn(`[spotify] audio-features unavailable for trackId=${trackId} ("${track.name}" by ${(track.artists||[]).map(a=>a.name).join(', ')}) — common for live/indie tracks`);
  }

  const bpm             = features?.tempo ? Math.round(features.tempo * 100) / 100 : 0;
  const key             = decodeSpotifyKey(features?.key ?? -1, features?.mode ?? 1);
  // Spotify doesn't expose key/bpm confidence directly; use danceability + valence as proxy
  const bpm_confidence  = features ? 0.85 : 0;
  const key_confidence  = (features?.key != null && features.key !== -1) ? 0.80 : 0;

  const rawSections = Array.isArray(analysis?.sections) ? analysis.sections : [];
  const sections = rawSections.map((s, i) => convertSpotifySection(s, i, rawSections.length));

  return {
    trackId,
    bpm,
    key,
    key_confidence,
    bpm_confidence,
    time_signature: features?.time_signature ?? 4,
    sections,
    spotifyTrack: {
      id      : track.id,
      name    : track.name,
      artists : (track.artists ?? []).map(a => a.name),
      album   : track.album?.name ?? '',
      duration_ms: track.duration_ms ?? 0,
      external_url: track.external_urls?.spotify ?? '',
    },
  };
}

export { isEnabled, getTrackInfo, searchTrack };
