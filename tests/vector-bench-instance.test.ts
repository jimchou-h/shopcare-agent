import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { cleanupBenchInstance, startBenchInstance, validateBenchInstanceRequest } from '../scripts/bench/vector-instance.js';

const runId = '0123456789abcdef';

it('isolates the requested run, allows optional IPv4 loopback and rejects other projects and endpoints', () => {
  expect(validateBenchInstanceRequest({ runId, runDirectory: '.', endpoint: '127.0.0.1:42000' })).toMatchObject({
    project: `shopcare-bench-${runId}`, port: 42000
  });
  expect(() => validateBenchInstanceRequest({ runId, runDirectory: '.', project: 'shopcare-vector' })).toThrow('bench_invalid_project');
  expect(() => validateBenchInstanceRequest({ runId, runDirectory: '.', endpoint: '192.0.2.1:19530' })).toThrow('bench_invalid_endpoint');
  expect(() => validateBenchInstanceRequest({ runId, runDirectory: '.', endpoint: '127.0.0.1:65536' })).toThrow('bench_invalid_endpoint');
  expect(() => validateBenchInstanceRequest({ runId: '../escape', runDirectory: '.' })).toThrow('bench_invalid_run_id');
});

it('rejects production Compose names before calling Docker and keeps unregistered recovery read-only', async () => {
  const docker = vi.fn(() => Promise.resolve(''));
  const runDirectory = await mkdtemp(join(tmpdir(), 'shopcare-bench-instance-'));
  try {
    await expect(startBenchInstance({ runId, runDirectory, project: 'shopcare-vector' }, { docker })).rejects.toThrow('bench_invalid_project');
    await expect(cleanupBenchInstance({ runId, runDirectory }, { docker })).resolves.toMatchObject({ status: 'absent' });
    expect(docker).not.toHaveBeenCalled();
  } finally {
    await rmdir(runDirectory);
  }
});
