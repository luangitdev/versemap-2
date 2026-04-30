#!/usr/bin/env python3
"""
Microservice: analyze audio file and return estimated key and bpm.
POST /analyze
 - multipart form file: 'file'
 - or form/json field 'path' pointing to a local wav file

Responses:
  { key, key_confidence, bpm, bpm_confidence }

Requires: flask, librosa, soundfile, numpy
"""
from flask import Flask, request, jsonify
import tempfile
import os
import numpy as np
import warnings

# Backend selection: set env var `AUDIO_ANALYZER_BACKEND=essentia` to prefer Essentia.
USE_ESSENTIA = os.environ.get('AUDIO_ANALYZER_BACKEND', '').lower() == 'essentia' or os.environ.get('USE_ESSENTIA', '').lower() == 'true'

try:
    if USE_ESSENTIA:
        # Import essentia lazily when requested; if it fails we'll fallback to librosa below.
        import essentia.standard as es
        _ESSENTIA_AVAILABLE = True
    else:
        _ESSENTIA_AVAILABLE = False
except Exception:
    _ESSENTIA_AVAILABLE = False

try:
    import librosa
except Exception:
    if not _ESSENTIA_AVAILABLE:
        raise
    librosa = None

app = Flask(__name__)

PITCH_NAMES = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B']

def analyze_file_with_librosa(path):
    y, sr = librosa.load(path, sr=16000, mono=True)

    # BPM estimation: generate tempo candidates and score them by onset alignment.
    try:
        onset_env = librosa.onset.onset_strength(y=y, sr=sr)
        # candidate tempos from librosa (may return harmonics)
        tempos = librosa.beat.tempo(onset_envelope=onset_env, sr=sr, aggregate=None)
        # fallback candidate from beat_track
        try:
            tempo_bt, _ = librosa.beat.beat_track(y=y, sr=sr)
            tempos = np.concatenate([tempos, np.array([tempo_bt])]) if tempos.size else np.array([tempo_bt])
        except Exception:
            pass

        # detect onset event times (seconds)
        try:
            onset_times = librosa.frames_to_time(librosa.onset.onset_detect(onset_envelope=onset_env, sr=sr), sr=sr)
        except Exception:
            onset_times = np.array([])

        # Build candidate set and normalize into reasonable human tempo range
        candidates = set()
        for t in np.atleast_1d(tempos):
            if not np.isfinite(t) or t <= 0:
                continue
            val = float(t)
            # fold up/down by factors of 2 to bring into 40-200 BPM
            while val < 40:
                val *= 2.0
            while val > 200:
                val /= 2.0
            # also include octave neighbors
            candidates.add(round(val, 3))
            candidates.add(round(val / 2.0, 3))
            candidates.add(round(val * 2.0, 3))

        # If no candidates, fallback to a generic beat_track estimate
        if not candidates:
            try:
                tempo_bt, _ = librosa.beat.beat_track(y=y, sr=sr)
                candidates.add(float(round(tempo_bt, 3)))
            except Exception:
                pass

        # Scoring: how well onsets align to a regular grid of period = 60/BPM
        def score_candidate(bpm_cand):
            if onset_times.size == 0:
                return 0.0
            period = 60.0 / bpm_cand
            # compute distance to nearest grid for each onset
            dists = np.minimum(np.mod(onset_times, period), period - np.mod(onset_times, period))
            # normalized mean distance (0 best, period/2 worst)
            norm = np.mean(dists) / (period / 2.0 + 1e-9)
            # score higher when mean distance is small
            return max(0.0, 1.0 - norm)

        best_bpm = 0.0
        best_score = -1.0
        for cand in candidates:
            if cand <= 0:
                continue
            s = score_candidate(cand)
            # prefer tempos in common musical range 60-160
            range_bonus = 1.0 if 60 <= cand <= 160 else 0.8
            final_score = s * range_bonus
            if final_score > best_score:
                best_score = final_score
                best_bpm = cand

        bpm = float(round(float(best_bpm or 0.0), 2))

        # If best BPM is high (likely double-time), test its half tempo and prefer it
        try:
            half = best_bpm / 2.0
            if 40.0 <= half <= 160.0:
                half_score = score_candidate(half)
                # prefer half tempo if its alignment is close to the best (>=75%)
                if half_score >= (best_score * 0.75):
                    bpm = float(round(float(half), 2))
                    best_score = half_score
        except Exception:
            pass

        # Confidence: combine onset-envelope peakiness with alignment score
        max_onset = float(np.max(onset_env)) if onset_env.size else 0.0
        mean_onset = float(np.mean(onset_env)) if onset_env.size else 0.0
        peakiness = 0.0
        if max_onset > 0:
            peakiness = max(0.0, min(1.0, (max_onset / (mean_onset + 1e-9) - 1.0) / 8.0))
        bpm_confidence = float(round(max(0.0, min(1.0, best_score * 0.9 + peakiness * 0.1)), 3))
    except Exception:
        bpm = 0.0
        bpm_confidence = 0.0

    # Key estimation: use harmonic component + chroma + Krumhansl-Schmuckler templates
    try:
        y_harmonic = librosa.effects.harmonic(y)
        # prefer CQT chroma for pitch stability
        chroma = librosa.feature.chroma_cqt(y=y_harmonic, sr=sr)
        chroma_mean = np.mean(chroma, axis=1)
        if np.allclose(chroma_mean, 0):
            raise RuntimeError('empty chroma')
        chroma_norm = chroma_mean / (np.linalg.norm(chroma_mean) + 1e-9)

        # Krumhansl major/minor profiles (normalized)
        major_profile = np.array([6.35,2.23,3.48,2.33,4.38,4.09,2.52,5.19,2.39,3.66,2.29,2.88], dtype=float)
        minor_profile = np.array([6.33,2.68,3.52,5.38,2.60,3.53,2.54,4.75,3.98,2.69,3.34,3.17], dtype=float)
        major_profile /= np.linalg.norm(major_profile)
        minor_profile /= np.linalg.norm(minor_profile)

        best = {'score': -9.0, 'root': 0, 'mode': 'maj'}
        for root in range(12):
            rot = np.roll(chroma_norm, -root)
            maj_score = float(np.dot(rot, major_profile))
            min_score = float(np.dot(rot, minor_profile))
            if maj_score > best['score']:
                best = {'score': maj_score, 'root': root, 'mode': 'maj'}
            if min_score > best['score']:
                best = {'score': min_score, 'root': root, 'mode': 'min'}

        key_confidence = float(max(0.0, min(1.0, best['score'])))
        key = PITCH_NAMES[best['root']] + ('' if best['mode'] == 'maj' else 'm')
    except Exception:
        key = ''
        key_confidence = 0.0

    return {
        'key': key,
        'key_confidence': float(round(key_confidence, 3)),
        'bpm': float(bpm),
        'bpm_confidence': float(round(bpm_confidence, 3)),
    }


