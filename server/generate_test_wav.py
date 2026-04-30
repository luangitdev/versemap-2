#!/usr/bin/env python3
"""Generate a short test WAV (beats + simple chord progression).
Usage: python server/generate_test_wav.py tmp/test.wav
"""
import sys
import math
import wave
import struct

def freq(n):
    return 440.0 * (2 ** ((n - 69) / 12.0))

def sine(f, t):
    return math.sin(2 * math.pi * f * t)

def write_wav(path, duration=8.0, sr=16000):
    samples = int(duration * sr)
    out = wave.open(path, 'w')
    out.setnchannels(1)
    out.setsampwidth(2)
    out.setframerate(sr)

    # chord roots (MIDI numbers): C4=60, G3=55, Am: A3=57
    chord_roots = [60, 57, 55, 60]
    bpm = 90
    beat_len = 60.0 / bpm

    frames = []
    for i in range(samples):
        t = i / sr
        # choose chord based on time
        chord_idx = int(t // (beat_len * 2)) % len(chord_roots)
        root = chord_roots[chord_idx]
        # simple triad
        freqs = [freq(root), freq(root+4), freq(root+7)]
        # add gentle envelope per beat
        beat_pos = (t % (beat_len * 2)) / (beat_len * 2)
        env = 0.2 + 0.8 * (1.0 - abs(beat_pos - 0.5) * 2)
        s = 0.0
        for f in freqs:
            s += 0.25 * sine(f, t)
        # add click on every beat
        click = 0.0
        if (t % beat_len) < 0.02:
            click = 0.3 * (1 - (t % 0.02) / 0.02)
        val = env * s + click
        # clamp
        val = max(-1.0, min(1.0, val))
        frames.append(struct.pack('<h', int(val * 32767)))

    out.writeframes(b''.join(frames))
    out.close()

if __name__ == '__main__':
    if len(sys.argv) < 2:
        print('Usage: generate_test_wav.py out.wav')
        sys.exit(1)
    outpath = sys.argv[1]
    write_wav(outpath)
    print('WAV written to', outpath)
