import { createClient } from '@base44/sdk';
import { appParams } from '@/lib/app-params';

const { appId, token, functionsVersion, appBaseUrl } = appParams;

let base44;
const useGemini = import.meta.env.VITE_USE_GEMINI === 'true';

if (useGemini) {
  const getApiBase = () => import.meta.env.VITE_LOCAL_API_BASE || (typeof window !== 'undefined' ? `${window.location.protocol}//${window.location.hostname}:3000` : 'http://localhost:3000');

  const integrations = {
    Core: {
      InvokeLLM: async ({ prompt, model }) => {
        const API_BASE = getApiBase();
        const resp = await fetch(`${API_BASE}/api/llm/invoke`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt, model })
        });
        return resp.json();
      }
    }
  };

  const entities = {
    Song: {
      list: async () => fetch(`${getApiBase()}/api/apps/${appId}/entities/Song`).then(r => r.json()),
      create: async (data) => fetch(`${getApiBase()}/api/apps/${appId}/entities/Song`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }).then(r => r.json()),
      update: async (id, data) => fetch(`${getApiBase()}/api/apps/${appId}/entities/Song/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }).then(r => r.json()),
      delete: async (id) => fetch(`${getApiBase()}/api/apps/${appId}/entities/Song/${id}`, { method: 'DELETE' }).then(r => r.json())
    },
    Setlist: {
      list: async () => fetch(`${getApiBase()}/api/apps/${appId}/entities/Setlist`).then(r => r.json()),
      create: async (data) => fetch(`${getApiBase()}/api/apps/${appId}/entities/Setlist`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }).then(r => r.json())
      ,
      update: async (id, data) => fetch(`${getApiBase()}/api/apps/${appId}/entities/Setlist/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }).then(r => r.json()),
      delete: async (id) => fetch(`${getApiBase()}/api/apps/${appId}/entities/Setlist/${id}`, { method: 'DELETE' }).then(r => r.json())
    }
  };

  base44 = { integrations, entities };
} else {
  base44 = createClient({
    appId,
    token,
    functionsVersion,
    serverUrl: '',
    requiresAuth: false,
    appBaseUrl
  });
}

export { base44 };
