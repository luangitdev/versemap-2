import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { randomUUID } from 'crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const JOBS_FILE = path.resolve(__dirname, 'cache', 'jobs.json');

let _jobs = new Map();
let _running = 0;
const CONCURRENCY = 1;

async function loadJobs() {
  try {
    const txt = await fs.readFile(JOBS_FILE, 'utf8');
    const list = JSON.parse(txt);
    if (Array.isArray(list)) {
      _jobs = new Map(list.map(j => [j.id, j]));
    }
  } catch (e) {
    _jobs = new Map();
  }
}

async function persistJobs() {
  await fs.mkdir(path.dirname(JOBS_FILE), { recursive: true });
  const tmp = `${JOBS_FILE}.tmp.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  try {
    await fs.writeFile(tmp, JSON.stringify([..._jobs.values()], null, 2), 'utf8');
    await fs.rename(tmp, JOBS_FILE);
  } catch (e) {
    try { await fs.unlink(tmp); } catch (_) {}
    throw e;
  }
}

function now() {
  return new Date().toISOString();
}

export function getJob(id) {
  return _jobs.get(id) || null;
}

export function listPendingJobs() {
  return [..._jobs.values()].filter(j => j.status === 'pending');
}

export async function createJob({ type, payload, songId }) {
  const job = {
    id: randomUUID(),
    type,
    status: 'pending',
    step: 'queued',
    progress: 0,
    payload,
    songId,
    result: null,
    error: null,
    createdAt: now(),
    updatedAt: now(),
    attempts: 0,
  };
  _jobs.set(job.id, job);
  await persistJobs();
  return job;
}

export async function updateJob(id, updater) {
  const job = _jobs.get(id);
  if (!job) return null;
  const updated = typeof updater === 'function' ? await updater(job) : { ...job, ...updater };
  updated.updatedAt = now();
  _jobs.set(id, updated);
  await persistJobs();
  return updated;
}

export async function completeJob(id, result) {
  return updateJob(id, (job) => ({
    ...job,
    status: 'done',
    step: 'complete',
    progress: 100,
    result,
  }));
}

export async function failJob(id, error) {
  return updateJob(id, (job) => ({
    ...job,
    status: job.attempts < 1 ? 'pending' : 'failed',
    step: job.attempts < 1 ? 'retry' : 'failed',
    error: String(error?.message || error),
    attempts: job.attempts + 1,
  }));
}

// Reset jobs that were running when the server restarted.
export async function resetRunningJobs() {
  for (const [id, job] of _jobs) {
    if (job.status === 'running') {
      _jobs.set(id, { ...job, status: 'pending', step: 'recovered', progress: 0 });
    }
  }
  await persistJobs();
}

export async function initJobQueue(processor) {
  await loadJobs();
  await resetRunningJobs();

  async function tick() {
    if (_running >= CONCURRENCY) return;
    const pending = [..._jobs.values()].find(j => j.status === 'pending');
    if (!pending) return;

    _running += 1;
    try {
      await updateJob(pending.id, (job) => ({ ...job, status: 'running', step: 'starting', attempts: job.attempts + 1 }));
      await processor(pending, (step, progress) => {
        updateJob(pending.id, (job) => ({ ...job, step, progress }));
      });
      await completeJob(pending.id, pending.result);
    } catch (err) {
      console.error(`[job ${pending.id}] failed:`, err);
      await failJob(pending.id, err);
    } finally {
      _running -= 1;
      setTimeout(tick, 1000);
    }
  }

  setInterval(tick, 3000);
  tick();
}
