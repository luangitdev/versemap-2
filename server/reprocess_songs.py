#!/usr/bin/env python3
"""Reprocess all songs: for each Song call the server audio transcription+analysis
and update the Song with detected `key`, `bpm` and `audio_analysis` metadata.

Usage: python server/reprocess_songs.py
"""
import json
import urllib.request
import urllib.parse
import sys
import time

BASE = 'http://localhost:3000'
APP_ID = 'public'

def get(path):
    url = BASE + path
    with urllib.request.urlopen(url) as resp:
        return json.load(resp)

def post(path, data):
    url = BASE + path
    b = json.dumps(data).encode('utf8')
    req = urllib.request.Request(url, data=b, headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(req) as resp:
        return json.load(resp)

def put(path, data):
    url = BASE + path
    b = json.dumps(data).encode('utf8')
    req = urllib.request.Request(url, data=b, headers={'Content-Type': 'application/json', 'X-HTTP-Method-Override': 'PUT'})
    req.get_method = lambda: 'PUT'
    with urllib.request.urlopen(req) as resp:
        return json.load(resp)

def extract_video_id(youtube_url):
    if not youtube_url: return None
    # naive parse
    try:
        u = urllib.parse.urlparse(youtube_url)
        q = urllib.parse.parse_qs(u.query)
        if 'v' in q: return q['v'][0]
        # handle youtu.be short links
        if 'youtu.be' in u.netloc:
            return u.path.lstrip('/')
    except Exception:
        return None

def main():
    print('Fetching songs...')
    songs = get(f'/api/apps/{APP_ID}/entities/Song')
    print(f'Found {len(songs)} songs')
    for i, s in enumerate(songs, 1):
        sid = s.get('id')
        title = s.get('title')
        print(f'[{i}/{len(songs)}] {title} ({sid})')
        vid = extract_video_id(s.get('youtube_url') or '')
        if not vid:
            print('  no youtube_url, skipping')
            continue
        try:
            print('  requesting audio transcription+analysis...')
            resp = get(f'/api/debug/audio-transcription/{vid}')
            meta = resp.get('meta') or {}
            analysis = meta.get('audio_analysis') or meta.get('audio') or {}
            # prefer analysis fields
            key = analysis.get('key') or s.get('key')
            bpm = analysis.get('bpm') or s.get('bpm')
            update = {'audio_analysis': analysis}
            # set key/bpm if present
            if key:
                update['key'] = key
            if bpm:
                update['bpm'] = bpm
            print('  updating song...', update)
            put(f'/api/apps/{APP_ID}/entities/Song/{sid}', update)
            # small delay to avoid hammering
            time.sleep(1)
        except Exception as e:
            print('  error processing song:', e)

    print('Done')

if __name__ == '__main__':
    main()
