#!/usr/bin/env node
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { requestEnvironment } from './forge-container.mjs';

export async function submitForgeReport({ serverUrl, workerId, attemptId, report }, request = requestEnvironment) {
  const server = new URL(serverUrl);
  if (!['http:', 'https:'].includes(server.protocol) || server.username || server.password || server.search || server.hash) throw new Error('Use the configured CloudX server URL.');
  if (![workerId, attemptId].every(id => typeof id === 'string' && /^[a-f0-9-]{36}$/u.test(id))) throw new Error('Current worker and attempt IDs are required.');
  const response = await request(new URL(`/api/forge/workers/${workerId}/report`, server), {
    method: 'POST', headers: { 'content-type': 'application/json', origin: server.origin },
    body: JSON.stringify({ attemptId, report }), signal: AbortSignal.timeout(65_000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? `Report submission failed (${response.status}).`);
  return result;
}

export async function readCandidateReport(filePath) {
  const file = await fs.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 1_000_000) throw new Error('Candidate report must be a regular file no larger than 1 MB.');
    const buffer = Buffer.alloc(1_000_001);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > 1_000_000) throw new Error('Candidate report exceeds 1 MB.');
    return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
  } finally { await file.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 5) throw new Error('Usage: forge-report.mjs WORKER_ID ATTEMPT_ID CANDIDATE_JSON_FILE');
    const [workerId, attemptId, file] = process.argv.slice(2);
    const report = await readCandidateReport(file);
    const result = await submitForgeReport({ serverUrl: process.env.CLOUDX_SERVER_URL, workerId, attemptId, report });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
