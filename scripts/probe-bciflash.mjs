/**
 * Probe bciflash gateway behavior for `reasoning_effort`, `thinking`, token usage,
 * response structure, and safe concurrency ceiling (3 -> 5 -> 8 -> 10).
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

const API_KEY = process.env.BCILAB_FLASH_KEY || process.env.BCIFLASH_API_KEY;
if (!API_KEY) {
  throw new Error('Missing BCILAB_FLASH_KEY or BCIFLASH_API_KEY in environment / .env');
}
const KEY_SOURCE = process.env.BCILAB_FLASH_KEY ? 'BCILAB_FLASH_KEY' : 'BCIFLASH_API_KEY';
const ENDPOINT = 'http://10.101.169.111:18080/v1/chat/completions';
const MODEL = 'bcilab-flash';

function sanitize(text) {
  return API_KEY ? String(text).replaceAll(API_KEY, '[REDACTED]') : String(text);
}

const REVIEW_SYSTEM_PROMPT =
  'You are a senior code reviewer. Analyze the diff for concrete bugs and return STRICT JSON ONLY: {"findings":[{"line":number,"severity":"error|warning","message":string,"evidence":string}]}.';

const REVIEW_USER_PROMPT = `Target File: auth/session.ts
Diff:
@@ -10,6 +10,9 @@ export async function getSessionUser(req: Request, store: SessionStore) {
   const token = req.headers.get('authorization')?.replace(/^Bearer\\s+/i, '');
-  if (!token) return null;
+  const session = await store.get(token);
+  if (session.expired) return null;
   return session.user;
 }`;

async function sendProbeRequest(label, extraBody, timeoutMs = 120_000) {
  const payload = {
    model: MODEL,
    temperature: 0.2,
    max_tokens: 8192,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: REVIEW_SYSTEM_PROMPT },
      { role: 'user', content: REVIEW_USER_PROMPT },
    ],
    ...extraBody,
  };
  const t0 = Date.now();
  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${API_KEY}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const elapsedMs = Date.now() - t0;
    const rawText = await res.text();
    if (!res.ok) {
      return {
        label,
        ok: false,
        status: res.status,
        elapsedMs,
        error: sanitize(rawText).slice(0, 400),
      };
    }
    const data = JSON.parse(rawText);
    const choice = data.choices?.[0];
    const msg = choice?.message ?? {};
    const content = msg.content ?? '';
    const reasoning = msg.reasoning_content ?? msg.reasoning ?? '';
    let validJson = false;
    let findingsCount = null;
    try {
      const parsed = JSON.parse(content);
      validJson = typeof parsed === 'object' && parsed !== null;
      findingsCount = Array.isArray(parsed.findings) ? parsed.findings.length : null;
    } catch {
      validJson = false;
    }
    return {
      label,
      ok: true,
      status: res.status,
      elapsedMs,
      model: data.model,
      finishReason: choice?.finish_reason ?? null,
      contentLen: content.length,
      reasoningLen: typeof reasoning === 'string' ? reasoning.length : 0,
      hasReasoningField: Object.keys(msg).filter((k) => k !== 'role' && k !== 'content'),
      validJson,
      findingsCount,
      usage: data.usage ?? null,
      contentPreview: content.slice(0, 220).replace(/\s+/g, ' '),
    };
  } catch (err) {
    return {
      label,
      ok: false,
      status: 0,
      elapsedMs: Date.now() - t0,
      error: sanitize(err instanceof Error ? err.message : String(err)),
    };
  }
}

async function probeConcurrencyLevel(concurrency) {
  const t0 = Date.now();
  const calls = Array.from({ length: concurrency }, (_, i) =>
    sendProbeRequest(
      `conc-${concurrency}-#${i + 1}`,
      {
        reasoning_effort: 'high',
        max_tokens: 4096,
        messages: [
          { role: 'system', content: 'Return strict JSON only: {"id": number, "bug": boolean, "reason": string}.' },
          {
            role: 'user',
            content: `Request #${i + 1}: Check \`if (user = null)\` in JS. Is this a bug?`,
          },
        ],
      },
      120_000,
    ),
  );
  const results = await Promise.all(calls);
  const wallMs = Date.now() - t0;
  const ok = results.filter((r) => r.ok);
  const r429 = results.filter((r) => r.status === 429);
  const otherErr = results.filter((r) => !r.ok && r.status !== 429);
  const latencies = ok.map((r) => r.elapsedMs).sort((a, b) => a - b);
  const p50 = latencies[Math.floor(latencies.length * 0.5)] ?? 0;
  const p95 = latencies[Math.floor(latencies.length * 0.95)] ?? 0;
  console.log(
    `[concurrency=${String(concurrency).padStart(2)}] ok=${ok.length}/${concurrency} | 429=${r429.length} | otherErr=${otherErr.length} | wall=${(wallMs / 1000).toFixed(2)}s | p50=${p50}ms | p95=${p95}ms` +
      (r429[0] ? ` | sample429=${r429[0].error}` : '') +
      (otherErr[0] ? ` | sampleErr=${otherErr[0].error}` : ''),
  );
  return { concurrency, ok: ok.length, r429: r429.length, otherErr: otherErr.length, wallMs, p50, p95 };
}

async function main() {
  console.log(`[probe-bciflash] keySource=${KEY_SOURCE} keyLen=${API_KEY.length} endpoint=${ENDPOINT} model=${MODEL}`);

  const cases = [
    ['Case 1: reasoning_effort="high"', { reasoning_effort: 'high' }],
    ['Case 2: thinking={type:"enabled"}', { thinking: { type: 'enabled' } }],
    ['Case 3: reasoning_effort="low"', { reasoning_effort: 'low' }],
  ];

  const modeResults = [];
  for (const [label, extra] of cases) {
    const res = await sendProbeRequest(label, extra);
    modeResults.push(res);
    console.log(JSON.stringify(res));
    if (res.status === 401 || res.status === 403 || (res.error && /budget_exceeded|insufficient_quota/i.test(res.error))) {
      console.error('[probe-bciflash] Fatal auth/quota error, stopping probe.');
      process.exitCode = 2;
      return;
    }
  }

  console.log('\n[probe-bciflash] Probing concurrency ceiling: 3 -> 5 -> 8 -> 10 ...');
  const concResults = [];
  for (const c of [3, 5, 8, 10]) {
    const r = await probeConcurrencyLevel(c);
    concResults.push(r);
    if (r.r429 > 0 || r.otherErr > 0) {
      console.log(`[probe-bciflash] Hit 429/error at concurrency=${c}, stopping escalation.`);
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
}

main().catch((err) => {
  console.error('[probe-bciflash] Fatal:', sanitize(err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
