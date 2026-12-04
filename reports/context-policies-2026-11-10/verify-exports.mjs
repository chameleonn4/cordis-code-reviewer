import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = dirname(fileURLToPath(import.meta.url));
const root = resolve(directory, '../..');
const policies = ['diff-only', 'file', 'related-file', 'evidence-first'];
const samples = [{ name: 'react-31844', files: 1 }, { name: 'three-31402', files: 4 }];
const sha256 = (content) => createHash('sha256').update(content).digest('hex');
const sources = new Map();
const checks = [];
for (const sample of samples) {
  for (const policy of policies) {
    const data = JSON.parse(readFileSync(join(directory, sample.name + '-' + policy + '.json'), 'utf8'));
    assert.equal(data.contexts.length, sample.files);
    let snippets = 0;
    for (const { document, trace, rendered } of data.contexts) {
      assert.equal(document.policy.id, policy);
      assert.equal(trace.documentHash, sha256(rendered));
      assert.deepEqual(trace.files, [...new Set(document.snippets.map((item) => item.source.path))]);
      assert.equal(trace.snippets.length, document.snippets.length);
      assert.equal(Object.hasOwn(document, 'content'), false);
      assert.equal(Object.hasOwn(document, 'contextLevel'), false);
      for (const [index, item] of document.snippets.entries()) {
        const { source, content, reason } = item;
        const { repository } = document;
        const expectedRevision = source.side === 'base' ? repository.baseCommit : repository.headCommit;
        assert.equal(source.revision, expectedRevision);
        const key = data.repositoryPath + ':' + source.revision + ':' + source.path;
        if (!sources.has(key)) sources.set(key, execFileSync('git', ['show', source.revision + ':' + source.path], {
          cwd: data.repositoryPath, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
          env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
        }));
        const lines = sources.get(key).split('\n');
        if (lines.at(-1) === '') lines.pop();
        assert.ok(source.startLine >= 1 && source.endLine <= lines.length);
        assert.equal(lines.slice(source.startLine - 1, source.endLine).join('\n'), content);
        assert.equal(source.contentHash, sha256(content));
        assert.ok(reason.code.length > 0 && reason.detail.length > 0);
        assert.ok(rendered.includes(item.id));
        const { content: _, ...metadata } = item;
        assert.deepEqual(trace.snippets[index], { ...metadata, order: index, bytes: Buffer.byteLength(content) });
        snippets++;
      }
    }
    checks.push({ sample: sample.name, policy, contexts: data.contexts.length, snippets, sourceRoundtrip: true });
  }
  // Repeat the evidence strategy through the real Loader, comparing the entire export.
  const original = join(directory, sample.name + '-evidence-first.json');
  const data = JSON.parse(readFileSync(original, 'utf8'));
  const repository = data.contexts[0].document.repository;
  const temporary = mkdtempSync(join(tmpdir(), 'cordis-context-repeat-'));
  const output = join(temporary, 'context.json');
  try {
    execFileSync(process.execPath, ['--expose-internals', '--import', 'tsx', 'scripts/inspect-context.ts',
      '--repo', data.repositoryPath, '--base', repository.baseCommit, '--head', repository.headCommit,
      '--policy', 'evidence-first', '--output', output], {
      cwd: join(root, 'packages/core'), env: { ...process.env, CORDIS_GIT_OFFLINE: '1' },
      stdio: 'pipe', maxBuffer: 8 * 1024 * 1024,
    });
    assert.equal(readFileSync(output, 'utf8'), readFileSync(original, 'utf8'));
    checks.push({ sample: sample.name, policy: 'evidence-first', deterministicRepeat: true });
  } finally {
    try { unlinkSync(output); } finally { rmdirSync(temporary); }
  }
}
const result = { modelCalls: 0, rankings: false, checks };
writeFileSync(join(directory, 'functional-checks.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
