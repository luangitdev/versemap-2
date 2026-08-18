# SPEC — Otimização e Simplificação do VerseMap2

> Especificação (Spec Driven Development) para tornar o processamento de músicas rápido e confiável — inclusive em cloud — sem perder o benefício principal do produto: **estudar a estrutura da música com letra e cifra**.

**Status:** Proposta
**Data:** 2026-08-18
**Substitui:** versão anterior deste SPEC.md (itens ainda válidos foram movidos para o Backlog no final)

---

## 1. Problema

O fluxo de adicionar/reanalisar uma música é lento (30–90s) e frágil:

1. **Pipeline síncrono dentro da request HTTP.** `GET /api/transcript/:videoId` faz download do áudio (`yt-dlp`), normalização (`ffmpeg`), STT (Whisper API) e análise musical, tudo antes de responder. O usuário fica sem feedback e o request pode estourar timeout.
2. **Trabalho duplicado.** No mesmo request, `fetchAndAnalyzeVideo()` baixa o áudio em background e, se o transcript do YouTube falhar, `fetchTranscriptFromAudio()` baixa o **mesmo áudio de novo** (`server/index.js:1296` e `server/index.js:1415`). Além disso, há uma corrida de 500ms que quase sempre descarta o resultado da análise de áudio (`server/index.js:1384-1388`).
3. **Zero cache.** Reanalisar o mesmo vídeo repete download, STT e análise — tempo, banda e créditos de API desperdiçados.
4. **Bloqueio em cloud.** O melhor caminho (transcript do YouTube) e o fallback por áudio dependem de acessar o YouTube a partir do servidor. IPs de datacenter são bloqueados pelo YouTube, então o método principal só funciona localmente.
5. **Spotify perdeu o propósito original.** Os endpoints `/audio-features` e `/audio-analysis` foram deprecados pelo Spotify. Hoje `spotifyClient.js` devolve apenas metadados (nome canônico, artista, ISRC, duração) — útil, mas não resolve BPM/tom/estrutura.
6. **Fallbacks pobres em riqueza.** Quando não há transcript, a estrutura vem de heurísticas sobre STT ou de LLM sobre a letra, com timestamps estimados — qualidade inconsistente.

### Insight central

O benefício principal do app — **estrutura + letra + cifra** — **não depende de áudio**. Letra (letras.mus.br/Vagalume), cifra (CifraClub, que já publica inclusive o **tom** da música) e rotulagem de seções via LLM são obtidos em segundos e funcionam em qualquer ambiente, incluindo cloud. O áudio só agrega timestamps reais, BPM medido e confirmação de tom — informação valiosa, mas **secundária e opcional**.

---

## 2. Objetivos e Não-Objetivos

### Objetivos

- **G1.** Música utilizável (estrutura + letra + cifra + tom) em **≤ 10s** após colar a URL do YouTube.
- **G2.** Funcionar em cloud sem depender de download do YouTube no caminho principal.
- **G3.** Nunca reprocessar o mesmo vídeo: cache persistente por `videoId`.
- **G4.** Enriquecimento por áudio (timestamps, BPM) vira etapa **assíncrona e opcional**, com progresso visível.
- **G5.** Reduzir a superfície de código: remover integrações mortas e caminhos redundantes.
- **G6.** Corrigir os problemas de segurança viáveis **sem** implementar login (login fica para depois dos testes).

### Não-Objetivos

- Autenticação/login de usuários (adiado deliberadamente).
- Multi-tenancy ou banco de dados gerenciado.
- Whisper local no container.
- Editor visual de cifra, exportação PDF, metrônomo (ver Backlog, §8).

---

## 3. Arquitetura Proposta

### 3.1 Fast Path primeiro (síncrono, ≤ 10s)

Ao adicionar uma música, executar **em paralelo** apenas fontes leves de rede:

