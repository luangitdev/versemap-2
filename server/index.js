import express from 'express';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import cors from 'cors';
import { randomUUID } from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { YoutubeTranscript } from 'youtube-transcript';
import { getTrackInfo as spotifyGetTrackInfo, isEnabled as spotifyIsEnabled } from './spotifyClient.js';

const DATA_FILE = path.resolve('./server/data.json');
const PORT = process.env.SERVER_PORT || 3000;
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const execFileAsync = promisify(execFile);

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function toSlug(value) {
  return normalizeText(value).replace(/\s+/g, '-');
}

function tokenSimilarity(a, b) {
  const aTokens = new Set(normalizeText(a).split(' ').filter(t => t.length >= 2));
  const bTokens = new Set(normalizeText(b).split(' ').filter(t => t.length >= 2));
  if (!aTokens.size || !bTokens.size) return 0;
  let overlap = 0;
  for (const token of aTokens) {
    if (bTokens.has(token)) overlap += 1;
  }
  return overlap / Math.max(aTokens.size, bTokens.size);
}

function clampScore(value) {
  return Math.max(0, Math.min(1, Number(value) || 0));
}

function parseLyricsPageTitle(pageTitle) {
  const cleaned = String(pageTitle || '')
    .replace(/\s*\|\s*letras\.mus\.br.*$/i, '')
    .replace(/\s*-\s*letras\.mus\.br.*$/i, '')
    .trim();
  const parts = cleaned.split(/\s+-\s+/).map(part => part.trim()).filter(Boolean);
  return {
    matchedTitle: parts[0] || cleaned,
    matchedArtist: parts[1] || '',
  };
}

function buildLyricsResult({
  lyrics,
  source,
  sourceUrl,
  requestedArtist,
  requestedTitle,
  matchedArtist,
  matchedTitle,
  providerMatchType = 'unknown',
  titleScore = 0,
  artistScore = 0,
}) {
  return {
    lyrics,
    source,
    source_url: sourceUrl,
    requested_artist: requestedArtist,
    requested_title: requestedTitle,
    matched_artist: matchedArtist || '',
    matched_title: matchedTitle || '',
    provider_match_type: providerMatchType,
    title_score: Number(clampScore(titleScore).toFixed(2)),
    artist_score: Number(clampScore(artistScore).toFixed(2)),
    score: Number(clampScore(titleScore * 0.7 + artistScore * 0.3).toFixed(2)),
  };
}

function toFiniteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function inferTimeUnit(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return 'ms';
  const offsets = entries.map(e => toFiniteNumber(e?.offset));
  const durations = entries.map(e => toFiniteNumber(e?.duration));
  const maxOffset = Math.max(...offsets, 0);
  const maxDuration = Math.max(...durations, 0);

  // Heurística: transcrições de músicas tipicamente ficam abaixo de 15 minutos.
  // Se o maior offset vier na casa de centenas, é quase sempre segundos.
  if (maxOffset > 0 && maxOffset <= 2000 && maxDuration <= 120) return 's';
  return 'ms';
}

function normalizeTranscript(entries, source, extraMeta = {}) {
  const safeEntries = Array.isArray(entries) ? entries : [];
  const detectedUnit = inferTimeUnit(safeEntries);
  const multiplier = detectedUnit === 's' ? 1000 : 1;
  const normalized = safeEntries.map(e => {
    const text = String(e?.text || '').trim();
    const offsetMs = Math.max(0, Math.round(toFiniteNumber(e?.offset) * multiplier));
    const durationMs = Math.max(0, Math.round(toFiniteNumber(e?.duration) * multiplier));
    return {
      text,
      offset: offsetMs,
      duration: durationMs,
      offset_ms: offsetMs,
      duration_ms: durationMs,
      lang: e?.lang || 'pt',
    };
  });

  const nonEmpty = normalized.filter(e => e.text.length > 0).length;
  const avgChars = nonEmpty ? normalized.reduce((acc, e) => acc + e.text.length, 0) / nonEmpty : 0;
  const confidence = Math.max(0, Math.min(1, (
    (nonEmpty / Math.max(normalized.length, 1)) * 0.6 +
    Math.min(avgChars / 35, 1) * 0.4
  )));

  return {
    entries: normalized,
    meta: {
      source,
      time_unit_detected: detectedUnit,
      confidence: Number(confidence.toFixed(2)),
      total_entries: normalized.length,
      ...extraMeta,
    },
  };
}

async function loadData() {
  try {
    const txt = await fs.readFile(DATA_FILE, 'utf8');
    return JSON.parse(txt);
  } catch (e) {
    return { songs: [], setlists: [] };
  }
}

