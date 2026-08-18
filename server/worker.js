#!/usr/bin/env node
/**
 * Hybrid worker for cloud deployments.
 *
 * Runs locally, polls a remote VerseMap2 API for pending audio-enrichment jobs,
 * executes download / STT / audio analysis locally (where YouTube is accessible),
 * and uploads the result back to the cloud API.
 *
 * Env:
 *   WORKER_MODE=remote
 *   WORKER_REMOTE_BASE_URL=https://your-cloud-server.example.com
 *   API_TOKEN=shared-secret
 *   AUDIO_TRANSCRIPTION_ENABLED=true
 *   TRANSCRIPTION_API_KEY=...
 *   AUDIO_ANALYZER_URL=http://127.0.0.1:5001/analyze
 */
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const REMOTE_BASE = process.env.WORKER_REMOTE_BASE_URL || '';
const API_TOKEN = process.env.API_TOKEN || '';
const POLL_INTERVAL_MS = Number(process.env.WORKER_POLL_INTERVAL_MS) || 5000;

if (!REMOTE_BASE || !API_TOKEN) {
  console.error('[worker] WORKER_REMOTE_BASE_URL and API_TOKEN are required');
  process.exit(1);
}

function apiHeaders() {
  return { 'X-API-Token': API_TOKEN, 'Content-Type': 'application/json' };
}

async function apiGet(path) {
  const res = await fetch(`${REMOTE_BASE}${path}`, { headers: apiHeaders() });
  return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
}

async function apiPost(path, body) {
  const res = await fetch(`${REMOTE_BASE}${path}`, {
    method: 'POST',
    headers: apiHeaders(),
    body: JSON.stringify(body || {}),
  });
  return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
}

async function apiPut(path, body) {
  const res = await fetch(`${REMOTE_BASE}${path}`, {
    method: 'PUT',
    headers: apiHeaders(),
    body: JSON.stringify(body || {}),
  });
  return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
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
    return { text, offset: offsetMs, duration: durationMs, offset_ms: offsetMs, duration_ms: durationMs, lang: e?.lang || 'pt' };
  });
  const nonEmpty = normalized.filter(e => e.text.length > 0).length;
  const avgChars = nonEmpty ? normalized.reduce((acc, e) => acc + e.text.length, 0) / nonEmpty : 0;
  const confidence = Math.max(0, Math.min(1, ((nonEmpty / Math.max(normalized.length, 1)) * 0.6) + Math.min(avgChars / 35, 1) * 0.4));
  return {
    entries: normalized,
    meta: { source, time_unit_detected: detectedUnit, confidence: Number(confidence.toFixed(2)), total_entries: normalized.length, ...extraMeta },
  };
}

function getAudioTranscriptionConfig() {
  const apiKey = process.env.TRANSCRIPTION_API_KEY || '';
  const apiUrl = process.env.TRANSCRIPTION_API_URL || 'https://api.openai.com/v1/audio/transcriptions';
  const model = process.env.TRANSCRIPTION_MODEL || 'whisper-1';
  const language = process.env.TRANSCRIPTION_LANGUAGE || 'pt';
  const enabled = process.env.AUDIO_TRANSCRIPTION_ENABLED !== 'false' && Boolean(apiKey);
  return { apiKey, apiUrl, model, language, enabled };
}

async function runCommand(command, args) {
  const { stdout, stderr } = await execFileAsync(command, args, { maxBuffer: 1024 * 1024 * 32 });
  return { stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() };
}

async function downloadYoutubeAudio(videoId, workDir) {
  const template = path.join(workDir, `${videoId}.%(ext)s`);
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const { stdout } = await runCommand('yt-dlp', [
    '-f', 'ba/b', '-x', '--audio-format', 'mp3', '--audio-quality', '0', '--no-playlist',
    '--print', 'after_move:filepath', '-o', template, url,
  ]);
  const outputPath = stdout.split('\n').map(line => line.trim()).filter(Boolean).at(-1);
  if (!outputPath) throw new Error('yt-dlp did not return an audio filepath.');
  return outputPath;
}

async function normalizeAudioForTranscription(inputPath, outputPath) {
  await runCommand('ffmpeg', ['-y', '-i', inputPath, '-ar', '16000', '-ac', '1', '-vn', outputPath]);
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
  return [{ text: fullText, offset: 0, duration: 0, lang: payload?.language || 'pt' }];
}

