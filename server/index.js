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
import { readCache, writeCache, updateCache } from './cache.js';
import { createJob, getJob, completeJob, failJob, initJobQueue, updateJob, listPendingJobs } from './jobs.js';

const DATA_FILE = path.resolve('./server/data.json');
const PORT = process.env.SERVER_PORT || 3000;
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const execFileAsync = promisify(execFile);

// ─── Security configuration ─────────────────────────────────────────────────
const DEBUG_ENDPOINTS_ENABLED = process.env.DEBUG_ENDPOINTS_ENABLED === 'true';
const REQUIRE_API_TOKEN = process.env.REQUIRE_API_TOKEN === 'true';
const API_TOKEN = process.env.API_TOKEN || '';
const CORS_ORIGINS = (process.env.CORS_ORIGINS || 'http://localhost:5173')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

function isValidVideoId(videoId) {
  return typeof videoId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(videoId);
}

function sanitizeVideoId(videoId) {
  if (!isValidVideoId(videoId)) return null;
  // Prevent yt-dlp from interpreting the id as a CLI flag.
  return videoId;
}

function requireApiToken(req, res, next) {
  if (!REQUIRE_API_TOKEN) return next();
  const token = req.headers['x-api-token'] || req.headers['authorization']?.replace(/^Bearer\s+/i, '');
  if (!API_TOKEN) {
    return res.status(500).json({ error: 'API token required but not configured on server' });
  }
  if (!token || token !== API_TOKEN) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

// ─── Cache helpers ──────────────────────────────────────────────────────────
async function getCachedTranscript(videoId, force = false) {
  if (force) return null;
  const cache = await readCache(videoId);
  return cache?.transcript || null;
}

async function setCachedTranscript(videoId, transcript) {
  await updateCache(videoId, (cache) => ({ ...cache, transcript, cached_at: Date.now() }));
}

async function getCachedAudioAnalysis(videoId, force = false) {
  if (force) return null;
  const cache = await readCache(videoId);
  return cache?.audio_analysis || null;
}

async function setCachedAudioAnalysis(videoId, analysis) {
  await updateCache(videoId, (cache) => ({ ...cache, audio_analysis: analysis, cached_at: Date.now() }));
}

async function getCachedLyrics(videoId, force = false) {
  if (force) return null;
  const cache = await readCache(videoId);
  return cache?.lyrics || null;
}

async function setCachedLyrics(videoId, lyrics) {
  await updateCache(videoId, (cache) => ({ ...cache, lyrics, cached_at: Date.now() }));
}

async function getCachedChords(videoId, force = false) {
  if (force) return null;
  const cache = await readCache(videoId);
  return cache?.chords || null;
}

async function setCachedChords(videoId, chords) {
  await updateCache(videoId, (cache) => ({ ...cache, chords, cached_at: Date.now() }));
}

async function getCachedStructure(videoId, force = false) {
  if (force) return null;
  const cache = await readCache(videoId);
  return cache?.structure || null;
}

async function setCachedStructure(videoId, structure) {
  await updateCache(videoId, (cache) => ({ ...cache, structure, cached_at: Date.now() }));
}

// ─── Fast-path metadata helpers ─────────────────────────────────────────────
async function fetchYoutubeOembed(youtubeUrl) {
  try {
    const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(youtubeUrl)}&format=json`);
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    return null;
  }
}

async function fetchSpotifyForFastPath(titleCandidates, artistCandidates) {
  if (!spotifyIsEnabled()) return null;
  const candidates = [];
  for (const artist of artistCandidates) {
    for (const title of titleCandidates) {
      if (title) candidates.push({ title, artist: artist || '' });
    }
  }
  if (!candidates.length) return null;
  try {
    const info = await spotifyGetTrackInfo(candidates.slice(0, 3));
    return info || null;
  } catch (e) {
    console.warn('[fast-path] Spotify search failed:', e.message);
    return null;
  }
}

async function fetchLyricsForFastPath(titleCandidates, artistCandidates, videoId, force = false) {
  if (videoId && isValidVideoId(videoId) && !force) {
    const cached = await getCachedLyrics(videoId);
    if (cached) {
      console.log('[fast-path] lyrics cache hit for', videoId);
      return cached;
    }
  }
  const pairs = [];
  for (const artist of artistCandidates) {
    for (const title of titleCandidates) {
      if (title && artist) pairs.push({ artist, title });
    }
  }
  for (const { artist, title } of pairs.slice(0, 6)) {
    try {
      const result = await fetchLyricsLetras(artist, title) || await fetchLyricsVagalume(artist, title);
      if (result) {
        if (videoId && isValidVideoId(videoId)) await setCachedLyrics(videoId, result);
        return result;
      }
    } catch (e) {
      // continue
    }
  }
  return null;
}

async function fetchChordsForFastPath(titleCandidates, artistCandidates, videoId, force = false) {
  if (videoId && isValidVideoId(videoId) && !force) {
    const cached = await getCachedChords(videoId);
    if (cached) {
      console.log('[fast-path] chords cache hit for', videoId);
      return cached;
    }
  }
  for (const artist of artistCandidates) {
    for (const title of titleCandidates.slice(0, 3)) {
      if (!title || !artist) continue;
      try {
        const result = await fetchChordsFromCifraClub(title, artist);
        if (result?.chords) {
          if (videoId && isValidVideoId(videoId)) await setCachedChords(videoId, result);
          return result;
        }
      } catch (e) {
        // continue
      }
    }
  }
  return null;
}

function inferKeyFromChords(chords) {
  if (!chords) return '';
  const firstChord = chords.match(/\[(?:Intro|Vers|Refr|Ponte)[^\]]*\]\s*\n([A-G][#b]?m?)/i);
  if (firstChord) return firstChord[1];
  const anyChord = chords.match(/^([A-G][#b]?m?)/m);
  return anyChord ? anyChord[1] : '';
}

function distributeDurationOverSections(sectionCount, totalDurationMs) {
  if (!sectionCount || totalDurationMs <= 0) return [];
  const sectionMs = Math.max(12000, Math.round(totalDurationMs / sectionCount));
  return Array.from({ length: sectionCount }, (_, i) => {
    const start = i * sectionMs;
    const end = i === sectionCount - 1 ? totalDurationMs : Math.min(totalDurationMs, (i + 1) * sectionMs);
    return { start, end };
  });
}

async function buildFastPathStructure({ lyricsText, videoDurationMs, songTitle, artist }) {
  // Prefer LLM-labeled structure from official lyrics.
  const llmSections = await inferSectionsWithLLM({
    entries: [],
    lyricsText,
    songTitle,
    artist,
    totalDurationMs: videoDurationMs,
  });

  let sections = Array.isArray(llmSections) && llmSections.length ? llmSections : [];
  if (!sections.length && lyricsText) {
    // Last resort: split stanzas and label generically.
    const stanzas = String(lyricsText)
      .split(/\n\s*\n+/)
      .map(s => s.trim())
      .filter(Boolean);
    const timings = distributeDurationOverSections(stanzas.length, videoDurationMs || stanzas.length * 30000);
    sections = stanzas.map((stanza, i) => ({
      section: `Parte ${i + 1}`,
      start_time: timings[i] ? msToTime(timings[i].start) : '',
      end_time: timings[i] ? msToTime(timings[i].end) : '',
      lyrics: stanza,
      notes: 'Estrutura derivada da letra oficial; rótulos genéricos.',
    }));
  }
  if (!sections.length) {
    sections = [{
      section: 'Verso 1',
      start_time: '0:00',
      end_time: videoDurationMs ? msToTime(videoDurationMs) : '0:30',
      lyrics: lyricsText || '',
      notes: 'Estrutura mínima gerada automaticamente.',
    }];
  }

  // Assign proportional timings if missing.
  const totalMs = videoDurationMs || sections.length * 30000;
  const sectionMs = Math.max(12000, Math.round(totalMs / sections.length));
  return sections.map((sec, i) => {
    const start = i * sectionMs;
    const end = i === sections.length - 1 ? totalMs : Math.min(totalMs, (i + 1) * sectionMs);
    return {
      section: String(sec.section || `Parte ${i + 1}`),
      start_time: String(sec.start_time || msToTime(start)),
      end_time: String(sec.end_time || msToTime(end)),
      lyrics: typeof sec.lyrics === 'string' ? sec.lyrics : '',
      notes: String(sec.notes || ''),
    };
  });
}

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
  const tmpFile = `${DATA_FILE}.tmp.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  try {
    await fs.writeFile(tmpFile, JSON.stringify(data, null, 2), 'utf8');
    // Keep one rotating backup before replacing the current file.
    try {
      await fs.copyFile(DATA_FILE, `${DATA_FILE}.bak`);
    } catch (_) {
      // backup creation is best-effort (file may not exist yet)
    }
    await fs.rename(tmpFile, DATA_FILE);
  } catch (e) {
    try { await fs.unlink(tmpFile); } catch (_) {}
    throw e;
  }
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
    // Only multipart upload is accepted by the analyzer (JSON { path } is disabled for security).
    const buffer = await fs.readFile(audioPath);
    const form = new FormData();
    form.append('file', new Blob([buffer]), path.basename(audioPath));
    const res = await fetch(url, { method: 'POST', body: form });
    if (!res || !res.ok) return null;
    return await res.json().catch(() => null);
  } catch (err) {
    return null;
  }
}