```
AddSong (URL do YouTube)
  │
  ├─ oEmbed YouTube ──────────────► título, artista           (~300ms)
  ├─ Spotify /search (se ativo) ──► título/artista canônicos  (~300ms)
  │
  ├─ [paralelo] Letra: letras.mus.br → Vagalume               (~1-2s)
  ├─ [paralelo] Cifra: CifraClub → cifra + TOM da página      (~1-2s)
  │
  └─ LLM: rotula seções (Verso/Pré-Refrão/Refrão/Ponte...)
          a partir da LETRA OFICIAL                            (~3-5s)
  ▼
  Song salva com status "ready" — estrutura + letra + cifra + tom
```

**Requisitos:**

- **FR-1.** O tom (`key`) do fast path vem do parse da página do CifraClub (`<span id="cifra_tom">` ou equivalente) — hoje esse dado é descartado pelo scraper de cifra. Fallback: inferência pela cifra (primeiro/último acorde), depois LLM.
- **FR-2.** A estrutura do fast path é a saída de `inferSectionsWithLLM` sobre a letra oficial (fluxo que já existe), com `start_time`/`end_time` vazios ou proporcionais à duração do vídeo (`yt-dlp --print duration` quando disponível; senão duração via oEmbed/Spotify).
- **FR-3.** A música salva no fast path já é utilizável em todas as telas (SongDetail, Setlists). Campos dependentes de áudio ficam marcados como "pendente" na UI, não como erro.
- **FR-4.** O documento `Song` ganha `enrichment_status`: `"none" | "pending" | "running" | "done" | "failed"` e `structure_source` (já existe `source_strategy` — consolidar).

### 3.2 Enriquecimento por áudio como job assíncrono (opcional)

```
POST /api/jobs/enrich/:songId  →  { jobId }
GET  /api/jobs/:jobId          →  { status, step, progress }

Worker (mesmo processo Node, fila em memória + persistida em disco):
  1. transcript: Supadata → youtube-transcript → STT do áudio
  2. download único do áudio (1x!) → wav 16k mono
  3. análise key/BPM (audio-analyzer)
  4. alinhamento: timestamps reais aplicados às seções já rotuladas no fast path
  5. atualização da Song + cache
```

**Requisitos:**

- **FR-5.** O áudio é baixado **no máximo uma vez** por job; transcript-STT e análise musical usam o mesmo arquivo wav. Elimina a duplicação atual entre `fetchAndAnalyzeVideo` e `fetchTranscriptFromAudio`.
- **FR-6.** Remover a corrida de 500ms; o resultado da análise sempre chega via job, nunca "se der tempo".
- **FR-7.** Concorrência do worker = 1 (evita saturar CPU/banda e rate limits). Fila FIFO com retry (1 tentativa extra, backoff).
- **FR-8.** A UI mostra o progresso por etapa (ex.: "Baixando áudio… Transcrevendo… Analisando BPM…") via polling do job (2–3s). Sem WebSocket por ora.
- **FR-9.** O botão "Reanalisar" passa a criar um job com `force: true` (bypassa cache).

### 3.3 Cache persistente por vídeo

- **FR-10.** Diretório `server/cache/` com um JSON por `videoId` contendo: transcript normalizado + meta, análise de áudio (key/BPM/confidências), estrutura inferida, letra e cifra encontradas (com metadados de matching), timestamp da análise.
- **FR-11.** Todo passo do pipeline consulta o cache antes de executar. `force=true` ignora e sobrescreve.
- **FR-12.** Sem TTL automático (conteúdo de música é estável); invalidação apenas manual via `force`.

### 3.4 Estratégia para cloud (bloqueio do YouTube)

O fast path (§3.1) **já funciona em cloud** — letras.mus.br, Vagalume, CifraClub, Spotify e o LLM não bloqueiam datacenter. O problema restante é só o enriquecimento por áudio. Opções, em ordem de recomendação:

