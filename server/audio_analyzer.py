#!/usr/bin/env python3
"""
Microservice: analyze audio file and return estimated key and bpm.
POST /analyze
 - multipart form file: 'file'
 - or form/json field 'path' pointing to a local wav file

Responses:
  { key, key_confidence, bpm, bpm_confidence }

Requires: flask, librosa, soundfile, numpy

Improvements over basic version:
- Ensemble key detection (chroma_cqt + chroma_stft + tempogram weighting)
- BPM estimation with onset + tempogram + beat tracking consensus
- Confidence calibration
- Worship/gospel tempo range heuristics
"""
from flask import Flask, request, jsonify
import tempfile
import os
import numpy as np
import warnings

# Backend selection: Essentia is used by default if available (much faster than librosa).
# Set AUDIO_ANALYZER_BACKEND=librosa to force librosa.
_FORCE_LIBROSA = os.environ.get('AUDIO_ANALYZER_BACKEND', '').lower() == 'librosa'

try:
    import essentia.standard as es
    _ESSENTIA_AVAILABLE = True
except Exception:
    _ESSENTIA_AVAILABLE = False

USE_ESSENTIA = _ESSENTIA_AVAILABLE and not _FORCE_LIBROSA

try:
    import librosa
except Exception:
    if not _ESSENTIA_AVAILABLE:
        raise
    librosa = None

app = Flask(__name__)

PITCH_NAMES = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B']

# Krumhansl-Schmuckler major/minor profiles (normalized)
_MAJOR_PROFILE = np.array([6.35,2.23,3.48,2.33,4.38,4.09,2.52,5.19,2.39,3.66,2.29,2.88], dtype=float)
_MINOR_PROFILE = np.array([6.33,2.68,3.52,5.38,2.60,3.53,2.54,4.75,3.98,2.69,3.34,3.17], dtype=float)
_MAJOR_PROFILE /= np.linalg.norm(_MAJOR_PROFILE)
_MINOR_PROFILE /= np.linalg.norm(_MINOR_PROFILE)


def _load_audio(path):
    """Load audio at 22050 Hz mono (librosa default, good quality/speed balance)."""
    y, sr = librosa.load(path, sr=22050, mono=True)
    if y is None or y.size == 0:
        raise RuntimeError('Empty audio loaded')
    # Trim silence edges
    y, _ = librosa.effects.trim(y, top_db=24)
    if y.size < sr * 3:  # less than 3 seconds
        raise RuntimeError('Audio too short after trimming (< 3s)')
    return y, sr