async function fetchAndAnalyzeVideo(videoId, { useCache = true } = {}) {
  const enabled = process.env.AUDIO_ANALYSIS_ENABLED !== 'false';
  if (!enabled) return null;
  if (useCache) {
    const cached = await getCachedAudioAnalysis(videoId);
    if (cached) {
      console.log('[audio-analysis] cache hit for', videoId);
      return cached;
    }
  }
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
    const result = { analysis, inferred };
    await setCachedAudioAnalysis(videoId, result);
    return result;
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

// ─── LLM direct call (server-side) ──────────────────────────────────────────
// Supports both:
//   • Gemini API (GEMINI_API_URL set with {MODEL} placeholder, key via ?key=)
//   • OpenAI-compatible API (GEMINI_API_URL empty → falls back to
//     https://api.openai.com/v1/chat/completions with GEMINI_API_KEY as Bearer)
async function callGeminiDirect(prompt, { temperature = 0.1, model } = {}) {
  const baseUrl = process.env.GEMINI_API_URL;
  const apiKey = process.env.GEMINI_API_KEY;
  const resolvedModel = model || process.env.GEMINI_MODEL || 'gpt-4o-mini';

  // ── OpenAI-compatible path (no Gemini URL configured) ────────────────────
  if (!baseUrl) {
    if (!apiKey) throw new Error('No LLM API key configured (GEMINI_API_KEY)');
    const openaiUrl = 'https://api.openai.com/v1/chat/completions';
    const openaiModel = resolvedModel.startsWith('gemini') ? 'gpt-4o-mini' : resolvedModel;
    const resp = await fetch(openaiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: openaiModel,
        temperature,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`OpenAI HTTP ${resp.status}: ${errText.slice(0, 200)}`);
    }
    const data = await resp.json();
    return data?.choices?.[0]?.message?.content || '';
  }

  // ── Gemini API path ───────────────────────────────────────────────────────
  const url = baseUrl.replace('{MODEL}', resolvedModel) +
    (apiKey ? `?key=${apiKey}` : '');
  const bearer = process.env.GEMINI_BEARER_TOKEN;
  const headers = { 'Content-Type': 'application/json' };
  if (bearer) headers['Authorization'] = `Bearer ${bearer}`;
  const body = { contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature } };
  const resp = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Gemini HTTP ${resp.status}: ${errText.slice(0, 200)}`);
  }
  const data = await resp.json();
  return data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
}

// ─── Validate and correct LLM sections against official lyrics ────────────────
// Given LLM-identified sections and official lyrics, ensure each section's lyrics
// are EXACTLY from the official source. No alterations allowed.
function validateSectionsAgainstOfficialLyrics(sections, officialLyrics) {
  if (!sections || !officialLyrics) return sections;
  
  return sections.map((sec, idx) => {
    if (!sec.lyrics || sec.lyrics.trim().length === 0) {
      // Keep empty lyrics (interlúdio, ministração without lyrics)
      return sec;
    }
    
    const secLyricsNorm = normalizeTextForCompare(sec.lyrics);
    const officialNorm = normalizeTextForCompare(officialLyrics);
    
    // Try to find the section's first line in the official lyrics
    const firstLine = sec.lyrics.split('\n')[0];
    const firstLineNorm = normalizeTextForCompare(firstLine);
    
    if (firstLineNorm && firstLineNorm.length > 5) {
      // Find in official (normalized) lyrics
      const idxFound = officialNorm.indexOf(firstLineNorm);
      if (idxFound !== -1) {
        // Found it! Now extract from the ORIGINAL text
        // We need to find which line in officialLyrics contains this first line
        const officialLines = officialLyrics.split('\n');
        let charCount = 0;
        let targetLineIdx = 0;
        
        for (let i = 0; i < officialLines.length; i++) {
          const lineNorm = normalizeTextForCompare(officialLines[i]);
          if (lineNorm.includes(firstLineNorm)) {
            targetLineIdx = i;
            break;
          }
          charCount += officialLines[i].length + 1; // +1 for newline
        }
        
        // Now extract from targetLineIdx forward, collecting lines until we hit an empty line or reasonable endpoint
        const extractedLines = [];
        let currentLength = 0;
        const targetLength = sec.lyrics.length;
        
        for (let i = targetLineIdx; i < officialLines.length && currentLength < targetLength * 1.5; i++) {
          const line = officialLines[i];
          extractedLines.push(line);
          currentLength += line.length;
          
          // Stop at empty line (paragraph break) or if we've gotten enough content
          if (line.trim().length === 0 && extractedLines.length > 1) break;
        }
        
        const extracted = extractedLines.join('\n').trim();
        if (extracted.length > 10) {
          return {
            ...sec,
            lyrics: extracted,
          };
        }
      }
    }
    
    // Fallback: Try with just the first few words
    const keywordMatch = firstLineNorm.split(/\s+/).slice(0, 4).join(' ');
    if (keywordMatch.length > 5) {
      const kwIdx = officialNorm.indexOf(keywordMatch);
      if (kwIdx !== -1) {
        const officialLines = officialLyrics.split('\n');
        let charCountKw = 0;
        let targetLineIdxKw = 0;
        
        for (let i = 0; i < officialLines.length; i++) {
          const lineNorm = normalizeTextForCompare(officialLines[i]);
          if (lineNorm.includes(keywordMatch)) {
            targetLineIdxKw = i;
            break;
          }
        }
        
        const extractedLines = [];
        let currentLength = 0;
        
        for (let i = targetLineIdxKw; i < officialLines.length && currentLength < sec.lyrics.length * 2; i++) {
          const line = officialLines[i];
          extractedLines.push(line);
          currentLength += line.length;
          
          if (line.trim().length === 0 && extractedLines.length > 1) break;
        }
        
        const extracted = extractedLines.join('\n').trim();
        if (extracted.length > 10) {
          return {
            ...sec,
            lyrics: extracted,
          };
        }
      }
    }
    
    // If no match found, return empty lyrics (better than wrong lyrics)
    console.warn(`[validateSectionsAgainstOfficialLyrics] Could not match section "${sec.section}"`);
    return {
      ...sec,
      lyrics: '', // Force empty rather than altered text
    };
  });
}

// ─── LLM-powered section inference ──────────────────────────────────────────
// Given transcript entries (with timestamps) + optional lyrics text,
// asks Gemini to identify song sections with timestamps.
// Returns array of { section, start_time, end_time, lyrics, notes } or null on failure.
async function inferSectionsWithLLM({ entries, lyricsText, songTitle, artist, totalDurationMs }) {
  if (!entries || entries.length === 0) return null;
  // Require at least an API key (supports both Gemini and OpenAI paths in callGeminiDirect)
  if (!process.env.GEMINI_API_URL && !process.env.GEMINI_API_KEY) return null;

  // Build a compact transcript representation: "MM:SS text"
  const transcriptLines = entries
    .filter(e => e.text && e.text.trim().length > 0)
    .map(e => {
      const sec = Math.round((e.offset_ms || e.offset || 0) / 1000);
      const m = Math.floor(sec / 60);
      const s = sec % 60;
      return `${m}:${String(s).padStart(2, '0')} ${e.text.trim()}`;
    })
    .join('\n');

  const totalMin = totalDurationMs
    ? `${Math.floor(totalDurationMs / 60000)}:${String(Math.floor((totalDurationMs % 60000) / 1000)).padStart(2, '0')}`
    : '';

  const lyricsBlock = lyricsText && lyricsText.trim().length > 40
    ? `\n\n## Letra da música (referência)\n${lyricsText.trim().slice(0, 4000)}`
    : '';

  const prompt = `Você é um musicólogo especializado em músicas gospel/cristãs brasileiras.
Sua tarefa: analisar a LETRA OFICIAL abaixo e identificar as SEÇÕES da música.

## Informações
- Música: ${songTitle || 'desconhecida'}
- Artista: ${artist || 'desconhecido'}

## LETRA OFICIAL (use como fonte de verdade)
${lyricsBlock.replace('## Letra da música (referência)\n', '').trim()}

## IMPORTANTE
1. Use a LETRA OFICIAL como FONTE ÚNICA - NÃO RECRIE ou ALUCINNE letras
2. Identifique APENAS o TIPO DE SEÇÃO (Verso, Refrão, Ponte, etc)
3. Copie EXATAMENTE a letra do bloco acima
4. NÃO precisa de timestamps precisos - deixe vazios

## Mapeamento de Seções
- Verso 1/2/3: partes narrativas/descritivas
- Pré-Refrão: transição antes do refrão  
- Refrão: parte que se repete (convidado a cantar/lembrete principal)
- Ponte: seção única, diferente do verso e refrão
- Interlúdio: pausa instrumental (sem letras)
- Ministração falada: fala/prédica/exortação
- Encerramento: desfecho da música

## Saída (JSON)
Responda APENAS com JSON válido (sem markdown, sem explicação):
[
  {
    "section": "Verso 1",
    "start_time": "",
    "end_time": "",
    "lyrics": "COPIE EXATAMENTE DA LETRA OFICIAL ACIMA",
    "notes": ""
  },
  {
    "section": "Refrão",
    "start_time": "",
    "end_time": "",
    "lyrics": "COPIE EXATAMENTE DA LETRA OFICIAL ACIMA",
    "notes": ""
  }
]`;

  try {
    const raw = await callGeminiDirect(prompt, { temperature: 0.1 });
    // Strip possible markdown fences
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
    const parsed = JSON.parse(cleaned);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    // Validate shape and clean up lyrics formatting
    let sections = parsed.map(s => {
      // Normalize lyrics: replace ", " with "\n" and ensure proper line breaks
      let lyrics = String(s.lyrics || '');
      // If lyrics contain commas followed by capitals (likely sentence/phrase boundaries), split them
      if (lyrics && /,[A-Z]/.test(lyrics)) {
        lyrics = lyrics.replace(/,\s*(?=[A-Z])/g, '\n');
      }
      return {
        section: String(s.section || 'Seção'),
        start_time: String(s.start_time || ''),
        end_time: String(s.end_time || ''),
        lyrics,
        notes: String(s.notes || ''),
      };
    });
    
    // CRITICAL: Validate that ALL lyrics come EXACTLY from the official source
    // This prevents LLM from altering or hallucinating lyrics
    if (lyricsText) {
      sections = validateSectionsAgainstOfficialLyrics(sections, lyricsText);
    }

    return sections;
  } catch (e) {
    console.warn('[inferSectionsWithLLM] failed:', e.message);
    return null;
  }
}