async function saveData(data) {
  await fs.mkdir(path.dirname(DATA_FILE), { recursive: true });
  await fs.writeFile(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function getAudioTranscriptionConfig() {
  const apiKey = process.env.TRANSCRIPTION_API_KEY || process.env.GEMINI_API_KEY || '';
  const apiUrl = process.env.TRANSCRIPTION_API_URL || 'https://api.openai.com/v1/audio/transcriptions';
  const model = process.env.TRANSCRIPTION_MODEL || 'whisper-1';
  const language = process.env.TRANSCRIPTION_LANGUAGE || 'pt';
  const provider = process.env.TRANSCRIPTION_PROVIDER || 'whisper_compatible_api';
  const enabled = process.env.AUDIO_TRANSCRIPTION_ENABLED !== 'false' && Boolean(apiKey);

  return {
    apiKey,
    apiUrl,
    model,
    language,
    provider,
    enabled,
  };
}

function redactUrlForLogs(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return raw;
  }
}

function summarizeAudioTranscriptionConfig() {
  const config = getAudioTranscriptionConfig();
  return {
    enabled: config.enabled,
    provider: config.provider,
    apiUrl: redactUrlForLogs(config.apiUrl),
    model: config.model,
    language: config.language,
    hasApiKey: Boolean(config.apiKey),
  };
}

async function runCommand(command, args) {
  const { stdout, stderr } = await execFileAsync(command, args, { maxBuffer: 1024 * 1024 * 32 });
  return { stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() };
}

async function downloadYoutubeAudio(videoId, workDir) {
  const template = path.join(workDir, `${videoId}.%(ext)s`);
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const { stdout } = await runCommand('yt-dlp', [
    '-f', 'ba/b',
    '-x',
    '--audio-format', 'mp3',
    '--audio-quality', '0',
    '--no-playlist',
    '--print', 'after_move:filepath',
    '-o', template,
    url,
  ]);

  const outputPath = stdout.split('\n').map(line => line.trim()).filter(Boolean).at(-1);
  if (!outputPath) {
    throw new Error('yt-dlp did not return an audio filepath.');
  }
  return outputPath;
}

async function normalizeAudioForTranscription(inputPath, outputPath) {
  await runCommand('ffmpeg', [
    '-y',
    '-i', inputPath,
    '-ar', '16000',
    '-ac', '1',
    '-vn',
    outputPath,
  ]);
  return outputPath;
}

function buildSegmentsFromTranscriptionPayload(payload) {
  const segments = Array.isArray(payload?.segments) ? payload.segments : [];
  if (segments.length > 0) {
    return segments.map(segment => ({
      text: String(segment?.text || '').trim(),
      offset: Math.max(0, toFiniteNumber(segment?.start)),
      duration: Math.max(0, toFiniteNumber(segment?.end) - toFiniteNumber(segment?.start)),
      lang: payload?.language || 'pt',
    })).filter(segment => segment.text.length > 0);
  }

  const fullText = String(payload?.text || '').trim();
  if (!fullText) return [];
  return [{
    text: fullText,
    offset: 0,
    duration: 0,
    lang: payload?.language || 'pt',
  }];
}

async function transcribeAudioFile(audioPath) {
  const config = getAudioTranscriptionConfig();
  if (!config.enabled) {
    throw new Error('Audio transcription provider is not configured.');
  }
  if (!config.apiUrl) {
    throw new Error('TRANSCRIPTION_API_URL is not configured.');
  }
  if (!config.apiKey) {
    throw new Error('TRANSCRIPTION_API_KEY is not configured.');
  }

  const audioBuffer = await fs.readFile(audioPath);
  const form = new FormData();
  form.append('model', config.model);
  form.append('response_format', 'verbose_json');
  form.append('language', config.language);
  form.append('timestamp_granularities[]', 'segment');
  form.append('file', new Blob([audioBuffer], { type: 'audio/wav' }), path.basename(audioPath));

  let response;
  try {
    response = await fetch(config.apiUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        Accept: 'application/json',
      },
      body: form,
    });
  } catch (err) {
    const socketCode = err?.cause?.code || '';
    if (socketCode === 'UND_ERR_SOCKET') {
      throw new Error(`Audio transcription request failed before response. Check TRANSCRIPTION_API_URL/auth/provider compatibility. Root cause: ${err.cause?.message || 'socket closed'}`);
    }
    throw err;
  }
  const data = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(data?.error?.message || data?.message || `HTTP ${response.status}`);
  }

  const entries = buildSegmentsFromTranscriptionPayload(data);
  if (!entries.length) {
    throw new Error('Audio transcription returned no segments.');
  }

  return normalizeTranscript(entries, 'audio-transcription', {
    provider: config.provider,
    transcription_model: config.model,
    language_requested: config.language,
  });
}