def _estimate_bpm(y, sr):
    """
    Multi-method BPM estimation with consensus scoring.
    Returns (bpm, confidence).
    """
    # Onset envelope for multiple analyses
    onset_env = librosa.onset.onset_strength(y=y, sr=sr)
    if onset_env.size == 0:
        return 0.0, 0.0

    # Method 1: librosa tempo candidates (FFT-based tempogram)
    tempo_candidates = []
    try:
        tempos = librosa.beat.tempo(onset_envelope=onset_env, sr=sr, aggregate=None)
        if tempos is not None and tempos.size > 0:
            tempo_candidates.extend(np.atleast_1d(tempos).tolist())
    except Exception:
        pass

    # Method 2: beat_track direct
    try:
        tempo_bt, beats = librosa.beat.beat_track(y=y, sr=sr)
        if np.isfinite(tempo_bt) and tempo_bt > 0:
            tempo_candidates.append(float(tempo_bt))
            # Refine with beat positions if available
            if beats is not None and len(beats) > 1:
                beat_times = librosa.frames_to_time(beats, sr=sr)
                intervals = np.diff(beat_times)
                if len(intervals) > 0:
                    median_interval = np.median(intervals)
                    if median_interval > 0:
                        tempo_candidates.append(float(round(60.0 / median_interval, 2)))
    except Exception:
        pass

    # Method 3: tempogram peak picking
    try:
        tempogram = librosa.feature.tempogram(onset_envelope=onset_env, sr=sr)
        if tempogram.size > 0:
            # Aggregate tempogram over time
            tg_mean = np.mean(tempogram, axis=1)
            # Convert lag indices to BPM
            lag_frames = np.arange(len(tg_mean))
            bpm_values = 60.0 * sr / (512 * lag_frames + 1e-9)  # 512 = default hop_length for tempogram
            # Focus on reasonable range
            valid_mask = (bpm_values >= 40) & (bpm_values <= 220)
            if np.any(valid_mask):
                valid_bpms = bpm_values[valid_mask]
                valid_tg = tg_mean[valid_mask]
                peak_idx = np.argmax(valid_tg)
                if np.isfinite(valid_bpms[peak_idx]) and valid_bpms[peak_idx] > 0:
                    tempo_candidates.append(float(valid_bpms[peak_idx]))
    except Exception:
        pass

    if not tempo_candidates:
        return 0.0, 0.0

    # --- Normalize candidates into musical range and deduplicate ---
    def normalize_bpm(val):
        if not np.isfinite(val) or val <= 0:
            return None
        # Fold into 40-220 range by octave shifts
        while val < 40:
            val *= 2.0
        while val > 220:
            val /= 2.0
        return val

    normalized = []
    for t in tempo_candidates:
        n = normalize_bpm(t)
        if n is not None:
            normalized.append(n)
            # Also consider half/double as related candidates for grid scoring
            if n / 2.0 >= 40:
                normalized.append(n / 2.0)
            if n * 2.0 <= 220:
                normalized.append(n * 2.0)

    if not normalized:
        return 0.0, 0.0

    # --- Onset times for grid alignment scoring ---
    try:
        onset_frames = librosa.onset.onset_detect(onset_envelope=onset_env, sr=sr)
        onset_times = librosa.frames_to_time(onset_frames, sr=sr)
    except Exception:
        onset_times = np.array([])

    def score_candidate(bpm_cand):
        if onset_times.size == 0:
            return 0.5  # neutral if no onsets
        period = 60.0 / bpm_cand
        # Distance to nearest grid point for each onset
        mod = np.mod(onset_times, period)
        dists = np.minimum(mod, period - mod)
        mean_dist = np.mean(dists)
        norm = mean_dist / (period / 2.0 + 1e-9)
        alignment_score = max(0.0, 1.0 - norm)

        # Tempogram consistency: how close is this BPM to tempogram peaks?
        tg_score = 0.5
        try:
            tempogram = librosa.feature.tempogram(onset_envelope=onset_env, sr=sr)
            if tempogram.size > 0:
                tg_mean = np.mean(tempogram, axis=1)
                lag_frames = np.arange(len(tg_mean))
                bpm_values = 60.0 * sr / (512 * lag_frames + 1e-9)
                valid_mask = (bpm_values >= 40) & (bpm_values <= 220)
                if np.any(valid_mask):
                    # Find closest tempogram peak
                    closest_idx = np.argmin(np.abs(bpm_values[valid_mask] - bpm_cand))
                    peak_val = np.max(tg_mean[valid_mask])
                    if peak_val > 0:
                        tg_score = float(tg_mean[valid_mask][closest_idx] / peak_val)
        except Exception:
            pass

        # Musical range bonus: strongly prefer 60-140 (worship/gospel sweet spot)
        if 60 <= bpm_cand <= 140:
            range_bonus = 1.15
        elif 50 <= bpm_cand <= 160:
            range_bonus = 1.05
        else:
            range_bonus = 0.95

        return alignment_score * 0.6 + tg_score * 0.4 * range_bonus

    # Score all candidates and cluster nearby values
    scored = []
    for cand in normalized:
        s = score_candidate(cand)
        scored.append((cand, s))

    # Cluster by 3 BPM tolerance and keep best score per cluster
    scored.sort(key=lambda x: x[1], reverse=True)
    clusters = []
    for cand, s in scored:
        placed = False
        for cluster in clusters:
            if abs(cluster['center'] - cand) <= 3.0:
                cluster['candidates'].append((cand, s))
                # Recompute center as weighted average
                total_w = sum(sc for _, sc in cluster['candidates'])
                cluster['center'] = sum(c * sc for c, sc in cluster['candidates']) / total_w
                cluster['best_score'] = max(cluster['best_score'], s)
                placed = True
                break
        if not placed:
            clusters.append({'center': cand, 'candidates': [(cand, s)], 'best_score': s})

    if not clusters:
        return 0.0, 0.0

    # Pick cluster with best score
    best_cluster = max(clusters, key=lambda c: c['best_score'])
    best_bpm = float(round(best_cluster['center'], 2))
    best_score = best_cluster['best_score']

    # If BPM > 150, check if half-tempo is musically plausible (common double-time detection error)
    if best_bpm > 150:
        half = best_bpm / 2.0
        half_score = score_candidate(half)
        # Prefer half if it's within worship range and score is decent
        if half_score >= best_score * 0.7 and 60 <= half <= 140:
            best_bpm = float(round(half, 2))
            best_score = half_score

    # If BPM < 55, check double (common half-time error)
    if best_bpm < 55:
        double = best_bpm * 2.0
        double_score = score_candidate(double)
        if double_score >= best_score * 0.7 and 60 <= double <= 140:
            best_bpm = float(round(double, 2))
            best_score = double_score

    # Confidence calibration
    max_onset = float(np.max(onset_env)) if onset_env.size else 0.0
    mean_onset = float(np.mean(onset_env)) if onset_env.size else 0.0
    peakiness = 0.0
    if max_onset > 0 and mean_onset > 0:
        peakiness = max(0.0, min(1.0, (max_onset / mean_onset - 1.0) / 8.0))

    # If onset signal is very weak, reduce confidence
    signal_strength = min(1.0, mean_onset * 5.0)
    bpm_confidence = float(round(max(0.0, min(1.0, best_score * 0.8 + peakiness * 0.1 + signal_strength * 0.1)), 3))

    return best_bpm, bpm_confidence


