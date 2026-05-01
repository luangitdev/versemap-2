# Especificação — Integração Spotify (feature/spotify-integration)

> Substitui o pipeline de download de áudio + librosa por chamadas à Spotify Web API para obter BPM, tonalidade e seções estruturais de forma rápida e confiável.

---

## Motivação

O pipeline atual para detectar BPM e tonalidade envolve:
1. Download completo do áudio via `yt-dlp` (~15–60s dependendo da conexão)
2. Normalização com `ffmpeg`
3. Análise com librosa no microserviço Python (outro ~10–30s)

Isso resulta em **30–90s de latência** somente para essas duas informações. A Spotify Web API retorna os mesmos dados (e estrutura de seções) em **< 500ms**, sem download de áudio.

---

## Dados Obtidos

| Campo | Fonte Spotify | Equivalente atual |
|---|---|---|
| BPM (`tempo`) | `/audio-features/{id}` | librosa `beat_track` |
| Tonalidade (`key`) | `/audio-features/{id}` | librosa Krumhansl-Schmuckler |
| Modo maior/menor (`mode`) | `/audio-features/{id}` | librosa chroma profiles |
| Compasso (`time_signature`) | `/audio-features/{id}` | — (novo) |
| Seções com timestamps | `/audio-analysis/{id}` | `inferSectionsFromTranscriptEntries` |
| Duração | `/tracks/{id}` | `yt-dlp --print duration` |

---

## Arquitetura

```
AddSong.jsx
  │
  ├─ 1. YouTube oEmbed → videoTitle, videoAuthor
  │
  ├─ 2. GET /api/spotify/track-info?title=...&artist=...  ← NOVO (< 500ms)
  │       │
  │       └─ server/spotifyClient.js
  │               ├─ Client Credentials → access token (cache automático)
  │               ├─ GET /search?q=track:{title} artist:{artist}  → trackId
  │               ├─ GET /audio-features/{trackId}               → bpm, key, mode
  │               └─ GET /audio-analysis/{trackId}               → sections[]
  │
  ├─ 3. GET /api/transcript/{videoId}  (transcript + áudio librosa como fallback)
  │
  ├─ 4. GET /api/lyrics?artist=...&title=...
  │
  └─ 5. LLM (prompt enriquecido com Spotify BPM/key/sections)
```

**Prioridade das fontes por campo:**

| Campo | Prioridade 1 | Prioridade 2 | Prioridade 3 |
|---|---|---|---|
| `key` | Spotify (confidence ≥ 0.5) | librosa audio_analysis | LLM / inferência de cifra |
| `bpm` | Spotify (confidence ≥ 0.5) | librosa audio_analysis | LLM |
| `sections` (estrutura base) | Spotify audio-analysis | transcript inferred_structure | LLM |

---

## Novos Arquivos

### `server/spotifyClient.js`

Responsabilidades:
- Gerenciamento de token (Client Credentials OAuth 2.0, com renovação automática e cache em memória)
- Retry automático em rate-limit (`429 Retry-After`)
- `searchTrack(title, artist)` → objeto track do Spotify
- `getTrackInfo(title, artist)` → `{ trackId, bpm, key, key_confidence, bpm_confidence, time_signature, sections[], spotifyTrack }`
- `decodeSpotifyKey(pitchClass, mode)` → string como `"G"`, `"Am"`, `"F#m"`
- `convertSpotifySection(spotifySection, index, total)` → formato compatível com o restante do projeto (`{ section, start_time, end_time, lyrics, notes }`)

### Endpoint novo em `server/index.js`

```
GET /api/spotify/track-info?title={title}&artist={artist}
```

**Resposta de sucesso (200):**
```json
{
  "ok": true,
  "enabled": true,
  "trackId": "4x-yrCz1D9g...",
  "bpm": 72.5,
  "key": "G",
  "key_confidence": 0.80,
  "bpm_confidence": 0.85,
  "time_signature": 4,
  "sections": [
    { "section": "Introdução", "start_time": "0:00", "end_time": "0:28", "lyrics": "", "notes": "Tom: G | Tempo: 72 BPM | Seção derivada da análise Spotify." },
    { "section": "Parte 2", "start_time": "0:28", "end_time": "1:04", "lyrics": "", "notes": "Tom: G | Tempo: 72 BPM | Seção derivada da análise Spotify." }
  ],
  "spotifyTrack": {
    "id": "4x-yrCz1D9g...",
    "name": "Nome da Música",
    "artists": ["Artista"],
    "album": "Álbum",
    "duration_ms": 284000,
    "external_url": "https://open.spotify.com/track/..."
  }
}
```

