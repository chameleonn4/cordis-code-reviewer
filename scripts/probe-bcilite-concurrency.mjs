/**
 * Probe real concurrency ceiling of `bcilite` (MiniMax 3.1 Flash on lab gateway)
 * across concurrency levels 6, 8, 10, 12 using tiny low-token prompts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = path.join(ROOT, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    if (!process.env[k]) process.env[k] = v;
  }
}

const API_KEY = process.env.BCILITE_API_KEY;
if (!API_KEY) throw new Error('Missing BCILITE_API_KEY');
const ENDPOINT = 'http://10.101.169.111:18080/v1/chat/completions';

async function oneCall(idx) {
  const t0 = Date.now();
  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${API_KEY}`,
      },
      body: JSON.stringify({
        model: 'bcilab-lite',
        temperature: 0,
        max_tokens: 180,
        messages: [{ role: 'user', content: `List 5 concise best practices for concurrent TypeScript error handling (request #${idx}) as JSON {"id":${idx},"items":[...]}.` }],
      }),
      signal: AbortSignal.timeout(45_000),
    });
    const elapsed = Date.now() - t0;
    if (res.status === 429) {
      const txt = await res.text().catch(() => '');
      return { ok: false, status: 429, elapsed, err: txt.slice(0, 160) };
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return { ok: false, status: res.status, elapsed, err: txt.slice(0, 160) };
    }
    await res.json();
    return { ok: true, status: 200, elapsed };
  } catch (e) {
    return { ok: false, status: 0, elapsed: Date.now() - t0, err: e.message };
  }
}

async function probeLevel(concurrency) {
  const t0 = Date.now();
  const results = await Promise.all(
    Array.from({ length: concurrency }, (_, i) => oneCall(i + 1)),
  );
  const wallMs = Date.now() - t0;
  const ok = results.filter((r) => r.ok);
  const r429 = results.filter((r) => r.status === 429);
  const otherErr = results.filter((r) => !r.ok && r.status !== 429);
  const latencies = ok.map((r) => r.elapsed).sort((a, b) => a - b);
  const p50 = latencies[Math.floor(latencies.length * 0.5)] ?? 0;
  const p95 = latencies[Math.floor(latencies.length * 0.95)] ?? 0;
  console.log(
    `concurrency=${String(concurrency).padStart(2)} | ok=${ok.length}/${concurrency} | 429=${r429.length} | otherErr=${otherErr.length} | ` +
      `wall=${(wallMs / 1000).toFixed(2)}s | p50=${p50}ms | p95=${p95}ms` +
      (r429[0] ? ` | sample429=${r429[0].err}` : '') +
      (otherErr[0] ? ` | sampleErr=${otherErr[0].err}` : ''),
  );
  return { concurrency, ok: ok.length, r429: r429.length, otherErr: otherErr.length, wallMs };
}

async function main() {
  console.log('[probe] Probing bcilite real in-flight concurrency levels: 8, 10, 12, 15 ...');
  for (const c of [8, 10, 12, 15]) {
    const r = await probeLevel(c);
    if (r.r429 > 0) {
      console.log(`[probe] Hit 429 at concurrency=${c}, stopping escalation.`);
      break;
    }
    await new Promise((res) => setTimeout(res, 2500));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
