import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, realpath, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const stateRoot = path.resolve(process.env.FREEBUFF_CONNECT_STATE || path.join(homedir(), '.local/state/freebuff-connect/launcher'));
export const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export function credentialFile() { return process.env.FREEBUFF_CONNECT_CREDENTIALS || path.join(homedir(), '.config/freebuff-connect/tokens.env'); }
export function providerBlockFile() { return path.join(path.dirname(credentialFile()), 'worker-execution-block.json'); }

export async function readJson(file, fallback = null) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

export async function saveJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
  await rename(temporary, file);
}

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}

export async function projectConfig(project, worker) {
  project = await realpath(project);
  const key = createHash('sha256').update(project).digest('hex');
  const directory = path.join(stateRoot, 'projects', key);
  const saved = await readJson(path.join(directory, 'approval.json'));
  worker ??= saved?.worker ?? { command: execFileSync('/usr/bin/which', ['freebuff'], { encoding: 'utf8' }).trim(), args: [] };
  if (typeof worker.command !== 'string' || !path.isAbsolute(worker.command) || !Array.isArray(worker.args) || worker.args.some(arg => typeof arg !== 'string')) throw new Error('Worker needs an absolute command and string args');
  const files = [];
  const visited = new Set();
  async function collect(file) {
    try {
      const info = await stat(file);
      if (info.isDirectory()) {
        const target = await realpath(file);
        if (visited.has(target)) return;
        visited.add(target);
        for (const entry of (await readdir(file)).sort()) await collect(path.join(file, entry));
      } else if (info.isFile()) files.push({ file, target: await realpath(file), hash: createHash('sha256').update(await readFile(file)).digest('hex') });
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  async function collectAgents(directory) {
    try {
      for (const entry of (await readdir(directory)).sort()) {
        if (['skills', '.skill-lock.json', '__pycache__', '.DS_Store'].includes(entry)) continue;
        await collect(path.join(directory, entry));
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  await collect(worker.command);
  // The installed wrapper delegates to these files; a binary update changes approval too.
  if (path.basename(worker.command) === 'freebuff') {
    const packageDirectory = path.dirname(await realpath(worker.command));
    await collect(path.join(packageDirectory, 'launcher.js'));
    await collect(path.join(packageDirectory, 'package.json'));
    await collect(path.join(process.env.FREEBUFF_CONFIG_DIR || path.join(homedir(), '.config/manicode'), 'freebuff'));
  }
  for (const arg of worker.args) if (path.isAbsolute(arg)) await collect(arg);
  let parent = project;
  while (true) {
    await collectAgents(path.join(parent, '.agents'));
    const next = path.dirname(parent);
    if (next === parent) break;
    parent = next;
  }
  if (!project.startsWith(homedir() + path.sep)) await collectAgents(path.join(homedir(), '.agents'));
  const fingerprint = createHash('sha256').update(JSON.stringify({ project, worker, files })).digest('hex');
  const previous = new Map((saved?.files ?? []).map(file => [file.file, JSON.stringify([file.hash, file.target])]));
  const current = new Map(files.map(file => [file.file, JSON.stringify([file.hash, file.target])]));
  const changes = [...new Set([...previous.keys(), ...current.keys()])].filter(file => previous.get(file) !== current.get(file));
  return { project, directory, worker, files, changes, fingerprint, approved: saved?.fingerprint === fingerprint && !saved.revoked, saved };
}

export async function credentials() {
  const file = credentialFile();
  const text = await readFile(file, 'utf8');
  const result = {};
  for (const name of ['BRIDGE_COORDINATOR_TOKEN', 'BRIDGE_WORKER_TOKEN']) {
    const match = new RegExp(`^(?:export )?${name}=([a-zA-Z0-9_-]+)$`, 'm').exec(text);
    if (!match) throw new Error(`Missing ${name} in private credential file`);
    result[name] = match[1];
  }
  return result;
}
