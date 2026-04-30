#!/usr/bin/env python3
"""Reprocess a single song by title (case-insensitive) and update its `audio_analysis`, `key`, and `bpm`.
Usage: python server/reprocess_single_song.py "EMAÚS"
"""
import sys
import json
import urllib.request
import urllib.parse

BASE = 'http://localhost:3000'
APP_ID = 'public'

def get(path):
    url = BASE + path
    with urllib.request.urlopen(url) as resp:
        return json.load(resp)

def put(path, data):
    url = BASE + path
    b = json.dumps(data).encode('utf8')
    req = urllib.request.Request(url, data=b, headers={'Content-Type': 'application/json'})
    req.get_method = lambda: 'PUT'
    with urllib.request.urlopen(req) as resp:
        return json.load(resp)

def extract_video_id(youtube_url):
    if not youtube_url: return None
    try:
        u = urllib.parse.urlparse(youtube_url)
        q = urllib.parse.parse_qs(u.query)
        if 'v' in q: return q['v'][0]
        if 'youtu.be' in u.netloc:
            return u.path.lstrip('/')
    except Exception:
        return None

def main():
    if len(sys.argv) < 2:
        print('Usage: reprocess_single_song.py "Song Title"')
        return
    title_q = sys.argv[1].strip().lower()
    songs = get(f'/api/apps/{APP_ID}/entities/Song')
    match = None
    for s in songs:
        if (s.get('title') or '').strip().lower() == title_q:
            match = s
            break
    if not match:
        print('Song not found')
        return
    sid = match.get('id')
    print('Found song', match.get('title'), sid)
    vid = extract_video_id(match.get('youtube_url') or '')
    if not vid:
        print('No youtube video id, cannot fetch audio transcription')
        return
    print('Requesting audio transcription + analysis for video', vid)
    try:
        resp = get(f'/api/debug/audio-transcription/{vid}')
    except Exception as e:
        print('Error fetching transcription/analysis:', e)
        return
    meta = resp.get('meta') or {}
    analysis = meta.get('audio_analysis') or {}
    inferred = meta.get('inferred_structure') or None
    update = {'audio_analysis': analysis}
    if inferred:
        update['original_structure'] = inferred
    if analysis.get('key'):
        update['key'] = analysis.get('key')
    if analysis.get('bpm'):
        update['bpm'] = analysis.get('bpm')
    print('Updating song with', update)
    try:
        out = put(f'/api/apps/{APP_ID}/entities/Song/{sid}', update)
        print('Update result:', out)
    except Exception as e:
        print('Error updating song:', e)

if __name__ == '__main__':
    main()
