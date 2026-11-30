import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { readCandidateReport, submitForgeReport } from './forge-report.mjs';

const input = { serverUrl: 'http://127.0.0.1:3001', workerId: 'a'.repeat(36), attemptId: 'b'.repeat(36), report: { kind: 'issue', title: 'Change', body: 'Validated.' } };

it('submits the candidate for its exact owner and reports producer validation errors', async () => {
  const request = vi.fn(async () => ({ ok: true, json: async () => ({ submitted: true }) }));
  expect(await submitForgeReport(input, request)).toEqual({ submitted: true });
  expect(String(request.mock.calls[0][0])).toBe(`${input.serverUrl}/api/forge/workers/${input.workerId}/report`);
  expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ attemptId: input.attemptId, report: input.report });
  expect(request.mock.calls[0][1].headers.origin).toBe(input.serverUrl);
  await expect(submitForgeReport(input, async () => ({ ok: false, status: 400, json: async () => ({ error: 'Incomplete batch issues must explain their blocker or remaining work.' }) }))).rejects.toThrow('Incomplete batch issues');
  await expect(submitForgeReport({ ...input, attemptId: 'old' }, request)).rejects.toThrow('attempt IDs');
  await expect(submitForgeReport({ ...input, serverUrl: 'http://user:secret@localhost' }, request)).rejects.toThrow('configured CloudX');
  expect(request).toHaveBeenCalledOnce();
});

it('reads only bounded regular JSON candidates without following symbolic links', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-report-client-'));
  const file = path.join(directory, 'candidate.json'), link = path.join(directory, 'link.json');
  try {
    await fs.writeFile(file, JSON.stringify(input.report));
    expect(await readCandidateReport(file)).toEqual(input.report);
    await fs.symlink(file, link);
    await expect(readCandidateReport(link)).rejects.toThrow();
    await fs.writeFile(file, 'x'.repeat(1_000_001));
    await expect(readCandidateReport(file)).rejects.toThrow('1 MB');
    await fs.writeFile(file, 'not json');
    await expect(readCandidateReport(file)).rejects.toThrow();
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});