async function analyzeAudioForKeyBpm(audioPath) {
  const url = process.env.AUDIO_ANALYZER_URL || 'http://127.0.0.1:5001/analyze';
  const enabled = process.env.AUDIO_ANALYSIS_ENABLED !== 'false';
  if (!enabled) return null;
  try {
    // Try uploading the local file when available (more reliable),
    // otherwise fall back to sending the path as JSON.
    let res;
    try {
      const buffer = await fs.readFile(audioPath);
      const form = new FormData();
      form.append('file', new Blob([buffer]), path.basename(audioPath));
      res = await fetch(url, { method: 'POST', body: form });
    } catch (uploadErr) {
      // File not accessible or upload failed — try JSON path fallback.
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: audioPath }),
      });
    }

    if (!res || !res.ok) return null;
    const data = await res.json().catch(() => null);
    return data;
  } catch (err) {
    return null;
  }
}

async function fetchAndAnalyzeVideo(videoId) {
  const enabled = process.env.AUDIO_ANALYSIS_ENABLED !== 'false';
  if (!enabled) return null;
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), `versemap-analyze-${videoId}-`));
  try {
    const downloadedAudioPath = await downloadYoutubeAudio(videoId, workDir);
    const normalizedAudioPath = path.join(workDir, `${videoId}.wav`);
    await normalizeAudioForTranscription(downloadedAudioPath, normalizedAudioPath);
    const analysis = await analyzeAudioForKeyBpm(normalizedAudioPath).catch(() => null);
    // Also attempt to transcribe and infer sections from audio to improve structure
    let inferred = null;
    try {
      const normalized = await transcribeAudioFile(normalizedAudioPath).catch(() => null);
      if (normalized && Array.isArray(normalized.entries)) {
        const sections = inferSectionsFromTranscriptEntries(normalized.entries);
        inferred = { sections, transcript_meta: normalized.meta };
      }
    } catch (e) {}
    return { analysis, inferred };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

function msToTime(ms) {
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${m}:${String(sec).padStart(2, '0')}`;
}

function normalizeTextForCompare(t) {
  return String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

async function getVideoDurationSeconds(videoId) {
  try {
    const { stdout } = await runCommand('yt-dlp', [
      '--no-warnings',
      '--print', 'duration',
      '-f', 'ba/b',
      '--no-playlist',
      `https://www.youtube.com/watch?v=${videoId}`,
    ]);
    const dur = parseFloat(stdout.trim());
    return Number.isFinite(dur) && dur > 0 ? dur : 0;
  } catch {
    return 0;
  }
}

function inferSectionsFromTranscriptEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const sorted = entries.slice().sort((a, b) => a.offset - b.offset);

  // Group entries into phrase clusters using adaptive gap threshold
  const groups = [];
  let current = { start: sorted[0].offset, end: sorted[0].offset + sorted[0].duration, texts: [sorted[0].text] };
  for (let i = 1; i < sorted.length; i++) {
    const e = sorted[i];
    const gap = e.offset - (current.end || 0);
    // Adaptive gap: shorter gap within singing, longer for instrumental breaks
    const threshold = current.texts.length > 0 && current.texts.join('').length > 40 ? 6000 : 10000;
    if (gap > threshold) {
      groups.push(current);
      current = { start: e.offset, end: e.offset + e.duration, texts: [e.text] };
    } else {
      current.texts.push(e.text);
      current.end = Math.max(current.end, e.offset + e.duration);
    }
  }
  groups.push(current);

  // Compute normalized signatures and repetition counts
  const lyricsList = groups.map(g => g.texts.join('\n'));
  const normList = lyricsList.map(normalizeTextForCompare);
  const counts = {};
  for (const n of normList) counts[n] = (counts[n] || 0) + 1;

  // Identify likely chorus by recurrence and position (not just first repeat)
  let chorusNorm = '';
  let bestChorusScore = 0;
  const total = groups.length;
  normList.forEach((norm, idx) => {
    if (!norm || norm.length < 12) return;
    const count = counts[norm] || 1;
    const text = lyricsList[idx] || '';
    const lineCount = text.split('\n').filter(l => l.trim().length > 0).length;
    // Chorus typically: repeated, medium length, appears before last section
    const positionBonus = idx < total * 0.8 ? 1.0 : 0.7;
    const lengthFactor = lineCount >= 2 && lineCount <= 8 ? 1.2 : 0.9;
    const score = count * positionBonus * lengthFactor;
    if (score > bestChorusScore) {
      bestChorusScore = score;
      chorusNorm = norm;
    }
  });

  // Identify likely pre-chorus (appears before chorus, shorter, repeated)
  let preChorusNorm = '';
  let bestPreScore = 0;
  normList.forEach((norm, idx) => {
    if (!norm || norm === chorusNorm || norm.length < 8) return;
    const count = counts[norm] || 1;
    const text = lyricsList[idx] || '';
    const lineCount = text.split('\n').filter(l => l.trim().length > 0).length;
    // Check if next distinct group is chorus
    let nextIsChorus = false;
    for (let j = idx + 1; j < Math.min(total, idx + 3); j++) {
      if (normList[j] === chorusNorm) { nextIsChorus = true; break; }
      if (normList[j] !== norm) break;
    }
    if (!nextIsChorus && count < 2) return;
    const score = count * (nextIsChorus ? 2.0 : 0.5) * (lineCount <= 4 ? 1.3 : 0.9);
    if (score > bestPreScore) {
      bestPreScore = score;
      preChorusNorm = norm;
    }
  });

  // Identify likely bridge (appears late, unique or low repetition, longer)
  let bridgeNorm = '';
  let bestBridgeScore = 0;
  normList.forEach((norm, idx) => {
    if (!norm || norm === chorusNorm || norm === preChorusNorm || norm.length < 12) return;
    const count = counts[norm] || 1;
    if (count > 2) return; // bridge usually unique or appears twice max
    const text = lyricsList[idx] || '';
    const lineCount = text.split('\n').filter(l => l.trim().length > 0).length;
    const lateBonus = idx >= total * 0.55 ? 1.4 : 0.6;
    const score = lateBonus * lineCount;
    if (score > bestBridgeScore) {
      bestBridgeScore = score;
      bridgeNorm = norm;
    }
  });

  // Map groups to section names with stable verse numbering
  let verseCounter = 0;
  const seenVerseNorms = new Map();

  return groups.map((g, idx) => {
    const text = g.texts.join('\n').trim();
    const norm = normalizeTextForCompare(text);
    const lineCount = text.split('\n').filter(l => l.trim().length > 0).length;

    // Instrumental detection (very short or no text)
    if (!text || text.length < 15 || lineCount === 0) {
      let name = 'Interlúdio';
      if (idx === 0) name = 'Introdução';
      else if (idx === total - 1) name = 'Encerramento';
      return {
        section: name,
        start_time: msToTime(g.start),
        end_time: msToTime(g.end),
        lyrics: '',
        notes: 'Seção instrumental inferida do áudio',
      };
    }

    if (norm === chorusNorm) {
      return {
        section: 'Refrão',
        start_time: msToTime(g.start),
        end_time: msToTime(g.end),
        lyrics: text,
        notes: '',
      };
    }

    if (norm === preChorusNorm) {
      return {
        section: 'Pré-Refrão',
        start_time: msToTime(g.start),
        end_time: msToTime(g.end),
        lyrics: text,
        notes: '',
      };
    }

    if (norm === bridgeNorm) {
      return {
        section: 'Ponte',
        start_time: msToTime(g.start),
        end_time: msToTime(g.end),
        lyrics: text,
        notes: '',
      };
    }

    // Spoken ministry detection (declarative, exhortative, non-metric)
    const isSpokenLike = (
      text.length > 80 &&
      lineCount <= 3 &&
      !/[\u00C0-\u00FFa-zA-Z]+\s+[\u00C0-\u00FFa-zA-Z]+\s+[\u00C0-\u00FFa-zA-Z]+\s+[\u00C0-\u00FFa-zA-Z]+\s+[\u00C0-\u00FFa-zA-Z]+/.test(text)
    );
    if (isSpokenLike && idx > 0) {
      return {
        section: 'Ministração falada',
        start_time: msToTime(g.start),
        end_time: msToTime(g.end),
        lyrics: text,
        notes: '',
      };
    }

    // Stable verse numbering
    if (!seenVerseNorms.has(norm)) {
      verseCounter += 1;
      seenVerseNorms.set(norm, verseCounter);
    }
    return {
      section: `Verso ${seenVerseNorms.get(norm)}`,
      start_time: msToTime(g.start),
      end_time: msToTime(g.end),
      lyrics: text,
      notes: '',
    };
  });
}

