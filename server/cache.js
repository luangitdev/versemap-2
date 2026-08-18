import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = path.resolve(__dirname, 'cache');

async function ensureCacheDir() {
  await fs.mkdir(CACHE_DIR, { recursive: true });
}

function cachePath(videoId) {
  const safe = String(videoId || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!safe) throw new Error('invalid videoId for cache');
  return path.join(CACHE_DIR, `${safe}.json`);
}

export async function readCache(videoId) {
  await ensureCacheDir();
  try {
    const txt = await fs.readFile(cachePath(videoId), 'utf8');
    return JSON.parse(txt);
  } catch (e) {
    return null;
  }
}

export async function writeCache(videoId, data) {
  await ensureCacheDir();
  const p = cachePath(videoId);
  const tmp = `${p}.tmp.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  try {
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
    await fs.rename(tmp, p);
  } catch (e) {
    try { await fs.unlink(tmp); } catch (_) {}
    throw e;
  }
}

export async function updateCache(videoId, updater) {
  const cache = (await readCache(videoId)) || {};
  const updated = typeof updater === 'function' ? await updater(cache) : { ...cache, ...updater };
  await writeCache(videoId, updated);
  return updated;
}

export async function clearCache(videoId) {
  await ensureCacheDir();
  try {
    await fs.unlink(cachePath(videoId));
  } catch (_) {}
}