async function transcribeAudioFile(audioPath) {
  const config = getAudioTranscriptionConfig();
  if (!config.enabled) throw new Error('Audio transcription provider is not configured.');
  const audioBuffer = await fs.readFile(audioPath);
  const form = new FormData();
  form.append('model', config.model);
  form.append('response_format', 'verbose_json');
  form.append('language', config.language);
  form.append('timestamp_granularities[]', 'segment');
  form.append('file', new Blob([audioBuffer], { type: 'audio/wav' }), path.basename(audioPath));

  const response = await fetch(config.apiUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.apiKey}`, Accept: 'application/json' },
    body: form,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error?.message || data?.message || `HTTP ${response.status}`);
  const entries = buildSegmentsFromTranscriptionPayload(data);
  if (!entries.length) throw new Error('Audio transcription returned no segments.');
  return normalizeTranscript(entries, 'audio-transcription', { provider: 'whisper_compatible_api', transcription_model: config.model });
}

async function analyzeAudioForKeyBpm(audioPath) {
  const url = process.env.AUDIO_ANALYZER_URL || 'http://127.0.0.1:5001/analyze';
  const enabled = process.env.AUDIO_ANALYSIS_ENABLED !== 'false';
  if (!enabled) return null;
  try {
    const buffer = await fs.readFile(audioPath);
    const form = new FormData();
    form.append('file', new Blob([buffer]), path.basename(audioPath));
    const res = await fetch(url, { method: 'POST', body: form });
    if (!res.ok) return null;
    return await res.json().catch(() => null);
  } catch (err) {
    return null;
  }
}

function normalizeTextForCompare(t) {
  return String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function msToTime(ms) {
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${m}:${String(sec).padStart(2, '0')}`;
}

function inferSectionsFromTranscriptEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const sorted = entries.slice().sort((a, b) => a.offset - b.offset);
  const groups = [];
  let current = { start: sorted[0].offset, end: sorted[0].offset + sorted[0].duration, texts: [sorted[0].text] };
  for (let i = 1; i < sorted.length; i++) {
    const e = sorted[i];
    const gap = e.offset - (current.end || 0);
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
  const lyricsList = groups.map(g => g.texts.join('\n'));
  const normList = lyricsList.map(normalizeTextForCompare);
  const counts = {};
  for (const n of normList) counts[n] = (counts[n] || 0) + 1;

  let chorusNorm = '';
  let bestChorusScore = 0;
  const total = groups.length;
  normList.forEach((norm, idx) => {
    if (!norm || norm.length < 12) return;
    const count = counts[norm] || 1;
    const text = lyricsList[idx] || '';
    const lineCount = text.split('\n').filter(l => l.trim().length > 0).length;
    const positionBonus = idx < total * 0.8 ? 1.0 : 0.7;
    const lengthFactor = lineCount >= 2 && lineCount <= 8 ? 1.2 : 0.9;
    const score = count * positionBonus * lengthFactor;
    if (score > bestChorusScore) { bestChorusScore = score; chorusNorm = norm; }
  });

  let preChorusNorm = '';
  let bestPreScore = 0;
  normList.forEach((norm, idx) => {
    if (!norm || norm === chorusNorm || norm.length < 8) return;
    const count = counts[norm] || 1;
    const text = lyricsList[idx] || '';
    const lineCount = text.split('\n').filter(l => l.trim().length > 0).length;
    let nextIsChorus = false;
    for (let j = idx + 1; j < Math.min(total, idx + 3); j++) {
      if (normList[j] === chorusNorm) { nextIsChorus = true; break; }
      if (normList[j] !== norm) break;
    }
    if (!nextIsChorus && count < 2) return;
    const score = count * (nextIsChorus ? 2.0 : 0.5) * (lineCount <= 4 ? 1.3 : 0.9);
    if (score > bestPreScore) { bestPreScore = score; preChorusNorm = norm; }
  });

  let bridgeNorm = '';
  let bestBridgeScore = 0;
  normList.forEach((norm, idx) => {
    if (!norm || norm === chorusNorm || norm === preChorusNorm || norm.length < 12) return;
    const count = counts[norm] || 1;
    if (count > 2) return;
    const text = lyricsList[idx] || '';
    const lineCount = text.split('\n').filter(l => l.trim().length > 0).length;
    const lateBonus = idx >= total * 0.55 ? 1.4 : 0.6;
    const score = lateBonus * lineCount;
    if (score > bestBridgeScore) { bestBridgeScore = score; bridgeNorm = norm; }
  });

  let verseCounter = 0;
  const seenVerseNorms = new Map();
  return groups.map((g, idx) => {
    const text = g.texts.join('\n').trim();
    const norm = normalizeTextForCompare(text);
    const lineCount = text.split('\n').filter(l => l.trim().length > 0).length;
    if (!text || text.length < 15 || lineCount === 0) {
      let name = 'Interlúdio';
      if (idx === 0) name = 'Introdução';
      else if (idx === total - 1) name = 'Encerramento';
      return { section: name, start_time: msToTime(g.start), end_time: msToTime(g.end), lyrics: '', notes: 'Seção instrumental inferida do áudio' };
    }
    if (norm === chorusNorm) return { section: 'Refrão', start_time: msToTime(g.start), end_time: msToTime(g.end), lyrics: text, notes: '' };
    if (norm === preChorusNorm) return { section: 'Pré-Refrão', start_time: msToTime(g.start), end_time: msToTime(g.end), lyrics: text, notes: '' };
    if (norm === bridgeNorm) return { section: 'Ponte', start_time: msToTime(g.start), end_time: msToTime(g.end), lyrics: text, notes: '' };
    if (!seenVerseNorms.has(norm)) { verseCounter += 1; seenVerseNorms.set(norm, verseCounter); }
    return { section: `Verso ${seenVerseNorms.get(norm)}`, start_time: msToTime(g.start), end_time: msToTime(g.end), lyrics: text, notes: '' };
  });
}

