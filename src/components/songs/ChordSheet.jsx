import React, { useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Guitar, AlignLeft, Code } from 'lucide-react';

/**
 * Parses the chord sheet text into sections, and each section into
 * alternating chord lines / lyric lines for styled rendering.
 * A line is considered a "chord line" if it contains mostly chord tokens
 * (words made of note letters + optional modifiers, no long words).
 */
function isChordLine(line) {
  if (!line.trim()) return false;
  // Chord pattern: starts with a capital note (A-G) optionally followed by modifiers
  const chordToken = /^[A-G](#|b)?(?:(m|maj|min|dim|aug|sus|add|M)?[0-9]*)(?:\/[A-G](#|b)?)?(?:\([^\)]+\))?$/;
  const tokens = line.trim().split(/\s+/).map(t => t.replace(/^[,\-]+|[,\-]+$/g, ''));
  if (tokens.length === 0) return false;
  const chordCount = tokens.filter(t => chordToken.test(t)).length;
  // Consider it a chord line if more than half tokens are chords.
  // Allow slightly longer tokens (for extensions like m7(b5)).
  return chordCount / tokens.length >= 0.5 && tokens.every(t => t.length <= 20);
}

function parseSections(text) {
  if (!text) return [];
  const lines = text.split('\n');
  const sections = [];
  let currentSection = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const sectionMatch = line.match(/^\[(.+)\]$/);

    if (sectionMatch) {
      if (currentSection) sections.push(currentSection);
      currentSection = { title: sectionMatch[1], blocks: [] };
      continue;
    }

    if (!currentSection) {
      currentSection = { title: null, blocks: [] };
    }

    // Group chord line + lyric line as a "block"
    const isChord = isChordLine(line);
    const nextLine = lines[i + 1];
    const nextIsLyric = nextLine !== undefined && !isChordLine(nextLine) && !nextLine.match(/^\[/);

    if (isChord && nextLine !== undefined && nextIsLyric) {
      currentSection.blocks.push({ type: 'chord-lyric', chords: line, lyrics: nextLine });
      i++; // skip next line as we consumed it
    } else if (isChord) {
      currentSection.blocks.push({ type: 'chord-only', chords: line });
    } else if (line.trim() === '') {
      currentSection.blocks.push({ type: 'spacer' });
    } else {
      currentSection.blocks.push({ type: 'lyric-only', lyrics: line });
    }
  }

  if (currentSection) sections.push(currentSection);
  return sections;
}

function ChordLyricLine({ chords, lyrics }) {
  // Prefer positional mapping: find chord token character indices and map
  // each token to the nearest word (by character position) in the lyrics line.
  const chordRegex = /([A-G](?:#|b)?(?:(?:m|maj|min|dim|aug|sus|add|M)?[0-9]*)?(?:\/[A-G](?:#|b)?)?(?:\([^\)]+\))?)/g;
  const tokens = [];
  if (chords) {
    let m;
    while ((m = chordRegex.exec(chords)) !== null) {
      tokens.push({ token: m[1], index: m.index });
      // avoid infinite loops on zero-length
      if (m.index === chordRegex.lastIndex) chordRegex.lastIndex++;
    }
  }

  const parts = (lyrics || '').split(/(\s+)/);
  const partStart = [];
  let acc = 0;
  for (let i = 0; i < parts.length; i++) {
    partStart[i] = acc;
    acc += parts[i].length;
  }

  // indexes of parts that are words (non-space)
  const wordParts = parts.map((p, i) => ({ p, i })).filter(x => x.p.trim().length > 0);

  const chordForPart = {};

  if (tokens.length && parts.length) {
    const chordsLen = Math.max(1, (chords || '').length);
    for (const t of tokens) {
      // Map token char index proportionally into lyrics char index
      const posRatio = Math.max(0, Math.min(1, t.index / chordsLen));
      const targetChar = Math.round(posRatio * Math.max(0, (lyrics || '').length - 1));

      // find nearest word part by start position
      let best = null;
      let bestDist = Infinity;
      for (const wp of wordParts) {
        const start = partStart[wp.i];
        const dist = Math.abs(start - targetChar);
        if (dist < bestDist) {
          bestDist = dist;
          best = wp.i;
        }
      }
      if (best !== null) chordForPart[best] = t.token;
    }
  } else {
    // fallback: sequential mapping
    const chordTokens = (chords || '').trim().split(/\s+/).filter(Boolean);
    const wordIndexes = wordParts.map(w => w.i);
    for (let i = 0; i < chordTokens.length; i++) {
      if (wordIndexes[i] === undefined) break;
      chordForPart[wordIndexes[i]] = chordTokens[i];
    }
  }

  return (
    <div className="mb-1 font-mono text-sm leading-snug">
      <div className="flex flex-wrap items-start gap-0">
        {parts.map((part, idx) => {
          if (part.trim() === '') return <span key={idx} className="whitespace-pre">{part}</span>;
          const chord = chordForPart[idx];
          return (
            <span key={idx} className="inline-block text-center align-top" style={{ minWidth: 20 }}>
              <div className="text-xs font-bold text-primary leading-none">{chord || '\u00A0'}</div>
              <div className="leading-tight text-foreground">{part}</div>
            </span>
          );
        })}
      </div>
    </div>
  );
}

function ChordOnlyLine({ chords }) {
  const tokens = (chords || '').trim().split(/\s+/).filter(Boolean);
  return (
    <div className="font-mono text-sm text-primary font-bold mb-1">
      <div className="flex flex-wrap items-center gap-2">
        {tokens.map((t, i) => (
          <span key={i} className="inline-block text-center" style={{ minWidth: 20 }}>
            {t}
          </span>
        ))}
      </div>
    </div>
  );
}

function LyricOnlyLine({ lyrics }) {
  return (
    <div className="font-mono text-sm whitespace-pre text-foreground mb-1">
      {lyrics}
    </div>
  );
}

export default function ChordSheet({ chords, songKey }) {
  const [rawMode, setRawMode] = useState(false);

  if (!chords) return null;

  const sections = parseSections(chords);

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between flex-wrap gap-2">
        <div className="flex items-center gap-2">
          <Guitar className="w-5 h-5 text-primary" />
          <CardTitle className="text-lg font-heading">Cifra</CardTitle>
          {songKey && <Badge variant="outline">Tom: {songKey}</Badge>}
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setRawMode(!rawMode)}
          className="gap-1 text-xs text-muted-foreground"
        >
          {rawMode ? <AlignLeft className="w-4 h-4" /> : <Code className="w-4 h-4" />}
          {rawMode ? 'Visualização' : 'Texto puro'}
        </Button>
      </CardHeader>
      <CardContent>
        {rawMode ? (
          <pre className="whitespace-pre-wrap font-mono text-sm leading-relaxed bg-muted/50 rounded-lg p-4 overflow-x-auto">
            {chords}
          </pre>
        ) : (
          <div className="overflow-x-auto">
            {sections.map((section, si) => (
              <div key={si} className="mb-6">
                {section.title && (
                  <div className="mb-3">
                    <span className="text-xs font-bold uppercase tracking-widest text-muted-foreground border border-border rounded px-2 py-0.5">
                      {section.title}
                    </span>
                  </div>
                )}
                <div className="pl-1">
                  {section.blocks.map((block, bi) => {
                    if (block.type === 'chord-lyric') {
                      return <ChordLyricLine key={bi} chords={block.chords} lyrics={block.lyrics} />;
                    }
                    if (block.type === 'chord-only') {
                      return <ChordOnlyLine key={bi} chords={block.chords} />;
                    }
                    if (block.type === 'lyric-only') {
                      return <LyricOnlyLine key={bi} lyrics={block.lyrics} />;
                    }
                    return <div key={bi} className="h-3" />;
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}