async function fetchTranscriptFromAudio(videoId, { songTitle, artist } = {}) {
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

    // Use audio analysis (Essentia) for key/BPM detection
    const analysis = await analyzeAudioForKeyBpm(normalizedAudioPath).catch(() => null);

    const meta = {
      ...normalized.meta,
      downloaded_audio: true,
      fallback_strategy: 'youtube_audio_stt',
    };

    if (analysis && (analysis.key || analysis.bpm)) {
      meta.audio_analysis = analysis;
      meta.key_source = 'essentia_audio';
    }

    // ── Try LLM section inference first ──────────────────────────────────────
    let inferredSections = null;
    let structureSource = 'heuristic';
    try {
      // 1. Fetch lyrics for better context (non-fatal if unavailable)
      let lyricsText = '';
      if (songTitle) {
        try {
          // Try with original title first
          let lyricsResult = await fetchLyricsLetras(artist || '', songTitle).catch(() => null)
            || await fetchLyricsVagalume(artist || '', songTitle).catch(() => null);

          // If not found, try removing text in parentheses (e.g., "(Live Session)", "(Acústico)")
          if (!lyricsResult && /\([^)]+\)/.test(songTitle)) {
            const titleCleaned = songTitle.replace(/\s*\([^)]+\)\s*/g, '').trim();
            lyricsResult = await fetchLyricsLetras(artist || '', titleCleaned).catch(() => null)
              || await fetchLyricsVagalume(artist || '', titleCleaned).catch(() => null);
          }

          if (lyricsResult?.lyrics) {
            lyricsText = lyricsResult.lyrics;
          }
        } catch (e) {
          // Silently fail, fallback to heuristic
        }
      }

      // 2. Ask LLM to identify sections (without timestamps) from official lyrics
      const llmSections = await inferSectionsWithLLM({
        entries: normalized.entries || [],
        lyricsText,
        songTitle,
        artist,
        totalDurationMs: null,
      });

      if (llmSections && llmSections.length > 0) {
        inferredSections = llmSections;
        structureSource = lyricsText ? 'llm+lyrics' : 'llm+transcript';
      }
    } catch (e) {
      console.warn('[fetchTranscriptFromAudio] LLM section inference failed:', e.message);
    }

    // 3. Heuristic fallback if LLM didn't produce sections
    if (!inferredSections) {
      inferredSections = inferSectionsFromTranscriptEntries(normalized.entries || []);
    }

    if (inferredSections && inferredSections.length) {
      meta.inferred_structure = inferredSections;
      meta.inferred_structure_source = structureSource;
    }

    return {
      entries: normalized.entries,
      meta,
    };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ─── Async audio enrichment job processor ───────────────────────────────────