async function runLocalEnrichment(job) {
  const { videoId, originalStructure } = job.payload;
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), `versemap-worker-${videoId}-`));
  try {
    console.log(`[worker] downloading audio for ${videoId}`);
    const downloadedAudioPath = await downloadYoutubeAudio(videoId, workDir);
    const normalizedAudioPath = path.join(workDir, `${videoId}.wav`);
    await normalizeAudioForTranscription(downloadedAudioPath, normalizedAudioPath);

    console.log(`[worker] transcribing ${videoId}`);
    const normalized = await transcribeAudioFile(normalizedAudioPath);

    console.log(`[worker] analyzing ${videoId}`);
    const analysis = await analyzeAudioForKeyBpm(normalizedAudioPath).catch(() => null);
    const inferredSections = inferSectionsFromTranscriptEntries(normalized.entries || []);

    // Align timestamps to existing structure
    let alignedStructure = originalStructure;
    if (Array.isArray(originalStructure) && originalStructure.length && inferredSections.length) {
      const signatures = inferredSections.map(s => normalizeTextForCompare(s.lyrics || ''));
      alignedStructure = originalStructure.map((sec) => {
        const secSignature = normalizeTextForCompare(sec.lyrics || '');
        let bestMatch = null;
        let bestScore = 0;
        inferredSections.forEach((audioSec, idx) => {
          const audioSignature = signatures[idx];
          if (!audioSignature || !secSignature) return;
          const common = [...secSignature].filter((c, i) => audioSignature[i] === c).length;
          const score = Math.max(secSignature.length, audioSignature.length) > 0
            ? common / Math.max(secSignature.length, audioSignature.length)
            : 0;
          if (score > bestScore) { bestScore = score; bestMatch = audioSec; }
        });
        if (bestMatch && bestScore > 0.3) {
          return { ...sec, start_time: bestMatch.start_time, end_time: bestMatch.end_time };
        }
        return sec;
      });
    }

    return {
      videoId,
      audio_analysis: analysis,
      inferred_structure: inferredSections,
      aligned_structure: alignedStructure,
      transcript: { entries: normalized.entries },
    };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function pollAndWork() {
  try {
    const { ok, data } = await apiGet('/api/jobs/poll');
    if (!ok) {
      console.error('[worker] poll failed:', data);
      return;
    }
    const job = data.job;
    if (!job) return;

    console.log('[worker] picked up job', job.id, job.type);
    try {
      const result = await runLocalEnrichment(job);
      const { ok: putOk, data: putData } = await apiPut(`/api/jobs/${job.id}/result`, { result });
      if (!putOk) throw new Error(putData?.error || `PUT failed ${putOk}`);
      console.log('[worker] submitted result for job', job.id);
    } catch (err) {
      console.error(`[worker] job ${job.id} failed:`, err);
      await apiPost(`/api/jobs/${job.id}/fail`, { error: String(err.message || err) });
    }
  } catch (err) {
    console.error('[worker] poll error:', err);
  }
}

(async function main() {
  console.log('[worker] remote worker started, polling', REMOTE_BASE);
  // eslint-disable-next-line no-constant-condition
  while (true) {
    await pollAndWork();
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
  }
})();