**Respostas de erro:**
- `503` — integração desabilitada (sem credenciais)
- `404` — música não encontrada no Spotify
- `400` — parâmetros ausentes
- `500` — erro interno da API Spotify

---

## Variáveis de Ambiente

| Variável | Obrigatória | Descrição |
|---|---|---|
| `SPOTIFY_CLIENT_ID` | Sim (para ativar) | App Client ID do Spotify Developer Dashboard |
| `SPOTIFY_CLIENT_SECRET` | Sim (para ativar) | App Client Secret |
| `SPOTIFY_ENABLED` | Não | Setar `false` para desabilitar explicitamente mesmo com credenciais |

> Quando `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` não estão definidos, o endpoint retorna `503` e o frontend silenciosamente usa o pipeline de áudio existente. **Não há breaking change.**

### Como obter as credenciais

1. Acesse [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard)
2. Crie um app (nome livre, redirect URI pode ser `http://localhost:3000`)
3. Copie Client ID e Client Secret
4. Adicione no `.env`:
   ```env
   SPOTIFY_CLIENT_ID=seu_client_id
   SPOTIFY_CLIENT_SECRET=seu_client_secret
   ```

---

## Comportamento de Fallback

O sistema é 100% retrocompatível:

```
Spotify disponível e track encontrado
  → usa Spotify BPM + key + sections  ✓  (rápido, ~300ms)

Spotify indisponível ou track não encontrado
  → usa pipeline de áudio atual (yt-dlp + librosa)  ✓  (lento, 30–90s)

librosa também falha
  → BPM/key vêm do LLM; structure vem do transcript  ✓
```

---

## Campos Salvos em `Song`

O objeto `spotify_info` é salvo no documento `Song` para rastreabilidade:

```json
"spotify_info": {
  "trackId": "...",
  "bpm": 72.5,
  "key": "G",
  "key_confidence": 0.80,
  "bpm_confidence": 0.85,
  "time_signature": 4,
  "sections_count": 8,
  "track": {
    "id": "...",
    "name": "Nome",
    "artists": ["Artista"],
    "album": "Álbum",
    "duration_ms": 284000,
    "external_url": "https://open.spotify.com/track/..."
  }
}
```

---

## Limitações Conhecidas

| Limitação | Impacto | Mitigação |
|---|---|---|
| Spotify não tem todas as músicas gospel/worship brasileiras independentes | BPM/key ausentes para artistas pequenos | Fallback para librosa |
| Seções do Spotify não têm rótulos líricos (Verso/Refrão) | Estrutura inicial genérica ("Parte N") | LLM renomeia com base em letra + transcript |
| API de Audio Analysis pode ser descontinuada pelo Spotify | Quebra da funcionalidade de seções | Abstraída em `spotifyClient.js`; fácil de trocar |
| Client Credentials não requerem login do usuário | OK para dados públicos de faixas | Suficiente; não há dados privados |
| Rate limit: 429 com `Retry-After` | Pequeno atraso em uso intenso | Retry automático implementado |

---

## Esforço e Impacto

**Esforço:** Baixo (< 200 linhas novas)
**Impacto:** Muito Alto

- Redução de latência: ~30–90s → ~300–500ms para BPM + key
- Elimina dependência de `yt-dlp` + `ffmpeg` + microserviço Python para o caso comum
- Aumenta precisão do BPM (Spotify usa análise sobre a faixa de estúdio, não vídeo YouTube comprimido)
- Pipeline de áudio existente permanece ativo como fallback

---

## Como Testar

Com as credenciais configuradas, rode o servidor e chame:

```bash
curl "http://localhost:3000/api/spotify/track-info?title=Oceans&artist=Hillsong+United"
```

Ou teste via debug no navegador em `AddSong` com uma música popular.

Para verificar se está usando Spotify, observe o campo `spotify_info` no objeto da música salva — se for `null`, o pipeline de áudio foi usado.
