import { expect, it, vi } from 'vitest';
import { submitForgeRequest } from './forge-request.mjs';

it('submits one typed decision to the exact originating attempt and preserves server scope errors', async () => {
  const input = { serverUrl: 'http://127.0.0.1:3001', workerId: 'a'.repeat(36), attemptId: 'b'.repeat(36), candidate: { id: 'cutover', kind: 'approval', action: 'Perform only the ADR cutover' } };
  const request = vi.fn(async (_url, _options) => ({ ok: true, json: async () => ({ request: { id: 'decision' } }) }));
  expect(await submitForgeRequest(input, request)).toEqual({ request: { id: 'decision' } });
  expect(String(request.mock.calls[0][0])).toBe(`${input.serverUrl}/api/forge/workers/${input.workerId}/requests`);
  expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ ...input.candidate, attemptId: input.attemptId });
  expect(request.mock.calls[0][1].headers.origin).toBe(input.serverUrl);
  await expect(submitForgeRequest(input, async () => ({ ok: false, status: 409, json: async () => ({ error: 'The current attempt changed.' }) }))).rejects.toThrow('current attempt changed');
  await expect(submitForgeRequest({ ...input, attemptId: 'stale' }, request)).rejects.toThrow('attempt IDs');
  await expect(submitForgeRequest({ ...input, serverUrl: 'http://user:secret@localhost' }, request)).rejects.toThrow('configured CloudX');
  expect(request).toHaveBeenCalledOnce();
});