async function runAudioEnrichment(job, onProgress) {
  const { videoId, songId, songTitle, artist, originalStructure } = job.payload;
  if (!isValidVideoId(videoId)) throw new Error('invalid videoId');

  onProgress('downloading', 10);

  // Reuse cache when available
  let cachedAnalysis = await getCachedAudioAnalysis(videoId);
  let cachedTranscript = await getCachedTranscript(videoId);

  let entries = cachedTranscript?.entries || [];
  let analysis = cachedAnalysis?.analysis || null;
  let inferredStructure = cachedAnalysis?.inferred?.sections || null;

  if (!cachedAnalysis || !cachedTranscript) {
    const config = getAudioTranscriptionConfig();
    if (!config.enabled) throw new Error('audio transcription is not configured');

    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), `versemap-enrich-${videoId}-`));
    try {
      const downloadedAudioPath = await downloadYoutubeAudio(videoId, workDir);
      onProgress('normalizing_audio', 25);
      const normalizedAudioPath = path.join(workDir, `${videoId}.wav`);
      await normalizeAudioForTranscription(downloadedAudioPath, normalizedAudioPath);

      onProgress('transcribing', 40);
      if (!entries.length) {
        const normalized = await transcribeAudioFile(normalizedAudioPath);
        entries = normalized.entries || [];
        await setCachedTranscript(videoId, normalized);
      }

      onProgress('analyzing', 70);
      if (!analysis) {
        analysis = await analyzeAudioForKeyBpm(normalizedAudioPath).catch(() => null);
      }

      if (!inferredStructure && entries.length) {
        inferredStructure = inferSectionsFromTranscriptEntries(entries);
      }

      const result = { analysis, inferred: inferredStructure ? { sections: inferredStructure } : null };
      await setCachedAudioAnalysis(videoId, result);
      cachedAnalysis = result;
    } finally {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  onProgress('aligning', 85);

  // Align real timestamps to the existing structure when possible.
  let alignedStructure = originalStructure;
  if (Array.isArray(originalStructure) && originalStructure.length && Array.isArray(inferredStructure) && inferredStructure.length) {
    const transcriptText = entries.map(e => e.text).join(' ');
    const transcriptSignatures = inferredStructure.map(s => normalizeTextForCompare(s.lyrics || ''));

    alignedStructure = originalStructure.map((sec) => {
      const secSignature = normalizeTextForCompare(sec.lyrics || '');
      let bestMatch = null;
      let bestScore = 0;
      inferredStructure.forEach((audioSec, idx) => {
        const audioSignature = transcriptSignatures[idx];
        if (!audioSignature || !secSignature) return;
        const shorter = Math.min(secSignature.length, audioSignature.length);
        const longer = Math.max(secSignature.length, audioSignature.length);
        const common = [...secSignature].filter((c, i) => audioSignature[i] === c).length;
        const score = longer > 0 ? common / longer : 0;
        if (score > bestScore) {
          bestScore = score;
          bestMatch = audioSec;
        }
      });
      if (bestMatch && bestScore > 0.3) {
        return { ...sec, start_time: bestMatch.start_time, end_time: bestMatch.end_time };
      }
      return sec;
    });
  }

  onProgress('complete', 100);

  job.result = {
    videoId,
    audio_analysis: analysis,
    inferred_structure: inferredStructure,
    aligned_structure: alignedStructure,
    transcript: { entries },
  };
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

// CORS: allowlist instead of open cors()
app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    if (CORS_ORIGINS.includes(origin)) return callback(null, true);
    callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
}));