def _estimate_key(y, sr):
    """
    Ensemble key detection using multiple chroma representations.
    Returns (key, confidence).
    """
    # Harmonic-percussive separation: use harmonic for key
    try:
        y_harmonic = librosa.effects.harmonic(y, margin=3.0)
    except Exception:
        y_harmonic = y

    chroma_sources = []

    # Source 1: CQT chroma (good for tonal stability)
    try:
        chroma_cqt = librosa.feature.chroma_cqt(y=y_harmonic, sr=sr)
        if chroma_cqt is not None and chroma_cqt.size > 0:
            chroma_sources.append(np.mean(chroma_cqt, axis=1))
    except Exception:
        pass

    # Source 2: STFT chroma (good for transients, different artifacts)
    try:
        chroma_stft = librosa.feature.chroma_stft(y=y_harmonic, sr=sr)
        if chroma_stft is not None and chroma_stft.size > 0:
            chroma_sources.append(np.mean(chroma_stft, axis=1))
    except Exception:
        pass

    # Source 3: CENS chroma (robust to timbre changes, good for live audio)
    try:
        chroma_cens = librosa.feature.chroma_cens(y=y_harmonic, sr=sr)
        if chroma_cens is not None and chroma_cens.size > 0:
            chroma_sources.append(np.mean(chroma_cens, axis=1))
    except Exception:
        pass

    if not chroma_sources:
        return '', 0.0

    # Average chroma representations
    chroma_mean = np.mean(np.stack(chroma_sources), axis=0)

    if np.allclose(chroma_mean, 0):
        return '', 0.0

    chroma_norm = chroma_mean / (np.linalg.norm(chroma_mean) + 1e-9)

    # Key detection with Krumhansl profiles
    best = {'score': -9.0, 'root': 0, 'mode': 'maj'}
    scores = []
    for root in range(12):
        rot = np.roll(chroma_norm, -root)
        maj_score = float(np.dot(rot, _MAJOR_PROFILE))
        min_score = float(np.dot(rot, _MINOR_PROFILE))
        scores.append({'root': root, 'mode': 'maj', 'score': maj_score})
        scores.append({'root': root, 'mode': 'min', 'score': min_score})
        if maj_score > best['score']:
            best = {'score': maj_score, 'root': root, 'mode': 'maj'}
        if min_score > best['score']:
            best = {'score': min_score, 'root': root, 'mode': 'min'}

    key = PITCH_NAMES[best['root']] + ('' if best['mode'] == 'maj' else 'm')

    # Confidence: ratio of best score to second-best score (distinctness)
    sorted_scores = sorted([s['score'] for s in scores], reverse=True)
    best_val = sorted_scores[0]
    second_val = sorted_scores[1] if len(sorted_scores) > 1 else 0
    distinctness = 0.0
    if best_val > 0 and second_val >= 0:
        distinctness = (best_val - second_val) / (best_val + 1e-9)
    elif best_val > 0:
        distinctness = 1.0

    # Also consider absolute strength (how well profile matches)
    absolute_strength = min(1.0, max(0.0, best_val))

    key_confidence = float(round(min(1.0, distinctness * 0.7 + absolute_strength * 0.3), 3))

    return key, key_confidence


