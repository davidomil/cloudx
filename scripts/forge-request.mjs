#!/usr/bin/env node
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { requestEnvironment } from './forge-container.mjs';

export async function submitForgeRequest({ serverUrl, workerId, attemptId, candidate }, request = requestEnvironment) {
  const server = new URL(serverUrl);
  if (!['http:', 'https:'].includes(server.protocol) || server.username || server.password || server.search || server.hash) throw new Error('Use the configured CloudX server URL.');
  if (![workerId, attemptId].every(id => typeof id === 'string' && /^[a-f0-9-]{36}$/u.test(id))) throw new Error('Current worker and attempt IDs are required.');
  const response = await request(new URL(`/api/forge/workers/${workerId}/requests`, server), {
    method: 'POST', headers: { 'content-type': 'application/json', origin: server.origin },
    body: JSON.stringify({ ...candidate, attemptId }), signal: AbortSignal.timeout(65_000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? `Request submission failed (${response.status}).`);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 5) throw new Error('Usage: forge-request.mjs WORKER_ID ATTEMPT_ID CANDIDATE_JSON_FILE');
    const [workerId, attemptId, file] = process.argv.slice(2);
    const candidate = JSON.parse(await fs.readFile(file, 'utf8'));
    process.stdout.write(`${JSON.stringify(await submitForgeRequest({ serverUrl: process.env.CLOUDX_SERVER_URL, workerId, attemptId, candidate }))}\n`);
  } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
