import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

it('caps six parallel arms across real Cordis Loader contexts at fifteen HTTP requests', async () => {
  let active = 0, peak = 0, requests = 0;
  const server = createServer((request, response) => {
    request.resume();
    active++; requests++; peak = Math.max(peak, active);
    setTimeout(() => {
      active--;
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ model: 'mock-lite', choices: [{ message: { content: 'ok' } }] }));
    }, 40);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server address');
  const dir = mkdtempSync(join(process.cwd(), '.cordis-parallel-test-'));
  const config = join(dir, 'cordis.yml');
  const officialLoader = pathToFileURL(resolve('scripts/official-loader.ts')).href;
  writeFileSync(config, ['- id: llm', '  name: ../dist/plugins/services/llm.js', '  config:', `    baseURL: http://127.0.0.1:${address.port}/v1`, '    apiKey: dummy-test-key', '    model: mock-lite', '    maxConcurrentRequests: 15'].join('\n'));
  const probe = join(dir, 'probe.mjs');
  writeFileSync(probe, `
    import { Context } from 'cordis';
    import Loader from '@cordisjs/loader';
    import { configureOfficialLoader, createRuntimeLoaderConfig, getLoaderService, stopOfficialLoader } from ${JSON.stringify(officialLoader)};
    const contexts = [new Context(), new Context()];
    const services = [];
    const configs = [];
    try {
      for (const ctx of contexts) {
        const config = createRuntimeLoaderConfig(process.argv[2]); configs.push(config);
        ctx.plugin(Loader, { name: 'cordis', filename: config.path });
        configureOfficialLoader(ctx); await ctx.start();
        services.push(getLoaderService(ctx, 'llm'));
      }
      services[0].setRequestsPaused(true);
      const pending = Promise.all(Array.from({ length: 6 }, (_, arm) => services[arm % 2].withConcurrencyScope('arm-' + arm, () => Promise.all(
        Array.from({ length: 8 }, () => services[arm % 2].askDetailed('mock review'))
      ))));
      await new Promise(resolve => setTimeout(resolve, 100));
      console.log('PAUSE_RESULT:' + JSON.stringify(services.map(service => service.concurrencyStatus)));
      services[1].setRequestsPaused(false);
      await pending;
      console.log('CAP_RESULT:' + JSON.stringify(services.map(service => service.concurrencyStatus)));
      console.log('SCOPE_RESULT:' + JSON.stringify(Array.from({length:6},(_,arm)=>services[0].getScopeConcurrency('arm-'+arm))));
    } finally {
      for (const ctx of contexts) { await ctx.stop(); await stopOfficialLoader(ctx); }
      for (const config of configs) config.dispose();
    }
  `);
  try {
    const result = await new Promise<{ code: number | null; output: string }>((done, reject) => {
      const child = spawn(process.execPath, ['--expose-internals', '--import', 'tsx', probe, config], { cwd: process.cwd(), env: process.env });
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
      child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
      child.on('error', reject);
      child.on('close', (code) => done({ code, output }));
    });
    expect(result.code, result.output).toBe(0);
    expect(requests).toBe(48);
    expect(peak).toBe(15);
    const paused = JSON.parse(result.output.split('PAUSE_RESULT:')[1].split('\n')[0]) as Array<Record<string, number>>;
    expect(paused).toEqual([expect.objectContaining({ active: 0, waiting: 48, peak: 0 }), expect.objectContaining({ active: 0, waiting: 48, peak: 0 })]);
    const cap = JSON.parse(result.output.split('CAP_RESULT:')[1].split('\n')[0]) as Array<Record<string, number>>;
    expect(cap).toEqual([expect.objectContaining({active:0,waiting:0,max:15,peak:15}), expect.objectContaining({active:0,waiting:0,max:15,peak:15})]);
    const scopes = JSON.parse(result.output.split('SCOPE_RESULT:')[1].split('\n')[0]) as Array<Record<string, number>>;
    expect(scopes).toHaveLength(6);
    for (const scope of scopes) {
      expect(scope).toMatchObject({active:0,waiting:0});
      expect(scope.peak).toBeGreaterThan(0);
      expect(scope.peak).toBeLessThanOrEqual(8);
    }
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
