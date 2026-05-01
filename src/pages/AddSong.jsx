import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { base44 } from '@/api/base44Client';
import { invokeGemini } from '@/api/geminiClient';
import { useQueryClient } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import toast from 'react-hot-toast';
import { Youtube, Loader2, Music, Sparkles } from 'lucide-react';
import { motion } from 'framer-motion';

function extractYoutubeId(url) {
  const match = url.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|v\/))([a-zA-Z0-9_-]{11})/);
  return match ? match[1] : null;
}

function dedupeStrings(values) {
  return [...new Set(values.map(v => (v || '').trim()).filter(Boolean))];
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

function cleanTitleDecorations(value) {
  return String(value || '')
    .replace(/\[[^\]]*]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanArtistName(value) {
  return String(value || '')
    .replace(/^(pr\.?|pastor|dr\.?|ap\.?|apostolo)\s+/i, '')
    .replace(/\b(oficial|official|music|channel|vevo)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function removeTitleSuffix(value) {
  return String(value || '')
    .replace(/\b(ao vivo|live|oficial|official|letra|lyrics|clipe|video|vídeo|remaster|playback|instrumental)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function inferVideoTitleParts(videoTitle, videoAuthor) {
  const noBrackets = cleanTitleDecorations(videoTitle);
  const segments = noBrackets.split(/[-–—|]/).map(s => s.trim()).filter(Boolean);
  const authorClean = cleanArtistName(videoAuthor);

  if (!segments.length) {
    return { noBrackets, guessedTitle: '', guessedArtist: authorClean };
  }

  if (segments.length === 1) {
    return {
      noBrackets,
      guessedTitle: removeTitleSuffix(segments[0]),
      guessedArtist: authorClean,
    };
  }

  let bestArtistIdx = -1;
  let bestScore = 0;
  if (authorClean) {
    segments.forEach((segment, index) => {
      const score = tokenSimilarity(segment, authorClean);
      if (score > bestScore) {
        bestScore = score;
        bestArtistIdx = index;
      }
    });
  }

  if (bestArtistIdx === -1 || bestScore < 0.45) {
    bestArtistIdx = segments.length - 1;
  }

  const guessedArtist = segments[bestArtistIdx] || authorClean;
  const guessedTitle = removeTitleSuffix(
    segments.filter((_, index) => index !== bestArtistIdx).join(' - ')
  );

  return { noBrackets, guessedTitle, guessedArtist };
}

function buildTitleCandidates(videoTitle, videoAuthor) {
  if (!videoTitle) return [];
  const { noBrackets, guessedTitle } = inferVideoTitleParts(videoTitle, videoAuthor);
  const noSuffix = removeTitleSuffix(noBrackets);
  return dedupeStrings([guessedTitle, noSuffix, noBrackets, videoTitle]);
}

function buildArtistCandidates(videoAuthor, videoTitle) {
  const cleanedAuthor = cleanArtistName(videoAuthor);
  const { guessedArtist } = inferVideoTitleParts(videoTitle, videoAuthor);

  return dedupeStrings([cleanedAuthor, guessedArtist, videoAuthor]);
}

function toFiniteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function inferTimeUnit(entries) {
  if (!entries.length) return 'ms';
  const maxOffset = Math.max(...entries.map(e => toFiniteNumber(e.offset)), 0);
  const maxDuration = Math.max(...entries.map(e => toFiniteNumber(e.duration)), 0);
  if (maxOffset > 0 && maxOffset <= 2000 && maxDuration <= 120) return 's';
  return 'ms';
}

function normalizeTranscriptPayload(payload) {
  const entries = Array.isArray(payload) ? payload : (Array.isArray(payload?.entries) ? payload.entries : []);
  const meta = Array.isArray(payload) ? {} : (payload?.meta || {});
  const detected = inferTimeUnit(entries);
  const multiplier = detected === 's' ? 1000 : 1;

  const normalized = entries.map(item => {
    const offsetMs = Number.isFinite(item?.offset_ms)
      ? Math.max(0, Math.round(item.offset_ms))
      : Math.max(0, Math.round(toFiniteNumber(item?.offset) * multiplier));
    const durationMs = Number.isFinite(item?.duration_ms)
      ? Math.max(0, Math.round(item.duration_ms))
      : Math.max(0, Math.round(toFiniteNumber(item?.duration) * multiplier));
    return {
      text: String(item?.text || '').trim(),
      offset_ms: offsetMs,
      duration_ms: durationMs,
      lang: item?.lang || 'pt',
    };
  });

  return {
    entries: normalized,
    meta: {
      source: meta.source || 'unknown',
      time_unit_detected: meta.time_unit_detected || detected,
      confidence: Number.isFinite(meta.confidence) ? meta.confidence : null,
    },
  };
}

function parseJsonLenient(rawValue) {
  if (typeof rawValue !== 'string') return null;
  const raw = rawValue.trim();
  if (!raw) return null;

  const direct = (() => {
    try { return JSON.parse(raw); } catch { return null; }
  })();
  if (direct && typeof direct === 'object') return direct;

  const withoutFence = raw
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const fenced = (() => {
    try { return JSON.parse(withoutFence); } catch { return null; }
  })();
  if (fenced && typeof fenced === 'object') return fenced;

  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const slice = raw.slice(start, end + 1);
    try { return JSON.parse(slice); } catch { return null; }
  }
  return null;
}

function normalizeLlmResult(result) {
  if (!result) return {};

  if (typeof result === 'string') {
    return parseJsonLenient(result) || {};
  }

  if (typeof result === 'object') {
    if (Array.isArray(result.structure) || result.title || result.artist || result.chords) {
      return result;
    }

    const content = result?.choices?.[0]?.message?.content;
    if (typeof content === 'string') {
      return parseJsonLenient(content) || {};
    }

    const textValue = typeof result?.output_text === 'string'
      ? result.output_text
      : typeof result?.output === 'string'
      ? result.output
      : typeof result?.text === 'string'
      ? result.text
      : '';
    if (textValue) {
      return parseJsonLenient(textValue) || {};
    }
  }

  return {};
}

function scoreLyricsQuality(text) {
  const content = String(text || '').trim();
  if (!content) return 0;
  const lines = content.split('\n').map(l => l.trim()).filter(Boolean);
  const noiseRegex = /(http|assine|premium|an[uú]ncio|curta|benef[ií]cios|enviar|login|ecad)/i;
  const noisyLines = lines.filter(l => noiseRegex.test(l)).length;
  const longEnoughLines = lines.filter(l => l.length >= 12).length;

  const lineScore = Math.min(lines.length / 18, 1);
  const densityScore = Math.min(longEnoughLines / Math.max(lines.length, 1), 1);
  const noisePenalty = Math.min(noisyLines / Math.max(lines.length, 1), 1);

  return Math.max(0, Math.min(1, lineScore * 0.45 + densityScore * 0.55 - noisePenalty * 0.5));
}

function scoreLyricsMatch(meta, videoTitle, videoAuthor) {
  if (!meta) return 0;
  const titleCandidates = dedupeStrings([
    meta.matched_title,
    meta.requested_title,
    ...buildTitleCandidates(videoTitle, videoAuthor),
  ]);
  const artistCandidates = dedupeStrings([
    meta.matched_artist,
    meta.requested_artist,
    ...buildArtistCandidates(videoAuthor, videoTitle),
  ]);

  const titleScore = titleCandidates.reduce((best, candidate) => {
    const againstMatched = tokenSimilarity(meta.matched_title, candidate);
    const againstRequested = tokenSimilarity(meta.requested_title, candidate);
    return Math.max(best, againstMatched, againstRequested);
  }, Number(meta.title_score) || 0);

  const artistScore = artistCandidates.reduce((best, candidate) => {
    const againstMatched = tokenSimilarity(meta.matched_artist, candidate);
    const againstRequested = tokenSimilarity(meta.requested_artist, candidate);
    return Math.max(best, againstMatched, againstRequested);
  }, Number(meta.artist_score) || 0);

  const providerScore = Number.isFinite(meta.score) ? meta.score : 0;
  const approxPenalty = meta.provider_match_type === 'aprox' ? 0.08 : 0;
  return Math.max(0, Math.min(1, titleScore * 0.5 + artistScore * 0.25 + providerScore * 0.25 - approxPenalty));
}

function computeLyricsReliability({ lyricsText, lyricsMeta, videoTitle, videoAuthor, hasUsableTranscript }) {
  const quality = scoreLyricsQuality(lyricsText);
  const match = scoreLyricsMatch(lyricsMeta, videoTitle, videoAuthor);
  const combined = Math.max(0, Math.min(1, quality * 0.45 + match * 0.55));
  const minimum = hasUsableTranscript ? 0.72 : 0.84;
  const minimumTitleScore = hasUsableTranscript ? 0.72 : 0.82;
  const minimumArtistScore = hasUsableTranscript ? 0.6 : 0.68;
  const titleScore = Number(lyricsMeta?.title_score) || 0;
  const artistScore = Number(lyricsMeta?.artist_score) || 0;
  const isStrong = Boolean(
    lyricsText &&
    combined >= minimum &&
    titleScore >= minimumTitleScore &&
    artistScore >= minimumArtistScore
  );

  return {
    quality,
    match,
    combined,
    isStrong,
  };
}

function scoreTranscriptQuality(entries, providedConfidence) {
  if (Number.isFinite(providedConfidence)) return Math.max(0, Math.min(1, providedConfidence));
  if (!entries.length) return 0;
  const nonEmpty = entries.filter(e => (e.text || '').trim().length > 0);
  const avgLen = nonEmpty.length
    ? nonEmpty.reduce((acc, e) => acc + e.text.length, 0) / nonEmpty.length
    : 0;
  const nonEmptyRatio = nonEmpty.length / entries.length;
  return Math.max(0, Math.min(1, nonEmptyRatio * 0.6 + Math.min(avgLen / 30, 1) * 0.4));
}

function splitOfficialLyricsStanzas(lyricsText) {
  return String(lyricsText || '')
    .split(/\n\s*\n+/)
    .map(s => s.trim())
    .filter(Boolean);
}

function normalizeCompact(value) {
  return normalizeText(value).replace(/\s+/g, ' ').trim();
}

function canonicalSectionType(sectionName) {
  const normalized = normalizeCompact(sectionName);
  if (!normalized) return 'parte';
  if (/^(parte|part|secao|se[cç][aã]o|bloco)\b/.test(normalized)) return 'parte';
  if (/(pre refr|pre refr[aã]o|pré refr|prechorus)/.test(normalized)) return 'pré-refrão';
  if (/(refr|chorus)/.test(normalized)) return 'refrão';
  if (/(ponte|bridge)/.test(normalized)) return 'ponte';
  if (/(ministr|spoken|fala)/.test(normalized)) return 'ministração falada';
  if (/(intro|introduc)/.test(normalized)) return 'introdução';
  if (/(interlud)/.test(normalized)) return 'interlúdio';
  if (/(solo)/.test(normalized)) return 'solo';
  if (/(encerr|outro|final)/.test(normalized)) return 'encerramento';
  if (/(vers)/.test(normalized)) return 'verso';
  return normalized;
}

function formatCanonicalSectionName(type, index = 0) {
  if (type === 'verso') return `Verso ${index || 1}`;
  if (type === 'pré-refrão') return 'Pré-Refrão';
  if (type === 'refrão') return 'Refrão';
  if (type === 'ponte') return 'Ponte';
  if (type === 'ministração falada') return 'Ministração falada';
  if (type === 'introdução') return 'Introdução';
  if (type === 'interlúdio') return 'Interlúdio';
  if (type === 'solo') return 'Solo';
  if (type === 'encerramento') return 'Encerramento';
  return `Parte ${index || 1}`;
}

function sectionTextSignature(section) {
  return normalizeCompact(section?.lyrics || '');
}

function countMeaningfulLines(text) {
  return String(text || '')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .length;
}

function inferInstrumentalSectionType(section, index, total) {
  const explicitType = canonicalSectionType(section?.section);
  if (explicitType !== 'parte') return explicitType;
  if (index === 0) return 'introdução';
  if (index === total - 1) return 'encerramento';
  return 'interlúdio';
}

function inferRepeatedGroupType(entries) {
  const types = new Set(entries.map(entry => entry.type));
  const lyricsText = entries[0]?.section?.lyrics || '';
  const lineCount = countMeaningfulLines(lyricsText);
  const textLength = String(lyricsText || '').trim().length;

  if (types.has('refrão')) return 'refrão';
  if (types.has('ministração falada') && entries.length === 1 && lineCount <= 4) return 'ministração falada';
  if (types.has('pré-refrão')) return 'pré-refrão';
  if (types.has('ponte') && entries.length === 1) return 'ponte';
  if (entries.length >= 3) {
    if (lineCount <= 3 || textLength <= 120) return 'refrão';
    if (lineCount <= 5 || textLength <= 220) return 'pré-refrão';
    return 'verso';
  }
  if (entries.length === 2) {
    if (lineCount <= 3 || textLength <= 110) return 'refrão';
    if (lineCount <= 5 || textLength <= 180) return 'pré-refrão';
    return 'verso';
  }
  return entries[0]?.type || 'verso';
}

function reconcileStructureSectionLabels(structure) {
  const safeStructure = Array.isArray(structure) ? structure.filter(Boolean) : [];
  if (!safeStructure.length) return [];

  const signatureMap = new Map();
  safeStructure.forEach((section, index) => {
    const signature = sectionTextSignature(section);
    if (!signature || signature.length < 16) return;

    const list = signatureMap.get(signature) || [];
    list.push({ section, index, type: canonicalSectionType(section.section) });
    signatureMap.set(signature, list);
  });

  const resolvedTypesByIndex = new Map();
  signatureMap.forEach((entries) => {
    if (entries.length < 2) return;
    const dominantType = inferRepeatedGroupType(entries);
    entries.forEach(entry => resolvedTypesByIndex.set(entry.index, dominantType));
  });

  let verseCounter = 0;
  const seenVerseSignatures = new Map();

  return safeStructure.map((section, index) => {
    const signature = sectionTextSignature(section);
    const hasLyrics = signature.length > 0;
    const inferredType = resolvedTypesByIndex.get(index)
      || (hasLyrics
        ? canonicalSectionType(section.section)
        : inferInstrumentalSectionType(section, index, safeStructure.length));
    let finalType = inferredType;

    if (finalType === 'parte' && signature) {
      const repeatedEntries = signatureMap.get(signature) || [];
      if (repeatedEntries.length >= 2) {
        finalType = inferRepeatedGroupType(repeatedEntries);
      } else if (countMeaningfulLines(section.lyrics) <= 4) {
        finalType = 'pré-refrão';
      } else {
        finalType = 'verso';
      }
    }

    if (finalType === 'parte' && !signature) {
      finalType = inferInstrumentalSectionType(section, index, safeStructure.length);
    }

    if (finalType === 'ponte' && signature && signatureMap.get(signature)?.length >= 2) {
      finalType = countMeaningfulLines(section.lyrics) <= 4 ? 'refrão' : 'pré-refrão';
    }

    if (finalType === 'pré-refrão' && signatureMap.get(signature)?.length >= 3 && countMeaningfulLines(section.lyrics) <= 3) {
      finalType = 'refrão';
    }

    if (finalType === 'ministração falada' && signatureMap.get(signature)?.length >= 2) {
      finalType = countMeaningfulLines(section.lyrics) <= 4 ? 'refrão' : 'ponte';
    }

    if (finalType === 'ministração falada' && countMeaningfulLines(section.lyrics) >= 5) {
      finalType = signatureMap.get(signature)?.length >= 2 ? 'ponte' : 'verso';
    }

    if (finalType === 'refrão' && !signature) {
      finalType = inferInstrumentalSectionType(section, index, safeStructure.length);
    }

    if (finalType === 'parte' && signature) {
      finalType = 'verso';
    }

    if (finalType === 'verso') {
      if (signature && seenVerseSignatures.has(signature)) {
        verseCounter = Math.max(verseCounter, seenVerseSignatures.get(signature));
      } else {
        verseCounter += 1;
        if (signature) seenVerseSignatures.set(signature, verseCounter);
      }
      return {
        ...section,
        section: formatCanonicalSectionName('verso', verseCounter),
      };
    }

    return {
      ...section,
      section: formatCanonicalSectionName(finalType, index + 1),
    };
  });
}

function chooseChorusSignature(groups) {
  const repeatedGroups = groups.filter(group => group.count >= 2);
  if (!repeatedGroups.length) return '';

  const ranked = [...repeatedGroups].sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    if (a.lineCount !== b.lineCount) return a.lineCount - b.lineCount;
    if (a.textLength !== b.textLength) return a.textLength - b.textLength;
    return a.firstIndex - b.firstIndex;
  });

  return ranked[0]?.signature || '';
}

function choosePreChorusSignature(groups, chorusSignature) {
  if (!chorusSignature) return '';

  const candidates = groups
    .filter(group => group.signature !== chorusSignature && group.count >= 2 && group.lineCount <= 5);
  if (!candidates.length) return '';

  const ranked = [...candidates].sort((a, b) => {
    if (b.precedesChorusCount !== a.precedesChorusCount) return b.precedesChorusCount - a.precedesChorusCount;
    if (b.count !== a.count) return b.count - a.count;
    if (a.lineCount !== b.lineCount) return a.lineCount - b.lineCount;
    return a.firstIndex - b.firstIndex;
  });

  return ranked[0]?.signature || '';
}

function chooseBridgeSignature(groups, chorusSignature, preChorusSignature, totalSections) {
  const candidates = groups.filter(group =>
    group.signature !== chorusSignature &&
    group.signature !== preChorusSignature &&
    group.hasLyrics &&
    group.lastIndex >= Math.floor(totalSections * 0.55)
  );
  if (!candidates.length) return '';

  const ranked = [...candidates].sort((a, b) => {
    if ((a.count === 1) !== (b.count === 1)) return a.count === 1 ? -1 : 1;
    if (b.lastIndex !== a.lastIndex) return b.lastIndex - a.lastIndex;
    if (b.textLength !== a.textLength) return b.textLength - a.textLength;
    return a.firstIndex - b.firstIndex;
  });

  return ranked[0]?.signature || '';
}

function relabelStructureWithTranscriptAndLyrics(structure, lyricsText) {
  const safeStructure = Array.isArray(structure) ? structure.filter(Boolean) : [];
  if (!safeStructure.length) return [];

  const groupsMap = new Map();
  safeStructure.forEach((section, index) => {
    const signature = sectionTextSignature(section);
    const key = signature || `__instrumental__${index}`;
    const lineCount = countMeaningfulLines(section.lyrics);
    const textLength = String(section.lyrics || '').trim().length;
    const existing = groupsMap.get(key) || {
      signature,
      count: 0,
      lineCount,
      textLength,
      firstIndex: index,
      lastIndex: index,
      hasLyrics: signature.length > 0,
      precedesChorusCount: 0,
      indices: [],
    };
    existing.count += 1;
    existing.lastIndex = index;
    existing.indices.push(index);
    groupsMap.set(key, existing);
  });

  const groups = [...groupsMap.values()].filter(group => group.hasLyrics);
  const chorusSignature = chooseChorusSignature(groups);

  if (chorusSignature) {
    groups.forEach((group) => {
      group.precedesChorusCount = group.indices.reduce((acc, idx) => {
        const nextSection = safeStructure[idx + 1];
        if (!nextSection) return acc;
        return sectionTextSignature(nextSection) === chorusSignature ? acc + 1 : acc;
      }, 0);
    });
  }

  const preChorusSignature = choosePreChorusSignature(groups, chorusSignature);
  const bridgeSignature = chooseBridgeSignature(groups, chorusSignature, preChorusSignature, safeStructure.length);

  let verseCounter = 0;
  const verseSignatureMap = new Map();

  return safeStructure.map((section, index) => {
    if (typeof section !== 'object' || !section) return section;

    const signature = sectionTextSignature(section);
    const existingType = canonicalSectionType(section.section);

    if (!signature) {
      return {
        ...section,
        section: formatCanonicalSectionName(
          inferInstrumentalSectionType(section, index, safeStructure.length),
          index + 1
        ),
      };
    }

    if (existingType === 'ministração falada' && !sectionMatchesOfficial(lyricsText, section.lyrics)) {
      return {
        ...section,
        section: formatCanonicalSectionName('ministração falada', index + 1),
      };
    }

    if (signature === chorusSignature) {
      return {
        ...section,
        section: formatCanonicalSectionName('refrão', index + 1),
      };
    }

    if (signature === preChorusSignature) {
      return {
        ...section,
        section: formatCanonicalSectionName('pré-refrão', index + 1),
      };
    }

    if (signature === bridgeSignature) {
      return {
        ...section,
        section: formatCanonicalSectionName('ponte', index + 1),
      };
    }

    if (!verseSignatureMap.has(signature)) {
      verseCounter += 1;
      verseSignatureMap.set(signature, verseCounter);
    }

    return {
      ...section,
      section: formatCanonicalSectionName('verso', verseSignatureMap.get(signature)),
    };
  });
}

function mergeAttachedShortChoruses(structure) {
  const safeStructure = Array.isArray(structure) ? structure.filter(Boolean) : [];
  if (!safeStructure.length) return [];

  const merged = [];
  for (const section of safeStructure) {
    const current = typeof section === 'object' && section ? { ...section } : section;
    const previous = merged[merged.length - 1];

    if (
      previous &&
      typeof previous === 'object' &&
      previous &&
      typeof current === 'object' &&
      current &&
      canonicalSectionType(previous.section) === 'pré-refrão' &&
      canonicalSectionType(current.section) === 'refrão'
    ) {
      const currentLines = countMeaningfulLines(current.lyrics);
      const currentText = String(current.lyrics || '').trim();
      const previousText = String(previous.lyrics || '').trim();

      if (
        currentLines <= 2 &&
        currentText.length <= 40 &&
        currentText &&
        previousText &&
        !normalizeCompact(previousText).includes(normalizeCompact(currentText))
      ) {
        previous.section = 'Refrão';
        previous.lyrics = `${previousText}\n${currentText}`.trim();
        previous.end_time = current.end_time || previous.end_time;

        const note = String(previous.notes || '').trim();
        const mergeNote = 'Refrão curto final integrado ao bloco anterior.';
        previous.notes = note ? `${note} | ${mergeNote}` : mergeNote;
        continue;
      }
    }

    merged.push(current);
  }

  return merged;
}

function mergeRecurringAdjacentUnits(structure) {
  const safeStructure = Array.isArray(structure) ? structure.filter(Boolean) : [];
  if (safeStructure.length < 2) return safeStructure;

  const pairCounts = new Map();
  for (let index = 0; index < safeStructure.length - 1; index += 1) {
    const first = safeStructure[index];
    const second = safeStructure[index + 1];
    if (!first || !second) continue;
    if (!sectionSupportsOfficialLyrics(first.section) || !sectionSupportsOfficialLyrics(second.section)) continue;

    const firstSignature = sectionTextSignature(first);
    const secondSignature = sectionTextSignature(second);
    if (!firstSignature || !secondSignature) continue;

    const key = `${firstSignature}__PAIR__${secondSignature}`;
    const current = pairCounts.get(key) || { count: 0, indices: [] };
    current.count += 1;
    current.indices.push(index);
    pairCounts.set(key, current);
  }

  const consumedIndices = new Set();
  const merged = [];

  for (let index = 0; index < safeStructure.length; index += 1) {
    if (consumedIndices.has(index)) continue;

    const current = safeStructure[index];
    const next = safeStructure[index + 1];

    if (current && next && sectionSupportsOfficialLyrics(current.section) && sectionSupportsOfficialLyrics(next.section)) {
      const currentSignature = sectionTextSignature(current);
      const nextSignature = sectionTextSignature(next);
      const key = `${currentSignature}__PAIR__${nextSignature}`;
      const pairInfo = pairCounts.get(key);
      const nextLines = countMeaningfulLines(next.lyrics);
      const nextTextLength = String(next.lyrics || '').trim().length;

      if (
        pairInfo?.count >= 2 &&
        nextLines <= 2 &&
        nextTextLength <= 40
      ) {
        const currentText = String(current.lyrics || '').trim();
        const nextText = String(next.lyrics || '').trim();
        merged.push({
          ...current,
          section: current.section,
          end_time: next.end_time || current.end_time,
          lyrics: `${currentText}\n${nextText}`.trim(),
          notes: String(current.notes || '').trim()
            ? `${String(current.notes || '').trim()} | Unidade recorrente consolidada com fechamento curto.`
            : 'Unidade recorrente consolidada com fechamento curto.',
        });
        consumedIndices.add(index + 1);
        continue;
      }
    }

    merged.push(current);
  }

  return merged;
}

function sectionIsInstrumental(sectionName) {
  const name = normalizeCompact(sectionName);
  return /(intro|introduc|interlud|solo|instrument|encerr|outro|final)/.test(name);
}

function sectionIsSpoken(sectionName) {
  const name = normalizeCompact(sectionName);
  return /(ministr|spoken|fala)/.test(name);
}

function sectionSupportsOfficialLyrics(sectionName) {
  return !sectionIsInstrumental(sectionName) && !sectionIsSpoken(sectionName);
}

function getTranscriptPriorityLevel(transcriptMeta, hasUsableTranscript) {
  if (!hasUsableTranscript) return 'low';
  const source = String(transcriptMeta?.source || '').trim();
  const confidence = Number(transcriptMeta?.confidence) || 0;

  // STT por áudio (fallback quando não há legenda) é útil, mas tende a ser menos
  // estável para rotular categorias estruturais do que a letra oficial.
  if (source === 'audio-transcription') {
    return confidence >= 0.6 ? 'medium' : 'low';
  }
  if (confidence >= 0.7) return 'medium';
  return 'low';
}

function sectionMatchesOfficial(lyricsText, sectionLyrics) {
  const official = normalizeCompact(lyricsText);
  const section = normalizeCompact(sectionLyrics);
  if (!official || !section || section.length < 12) return false;
  return official.includes(section) || section.includes(official.slice(0, Math.min(official.length, 80)));
}

function findClosestStanzaIndex(stanzas, sectionLyrics) {
  const section = String(sectionLyrics || '').trim();
  if (!section) return -1;
  let bestIdx = -1;
  let bestScore = 0;
  stanzas.forEach((stanza, idx) => {
    const score = tokenSimilarity(stanza, section);
    if (score > bestScore) {
      bestScore = score;
      bestIdx = idx;
    }
  });
  return bestScore >= 0.45 ? bestIdx : -1;
}

function alignStructureLyricsWithOfficial(structure, lyricsText) {
  const stanzas = splitOfficialLyricsStanzas(lyricsText);
  if (!Array.isArray(structure) || !stanzas.length) return Array.isArray(structure) ? structure : [];

  let nextStanzaIdx = 0;
  return structure.map((section) => {
    if (typeof section !== 'object' || !section) return section;
    if (sectionIsInstrumental(section.section)) return { ...section, lyrics: '' };
    if (sectionIsSpoken(section.section)) return section;

    const currentLyrics = String(section.lyrics || '').trim();
    const matchedStanzaIdx = findClosestStanzaIndex(stanzas, currentLyrics);
    if (matchedStanzaIdx >= 0 && sectionMatchesOfficial(lyricsText, currentLyrics)) {
      nextStanzaIdx = Math.min(matchedStanzaIdx + 1, stanzas.length - 1);
      return section;
    }

    const forcedLyrics = stanzas[nextStanzaIdx] || stanzas[stanzas.length - 1];
    nextStanzaIdx = Math.min(nextStanzaIdx + 1, stanzas.length - 1);

    const note = String(section.notes || '').trim();
    const forcedNote = 'Letra oficial aplicada automaticamente.';
    return {
      ...section,
      lyrics: forcedLyrics,
      notes: note ? `${note} | ${forcedNote}` : forcedNote,
    };
  });
}

function buildStructureFromOfficialLyrics(lyricsText, totalDurationMs = 0) {
  const stanzas = splitOfficialLyricsStanzas(lyricsText);
  if (!stanzas.length) return [];

  const estimatedSectionMs = totalDurationMs > 0
    ? Math.max(12000, Math.round(totalDurationMs / Math.max(stanzas.length, 1)))
    : 30000;
  const effectiveTotalMs = totalDurationMs > 0 ? totalDurationMs : estimatedSectionMs * stanzas.length;

  return stanzas.map((stanza, index) => {
    const startMs = index * estimatedSectionMs;
    const endMs = index === stanzas.length - 1
      ? effectiveTotalMs
      : Math.min(effectiveTotalMs, (index + 1) * estimatedSectionMs);
    return {
      section: `Parte ${index + 1}`,
      start_time: formatTimestamp(startMs),
      end_time: formatTimestamp(endMs),
      lyrics: stanza,
      notes: totalDurationMs > 0
        ? 'Estrutura derivada da letra oficial; timestamps estimados a partir da duração real do vídeo.'
        : 'Estrutura derivada da letra oficial; timestamps estimados por ausência de transcript.',
    };
  });
}

function estimateTranscriptDurationMs(entries) {
  const safeEntries = Array.isArray(entries) ? entries.filter(Boolean) : [];
  if (!safeEntries.length) return 0;

  const lastEntry = safeEntries[safeEntries.length - 1];
  const offsetMs = toFiniteNumber(lastEntry?.offset_ms);
  const durationMs = toFiniteNumber(lastEntry?.duration_ms);
  return Math.max(0, Math.round(offsetMs + durationMs));
}

function buildStructureFromOfficialLyricsWithTranscriptTiming(lyricsText, transcriptEntries, totalDurationMs = 0) {
  const stanzas = splitOfficialLyricsStanzas(lyricsText);
  if (!stanzas.length) return [];

  const transcriptDurationMs = estimateTranscriptDurationMs(transcriptEntries);
  const effectiveDurationMs = transcriptDurationMs > 0 ? transcriptDurationMs : totalDurationMs;

  if (!effectiveDurationMs) {
    return buildStructureFromOfficialLyrics(lyricsText);
  }

  const sectionDurationMs = Math.max(
    12000,
    Math.round(effectiveDurationMs / Math.max(stanzas.length, 1))
  );

  return stanzas.map((stanza, index) => {
    const startMs = index * sectionDurationMs;
    const endMs = index === stanzas.length - 1
      ? effectiveDurationMs
      : Math.min(effectiveDurationMs, (index + 1) * sectionDurationMs);

    return {
      section: `Parte ${index + 1}`,
      start_time: formatTimestamp(startMs),
      end_time: formatTimestamp(endMs),
      lyrics: stanza,
      notes: transcriptDurationMs > 0
        ? 'Estrutura derivada da letra oficial; tempos aproximados a partir da duração do transcript de áudio.'
        : 'Estrutura derivada da letra oficial; tempos aproximados a partir da duração do vídeo.',
    };
  });
}

function buildStructureFromTranscriptFallback(transcriptEntries, totalDurationMs = 0) {
  const entries = Array.isArray(transcriptEntries) ? transcriptEntries.filter(Boolean) : [];
  const transcriptDurationMs = estimateTranscriptDurationMs(entries);
  const effectiveDurationMs = transcriptDurationMs > 0 ? transcriptDurationMs : totalDurationMs;

  if (!effectiveDurationMs) return [];

  const suggestedSections = Math.max(3, Math.min(10, Math.round(effectiveDurationMs / 45000)));
  const sectionDurationMs = Math.max(15000, Math.round(effectiveDurationMs / suggestedSections));
  const totalSections = Math.max(1, Math.ceil(effectiveDurationMs / sectionDurationMs));

  const structure = [];
  for (let index = 0; index < totalSections; index += 1) {
    const startMs = index * sectionDurationMs;
    const endMs = index === totalSections - 1
      ? effectiveDurationMs
      : Math.min(effectiveDurationMs, (index + 1) * sectionDurationMs);

    const lines = entries.length
      ? entries
          .filter(entry => {
            const offset = toFiniteNumber(entry?.offset_ms);
            return offset >= startMs && offset < endMs;
          })
          .map(entry => String(entry?.text || '').trim())
          .filter(Boolean)
      : [];

    const dedupedLines = lines.filter((line, lineIndex) => lineIndex === 0 || line !== lines[lineIndex - 1]);
    structure.push({
      section: `Parte ${index + 1}`,
      start_time: formatTimestamp(startMs),
      end_time: formatTimestamp(endMs),
      lyrics: dedupedLines.join('\n').trim(),
      notes: entries.length
        ? 'Estrutura estimada automaticamente a partir do transcript disponível.'
        : 'Estrutura estimada a partir da duração do vídeo; sem transcript disponível.',
    });
  }

  return structure;
}

function normalizeStructureSection(section, index) {
  const safe = typeof section === 'object' && section ? section : {};
  const rawName = String(safe.section || '').trim();
  const startTime = String(safe.start_time || '').trim() || formatTimestamp(index * 30000);
  const endTime = String(safe.end_time || '').trim() || formatTimestamp((index + 1) * 30000);
  return {
    section: rawName || `Parte ${index + 1}`,
    start_time: startTime,
    end_time: endTime,
    lyrics: String(safe.lyrics || '').trim(),
    notes: String(safe.notes || '').trim(),
  };
}

function buildEmergencyStructure() {
  return [{
    section: 'Verso 1',
    start_time: '0:00',
    end_time: '0:30',
    lyrics: '',
    notes: 'Estrutura mínima gerada automaticamente porque não foi possível inferir a estrutura completa.',
  }];
}

function sanitizeLyricsOnlyStructure(structure, lyricsText, totalDurationMs = 0) {
  const base = Array.isArray(structure) ? structure : [];
  if (!base.length) return buildStructureFromOfficialLyrics(lyricsText, totalDurationMs);

  return base.map((section, index) => {
    if (typeof section !== 'object' || !section) return section;

    const rawSectionName = String(section.section || '').trim();
    const normalizedName = normalizeCompact(rawSectionName);
    const sectionName = rawSectionName || `Parte ${index + 1}`;
    const note = String(section.notes || '').trim();
    const estimatedNote = 'Estrutura inferida por LLM a partir da letra oficial; categorias e tempos estimados por ausência de transcript.';

    const startTime = String(section.start_time || '').trim() || formatTimestamp(index * 30000);
    const endTime = String(section.end_time || '').trim() || formatTimestamp((index + 1) * 30000);
    const shouldBlankLyrics = /(intro|introduc|interlud|solo|instrument|encerr|outro|final)/.test(normalizedName);

    return {
      ...section,
      section: sectionName,
      start_time: startTime,
      end_time: endTime,
      lyrics: shouldBlankLyrics ? '' : String(section.lyrics || '').trim(),
      notes: note ? `${note} | ${estimatedNote}` : estimatedNote,
    };
  });
}

function formatTimestamp(ms) {
  const safeMs = Math.max(0, Math.round(toFiniteNumber(ms)));
  const mins = Math.floor(safeMs / 60000);
  const secs = Math.floor((safeMs % 60000) / 1000);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export default function AddSong() {
  const [url, setUrl] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [step, setStep] = useState('idle');
  const navigate = useNavigate();
  const queryClient = useQueryClient();


  const videoId = extractYoutubeId(url);
  const thumbnailUrl = videoId ? `https://img.youtube.com/vi/${videoId}/hqdefault.jpg` : null;

  const handleProcess = async () => {
    if (!url.trim()) return;
    setIsProcessing(true);
    setStep('analyzing');

    // Busca título e artista via YouTube oEmbed (sem chave de API)
    let videoTitle = '';
    let videoAuthor = '';
    try {
      const oembed = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`);
      const oembedData = await oembed.json();
      videoTitle = oembedData.title || '';
      videoAuthor = oembedData.author_name || '';
    } catch (e) {
      // ignora erro, segue sem título
    }

    // --- Spotify: busca BPM, tonalidade e seções estruturais (fonte primária, rápida) ---
    let spotifyInfo = null;
    let spotifyKey  = '';
    let spotifyBpm  = 0;
    let spotifySections = null;
    if (videoTitle) {
      try {
        const titleCandidatesForSpotify  = buildTitleCandidates(videoTitle, videoAuthor);
        const artistCandidatesForSpotify = buildArtistCandidates(videoAuthor, videoTitle);

        // Primary candidate: best-guessed title + best-guessed artist
        // Secondary: swap — treat first segment of video title as artist (common "Artist - Song" format)
        // Tertiary: full video title as-is, no artist constraint
        const t1 = titleCandidatesForSpotify[0]  || videoTitle;
        const a1 = artistCandidatesForSpotify[0] || videoAuthor;
        const t2 = titleCandidatesForSpotify[1]  || '';
        const a2 = artistCandidatesForSpotify[1] || a1;
        // Also try the segments swapped: first segment as artist, rest as title
        // (handles "Artista - Música" where author is a distributor/label)
        const titleSegments = cleanTitleDecorations(videoTitle).split(/[-–—|]/).map(s => s.trim()).filter(Boolean);
        const t3 = titleSegments.length >= 2 ? titleSegments.slice(1).join(' - ') : '';
        const a3 = titleSegments.length >= 2 ? titleSegments[0] : '';

        const params = new URLSearchParams({ title: t1, artist: a1 });
        if (t2) { params.set('title2', t2); params.set('artist2', a2); }
        if (t3 && t3 !== t1) { params.set('title3', t3); params.set('artist3', a3); }

        const spotifyRes = await fetch(`/api/spotify/track-info?${params}`);
        if (spotifyRes.ok) {
          const spotifyData = await spotifyRes.json();
          if (spotifyData?.ok) {
            spotifyInfo = spotifyData;
            if (spotifyData.key && (spotifyData.key_confidence || 0) >= 0.5) {
              spotifyKey = spotifyData.key;
            }
            if (spotifyData.bpm > 0 && (spotifyData.bpm_confidence || 0) >= 0.5) {
              spotifyBpm = spotifyData.bpm;
            }
            if (Array.isArray(spotifyData.sections) && spotifyData.sections.length > 0) {
              spotifySections = spotifyData.sections;
            }
          }
        }
      } catch (e) {
        // Spotify indisponível; segue com pipeline de áudio convencional
        console.warn('[spotify] track-info fetch error:', e.message);
      }
    }

    // Busca transcript com timestamps (normalizando unidade s/ms)
    let transcriptText = '';
    let transcriptEntries = [];
    let transcriptMeta = {};
    let transcriptNote = '';
    let lyricsText = '';
    let lyricsSource = '';
    let lyricsQueryUsed = '';
    let lyricsMeta = null;
    try {
      const transcriptRes = await fetch(`/api/transcript/${videoId}`);
      const transcriptPayload = await transcriptRes.json();
      if (!transcriptRes.ok) {
        const transcriptReason = transcriptPayload?.meta?.reason || 'TRANSCRIPT_ERROR';
        transcriptMeta = transcriptPayload?.meta || {};
        transcriptNote = `${transcriptReason}: ${transcriptPayload?.error || transcriptRes.status}`;
      } else {
        const normalizedTranscript = normalizeTranscriptPayload(transcriptPayload);
        transcriptEntries = normalizedTranscript.entries;
        transcriptMeta = normalizedTranscript.meta;
      }

      if (transcriptEntries.length > 0) {
        transcriptText = transcriptEntries
          .map(t => {
            return `[${formatTimestamp(t.offset_ms)}] ${t.text}`;
          })
          .join('\n');
        transcriptNote = `TRANSCRIPT_SOURCE: ${transcriptMeta.source || 'unknown'} | entries=${transcriptEntries.length} | confidence=${Number.isFinite(transcriptMeta.confidence) ? transcriptMeta.confidence : 'n/a'} | unit=${transcriptMeta.time_unit_detected || 'unknown'}`;
      } else if (!transcriptNote) {
        transcriptNote = 'TRANSCRIPT_UNAVAILABLE';
      }
    } catch (e) {
      transcriptNote = `TRANSCRIPT_FETCH_ERROR: ${e.message}`;
    }

    const transcriptConfidence = scoreTranscriptQuality(transcriptEntries, transcriptMeta.confidence);
    const hasUsableTranscript = transcriptConfidence >= 0.55;

    // Extract audio analysis from backend if available (fallback when Spotify is unavailable)
    const audioAnalysis = transcriptMeta?.audio_analysis || null;
    const inferredStructureFromAudio = spotifySections || transcriptMeta?.inferred_structure || null;
    const videoDurationSec = Number.isFinite(transcriptMeta?.video_duration_sec)
      ? transcriptMeta.video_duration_sec
      : (spotifyInfo?.spotifyTrack?.duration_ms ? spotifyInfo.spotifyTrack.duration_ms / 1000 : 0);

    // Use Spotify key/bpm as primary source; fall back to librosa audio analysis
    let audioKey = spotifyKey || '';
    let audioBpm = spotifyBpm || 0;
    if (!audioKey || !audioBpm) {
      if (audioAnalysis) {
        if (!audioKey && audioAnalysis.key && typeof audioAnalysis.key === 'string' && (audioAnalysis.key_confidence || 0) >= 0.4) {
          audioKey = audioAnalysis.key;
        }
        if (!audioBpm && audioAnalysis.bpm > 0 && (audioAnalysis.bpm_confidence || 0) >= 0.4) {
          audioBpm = audioAnalysis.bpm;
        }
      }
    }

    // Busca letra oficial com variações de título/artista, escolhendo o melhor match em vez do primeiro hit
    try {
      const titleCandidates = buildTitleCandidates(videoTitle, videoAuthor);
      const artistCandidates = buildArtistCandidates(videoAuthor, videoTitle);
      const fallbackTitle = videoTitle ? [videoTitle] : [];
      const fallbackArtist = videoAuthor ? [videoAuthor] : [];
      const allTitles = dedupeStrings([...titleCandidates, ...fallbackTitle]);
      const allArtists = dedupeStrings([...artistCandidates, ...fallbackArtist]);
      const candidatePairs = dedupeStrings(
        allArtists.flatMap(artistCandidate =>
          allTitles.map(titleCandidate => `${artistCandidate}\u0000${titleCandidate}`)
        )
      ).map(entry => {
        const [artistCandidate, titleCandidate] = entry.split('\u0000');
        return { artistCandidate, titleCandidate };
      });

      let bestLyricsCandidate = null;
      for (const { artistCandidate, titleCandidate } of candidatePairs) {
        if (!artistCandidate || !titleCandidate) continue;
        const lyricsRes = await fetch(`/api/lyrics?artist=${encodeURIComponent(artistCandidate)}&title=${encodeURIComponent(titleCandidate)}`);
        if (!lyricsRes.ok) continue;
        const lyricsData = await lyricsRes.json();
        if (!lyricsData?.lyrics) continue;

        const reliability = computeLyricsReliability({
          lyricsText: lyricsData.lyrics,
          lyricsMeta: lyricsData,
          videoTitle,
          videoAuthor,
          hasUsableTranscript,
        });
        const candidate = {
          lyrics: lyricsData.lyrics,
          meta: {
            ...lyricsData,
            requested_artist: lyricsData.requested_artist || artistCandidate,
            requested_title: lyricsData.requested_title || titleCandidate,
            query_used: `${artistCandidate} / ${titleCandidate}`,
            quality_score: Number(reliability.quality.toFixed(2)),
            match_score: Number(reliability.match.toFixed(2)),
            reliability_score: Number(reliability.combined.toFixed(2)),
          },
          source: lyricsData.source || 'unknown',
          queryUsed: `${artistCandidate} / ${titleCandidate}`,
          combinedScore: reliability.combined,
          isStrong: reliability.isStrong,
        };

        if (!bestLyricsCandidate || candidate.combinedScore > bestLyricsCandidate.combinedScore) {
          bestLyricsCandidate = candidate;
        }
      }

      if (bestLyricsCandidate) {
        lyricsText = bestLyricsCandidate.lyrics;
        lyricsSource = bestLyricsCandidate.source;
        lyricsQueryUsed = bestLyricsCandidate.queryUsed;
        lyricsMeta = bestLyricsCandidate.meta;
      }
    } catch (e) {
      // segue sem letra oficial
    }

    const lyricsReliability = computeLyricsReliability({
      lyricsText,
      lyricsMeta,
      videoTitle,
      videoAuthor,
      hasUsableTranscript,
    });
    const officialLyricsConfidence = lyricsReliability.combined;
    const hasStrongOfficialLyrics = lyricsReliability.isStrong;
    const transcriptPriority = getTranscriptPriorityLevel(transcriptMeta, hasUsableTranscript);

    const sourceStrategy = hasStrongOfficialLyrics && !hasUsableTranscript
      ? 'lyrics_only_inference'
      : transcriptPriority === 'high'
      ? 'transcript_priority'
      : hasStrongOfficialLyrics
      ? 'official_lyrics_priority'
      : hasUsableTranscript
      ? 'transcript_priority'
      : 'low_confidence_transcript';
    const reviewRequired = sourceStrategy === 'low_confidence_transcript' || sourceStrategy === 'lyrics_only_inference';
    const tags = reviewRequired
      ? [sourceStrategy === 'lyrics_only_inference' ? 'review_estimated_structure' : 'review_low_confidence']
      : [];

    console.log(
      '[source-strategy]',
      sourceStrategy,
      '| [transcript] entries:',
      transcriptEntries.length,
      '| confidence:',
      transcriptConfidence.toFixed(2),
      '| [lyrics] length:',
      lyricsText.length,
      '| confidence:',
      officialLyricsConfidence.toFixed(2),
      '| match:',
      lyricsReliability.match.toFixed(2),
      '| source:',
      lyricsSource || 'none'
    );

    const sourcePolicySection = `
ESTRATEGIA_DE_FONTE: ${sourceStrategy}
- OFFICIAL_LYRICS_CONFIDENCE: ${officialLyricsConfidence.toFixed(2)}
- OFFICIAL_LYRICS_MATCH: ${lyricsReliability.match.toFixed(2)}
- TRANSCRIPT_CONFIDENCE: ${transcriptConfidence.toFixed(2)}
- OFFICIAL_LYRICS_SOURCE: ${lyricsSource || 'none'}
- OFFICIAL_LYRICS_QUERY_USED: ${lyricsQueryUsed || 'none'}
- OFFICIAL_LYRICS_MATCHED_TITLE: ${lyricsMeta?.matched_title || 'none'}
- OFFICIAL_LYRICS_MATCHED_ARTIST: ${lyricsMeta?.matched_artist || 'none'}
- TRANSCRIPT_PRIORITY: ${transcriptPriority}
- SPOTIFY_KEY: ${spotifyKey || 'none'}
- SPOTIFY_BPM: ${spotifyBpm || 'none'}
- SPOTIFY_TRACK_ID: ${spotifyInfo?.trackId || 'none'}
- SPOTIFY_SECTIONS_COUNT: ${spotifySections ? spotifySections.length : 0}
`;

    const trustedOfficialLyricsText = hasStrongOfficialLyrics ? lyricsText : '';
    const lyricsSection = trustedOfficialLyricsText
      ? `LETRA OFICIAL DA MÚSICA (prioridade canônica para o texto cantado):\n${lyricsText}`
      : 'LETRA OFICIAL DA MÚSICA: indisponível ou não confiável o suficiente para uso automático';

    const transcriptSectionRaw = transcriptText
      ? `TRANSCRIÇÃO REAL DO VÍDEO COM TIMESTAMPS (use para marcar tempo e falas espontâneas):\n${transcriptText}`
      : 'TRANSCRIÇÃO DO VÍDEO: indisponível';

    // Inclui nota sobre o estado do transcript (disponível / erro / fallback)
    const transcriptStatusSection = transcriptNote ? `\nTRANSCRIPT_STATUS: ${transcriptNote}` : '';
    const transcriptSection = `${transcriptStatusSection}\n\n${sourcePolicySection}\n${transcriptSectionRaw}\n\n${lyricsSection}`;

    const shouldInferStructureFromLyricsOnly = hasStrongOfficialLyrics && !hasUsableTranscript;
    const prompt = `Você é um especialista em música gospel/worship. Analise os dados abaixo e monte a estrutura EXATA da música como ela aparece no vídeo, identificando cada seção (Introdução instrumental, Verso, Pré-Refrão, Refrão, Ponte, Interlúdio, Solo de guitarra/teclado, Ministração falada, Encerramento, etc.).

Título: ${videoTitle}
Artista: ${videoAuthor}
${transcriptSection}

Instruções obrigatórias:
- PRIORIDADE 1 (quando existir): use a LETRA OFICIAL como texto canônico das partes cantadas.
- PRIORIDADE 2: use a TRANSCRIÇÃO para timestamps e para trechos falados/ministração que não estiverem na letra oficial.
- Se a confiabilidade da letra oficial estiver baixa, não use a letra como fonte canônica.
- Se letra oficial e transcrição divergirem em uma palavra, prefira a letra oficial para partes cantadas.
- Se não houver letra oficial, use somente trechos explicitamente presentes na transcrição; não invente palavras.
- Use os timestamps da transcrição para definir start_time e end_time de cada seção.
- Se houver silêncio ou ausência de letra por mais de 10 segundos, marque como Introdução, Solo, Interlúdio ou Encerramento instrumental.
- Se um trecho estiver incerto, deixe lyrics vazio nessa seção e explique em notes.
- Identifique o tom (key) com base nos acordes da cifra que você vai gerar — o tom deve ser consistente com o primeiro acorde ou acorde tonal predominante da cifra.
- Identifique o BPM aproximado com base no seu conhecimento da música.
- Não classifique blocos longos repetidos automaticamente como Refrão; diferencie Verso, Pré-Refrão e Refrão pela função musical.
- Use Refrão apenas para o gancho principal mais estável, memorável e recorrente da música.
- Use Pré-Refrão para blocos de preparação que conduzem a outro bloco mais resolutivo.
- Use Ministração falada somente quando houver evidência clara de fala espontânea, exortação, oração ou texto não métrico; não use Ministração falada para blocos cantados repetidos.
- Se dois blocos diferentes aparecerem em sequência e ambos se repetirem, não os chame de Refrão sem justificar funcionalmente nas notes.
${shouldInferStructureFromLyricsOnly ? `
- MODO ESPECIAL: não há transcript disponível, mas a letra oficial é confiável.
- Neste modo, você DEVE inferir as categorias estruturais a partir da repetição e progressão da letra: Verso, Pré-Refrão, Refrão, Ponte, Ministração falada, Introdução, Interlúdio e Encerramento.
- Evite nomes genéricos como "Parte 1", "Parte 2", "Parte 3".
- Se um bloco se repete literalmente ou com pequenas variações e aparenta ser o gancho principal, rotule como Refrão.
- Se um bloco novo conduz para um refrão recorrente, rotule como Verso ou Pré-Refrão conforme a função lírica.
- Se houver trecho declarativo/exortativo fora do padrão principal perto do meio ou fim, considere Ponte ou Ministração falada conforme o conteúdo.
- Como não há timestamps reais, você pode ESTIMAR tempos coerentes e progressivos, mas precisa deixar claro em notes que são estimados.
- Só use Introdução, Interlúdio ou Encerramento instrumental se fizer sentido estrutural; nesses casos deixe lyrics vazio.
- Se não houver evidência suficiente para uma categoria muito específica, prefira Verso, Refrão, Ponte ou Encerramento em vez de "Parte N".
` : ''}

Retorne APENAS um JSON válido (sem markdown, sem texto adicional):
{
  "title": "...",
  "artist": "...",
  "key": "...",
  "bpm": 0,
  "duration": "...",
  "structure": [
    {"section": "Introdução", "start_time": "0:00", "end_time": "0:30", "lyrics": "", "notes": "instrumental"}
  ],
  "chords": "cifra completa no estilo Cifra Club"
}`;

    const schema = {
      type: "object",
      properties: {
        title: { type: "string" },
        artist: { type: "string" },
        key: { type: "string" },
        bpm: { type: "number" },
        duration: { type: "string" },
        structure: {
          type: "array",
          items: {
            type: "object",
            properties: {
              section: { type: "string" },
              start_time: { type: "string" },
              end_time: { type: "string" },
              lyrics: { type: "string" },
              notes: { type: "string" }
            }
          }
        },
        chords: { type: "string" }
      }
    };

    const preferredLlmModel = shouldInferStructureFromLyricsOnly
      ? (import.meta.env.VITE_LYRICS_ONLY_LLM_MODEL || import.meta.env.VITE_STRUCTURE_LLM_MODEL || import.meta.env.VITE_GEMINI_MODEL || 'gpt-4o')
      : (import.meta.env.VITE_STRUCTURE_LLM_MODEL || import.meta.env.VITE_GEMINI_MODEL || 'gpt-4o');

    let result;
    setStep('transcribing');
    try {
      if (import.meta.env.VITE_USE_GEMINI === 'true') {
        result = await invokeGemini({ prompt, model: preferredLlmModel });
      } else {
        result = await base44.integrations.Core.InvokeLLM({
          prompt,
          add_context_from_internet: false,
          response_json_schema: schema,
          model: shouldInferStructureFromLyricsOnly
            ? (import.meta.env.VITE_LYRICS_ONLY_LLM_MODEL || import.meta.env.VITE_STRUCTURE_LLM_MODEL || 'claude_sonnet_4_6')
            : (import.meta.env.VITE_STRUCTURE_LLM_MODEL || 'claude_sonnet_4_6'),
        });
      }
    } catch (err) {
      if (shouldInferStructureFromLyricsOnly) {
        result = {
          title: videoTitle || 'Música sem título',
          artist: videoAuthor || '',
          key: '',
          bpm: 0,
          duration: '',
          structure: buildStructureFromOfficialLyrics(lyricsText),
          chords: '',
        };
      } else {
        toast.error(`Erro ao processar: ${err.message}`);
        setIsProcessing(false);
        setStep('idle');
        return;
      }
    }

    setStep('saving');

    // garante que result é objeto
    const parsed = normalizeLlmResult(result);

    // Inferência de tonalidade a partir da cifra: tenta heurística baseada em
    // distribuição de acordes (mais robusta que pegar só o primeiro acorde).
    const extractKeyFromChords = (chords) => {
      if (!chords) return '';
      const firstChord = chords.match(/\[(?:Intro|Vers|Refr|Ponte)[^\]]*\]\s*\n([A-G][#b]?m?)/i);
      if (firstChord) return firstChord[1];
      const anyChord = chords.match(/^([A-G][#b]?m?)/m);
      return anyChord ? anyChord[1] : '';
    };

    const noteToPc = (n) => {
      if (!n) return null;
      const map = { 'C':0,'C#':1,'Db':1,'D':2,'D#':3,'Eb':3,'E':4,'F':5,'F#':6,'Gb':6,'G':7,'G#':8,'Ab':8,'A':9,'A#':10,'Bb':10,'B':11 };
      const normalized = n.toUpperCase().replace(/M$|M(?![A-Z])$/,'');
      return map[normalized] ?? null;
    };

    const inferKeyFromChords = (chords) => {
      if (!chords) return '';
      // extract chord roots like G#m, F#, E -> G#, F#, E
      const tokens = (chords || '').match(/[A-G](?:#|b)?/g) || [];
      if (!tokens.length) return '';
      const pcs = tokens.map(t => noteToPc(t)).filter(x => x !== null);
      if (!pcs.length) return '';

      // major and minor scale templates (pitch classes relative to tonic)
      const majorTemplate = [0,2,4,5,7,9,11];
      const minorTemplate = [0,2,3,5,7,8,10];

      const scoreFor = (tonicPc, template) => {
        let score = 0;
        for (const pc of pcs) {
          const rel = (pc - tonicPc + 12) % 12;
          if (template.includes(rel)) score += 1;
        }
        return score;
      };

      // test all 12 tonics for major and minor
      let best = { key: 0, score: -1, mode: 'maj' };
      for (let tonic = 0; tonic < 12; tonic++) {
        const majScore = scoreFor(tonic, majorTemplate);
        if (majScore > best.score) best = { key: tonic, score: majScore, mode: 'maj' };
        const minScore = scoreFor(tonic, minorTemplate);
        if (minScore > best.score) best = { key: tonic, score: minScore, mode: 'min' };
      }

      const pcToName = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];
      if (best.score <= 0) return extractKeyFromChords(chords);
      const tonicName = pcToName[best.key];
      return best.mode === 'min' ? `${tonicName}m` : tonicName;
    };

    // Priority for key: audio analysis > LLM > chord inference
    let detectedKey = parsed.key && parsed.key.length <= 3 ? parsed.key : '';
    if (!detectedKey && audioKey) {
      detectedKey = audioKey;
    }
    if (!detectedKey) {
      detectedKey = inferKeyFromChords(parsed.chords) || extractKeyFromChords(parsed.chords) || '';
    }

    // Priority for BPM: audio analysis > LLM
    let detectedBpm = parsed.bpm > 0 ? parsed.bpm : 0;
    if (!detectedBpm && audioBpm > 0) {
      detectedBpm = audioBpm;
    }

    const reliableTextSource = hasStrongOfficialLyrics || hasUsableTranscript;
    const parsedStructure = Array.isArray(parsed.structure) ? parsed.structure.filter(Boolean) : [];
    let sanitizedStructure = parsedStructure.map((section) => {
      if (typeof section !== 'object' || !section) return section;
      if (reliableTextSource) return section;

      const note = String(section.notes || '').trim();
      const fallbackNote = 'Sem fonte textual confiável (sem legenda e sem letra oficial).';
      return {
        ...section,
        lyrics: '',
        notes: note ? `${note} | ${fallbackNote}` : fallbackNote,
      };
    });
    const preserveStructure = (nextStructure, fallbackStructure) => {
      const safeNext = Array.isArray(nextStructure) ? nextStructure.filter(Boolean) : [];
      return safeNext.length ? safeNext : fallbackStructure;
    };

    if (hasStrongOfficialLyrics && shouldInferStructureFromLyricsOnly) {
      sanitizedStructure = sanitizeLyricsOnlyStructure(sanitizedStructure, lyricsText, videoDurationSec * 1000);
    }
    const shouldAlignOfficialLyrics = hasStrongOfficialLyrics && transcriptPriority !== 'high';
    if (shouldAlignOfficialLyrics) {
      sanitizedStructure = alignStructureLyricsWithOfficial(sanitizedStructure, lyricsText);
    }
    if (sanitizedStructure.length) {
      sanitizedStructure = reconcileStructureSectionLabels(sanitizedStructure);
    }
    if (hasStrongOfficialLyrics && transcriptPriority === 'high') {
      const reconciledStructure = sanitizedStructure;
      sanitizedStructure = preserveStructure(
        mergeRecurringAdjacentUnits(sanitizedStructure),
        reconciledStructure
      );
      sanitizedStructure = preserveStructure(
        relabelStructureWithTranscriptAndLyrics(sanitizedStructure, lyricsText),
        sanitizedStructure
      );
      sanitizedStructure = preserveStructure(
        mergeAttachedShortChoruses(sanitizedStructure),
        sanitizedStructure
      );
    }
    if (hasStrongOfficialLyrics && transcriptPriority === 'high') {
      sanitizedStructure = sanitizedStructure.map((section) => {
        if (typeof section !== 'object' || !section) return section;
        if (!sectionSupportsOfficialLyrics(section.section)) return section;

        const currentLyrics = String(section.lyrics || '').trim();
        if (!currentLyrics) return section;
        if (!sectionMatchesOfficial(lyricsText, currentLyrics)) return section;
        return section;
      });
    }
    if (hasStrongOfficialLyrics && shouldInferStructureFromLyricsOnly && !sanitizedStructure.length) {
      sanitizedStructure = buildStructureFromOfficialLyrics(lyricsText, videoDurationSec * 1000);
    }
    if (!sanitizedStructure.length && hasStrongOfficialLyrics && transcriptPriority === 'high') {
      sanitizedStructure = buildStructureFromOfficialLyricsWithTranscriptTiming(lyricsText, transcriptEntries, videoDurationSec * 1000);
      sanitizedStructure = reconcileStructureSectionLabels(sanitizedStructure);
    }
    if (!sanitizedStructure.length && inferredStructureFromAudio?.length) {
      sanitizedStructure = reconcileStructureSectionLabels(inferredStructureFromAudio);
    }
    if (!sanitizedStructure.length && parsedStructure.length) {
      sanitizedStructure = reconcileStructureSectionLabels(parsedStructure);
    }
    if (!sanitizedStructure.length && (transcriptEntries.length || videoDurationSec > 0)) {
      sanitizedStructure = reconcileStructureSectionLabels(
        buildStructureFromTranscriptFallback(transcriptEntries, videoDurationSec * 1000)
      );
    }
    if (!sanitizedStructure.length) {
      sanitizedStructure = buildEmergencyStructure();
    }
    sanitizedStructure = sanitizedStructure
      .filter(Boolean)
      .map((section, index) => normalizeStructureSection(section, index));

    // Duration fallback: use video duration if parsed.duration is empty
    let detectedDuration = parsed.duration || '';
    if (!detectedDuration && videoDurationSec > 0) {
      const mins = Math.floor(videoDurationSec / 60);
      const secs = Math.round(videoDurationSec % 60);
      detectedDuration = `${mins}:${String(secs).padStart(2, '0')}`;
    }

    const songData = {
      title: parsed.title || videoTitle || 'Música sem título',
      artist: parsed.artist || videoAuthor || '',
      youtube_url: url,
      thumbnail_url: thumbnailUrl || '',
      key: detectedKey || '',
      bpm: detectedBpm || parsed.bpm || 0,
      duration: detectedDuration,
      original_structure: sanitizedStructure,
      edited_structure: [],
      chords: parsed.chords || '',
      status: 'ready',
      tags,
      source_strategy: sourceStrategy,
      review_required: reviewRequired,
      transcript_meta: {
        ...transcriptMeta,
        status: transcriptEntries.length > 0 ? 'available' : 'unavailable',
        note: transcriptNote,
      },
      lyrics_meta: lyricsMeta ? {
        ...lyricsMeta,
        accepted_as_official: hasStrongOfficialLyrics,
        query_used: lyricsQueryUsed || lyricsMeta.query_used || '',
      } : null,
      audio_analysis: audioAnalysis || null,
      spotify_info: spotifyInfo ? {
        trackId     : spotifyInfo.trackId,
        bpm         : spotifyInfo.bpm,
        key         : spotifyInfo.key,
        key_confidence: spotifyInfo.key_confidence,
        bpm_confidence: spotifyInfo.bpm_confidence,
        time_signature: spotifyInfo.time_signature,
        track       : spotifyInfo.spotifyTrack,
        sections_count: (spotifyInfo.sections || []).length,
      } : null,
    };

    try {
      const existingSongs = await base44.entities.Song.list();
      const existingSong = existingSongs.find(song => song.youtube_url === url);
      const created = existingSong
        ? await base44.entities.Song.update(existingSong.id, songData)
        : await base44.entities.Song.create(songData);
      if (!created?.id) {
        throw new Error('Não foi possível confirmar o ID da música salva.');
      }

      queryClient.invalidateQueries({ queryKey: ['songs'] });
      toast.success(existingSong
        ? `"${songData.title}" atualizada com sucesso!`
        : `"${songData.title}" adicionada com sucesso!`
      );
      setIsProcessing(false);
      setStep('idle');
      navigate(`/songs/${created.id}`);
    } catch (saveErr) {
      toast.error(`Falha ao salvar música: ${saveErr.message}`);
      setIsProcessing(false);
      setStep('idle');
    }
  };

  return (
    <div className="max-w-2xl mx-auto space-y-6">
      <motion.div initial={{ opacity: 0, y: -20 }} animate={{ opacity: 1, y: 0 }}>
        <h1 className="text-2xl md:text-3xl font-heading font-bold">Adicionar Música</h1>
        <p className="text-muted-foreground mt-1">Cole o link do YouTube para analisar automaticamente a estrutura</p>
      </motion.div>

      <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.1 }}>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-lg">
              <Youtube className="w-5 h-5 text-destructive" /> Link do YouTube
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label>URL do Vídeo</Label>
              <Input
                placeholder="https://www.youtube.com/watch?v=..."
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                disabled={isProcessing}
              />
            </div>

            {thumbnailUrl && (
              <div className="rounded-lg overflow-hidden border border-border">
                <img src={thumbnailUrl} alt="Thumbnail" className="w-full aspect-video object-cover" />
              </div>
            )}

            <Button
              onClick={handleProcess}
              disabled={!url.trim() || isProcessing}
              className="w-full gap-2"
              size="lg"
            >
              {isProcessing ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  {step === 'analyzing' && 'Analisando vídeo...'}
                  {step === 'transcribing' && 'Transcrevendo estrutura...'}
                  {step === 'saving' && 'Salvando música...'}
                </>
              ) : (
                <>
                  <Sparkles className="w-4 h-4" /> Processar Música
                </>
              )}
            </Button>
          </CardContent>
        </Card>
      </motion.div>

      {isProcessing && (
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
          <Card className="border-primary/20 bg-primary/5">
            <CardContent className="p-6 text-center space-y-3">
              <div className="flex justify-center">
                <div className="w-16 h-16 rounded-full bg-primary/10 flex items-center justify-center">
                  <Music className="w-8 h-8 text-primary animate-pulse" />
                </div>
              </div>
              <h3 className="font-heading font-semibold">Processando sua música</h3>
              <p className="text-sm text-muted-foreground">
                Estamos analisando o vídeo, identificando a estrutura, tonalidade, BPM e cifras. Isso pode levar alguns segundos...
              </p>
              <div className="flex justify-center gap-1">
                {[0, 1, 2].map(i => (
                  <motion.div
                    key={i}
                    className="w-2 h-2 rounded-full bg-primary"
                    animate={{ scale: [1, 1.5, 1] }}
                    transition={{ repeat: Infinity, delay: i * 0.2, duration: 0.8 }}
                  />
                ))}
              </div>
            </CardContent>
          </Card>
        </motion.div>
      )}
    </div>
  );
}