- **FR-13 (recomendada). Worker local híbrido:** em deploy cloud, o job de enriquecimento fica `pending` numa fila; um worker rodando na sua máquina local (o mesmo docker-compose, modo `WORKER_MODE=remote`) faz polling na API cloud, executa download/STT/análise localmente e envia o resultado de volta (`PUT /api/jobs/:jobId/result`, autenticado com token compartilhado — ver S-6). O cache da §3.3 faz cada vídeo precisar disso uma única vez.
- **FR-14 (alternativa). Supadata como provider primário em cloud:** transcript via API paga não é bloqueado. Cobre transcript, mas não BPM/tom por áudio.
- **FR-15 (alternativa). Cookies/proxy para yt-dlp:** `--cookies` exportados do navegador ou proxy residencial. Funciona, mas é frágil e viola ToS de forma mais agressiva — documentar como opção de último recurso, não implementar por padrão.

### 3.5 Simplificações (remoção de código)

- **FR-16.** Remover `getKeyBpmFromChordify` (endpoint não-oficial, provavelmente quebrado) e `getKeyBpmFromMusicbrainz` (raramente tem tempo/key para gospel BR). O tom passa a vir do CifraClub (FR-1).
- **FR-17.** Reduzir `spotifyClient.js` ao papel real pós-deprecação: **canonicalização de metadados** (nome/artista corretos melhoram o hit-rate de letra e cifra) + link de referência. Atualizar `SPEC_SPOTIFY.md` ou removê-lo.
- **FR-18.** Consolidar as três funções de validação de letra (`validateSectionsAgainstOfficialLyrics`, `validateSectionsUsingExactOfficialLyrics`) em uma só — hoje há duas implementações sobrepostas.
- **FR-19.** Mover a orquestração do pipeline de `AddSong.jsx` (1.671 linhas) para o backend: o frontend chama `POST /api/songs/analyze { youtube_url }` e recebe a Song pronta do fast path. Isso remove lógica duplicada frontend/backend e prepara o terreno para o worker (§3.4).

---

## 4. Requisitos de Segurança

> Contexto: sem login por enquanto (fase de testes). Itens abaixo não dependem de autenticação de usuário.

- **S-1 (crítico). Tirar a chave de LLM do bundle do frontend.** `VITE_GEMINI_API_KEY` é embutida no build (`src/api/geminiClient.js:3`) e legível por qualquer pessoa com acesso à página. Todas as chamadas de LLM devem passar pelo backend (`/api/llm/invoke` já existe); remover `VITE_GEMINI_API_KEY`, `VITE_GEMINI_BEARER_TOKEN` e os `build args` correspondentes do `docker-compose.yml`/`Dockerfile` (args viram layers da imagem).
- **S-2 (crítico). Validar `videoId`** com `^[A-Za-z0-9_-]{11}$` antes de qualquer uso em `yt-dlp`/URLs. `execFile` já evita shell injection, mas um "videoId" começando com `-` pode ser interpretado como flag pelo yt-dlp.
- **S-3 (alto). Remover ou gatear endpoints de debug.** `GET /debug/analyze?path=...` (`server/index.js:1490`) permite mandar qualquer caminho de arquivo para o audio-analyzer (leitura arbitrária de arquivo do container). Idem `/api/debug/audio-transcription/:videoId`. Gatear com `DEBUG_ENDPOINTS_ENABLED=true` (default `false`) e, no analyzer, **remover o modo `{ path }` via JSON** — aceitar somente upload multipart.
- **S-4 (alto). Não expor o audio-analyzer no host.** Remover `ports: 5001:5001` do `docker-compose.yml`; o serviço só precisa ser alcançável pela rede interna do compose. Em produção, idem para o `server` se ficar atrás de um reverse proxy.
- **S-5 (médio). Hardening básico do Express:** `express.json({ limit: '256kb' })`, `helmet`, e rate limiting (`express-rate-limit`) — especialmente nos endpoints caros (`/api/transcript`, `/api/jobs/enrich`, `/api/llm/invoke`), que sem limite permitem fazer o servidor gastar créditos de API de terceiros à vontade.
- **S-6 (médio). Token de API simples para deploy em cloud.** Enquanto não há login: um header `X-API-Token` (secret compartilhado via env) exigido em todas as rotas de escrita/processamento quando `REQUIRE_API_TOKEN=true`. O frontend injeta o token em runtime (não no build). É também o mecanismo de autenticação do worker local (FR-13). Local/dev continua sem token.
- **S-7 (médio). CORS restrito:** trocar `app.use(cors())` por allowlist de origens (`CORS_ORIGINS` env). Em dev, `http://localhost:5173`.
- **S-8 (baixo). Escrita atômica e backup do `data.json`:** hoje `loadData`/`saveData` concorrentes podem corromper o arquivo (última escrita vence, ou JSON truncado). Escrever em arquivo temporário + `rename`, e manter 1 backup rotativo. (Migração para SQLite fica no Backlog.)
- **S-9 (baixo). Higiene do repositório:** adicionar `server/__pycache__/` e `server/cache/` ao `.gitignore`; avaliar tirar `server/data.json` do versionamento (é dado de usuário, não código). Containers com usuário non-root nos Dockerfiles.