async function fetchTranscriptFromAudio(videoId) {
  const config = getAudioTranscriptionConfig();
  if (!config.enabled) {
    throw new Error('Audio transcription fallback is disabled or missing API key.');
  }

  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), `versemap-${videoId}-`));
  try {
    const downloadedAudioPath = await downloadYoutubeAudio(videoId, workDir);
    const normalizedAudioPath = path.join(workDir, `${videoId}.wav`);
    await normalizeAudioForTranscription(downloadedAudioPath, normalizedAudioPath);
      const normalized = await transcribeAudioFile(normalizedAudioPath);
      const analysis = await analyzeAudioForKeyBpm(normalizedAudioPath).catch(() => null);
      const meta = {
        ...normalized.meta,
        downloaded_audio: true,
        fallback_strategy: 'youtube_audio_stt',
      };
      if (analysis && (analysis.key || analysis.bpm)) {
        meta.audio_analysis = analysis;
      }
      // infer sections from the audio-derived transcript entries
      try {
        const inferredSections = inferSectionsFromTranscriptEntries(normalized.entries || []);
        if (inferredSections && inferredSections.length) {
          meta.inferred_structure = inferredSections;
          meta.inferred_structure_source = 'audio';
        }
      } catch (e) {}
      return {
        entries: normalized.entries,
        meta,
      };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function fetchLyricsLetras(artist, title) {
  const artistSlug = toSlug(artist);
  const titleSlug = toSlug(title);
  const url = `https://www.letras.mus.br/${artistSlug}/${titleSlug}/`;
  const res = await fetch(url, { headers: { 'User-Agent': BROWSER_UA } });
  if (!res.ok) return null;
  const html = await res.text();
  const finalPath = new URL(res.url).pathname.toLowerCase();
  if (!finalPath.startsWith(`/${artistSlug}/`) || !finalPath.includes(`/${titleSlug}`)) return null;

  const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
  const pageTitle = titleMatch?.[1] || '';
  const parsedTitle = parseLyricsPageTitle(pageTitle);
  const matchedTitle = parsedTitle.matchedTitle;
  const matchedArtist = parsedTitle.matchedArtist || artist;
  const titleScore = tokenSimilarity(matchedTitle, title);
  const artistScore = tokenSimilarity(matchedArtist, artist);
  if (titleScore < 0.75 || artistScore < 0.6) return null;

  const lyricContainerMatch =
    html.match(/<div[^>]*class="[^"]*lyric-original[^"]*"[^>]*>([\s\S]*?)<\/div>/i) ||
    html.match(/<div[^>]*class="[^"]*lyric-body[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
  if (!lyricContainerMatch) return null;

  const matches = [...lyricContainerMatch[1].matchAll(/<p[^>]*>(.*?)<\/p>/gs)];
  const paragraphs = matches
    .map(m => m[1].replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').trim())
    .filter(p => p.length > 20);
  if (!paragraphs.length) return null;
  return buildLyricsResult({
    lyrics: paragraphs.join('\n\n'),
    source: 'letras',
    sourceUrl: res.url,
    requestedArtist: artist,
    requestedTitle: title,
    matchedArtist,
    matchedTitle,
    providerMatchType: 'exact_path',
    titleScore,
    artistScore,
  });
}

async function fetchLyricsVagalume(artist, title) {
  const url = `https://api.vagalume.com.br/search.php?art=${encodeURIComponent(artist)}&mus=${encodeURIComponent(title)}&apikey=guest`;
  const res = await fetch(url);
  if (!res.ok) return null;
  const data = await res.json();
  if (data.type !== 'exact' && data.type !== 'aprox') return null;

  const songs = Array.isArray(data.mus) ? data.mus : [];
  if (!songs.length) return null;

  let best = null;
  for (const song of songs) {
    const lyricText = String(song?.text || '').trim();
    if (lyricText.length < 40) continue;

    const candidateTitle = song?.name || song?.title || '';
    const candidateArtist = song?.art?.name || data?.art?.name || artist;
    const titleScore = tokenSimilarity(candidateTitle || title, title);
    const artistScore = tokenSimilarity(candidateArtist || artist, artist);
    const score = titleScore * 0.6 + artistScore * 0.4;

    if (!best || score > best.score) {
      best = {
        score,
        lyricText,
        candidateTitle,
        candidateArtist,
        titleScore,
        artistScore,
      };
    }
  }

  const minTitleScore = data.type === 'exact' ? 0.7 : 0.82;
  const minArtistScore = data.type === 'exact' ? 0.55 : 0.65;
  const minScore = data.type === 'exact' ? 0.62 : 0.78;
  if (!best || best.score < minScore || best.titleScore < minTitleScore || best.artistScore < minArtistScore) return null;
  return buildLyricsResult({
    lyrics: best.lyricText,
    source: 'vagalume',
    sourceUrl: url,
    requestedArtist: artist,
    requestedTitle: title,
    matchedArtist: best.candidateArtist,
    matchedTitle: best.candidateTitle,
    providerMatchType: data.type,
    titleScore: best.titleScore,
    artistScore: best.artistScore,
  });
}

function classifyTranscriptError(err) {
  const message = String(err?.message || err || '').trim();
  const normalized = normalizeText(message);

  if (
    normalized.includes('subtitles are disabled') ||
    normalized.includes('no transcripts are available') ||
    normalized.includes('transcript is disabled') ||
    normalized.includes('could not retrieve a transcript') ||
    normalized.includes('video unavailable') ||
    normalized.includes('not available')
  ) {
    return { httpStatus: 404, reason: 'TRANSCRIPT_UNAVAILABLE', message };
  }

  if (normalized.includes('language')) {
    return { httpStatus: 422, reason: 'TRANSCRIPT_LANGUAGE_UNAVAILABLE', message };
  }

  return { httpStatus: 424, reason: 'TRANSCRIPT_PROVIDER_FAILED', message };
}

const app = express();
app.use(cors());
app.use(express.json());

app.get('/api/apps/public/prod/public-settings/by-id/:appId', async (req, res) => {
  res.json({ id: req.params.appId, name: 'Local Demo App', public: true });
});

app.get('/api/apps/:appId/entities/User/me', (req, res) => {
  res.json({ id: 'local-user', name: 'Local User', roles: ['admin'] });
});

app.get('/api/apps/:appId/entities/Song', async (req, res) => {
  const data = await loadData();
  res.json(data.songs);
});

app.post('/api/apps/:appId/entities/Song', async (req, res) => {
  const data = await loadData();
  const song = { id: randomUUID(), ...req.body };
  data.songs.unshift(song);
  await saveData(data);
  res.json(song);
});

app.put('/api/apps/:appId/entities/Song/:id', async (req, res) => {
  const data = await loadData();
  const idx = data.songs.findIndex(s => s.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'not found' });
  data.songs[idx] = { ...data.songs[idx], ...req.body };
  await saveData(data);
  res.json(data.songs[idx]);
});

app.delete('/api/apps/:appId/entities/Song/:id', async (req, res) => {
  const data = await loadData();
  data.songs = data.songs.filter(s => s.id !== req.params.id);
  await saveData(data);
  res.json({ ok: true });
});

app.get('/api/apps/:appId/entities/Setlist', async (req, res) => {
  const data = await loadData();
  res.json(data.setlists);
});

app.post('/api/apps/:appId/entities/Setlist', async (req, res) => {
  const data = await loadData();
  const item = { id: randomUUID(), ...req.body };
  data.setlists.unshift(item);
  await saveData(data);
  res.json(item);
});

app.put('/api/apps/:appId/entities/Setlist/:id', async (req, res) => {
  const data = await loadData();
  const idx = data.setlists.findIndex(s => s.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'not found' });
  data.setlists[idx] = { ...data.setlists[idx], ...req.body };
  await saveData(data);
  res.json(data.setlists[idx]);
});

app.delete('/api/apps/:appId/entities/Setlist/:id', async (req, res) => {
  const data = await loadData();
  data.setlists = data.setlists.filter(s => s.id !== req.params.id);
  await saveData(data);
  res.json({ ok: true });
});

// Lyrics endpoint (letras.mus.br → vagalume fallback)
app.get('/api/lyrics', async (req, res) => {
  const { artist, title } = req.query;
  if (!artist || !title) return res.status(400).json({ error: 'artist and title required' });
  try {
    const lyricsLetras = await fetchLyricsLetras(artist, title);
    if (lyricsLetras) return res.json(lyricsLetras);
    const lyricsVagalume = await fetchLyricsVagalume(artist, title);
    if (lyricsVagalume) return res.json(lyricsVagalume);
    return res.status(404).json({
      error: 'lyrics not found',
      requested_artist: artist,
      requested_title: title,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Transcript endpoint
app.get('/api/transcript/:videoId', async (req, res) => {
  const { videoId } = req.params;
  const supadataKey = process.env.SUPADATA_API_KEY;
  const transcriptErrors = [];

  // Start audio-based analysis in background (non-blocking) to avoid delaying transcript fetch.
  let audioPromise = null;
  try {
    audioPromise = fetchAndAnalyzeVideo(videoId).catch((err) => {
      console.error('[transcript] fetchAndAnalyzeVideo failed:', err?.message || err);
      return null;
    });
  } catch (e) {
    console.error('[transcript] starting audio analysis failed:', e?.message || e);
  }
  let videoDurationSec = 0;

  // Try to get real video duration for better structure timing estimation
  try {
    videoDurationSec = await getVideoDurationSeconds(videoId);
  } catch {
    videoDurationSec = 0;
  }

  if (supadataKey) {
    try {
      const supaRes = await fetch(
        `https://api.supadata.ai/v1/youtube/transcript?videoId=${videoId}&lang=pt`,
        { headers: { 'x-api-key': supadataKey } }
      );
      const supaData = await supaRes.json().catch(() => null);
      if (supaRes.ok && Array.isArray(supaData.content) && supaData.content.length > 0) {
        const normalized = normalizeTranscript(
          supaData.content.map(t => ({
            text: t.text,
            offset: t.offset,
            duration: t.duration,
            lang: supaData.lang || 'pt',
          })),
          'supadata'
        );
        // Try to infer structure from supadata transcript entries when available
        try {
          const inferredFromSupadata = inferSectionsFromTranscriptEntries(normalized.entries || []);
          if (inferredFromSupadata && inferredFromSupadata.length) {
            normalized.meta.inferred_structure = inferredFromSupadata;
            normalized.meta.inferred_structure_source = 'supadata';
          }
        } catch (e) {}
        if (videoDurationSec > 0) {
          normalized.meta.video_duration_sec = videoDurationSec;
        }
        return res.json(normalized);
      }
      if (supaRes.ok) {
        transcriptErrors.push({ source: 'supadata', reason: 'TRANSCRIPT_UNAVAILABLE', message: 'No transcript content returned.' });
      } else {
        transcriptErrors.push({
          source: 'supadata',
          reason: 'TRANSCRIPT_PROVIDER_FAILED',
          message: supaData?.error || `HTTP ${supaRes.status}`,
        });
      }
    } catch (err) {
      console.error('[transcript][supadata] error fetching transcript:', err);
      transcriptErrors.push({ source: 'supadata', reason: 'TRANSCRIPT_PROVIDER_FAILED', message: err.message });
    }
  }

  try {
    const transcript = await YoutubeTranscript.fetchTranscript(videoId, { lang: 'pt' })
      .catch(() => YoutubeTranscript.fetchTranscript(videoId));
    const normalized = normalizeTranscript(transcript, 'youtube-transcript');
    // Debug: if transcript seems empty or low-confidence, log raw transcript for diagnosis
    try {
      const nonEmpty = Array.isArray(normalized.entries) ? normalized.entries.filter(e => e.text && e.text.length > 0).length : 0;
      if (nonEmpty === 0) {
        console.warn('[transcript][debug] youtube-transcript returned no usable entries for', videoId);
        try { console.warn('[transcript][debug][raw]', JSON.stringify(transcript).slice(0, 2000)); } catch (e) {}
        try { console.warn('[transcript][debug][normalized_meta]', JSON.stringify(normalized.meta)); } catch (e) {}
      }
    } catch (e) {}

    // If youtube transcript entries are present, try to infer structure from them
    try {
      const inferredFromTranscript = inferSectionsFromTranscriptEntries(normalized.entries || []);
      if (inferredFromTranscript && inferredFromTranscript.length) {
        normalized.meta.inferred_structure = inferredFromTranscript;
        normalized.meta.inferred_structure_source = 'youtube-transcript';
      }
    } catch (e) {}
    if (videoDurationSec > 0) {
      normalized.meta.video_duration_sec = videoDurationSec;
    }

    // Try to include audio analysis if it finished quickly (wait up to 500ms).
    if (audioPromise) {
      try {
        const audioResult = await Promise.race([
          audioPromise,
          new Promise((resolve) => setTimeout(() => resolve(null), 500)),
        ]);
        if (audioResult) {
          console.log('[transcript] audio analysis available for', videoId, audioResult);
          normalized.meta.audio_analysis = audioResult.analysis || null;
          normalized.meta.audio_analysis_source = 'audio-analyzer';
          if (audioResult.inferred && Array.isArray(audioResult.inferred.sections) && audioResult.inferred.sections.length) {
            normalized.meta.inferred_structure = audioResult.inferred.sections;
          }
          // keep req.* for downstream fallback merging if needed
          req.audioAnalysis = audioResult.analysis || null;
          req.audioInferred = audioResult.inferred || null;
        }
      } catch (e) {
        // ignore audio inclusion errors
      }
    }

    res.json(normalized);
  } catch (err) {
    console.error('[transcript][youtube-transcript] error:', err);
    const classified = classifyTranscriptError(err);
    transcriptErrors.push({ source: 'youtube-transcript', reason: classified.reason, message: classified.message });

    try {
      const audioTranscript = await fetchTranscriptFromAudio(videoId);
      // If we have earlier audioAnalysis, merge it into the audioTranscript.meta
      audioTranscript.meta = audioTranscript.meta || {};
      if (req.audioAnalysis) {
        audioTranscript.meta.audio_analysis = audioTranscript.meta.audio_analysis || req.audioAnalysis;
        audioTranscript.meta.audio_analysis_source = 'audio-analyzer';
      }
      if (req.audioInferred && Array.isArray(req.audioInferred.sections) && req.audioInferred.sections.length) {
        audioTranscript.meta.inferred_structure = audioTranscript.meta.inferred_structure || req.audioInferred.sections;
      }
      const responseMeta = {
        ...audioTranscript.meta,
        provider_errors: transcriptErrors,
      };
      if (videoDurationSec > 0) {
        responseMeta.video_duration_sec = videoDurationSec;
      }
      return res.json({
        entries: audioTranscript.entries,
        meta: responseMeta,
      });
    } catch (audioErr) {
      console.error('[transcript][audio-fallback] error:', audioErr);
      console.error('[transcript][audio-fallback] config:', summarizeAudioTranscriptionConfig());
      transcriptErrors.push({
        source: 'audio-transcription',
        reason: 'AUDIO_TRANSCRIPTION_FAILED',
        message: audioErr.message,
      });
      return res.status(classified.httpStatus).json({
        error: classified.message || classified.reason,
        meta: {
          source: 'youtube-transcript',
          reason: classified.reason,
          provider_errors: transcriptErrors,
        },
      });
    }
  }
});

app.get('/api/debug/audio-transcription/:videoId', async (req, res) => {
  const { videoId } = req.params;
  try {
    const transcript = await fetchTranscriptFromAudio(videoId);
    return res.json({
      ok: true,
      config: summarizeAudioTranscriptionConfig(),
      meta: transcript.meta,
      entries_preview: transcript.entries.slice(0, 5),
      entries_count: transcript.entries.length,
    });
  } catch (err) {
    console.error('[debug][audio-transcription] error:', err);
    return res.status(500).json({
      ok: false,
      error: err.message,
      config: summarizeAudioTranscriptionConfig(),
      name: err?.name || 'Error',
      cause: err?.cause ? {
        name: err.cause.name || 'Error',
        code: err.cause.code || '',
        message: err.cause.message || String(err.cause),
      } : null,
    });
  }
});

app.get('/debug/analyze', async (req, res) => {
  const p = req.query.path;
  if (!p) return res.status(400).json({ error: 'path query param required' });
  try {
    const analysis = await analyzeAudioForKeyBpm(p);
    if (!analysis) return res.status(500).json({ ok: false, error: 'analysis_failed' });
    return res.json({ ok: true, path: p, analysis });
  } catch (err) {
    console.error('[debug][analyze] error:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Spotify track-info endpoint — returns BPM, key, and structural sections from Spotify
// GET /api/spotify/track-info?title=...&artist=...
// Optional additional candidates: &title2=...&artist2=...&title3=...&artist3=...
app.get('/api/spotify/track-info', async (req, res) => {
  if (!spotifyIsEnabled()) {
    return res.status(503).json({
      error: 'Spotify integration is disabled. Set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET.',
      enabled: false,
    });
  }

  const { title, artist, title2, artist2, title3, artist3 } = req.query;
  if (!title) {
    return res.status(400).json({ error: 'title query param is required' });
  }

  // Build candidate list: primary + optional extras (allows frontend to send richer hints)
  const candidates = [
    { title: String(title), artist: String(artist || '') },
    title2 ? { title: String(title2), artist: String(artist2 || artist || '') } : null,
    title3 ? { title: String(title3), artist: String(artist3 || artist || '') } : null,
  ].filter(Boolean);

  try {
    const info = await spotifyGetTrackInfo(candidates);
    if (!info) {
      return res.status(404).json({
        error: 'Track not found on Spotify',
        candidates,
        enabled: true,
      });
    }
    return res.json({ ok: true, enabled: true, ...info });
  } catch (err) {
    console.error('[spotify] track-info error:', err?.message || err);
    return res.status(500).json({ error: err.message, enabled: true });
  }
});

app.post('/api/apps/:appId/analytics/track/batch', (req, res) => res.json({ ok: true }));
app.post('/app-logs/:appId/log-user-in-app/:page', (req, res) => res.json({ ok: true }));

app.post('/api/llm/invoke', async (req, res) => {
  const { prompt, model = process.env.GEMINI_MODEL || 'gemini-3.1-pro-preview', temperature = 0.2 } = req.body;
  const baseUrl = process.env.GEMINI_API_URL;
  if (!baseUrl) return res.status(500).json({ error: 'GEMINI_API_URL not set on server' });
  const url = baseUrl.replace('{MODEL}', model) + (process.env.GEMINI_API_KEY ? `?key=${process.env.GEMINI_API_KEY}` : '');
  const bearer = process.env.GEMINI_BEARER_TOKEN;
  const body = { contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature } };
  const headers = { 'Content-Type': 'application/json' };
  if (bearer) headers['Authorization'] = `Bearer ${bearer}`;
  try {
    const resp = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    const text = await resp.text();
    let data;
    try { data = JSON.parse(text); } catch (e) { return res.status(resp.status).send(text); }
    if (!resp.ok) return res.status(resp.status).json(data);
    return res.json(data);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => console.log(`Server listening on ${PORT}`));