def analyze_file_with_essentia(path):
    if not _ESSENTIA_AVAILABLE:
        raise RuntimeError('Essentia backend requested but essentia is not available. Install Essentia or unset AUDIO_ANALYZER_BACKEND.')

    # Load audio (Essentia returns float32 numpy array)
    loader = es.MonoLoader(filename=path, sampleRate=16000)
    y = loader()
    sr = 16000

    # Rhythm / BPM estimation using RhythmExtractor2013
    bpm = 0.0
    bpm_confidence = 0.0
    try:
        rhythm = es.RhythmExtractor2013(method='multifeature')
        res = rhythm(y)
        # RhythmExtractor2013 typically returns a tuple where first element is bpm
        # and one of the returned items contains beat positions — we try to extract robustly.
        if isinstance(res, (list, tuple)) and len(res) >= 1:
            try:
                bpm = float(res[0])
            except Exception:
                bpm = 0.0
        # Confidence: try to find a confidence value in the result
        for v in res:
            if isinstance(v, (float,)) and 20.0 < v < 400.0 and abs(v - bpm) > 1e-6:
                # ignore other numeric values that aren't confidence
                pass
        # crude confidence: if bpm > 0
        bpm_confidence = 0.8 if bpm > 0 else 0.0
    except Exception:
        bpm = 0.0
        bpm_confidence = 0.0

    # Key estimation using KeyExtractor
    try:
        key_ex = es.KeyExtractor()
        kres = key_ex(y)
        # KeyExtractor may return tuple (key, scale, strength) or dict-like; attempt to parse
        key = ''
        key_confidence = 0.0
        if isinstance(kres, (list, tuple)) and len(kres) >= 1:
            # first element often a string like 'C major' or 'A minor'
            candidate = kres[0]
            if isinstance(candidate, str) and candidate:
                # normalize to single-letter + optional 'm'
                parts = candidate.split()
                root = parts[0].upper() if parts else ''
                mode = parts[1].lower() if len(parts) > 1 else 'maj'
                key = root + ('' if mode.startswith('maj') else 'm')
        elif isinstance(kres, dict):
            root = kres.get('key', '')
            mode = kres.get('scale', '')
            key = (root or '') + ('' if (mode or '').startswith('major') else 'm')
        # strength/confidence
        if isinstance(kres, (list, tuple)) and len(kres) >= 3:
            try:
                key_confidence = float(kres[2])
            except Exception:
                key_confidence = 0.0
        else:
            key_confidence = 0.0 if not key else 0.8
    except Exception:
        key = ''
        key_confidence = 0.0

    return {
        'key': key,
        'key_confidence': float(round(key_confidence, 3)),
        'bpm': float(round(bpm, 2)),
        'bpm_confidence': float(round(bpm_confidence, 3)),
    }


def analyze_file(path):
    # Prefer Essentia when available/configured, otherwise fallback to librosa implementation.
    if USE_ESSENTIA and _ESSENTIA_AVAILABLE:
        try:
            return analyze_file_with_essentia(path)
        except Exception as e:
            warnings.warn(f'Essentia analysis failed, falling back to librosa: {e}')
    # Fallback
    return analyze_file_with_librosa(path)


@app.route('/analyze', methods=['POST'])
def analyze():
    # accept multipart upload 'file' or form/json 'path' to local wav
    if 'file' in request.files:
        f = request.files['file']
        tmp = tempfile.NamedTemporaryFile(delete=False, suffix='.wav')
        try:
            f.save(tmp.name)
            tmp.close()
            result = analyze_file(tmp.name)
        finally:
            try:
                os.unlink(tmp.name)
            except Exception:
                pass
        return jsonify(result)

    data_path = None
    if request.form and request.form.get('path'):
        data_path = request.form.get('path')
    elif request.is_json:
        data_path = (request.get_json() or {}).get('path')

    if data_path and os.path.exists(data_path):
        return jsonify(analyze_file(data_path))

    return jsonify({'error': 'no file uploaded and path not provided or not found'}), 400


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', '-H', default='0.0.0.0')
    parser.add_argument('--port', '-p', type=int, default=5001)
    args = parser.parse_args()
    app.run(host=args.host, port=args.port)