---

## 5. Critérios de Aceite

1. Colar uma URL de YouTube com música conhecida (ex.: com letra no letras.mus.br e cifra no CifraClub) → Song criada com estrutura rotulada, letra, cifra e tom em **≤ 10s**, sem tocar em `yt-dlp`.
2. Rodando **em cloud** (sem acesso ao YouTube), o mesmo fluxo funciona; o enriquecimento fica `pending` e é concluído quando o worker local roda.
3. Adicionar a mesma música duas vezes → segunda vez não faz nenhuma chamada externa de áudio/STT (cache hit, verificável no log).
4. "Reanalisar" mostra progresso por etapa e nunca deixa a Song em estado vazio (`original_structure: []`).
5. `grep -r VITE_GEMINI_API_KEY dist/` após build → nenhuma ocorrência.
6. `curl /debug/analyze?path=/etc/passwd` → 404 (com `DEBUG_ENDPOINTS_ENABLED` ausente).
7. Requests a `/api/transcript` acima do rate limit → 429.

---

## 6. Plano de Implementação

| Fase | Escopo | Esforço |
|---|---|---|
| **1. Segurança imediata** | S-1, S-2, S-3, S-4, S-7, S-9 | Baixo (1 dia) |
| **2. Cache** | FR-10..12 nos fluxos atuais (ganho imediato sem refatorar) | Baixo (1 dia) |
| **3. Fast path** | FR-1..4, FR-16..18; backend orquestra (FR-19) | Médio (2–4 dias) |
| **4. Jobs assíncronos** | FR-5..9, S-5, S-8 | Médio (2–3 dias) |
| **5. Worker híbrido p/ cloud** | FR-13, S-6 | Médio (2–3 dias) |

Fases 1 e 2 são independentes e podem ser feitas já; 3→4→5 são sequenciais.

---

## 7. Riscos

| Risco | Mitigação |
|---|---|
| CifraClub mudar o HTML (parse do tom/cifra quebra) | Parser isolado com testes de fixture; fallback para inferência pela cifra/LLM |
| Scraping de letras/cifra também ser bloqueado em cloud | Menos provável (sites BR sem proteção agressiva); se ocorrer, rotear pelo worker local como o áudio |
| LLM rotular seções errado sem transcript | Já mitigado pela validação contra letra oficial; `review_required` continua marcando casos fracos |
| Fila em memória perder jobs no restart | Persistir fila em `server/cache/jobs.json`; jobs `running` voltam para `pending` no boot |

---

## 8. Backlog (fora do escopo desta spec, herdado da versão anterior)

Mantidos como candidatos futuros, em ordem de valor:

1. **Transposição de cifra em 1 clique** (frontend puro, esforço baixo).
2. **Editor de cifra visual** estilo Cifra Club (acordes sobre a letra).
3. **Reprocessamento em lote** (vira trivial após a fase 4: criar N jobs).
4. **Exportação PDF / ProPresenter / EasyWorship** (`jspdf` já é dependência).
5. **Metrônomo integrado** via Web Audio API.
6. **Migração `data.json` → SQLite** (integridade + consultas).
7. **Login/autenticação** (após fase de testes; S-6 é o paliativo até lá).
8. ~~Essentia real~~ — descartado: com o fast path, a análise por áudio deixa de ser gargalo de qualidade principal.
