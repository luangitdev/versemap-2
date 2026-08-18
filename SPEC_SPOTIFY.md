# Especificação — Integração Spotify (pós-deprecação)

> **Atualização:** os endpoints `/audio-features` e `/audio-analysis` da Spotify Web API foram oficialmente deprecados e removidos do OpenAPI da Spotify. Esta especificação reflete o papel **real** e atual da integração no VerseMap2.

---

## Papel atual do Spotify

A integração com Spotify serve exclusivamente para **canonicalização de metadados**:

- Nome canônico da faixa (`spotifyTrack.name`)
- Artista(s) oficiais (`spotifyTrack.artists`)
- ISRC (`spotifyTrack.isrc`)
- Duração em milissegundos (`spotifyTrack.duration_ms`)
- Link de referência (`spotifyTrack.external_url`)

Esses dados melhoram o *hit-rate* das buscas por letra (letras.mus.br / Vagalume) e cifra (CifraClub), pois títulos e artistas corretos reduzem falsos negativos.

---

## O que NÃO é mais fornecido

| Campo | Motivo |
|---|---|
| BPM (`tempo`) | `/audio-features` deprecado/removido |
| Tonalidade (`key`) | `/audio-features` deprecado/removido |
| Modo maior/menor (`mode`) | `/audio-features` deprecado/removido |
| Compasso (`time_signature`) | `/audio-features` deprecado/removido |
| Seções com timestamps | `/audio-analysis` deprecado/removido |

Todas as informações acima agora vêm de:

- **Tonalidade**: CifraClub (página da cifra) → primeiro fallback; inferência pela cifra → segundo fallback.
- **BPM / análise de áudio**: microserviço Python (`audio_analyzer.py`) via pipeline assíncrono de enriquecimento.
- **Seções estruturais**: LLM sobre a letra oficial no *fast path*, enriquecidas com timestamps reais após o job de áudio.

---

## Fluxo de uso

```
AddSong / POST /api/songs/analyze
  │
  ├─ 1. YouTube oEmbed → videoTitle, videoAuthor
  │
  ├─ 2. GET /api/spotify/track-info?title=...&artist=...  (< 500ms)
  │       └─ server/spotifyClient.js
  │           ├─ Client Credentials → access token (cache automático)
  │           └─ GET /search?q=track:{title} artist:{artist} → trackId + metadados
  │
  ├─ 3. Busca letra (letras.mus.br / Vagalume)
  ├─ 4. Busca cifra (CifraClub) + tom da página
  │
  └─ 5. LLM rotula seções a partir da letra oficial
```

---

## Prioridade de fontes por campo

| Campo | Prioridade 1 | Prioridade 2 | Prioridade 3 |
|---|---|---|---|
| `key` | CifraClub (`cifra_tom`) | Inferência pela cifra | LLM / áudio |
| `bpm` | Áudio analyzer (job assíncrono) | — | — |
| `sections` | LLM sobre letra oficial (fast path) | Áudio + alinhamento (job) | Heurística |
| `title` / `artist` | Spotify (canonicalização) | YouTube oEmbed | — |

---

## Arquivos

### `server/spotifyClient.js`

Responsabilidades:
- Gerenciamento de token (Client Credentials OAuth 2.0, renovação automática, cache em memória).
- Retry automático em rate-limit (`429 Retry-After`).
- `searchTrack(title, artist)` → objeto track do Spotify.
- `getTrackInfo(candidates)` → `{ trackId, spotifyTrack }` com metadados canônicos **apenas**.

### Endpoint

```
GET /api/spotify/track-info?title={title}&artist={artist}
```

**Resposta de sucesso (200):**
```json
{
  "ok": true,
  "enabled": true,
  "trackId": "4x-yrCz1D9g...",
  "spotifyTrack": {
    "id": "4x-yrCz1D9g...",
    "name": "Nome da Música",
    "artists": ["Artista"],
    "album": "Álbum",
    "duration_ms": 245000,
    "isrc": "BRXXX0000001",
    "external_url": "https://open.spotify.com/track/..."
  }
}
```

---

## Notas de manutenção

- Não reintroduzir chamadas a `/audio-features` ou `/audio-analysis`: elas retornam 404/410 na API atual da Spotify.
- Se a Spotify reativar esses endpoints no futuro, a prioridade de `key` continuará sendo CifraClub (mais confiável para o repertório gospel/cristão brasileiro) e `bpm` continuará vindo do áudio local (sem depender de datacenter).