// Hardening headers (helmet-lite, no extra dependency)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  next();
});

app.use(express.json({ limit: '256kb' }));

// In-memory rate limiter (simple but effective for a single instance)
const RATE_LIMITS = new Map();
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 20; // default per window
const EXPENSIVE_RATE_LIMIT_MAX = 5;

function rateLimit({ max = RATE_LIMIT_MAX } = {}) {
  return (req, res, next) => {
    const key = `${req.ip}:${req.method}:${req.path}`;
    const now = Date.now();
    const record = RATE_LIMITS.get(key) || { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    if (now > record.resetAt) {
      record.count = 0;
      record.resetAt = now + RATE_LIMIT_WINDOW_MS;
    }
    record.count += 1;
    RATE_LIMITS.set(key, record);
    res.setHeader('X-RateLimit-Limit', max);
    res.setHeader('X-RateLimit-Remaining', Math.max(0, max - record.count));
    if (record.count > max) {
      return res.status(429).json({ error: 'too many requests', retry_after_ms: record.resetAt - now });
    }
    next();
  };
}

// Apply stricter rate limits to expensive endpoints
app.use('/api/transcript', rateLimit({ max: EXPENSIVE_RATE_LIMIT_MAX }));
app.use('/api/jobs', rateLimit({ max: EXPENSIVE_RATE_LIMIT_MAX }));
app.use('/api/llm/invoke', rateLimit({ max: EXPENSIVE_RATE_LIMIT_MAX }));
app.use('/api/songs/analyze', rateLimit({ max: EXPENSIVE_RATE_LIMIT_MAX }));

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

app.post('/api/apps/:appId/entities/Song', requireApiToken, async (req, res) => {
  const data = await loadData();
  const song = { id: randomUUID(), ...req.body };
  data.songs.unshift(song);
  await saveData(data);
  res.json(song);
});

app.put('/api/apps/:appId/entities/Song/:id', requireApiToken, async (req, res) => {
  const data = await loadData();
  const idx = data.songs.findIndex(s => s.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'not found' });
  data.songs[idx] = { ...data.songs[idx], ...req.body };
  await saveData(data);
  res.json(data.songs[idx]);
});

app.delete('/api/apps/:appId/entities/Song/:id', requireApiToken, async (req, res) => {
  const data = await loadData();
  data.songs = data.songs.filter(s => s.id !== req.params.id);
  await saveData(data);
  res.json({ ok: true });
});

app.get('/api/apps/:appId/entities/Setlist', async (req, res) => {
  const data = await loadData();
  res.json(data.setlists);
});

