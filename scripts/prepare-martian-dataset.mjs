/**
 * Prepare Martian Offline Code Review Benchmark (50 PRs: 25 Dev / 25 Test)
 * plus Clean PR negative controls (20 PRs: 10 Dev / 10 Test).
 *
 * Output:
 *   datasets/martian-offline/split.json
 *   datasets/martian-offline/cache/diffs/<id>.diff
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATASET_DIR = path.join(ROOT, 'datasets', 'martian-offline');
const GOLDEN_DIR = path.join(DATASET_DIR, 'golden_comments');
const DIFF_DIR = path.join(DATASET_DIR, 'cache', 'diffs');
fs.mkdirSync(DIFF_DIR, { recursive: true });

const REPO_META = [
  { file: 'cal_dot_com.json', key: 'calcom', language: 'typescript', upstream: 'calcom/cal.com' },
  { file: 'discourse.json', key: 'discourse', language: 'ruby', upstream: 'discourse/discourse' },
  { file: 'grafana.json', key: 'grafana', language: 'go', upstream: 'grafana/grafana' },
  { file: 'keycloak.json', key: 'keycloak', language: 'java', upstream: 'keycloak/keycloak' },
  { file: 'sentry.json', key: 'sentry', language: 'python', upstream: 'getsentry/sentry' },
];

async function fetchText(url, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'cordis-code-reviewer-dataset-prep' },
        redirect: 'follow',
      });
      if (res.ok) return await res.text();
      if (res.status === 404) return null;
      if (res.status === 429 || res.status >= 500) {
        await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
        continue;
      }
      throw new Error(`HTTP ${res.status} for ${url}`);
    } catch (err) {
      if (i === retries - 1) throw err;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  return null;
}

async function fetchJson(url) {
  const txt = await fetchText(url);
  return txt ? JSON.parse(txt) : null;
}

function parseDiffFiles(diffText) {
  const files = [];
  const chunks = diffText.split(/^diff --git /m).slice(1);
  for (const chunk of chunks) {
    const firstLine = chunk.split('\n', 1)[0] ?? '';
    const m = firstLine.match(/^a\/(.+?) b\/(.+)$/);
    const filePath = m ? m[2] : 'unknown';
    let additions = 0;
    let deletions = 0;
    for (const line of chunk.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) additions++;
      else if (line.startsWith('-') && !line.startsWith('---')) deletions++;
    }
    files.push({ path: filePath, additions, deletions });
  }
  return files;
}

async function fetchPrDiff(entry) {
  const target = path.join(DIFF_DIR, `${entry.id}.diff`);
  if (fs.existsSync(target) && fs.statSync(target).size > 20) {
    return fs.readFileSync(target, 'utf8');
  }
  const urls = [entry.url, entry.originalUrl].filter(Boolean);
  for (const u of urls) {
    const diffUrl = u.endsWith('.diff') ? u : `${u.replace(/\/$/, '')}.diff`;
    const text = await fetchText(diffUrl);
    if (text && text.includes('diff --git ')) {
      fs.writeFileSync(target, text, 'utf8');
      return text;
    }
  }
  return null;
}

async function collectCleanPrs(repoMeta, count = 4) {
  // Fetch recent closed & merged PRs from upstream with small, clean code changes (no review change requests)
  const apiUrl = `https://api.github.com/repos/${repoMeta.upstream}/pulls?state=closed&sort=updated&direction=desc&per_page=30`;
  const list = await fetchJson(apiUrl);
  if (!Array.isArray(list)) return [];
  const clean = [];
  for (const pr of list) {
    if (clean.length >= count) break;
    if (!pr.merged_at) continue;
    if ((pr.review_comments ?? 0) > 0) continue; // Only PRs merged cleanly with 0 inline review comments
    const id = `clean-${repoMeta.key}-${pr.number}`;
    const diffText = await fetchText(`${pr.html_url}.diff`);
    if (!diffText || !diffText.includes('diff --git ')) continue;
    const files = parseDiffFiles(diffText);
    const totalChanged = files.reduce((s, f) => s + f.additions + f.deletions, 0);
    // Keep realistic medium-small PRs (10..400 changed lines, 1..8 files)
    if (files.length < 1 || files.length > 8 || totalChanged < 10 || totalChanged > 400) continue;
    const target = path.join(DIFF_DIR, `${id}.diff`);
    fs.writeFileSync(target, diffText, 'utf8');
    clean.push({
      id,
      repo: repoMeta.key,
      language: repoMeta.language,
      prTitle: pr.title,
      url: pr.html_url,
      originalUrl: pr.html_url,
      isClean: true,
      goldenComments: [],
      fileCount: files.length,
      changedLinesTotal: totalChanged,
      diffFile: `datasets/martian-offline/cache/diffs/${id}.diff`,
    });
  }
  return clean;
}

async function main() {
  const martianPrs = [];
  for (const meta of REPO_META) {
    const raw = JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, meta.file), 'utf8'));
    raw.forEach((pr, idx) => {
      const split = idx % 2 === 0 ? 'dev' : 'test';
      martianPrs.push({
        id: `martian-${meta.key}-${String(idx + 1).padStart(2, '0')}`,
        repo: meta.key,
        language: meta.language,
        split,
        prTitle: pr.pr_title,
        url: pr.url,
        originalUrl: pr.original_url ?? null,
        isClean: false,
        goldenComments: (pr.comments ?? []).map((c, cIdx) => ({
          id: `g-${meta.key}-${idx + 1}-${cIdx + 1}`,
          comment: c.comment,
          severity: c.severity ?? 'Medium',
          category: c.category ?? 'bug',
        })),
      });
    });
  }

  console.log(`[prepare] Fetching diffs for ${martianPrs.length} Martian PRs...`);
  let ok = 0;
  let failed = 0;
  for (const pr of martianPrs) {
    try {
      const diff = await fetchPrDiff(pr);
      if (diff) {
        const files = parseDiffFiles(diff);
        pr.fileCount = files.length;
        pr.changedLinesTotal = files.reduce((s, f) => s + f.additions + f.deletions, 0);
        pr.diffFile = `datasets/martian-offline/cache/diffs/${pr.id}.diff`;
        ok++;
      } else {
        pr.diffMissing = true;
        failed++;
        console.warn(`[prepare] MISSING diff: ${pr.id} (${pr.url})`);
      }
    } catch (err) {
      pr.diffMissing = true;
      failed++;
      console.warn(`[prepare] ERROR diff ${pr.id}: ${err.message}`);
    }
  }
  console.log(`[prepare] Martian diffs ready: ${ok}/${martianPrs.length} (missing=${failed})`);

  // Collect 20 Clean PRs (4 per repo -> 2 dev, 2 test)
  const cleanPrs = [];
  for (const meta of REPO_META) {
    try {
      const found = await collectCleanPrs(meta, 4);
      found.forEach((pr, idx) => {
        pr.split = idx % 2 === 0 ? 'dev' : 'test';
        cleanPrs.push(pr);
      });
      console.log(`[prepare] Clean PRs for ${meta.key}: ${found.length}`);
    } catch (err) {
      console.warn(`[prepare] Clean PR fetch failed for ${meta.key}: ${err.message}`);
    }
  }

  const all = [...martianPrs, ...cleanPrs];
  const summary = {
    version: 'martian-offline-plus-clean.v1',
    createdAt: new Date().toISOString(),
    counts: {
      total: all.length,
      martianDev: martianPrs.filter((p) => p.split === 'dev').length,
      martianTest: martianPrs.filter((p) => p.split === 'test').length,
      cleanDev: cleanPrs.filter((p) => p.split === 'dev').length,
      cleanTest: cleanPrs.filter((p) => p.split === 'test').length,
      goldenCommentsTotal: martianPrs.reduce((s, p) => s + p.goldenComments.length, 0),
    },
    entries: all,
  };

  const outPath = path.join(DATASET_DIR, 'split.json');
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2), 'utf8');
  console.log('[prepare] Wrote split.json:', JSON.stringify(summary.counts));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
