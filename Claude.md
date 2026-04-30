# Resumo do Projeto (para uso com modelos de linguagem)

Este arquivo resume o projeto, comandos úteis e exemplos de prompts para trabalhar com modelos como Claude/GPT ao colaborar no repositório.

## Visão rápida
- Tipo: Aplicação frontend React + Vite
- Entradas: `src/main.jsx`, `src/App.jsx`
- Roteamento: `react-router-dom` com páginas em `src/pages`
- Gerenciamento de estado/requests: `@tanstack/react-query`
- Autenticação: `src/lib/AuthContext.jsx` (provedor `AuthProvider`)

## Principais dependências
- React, React DOM
- Vite (dev server / build)
- TailwindCSS
- @tanstack/react-query
- react-router-dom
- base44 SDK (presente como `@base44/sdk`)

## Como rodar (local)
Instale dependências e rode em modo desenvolvimento:

```bash
npm install
npm run dev
```

Build e preview:

```bash
npm run build
npm run preview
```

Lint e typecheck úteis:

```bash
npm run lint       # checa ESLint
npm run lint:fix   # tenta corrigir
npm run typecheck  # tsc (configurada via jsconfig.json)
```

## Arquivos/locais importantes
- `src/main.jsx` — ponto de entrada (monta `<App />`).
- `src/App.jsx` — composição do app, providers e rotas.
- `src/lib/AuthContext.jsx` — lógica de autenticação.
- `src/lib/query-client.js` — cliente do react-query.
- `src/components/layout/AppLayout.jsx` — layout principal e sidebar.
- `src/pages/*` — páginas (Home, SongsLibrary, Setlists, etc.).
- `src/components/songs/*` — componentes relacionados a músicas (ChordSheet, SongCard, StructureEditor, StructureTimeline).
- `src/utils/index.ts` — utilitários do projeto.

## Verificações rápidas que fiz
- `package.json` contém scripts: `dev`, `build`, `preview`, `lint`, `lint:fix`, `typecheck`.
- Ponto de entrada React é `src/main.jsx` e renderiza `App`.
- `src/App.jsx` usa `AuthProvider` e `QueryClientProvider` e define rotas principais.

Observação: não detectei um `.env` explícito no sumário; verifique variáveis de ambiente necessárias para `@base44/sdk` ou integrações.

## Recomendação para pedir ajuda ao modelo (prompt templates)

1) Prompt inicial (system) — defina o papel do assistente:

```
Você é um assistente de desenvolvimento focado em aplicações React/Vite. Ao responder, seja conciso, sugira mudanças de código quando necessário e forneça patches prontos no formato de diff ou arquivos para aplicar.
```

2) Prompt para análise de bug:

```
Contexto: repositório local com Vite/React. Arquivo(s) relevantes: <lista de arquivos ou caminhos>. Comando reproduzível: <comando/npm script>. Logs/erros: <cole aqui>. Descreva comportamento esperado.

Tarefa: analise a causa do erro e proponha uma correção mínima. Se possível, gere um patch aplicável em formato git-diff para o(s) arquivo(s) afetados.
```

3) Prompt para refatoração ou melhoria:

```
Objetivo: <ex.: reduzir tempo de carregamento da página X, melhorar legibilidade de Y>. Arquivos relevantes: <caminhos>. Restrições: <ex.: sem alterar API backend>. Forneça um plano curto e um patch aplicável.
```

4) Prompt para sumarizar o projeto (curta):

```
Leia a árvore do repositório e gere um resumo em 5-8 linhas explicando responsabilidade dos principais módulos, pontos de entrada, e scripts para executar localmente.
```

## Boas práticas ao solicitar mudanças
- Sempre inclua o caminho dos arquivos relevantes.
- Compartilhe erros de console/terminal e o comando exato que gerou(s) o problema.
- Indique contexto: navegador/versão Node/OS se for problema de ambiente.
- Peça patches em diff ou arquivos completos para aplicar com ferramentas como `git apply` ou `apply_patch`.

## Próximos passos recomendados
- Verificar existência de variáveis de ambiente e documentá-las (`.env.example`).
- Rodar `npm run lint` e `npm run typecheck` para capturar problemas iniciais.
- Adicionar um README (se desejar, posso gerar um README mais detalhado).

---
Arquivo gerado automaticamente para ajudar interações com modelos de linguagem. Se quiser que eu gere um `README.md` completo ou aplique correções automaticamente, diga quais ações prefere.