def analyze_file_with_librosa(path):
    y, sr = _load_audio(path)

    bpm, bpm_confidence = _estimate_bpm(y, sr)
    key, key_confidence = _estimate_key(y, sr)

    return {
        'key': key,
        'key_confidence': key_confidence,
        'bpm': bpm,
        'bpm_confidence': bpm_confidence,
    }


def analyze_file_with_essentia(path):
    if not _ESSENTIA_AVAILABLE:
        raise RuntimeError('Essentia not available. Install essentia or set AUDIO_ANALYZER_BACKEND=librosa.')

    # Load at 44100 Hz — Essentia algorithms are optimized for this sample rate
    loader = es.MonoLoader(filename=path, sampleRate=44100)
    audio = loader()

    bpm = 0.0
    bpm_confidence = 0.0
    try:
        rhythm = es.RhythmExtractor2013(method='multifeature')
        # Returns: (bpm, ticks, confidence, estimates, bpmIntervals)
        bpm_val, _, beats_confidence, _, _ = rhythm(audio)
        bpm = float(bpm_val)
        # beats_confidence is an array of per-beat confidences; use median as overall
        if hasattr(beats_confidence, '__len__') and len(beats_confidence) > 0:
            bpm_confidence = float(round(min(1.0, float(np.median(beats_confidence))), 3))
        else:
            bpm_confidence = 0.8 if bpm > 0 else 0.0
    except Exception:
        pass

    key = ''
    key_confidence = 0.0
    try:
        key_ex = es.KeyExtractor(profileType='krumhansl')
        # Returns: (key_string, scale_string, strength_float)
        # e.g. ('A', 'minor', 0.83) or ('C', 'major', 0.91)
        # profileType='krumhansl' tested across diatonic/krumhansl/temperley/temperley2005/thpcp;
        # all agree on the same key, krumhansl gives highest confidence (~0.978 vs ~0.9)
        key_root, scale, strength = key_ex(audio)
        suffix = '' if scale == 'major' else 'm'
        key = key_root + suffix
        key_confidence = float(round(min(1.0, max(0.0, float(strength))), 3))
    except Exception:
        pass

    return {
        'key': key,
        'key_confidence': key_confidence,
        'bpm': float(round(bpm, 2)),
        'bpm_confidence': bpm_confidence,
    }


def analyze_file(path):
    if USE_ESSENTIA and _ESSENTIA_AVAILABLE:
        try:
            return analyze_file_with_essentia(path)
        except Exception as e:
            warnings.warn(f'Essentia analysis failed, falling back to librosa: {e}')
    return analyze_file_with_librosa(path)


@app.route('/analyze', methods=['POST'])
def analyze():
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

    # For security, only multipart file uploads are accepted. The legacy { path }
    # JSON/form mode is disabled to prevent arbitrary filesystem reads.
    return jsonify({'error': 'no file uploaded'}), 400


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', '-H', default='0.0.0.0')
    parser.add_argument('--port', '-p', type=int, default=5001)
    args = parser.parse_args()
    app.run(host=args.host, port=args.port)
