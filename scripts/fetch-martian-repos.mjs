/**
 * Lightweight Bare + Shallow PR Ref Fetcher for Martian Offline (50 PRs) + Clean PRs.
 *
 * Fetches ONLY the exact `refs/pull/<N>/head` commits needed by `split.json`
 * into bare repos under `datasets/martian-offline/repos/<owner>__<repo>.git`
 * using `--filter=blob:none --depth=2` so disk footprint stays minimal and
 * cross-file `git show` / `git grep` runs concurrently with zero checkout locking.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SPLIT_PATH = path.join(ROOT, 'datasets', 'martian-offline', 'split.json');
const REPOS_DIR = path.join(ROOT, 'datasets', 'martian-offline', 'repos');
fs.mkdirSync(REPOS_DIR, { recursive: true });

function git(args, cwd = ROOT) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
  }).trim();
}

function parsePrUrl(url) {
  const m = (url || '').match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
  if (!m) return null;
  return { ownerRepo: m[1], prNumber: Number(m[2]) };
}

function repoSlug(ownerRepo) {
  return ownerRepo.replace('/', '__') + '.git';
}

function ensureBareRepo(ownerRepo) {
  const bareDir = path.join(REPOS_DIR, repoSlug(ownerRepo));
  if (!fs.existsSync(path.join(bareDir, 'HEAD'))) {
    fs.mkdirSync(bareDir, { recursive: true });
    git(['init', '--bare', bareDir]);
    git(['--git-dir', bareDir, 'remote', 'add', 'origin', `https://github.com/${ownerRepo}.git`]);
    git(['--git-dir', bareDir, 'config', 'remote.origin.promisor', 'true']);
    git(['--git-dir', bareDir, 'config', 'remote.origin.partialclonefilter', 'blob:none']);
  }
  return bareDir;
}

function refExists(bareDir, refName) {
  try {
    git(['--git-dir', bareDir, 'rev-parse', '--verify', refName]);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const split = JSON.parse(fs.readFileSync(SPLIT_PATH, 'utf8'));
  const byRepo = new Map();

  for (const entry of split.entries) {
    const parsed = parsePrUrl(entry.url) || parsePrUrl(entry.originalUrl);
    if (!parsed) continue;
    if (!byRepo.has(parsed.ownerRepo)) byRepo.set(parsed.ownerRepo, []);
    byRepo.get(parsed.ownerRepo).push({ entry, prNumber: parsed.prNumber });
  }

  let ready = 0;
  let failed = 0;

  for (const [ownerRepo, items] of byRepo.entries()) {
    const bareDir = ensureBareRepo(ownerRepo);
    const missingRefspecs = [];
    for (const { prNumber } of items) {
      const localRef = `refs/pr/${prNumber}`;
      if (!refExists(bareDir, localRef)) {
        missingRefspecs.push(`+refs/pull/${prNumber}/head:${localRef}`);
      }
    }

    if (missingRefspecs.length > 0) {
      console.log(`[fetch-repos] ${ownerRepo}: fetching ${missingRefspecs.length} PR refs (depth=2, blobless)...`);
      for (let i = 0; i < missingRefspecs.length; i += 5) {
        const batch = missingRefspecs.slice(i, i + 5);
        try {
          git([
            '--git-dir',
            bareDir,
            'fetch',
            '--no-tags',
            '--depth=2',
            '--filter=blob:none',
            'origin',
            ...batch,
          ]);
        } catch {
          for (const spec of batch) {
            try {
              git([
                '--git-dir',
                bareDir,
                'fetch',
                '--no-tags',
                '--depth=2',
                '--filter=blob:none',
                'origin',
                spec,
              ]);
            } catch (e2) {
              console.warn(`[fetch-repos] WARN ${ownerRepo} ${spec}: ${e2.stderr?.toString()?.slice(0, 140) || e2.message}`);
            }
          }
        }
      }
    }

    for (const { entry, prNumber } of items) {
      const localRef = `refs/pr/${prNumber}`;
      if (refExists(bareDir, localRef)) {
        entry.repoBarePath = `datasets/martian-offline/repos/${repoSlug(ownerRepo)}`;
        entry.prHeadRef = localRef;
        ready++;
      } else {
        failed++;
      }
    }
    console.log(`[fetch-repos] ${ownerRepo}: done (${items.filter((x) => x.entry.prHeadRef).length}/${items.length} ready)`);
  }

  fs.writeFileSync(SPLIT_PATH, JSON.stringify(split, null, 2), 'utf8');
  console.log(`[fetch-repos] ALL DONE: ${ready}/${split.entries.length} PR repo snapshots ready (failed=${failed})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