// ─── Fetch chords from Cifra Club ───────────────────────────────────────────
async function fetchChordsFromCifraClub(title, artist) {
  if (!title || !artist) return null;
  const slugify = (s) => normalizeText(String(s)).replace(/\s+/g, '-').replace(/[^a-z0-9\-]/g, '');
  const url = `https://www.cifraclub.com.br/${slugify(artist)}/${slugify(title)}/`;
  try {
    const resp = await fetch(url, { headers: { 'User-Agent': BROWSER_UA } });
    if (!resp.ok) return null;
    const html = await resp.text();

    // Extract key from the page if available (e.g. <span id="cifra_tom">D</span> or similar)
    let key = null;
    const keyMatch = html.match(/id=["']cifra_tom["'][^>]*>([A-G][#b]?m?)/i)
      || html.match(/class=["'][^"']*cifra_tom[^"']*["'][^>]*>([A-G][#b]?m?)/i)
      || html.match(/Tom[^A-G]*([A-G][#b]?m?)/i);
    if (keyMatch) key = keyMatch[1];

    // Try to extract from <pre> blocks that commonly contain the cifra
    let m = html.match(/<pre[^>]*>([\s\S]*?)<\/pre>/i);
    if (m && m[1] && m[1].trim().length > 10) {
      // Replace <br> with newlines and strip remaining tags
      let inner = m[1].replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
      return { chords: inner.trim(), key };
    }

    // Fallback: search for elements that may contain chord text and convert
    m = html.match(/class=["'][^"']*(cifra|chords|song-text)[^"']*["'][^>]*>([\s\S]*?)<\//i);
    if (m && m[2] && m[2].trim().length > 10) {
      let inner = m[2].replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
      return { chords: inner.trim(), key };
    }

    return null;
  } catch (e) {
    return null;
  }
}

app.post('/api/fetch/chords', requireApiToken, async (req, res) => {
  const { title, artist, id, video_id: videoId, force } = req.body || {};
  if (!title || !artist) return res.status(400).json({ error: 'missing_title_or_artist' });
  try {
    if (videoId && isValidVideoId(videoId) && !force) {
      const cached = await getCachedChords(videoId);
      if (cached) {
        console.log('[chords] cache hit for', videoId);
        return res.json({ ok: true, chords: cached });
      }
    }
    const chordResult = await fetchChordsFromCifraClub(title, artist);
    if (!chordResult) return res.status(404).json({ error: 'not_found' });
    const { chords, key } = chordResult;

    if (videoId && isValidVideoId(videoId)) await setCachedChords(videoId, chordResult);

    if (id) {
      const data = await loadData();
      const idx = data.songs.findIndex(s => s.id === id);
      if (idx !== -1) {
        data.songs[idx].chords = chords;
        if (key) data.songs[idx].key = key;
        await saveData(data);
        return res.json({ ok: true, updated: true, chords, key });
      }
    }
    return res.json({ ok: true, chords, key });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/apps/:appId/entities/Setlist', requireApiToken, async (req, res) => {
  const data = await loadData();
  const item = { id: randomUUID(), ...req.body };
  data.setlists.unshift(item);
  await saveData(data);
  res.json(item);
});

app.put('/api/apps/:appId/entities/Setlist/:id', requireApiToken, async (req, res) => {
  const data = await loadData();
  const idx = data.setlists.findIndex(s => s.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'not found' });
  data.setlists[idx] = { ...data.setlists[idx], ...req.body };
  await saveData(data);
  res.json(data.setlists[idx]);
});

app.delete('/api/apps/:appId/entities/Setlist/:id', requireApiToken, async (req, res) => {
  const data = await loadData();
  data.setlists = data.setlists.filter(s => s.id !== req.params.id);
  await saveData(data);
  res.json({ ok: true });
});

// Lyrics endpoint (letras.mus.br → vagalume fallback)
app.get('/api/lyrics', async (req, res) => {
  const { artist, title, video_id: videoId } = req.query;
  if (!artist || !title) return res.status(400).json({ error: 'artist and title required' });
  const force = req.query.force === 'true';
  try {
    if (videoId && isValidVideoId(videoId) && !force) {
      const cached = await getCachedLyrics(videoId);
      if (cached) {
        console.log('[lyrics] cache hit for', videoId);
        return res.json(cached);
      }
    }
    const lyricsLetras = await fetchLyricsLetras(artist, title);
    if (lyricsLetras) {
      if (videoId && isValidVideoId(videoId)) await setCachedLyrics(videoId, lyricsLetras);
      return res.json(lyricsLetras);
    }
    const lyricsVagalume = await fetchLyricsVagalume(artist, title);
    if (lyricsVagalume) {
      if (videoId && isValidVideoId(videoId)) await setCachedLyrics(videoId, lyricsVagalume);
      return res.json(lyricsVagalume);
    }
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
  const safeVideoId = sanitizeVideoId(videoId);
  if (!safeVideoId) return res.status(400).json({ error: 'invalid videoId' });
  const supadataKey = process.env.SUPADATA_API_KEY;
  const transcriptErrors = [];
  const force = req.query.force === 'true';

  // Cache hit: avoid repeating expensive external calls.
  const cached = await getCachedTranscript(safeVideoId, force);
  if (cached) {
    console.log('[transcript] cache hit for', safeVideoId);
    return res.json(cached);
  }

  // Start audio-based analysis in background (non-blocking) to avoid delaying transcript fetch.
  let audioPromise = null;
  try {
    audioPromise = fetchAndAnalyzeVideo(safeVideoId, { useCache: !force }).catch((err) => {
      console.error('[transcript] fetchAndAnalyzeVideo failed:', err?.message || err);
      return null;
    });
  } catch (e) {
    console.error('[transcript] starting audio analysis failed:', e?.message || e);
  }
  let videoDurationSec = 0;

  // Try to get real video duration for better structure timing estimation
  try {
    videoDurationSec = await getVideoDurationSeconds(safeVideoId);
  } catch {
    videoDurationSec = 0;
  }

  if (supadataKey) {
    try {
      const supaRes = await fetch(
        `https://api.supadata.ai/v1/youtube/transcript?videoId=${safeVideoId}&lang=pt`,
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
        await setCachedTranscript(safeVideoId, normalized);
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
    const transcript = await YoutubeTranscript.fetchTranscript(safeVideoId, { lang: 'pt' })
      .catch(() => YoutubeTranscript.fetchTranscript(safeVideoId));
    const normalized = normalizeTranscript(transcript, 'youtube-transcript');
    // Debug: if transcript seems empty or low-confidence, log raw transcript for diagnosis
    try {
      const nonEmpty = Array.isArray(normalized.entries) ? normalized.entries.filter(e => e.text && e.text.length > 0).length : 0;
      if (nonEmpty === 0) {
        console.warn('[transcript][debug] youtube-transcript returned no usable entries for', safeVideoId);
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
          console.log('[transcript] audio analysis available for', safeVideoId, audioResult);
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

    await setCachedTranscript(safeVideoId, normalized);
    res.json(normalized);
  } catch (err) {
    console.error('[transcript][youtube-transcript] error:', err);
    const classified = classifyTranscriptError(err);
    transcriptErrors.push({ source: 'youtube-transcript', reason: classified.reason, message: classified.message });

    try {
      // Look up song metadata so the LLM gets title/artist context
      const _songForFallback = await loadData().then(d => d.songs.find(s => (s.youtube_url || '').includes(safeVideoId))).catch(() => null);
      const audioTranscript = await fetchTranscriptFromAudio(safeVideoId, {
        songTitle: _songForFallback?.title || req.query.title || '',
        artist: _songForFallback?.artist || req.query.artist || '',
      });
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
      const finalResponse = {
        entries: audioTranscript.entries,
        meta: responseMeta,
      };
      await setCachedTranscript(safeVideoId, finalResponse);
      return res.json(finalResponse);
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
  if (!DEBUG_ENDPOINTS_ENABLED) return res.status(404).json({ error: 'not_found' });
  const { videoId } = req.params;
  const safeVideoId = sanitizeVideoId(videoId);
  if (!safeVideoId) return res.status(400).json({ error: 'invalid videoId' });
  try {
    const _song = await loadData().then(d => d.songs.find(s => (s.youtube_url || '').includes(safeVideoId))).catch(() => null);
    const transcript = await fetchTranscriptFromAudio(safeVideoId, {
      songTitle: _song?.title || req.query.title || '',
      artist: _song?.artist || req.query.artist || '',
    });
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
  if (!DEBUG_ENDPOINTS_ENABLED) return res.status(404).json({ error: 'not_found' });
  return res.status(400).json({ error: 'path uploads are disabled; use multipart upload against the audio analyzer service' });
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

// ─── Fast path: add a song from a YouTube URL ───────────────────────────────
// Orchestrates lightweight sources (oEmbed, Spotify, lyrics, chords) and returns
// a ready-to-use Song in ≤10s. Audio enrichment is delegated to async jobs.
app.post('/api/songs/analyze', requireApiToken, async (req, res) => {
  const { youtube_url: youtubeUrl, force } = req.body || {};
  if (!youtubeUrl) return res.status(400).json({ error: 'youtube_url required' });

  const videoIdMatch = String(youtubeUrl).match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|v\/))([A-Za-z0-9_-]{11})/);
  const videoId = videoIdMatch ? videoIdMatch[1] : null;
  if (!videoId) return res.status(400).json({ error: 'invalid youtube_url' });

  try {
    // 1. oEmbed (title/author/duration hint)
    const oembed = await fetchYoutubeOembed(youtubeUrl);
    const videoTitle = oembed?.title || '';
    const videoAuthor = oembed?.author_name || '';
    const thumbnailUrl = `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`;

    // Build simple title/artist candidates
    const titleCandidates = [videoTitle, videoTitle?.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim()].filter(Boolean);
    const artistCandidates = [videoAuthor, videoAuthor?.replace(/\b(oficial|official|music|channel|vevo)\b/gi, ' ').replace(/\s+/g, ' ').trim()].filter(Boolean);

    // 2. Spotify canonical metadata (optional, fast)
    const spotifyInfo = await fetchSpotifyForFastPath(titleCandidates, artistCandidates);
    const canonicalTitle = spotifyInfo?.spotifyTrack?.name || videoTitle;
    const canonicalArtist = spotifyInfo?.spotifyTrack?.artists?.[0] || videoAuthor;
    const spotifyDurationMs = spotifyInfo?.spotifyTrack?.duration_ms || 0;

    // 3. Lyrics + chords in parallel
    const [lyricsResult, chordsResult] = await Promise.all([
      fetchLyricsForFastPath(titleCandidates, artistCandidates, videoId, force),
      fetchChordsForFastPath(titleCandidates, artistCandidates, videoId, force),
    ]);

    // 4. Key from CifraClub page, fallback to chord inference, fallback to LLM
    let detectedKey = chordsResult?.key || inferKeyFromChords(chordsResult?.chords || '');

    // 5. Duration
    let videoDurationMs = spotifyDurationMs;
    if (!videoDurationMs) {
      try {
        const durSec = await getVideoDurationSeconds(videoId);
        if (durSec > 0) videoDurationMs = Math.round(durSec * 1000);
      } catch (_) {}
    }
    const durationFormatted = videoDurationMs
      ? `${Math.floor(videoDurationMs / 60000)}:${String(Math.floor((videoDurationMs % 60000) / 1000)).padStart(2, '0')}`
      : '';

    // 6. Structure from official lyrics via LLM
    const structure = await buildFastPathStructure({
      lyricsText: lyricsResult?.lyrics || '',
      videoDurationMs,
      songTitle: canonicalTitle,
      artist: canonicalArtist,
    });

    const song = {
      title: canonicalTitle || videoTitle || 'Música sem título',
      artist: canonicalArtist || videoAuthor || '',
      youtube_url: youtubeUrl,
      thumbnail_url: thumbnailUrl,
      key: detectedKey || '',
      bpm: 0,
      duration: durationFormatted,
      original_structure: structure,
      edited_structure: [],
      chords: chordsResult?.chords || '',
      status: 'ready',
      enrichment_status: 'none',
      structure_source: 'fast_path_llm_lyrics',
      review_required: !lyricsResult?.lyrics,
      transcript_meta: { status: 'pending_enrichment', source: 'none' },
      lyrics_meta: lyricsResult ? {
        ...lyricsResult,
        accepted_as_official: true,
      } : null,
      audio_analysis: null,
      spotify_info: spotifyInfo ? {
        trackId: spotifyInfo.trackId,
        track: spotifyInfo.spotifyTrack,
      } : null,
    };

    // Persist song
    const data = await loadData();
    const existing = data.songs.find(s => s.youtube_url === youtubeUrl);
    if (existing) {
      data.songs[data.songs.findIndex(s => s.id === existing.id)] = { ...existing, ...song };
      await saveData(data);
      return res.json({ song: { ...existing, ...song }, created: false });
    }
    const newSong = { id: randomUUID(), ...song };
    data.songs.unshift(newSong);
    await saveData(data);
    return res.json({ song: newSong, created: true });
  } catch (err) {
    console.error('[fast-path] error:', err);
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/jobs/enrich/:songId', requireApiToken, async (req, res) => {
  const { songId } = req.params;
  const { force } = req.body || {};
  try {
    const data = await loadData();
    const song = data.songs.find(s => s.id === songId);
    if (!song) return res.status(404).json({ error: 'song not found' });
    if (!song.youtube_url) return res.status(400).json({ error: 'song has no youtube_url' });

    const videoIdMatch = song.youtube_url.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|v\/))([A-Za-z0-9_-]{11})/);
    const videoId = videoIdMatch ? videoIdMatch[1] : null;
    if (!videoId) return res.status(400).json({ error: 'invalid youtube_url on song' });

    const existing = [..._jobs.values()].find(j => j.songId === songId && j.status !== 'failed' && j.status !== 'done');
    if (existing && !force) return res.json({ jobId: existing.id, status: existing.status });

    const job = await createJob({
      type: 'audio-enrichment',
      songId,
      payload: {
        videoId,
        songId,
        songTitle: song.title,
        artist: song.artist,
        originalStructure: song.original_structure || [],
        force: Boolean(force),
      },
    });
    return res.json({ jobId: job.id, status: job.status });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/jobs/:jobId', async (req, res) => {
  const job = getJob(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'job not found' });
  return res.json({
    id: job.id,
    status: job.status,
    step: job.step,
    progress: job.progress,
    error: job.error,
    result: job.result,
    updatedAt: job.updatedAt,
  });
});

app.put('/api/jobs/:jobId/result', requireApiToken, async (req, res) => {
  const { jobId } = req.params;
  const { result } = req.body || {};
  try {
    const job = getJob(jobId);
    if (!job) return res.status(404).json({ error: 'job not found' });
    await completeJob(jobId, result);
    await applyEnrichmentResult({ ...job, result });
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/jobs/poll', requireApiToken, (req, res) => {
  const pending = listPendingJobs().slice(0, 1);
  if (!pending.length) return res.json({ job: null });
  return res.json({ job: pending[0] });
});

app.post('/api/jobs/:jobId/fail', requireApiToken, async (req, res) => {
  const { jobId } = req.params;
  const { error } = req.body || {};
  try {
    await failJob(jobId, error || 'worker reported failure');
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/llm/invoke', requireApiToken, async (req, res) => {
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

async function applyEnrichmentResult(job) {
  if (!job.result || !job.songId) return;
  try {
    const data = await loadData();
    const idx = data.songs.findIndex(s => s.id === job.songId);
    if (idx === -1) return;
    const song = data.songs[idx];
    const update = {
      enrichment_status: 'done',
      audio_analysis: job.result.audio_analysis || null,
      transcript_meta: {
        ...(song.transcript_meta || {}),
        status: 'available',
        source: 'audio-enrichment',
      },
    };
    if (job.result.audio_analysis?.key) update.key = job.result.audio_analysis.key;
    if (job.result.audio_analysis?.bpm) update.bpm = job.result.audio_analysis.bpm;
    if (Array.isArray(job.result.aligned_structure) && job.result.aligned_structure.length) {
      update.original_structure = job.result.aligned_structure;
    }
    data.songs[idx] = { ...song, ...update };
    await saveData(data);
    console.log('[jobs] applied enrichment to song', job.songId);
  } catch (err) {
    console.error('[jobs] failed to apply enrichment result:', err);
  }
}

// Initialize job queue before starting HTTP server.
initJobQueue(async (job, onProgress) => {
  await runAudioEnrichment(job, onProgress);
  await applyEnrichmentResult(job);
}).catch(err => console.error('[jobs] init failed:', err));

// CORS error handler: return 403 instead of 500 for disallowed origins.
app.use((err, req, res, next) => {
  if (err?.message === 'Not allowed by CORS') {
    return res.status(403).json({ error: 'origin not allowed' });
  }
  console.error('[express] unhandled error:', err);
  return res.status(500).json({ error: 'internal server error' });
});

app.listen(PORT, () => console.log(`Server listening on ${PORT}`));
