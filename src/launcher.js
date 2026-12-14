import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stateRoot, projectConfig, readJson, saveJson, processAlive } from './launch-config.js';

export async function launch(request) {
  if (!['inspect', 'approve', 'delegate', 'report', 'status', 'pause', 'unpause', 'revoke', 'retry', 'resume', 'reply', 'cancel', 'logs', 'stop'].includes(request.operation)) {
    return { code: 'UNSUPPORTED_OPERATION', error: 'Only inspection reviews are available. Offer a review and wait for acceptance before delegating.' };
  }
  const config = await projectConfig(request.project, request.worker);
  const active = await readJson(path.join(stateRoot, 'active.json'));
  const bridgeRunning = active?.project === config.project && processAlive(active.pid);
  if (request.operation === 'inspect') return { project: config.project, fingerprint: config.fingerprint, approved: config.approved, worker: config.worker, launchFiles: config.files, bridgeRunning };
  if (request.operation === 'approve') {
    if (request.fingerprint !== config.fingerprint) return { code: 'APPROVAL_REQUIRED', error: 'Inspect and approve the current launch fingerprint' };
    await saveJson(path.join(config.directory, 'approval.json'), { project: config.project, worker: config.worker, fingerprint: config.fingerprint, approvedAt: new Date().toISOString() });
    return { project: config.project, approved: true };
  }
  if (!config.approved && !['report', 'status', 'logs', 'revoke', 'stop', 'cancel'].includes(request.operation)) return { code: 'APPROVAL_REQUIRED', error: 'Inspect the project and approve its current launch configuration', fingerprint: config.fingerprint };
  return { code: 'NOT_IMPLEMENTED', error: 'Launcher operation is not available yet' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    console.log(JSON.stringify(await launch(JSON.parse(input))));
  } catch (error) { console.log(JSON.stringify({ code: 'LAUNCHER_ERROR', error: error.message })); }
}
