import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function assertResumeIdentity(previous: unknown, current: unknown): void {
  if (digest(previous) !== digest(current))
    throw new Error('恢复点与当前模型、参数、代码或数据集不一致；请从头开始新的运行。');
}

export function prioritizeFailedPrs<T extends { githubPrUrl: string }>(prs: T[], failed: Set<string>): T[] {
  return [...prs.filter((pr) => failed.has(pr.githubPrUrl)), ...prs.filter((pr) => !failed.has(pr.githubPrUrl))];
}

export function atomicJson(path: string, value: unknown): void {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value) + '\n', 'utf8');
    // Windows readers/antivirus can briefly deny replacement of an open file.
    for (let attempt = 0; ; attempt++) {
      try { renameSync(temporary, path); break; } catch (error) {
        if (!isTransientFileError(error) || attempt >= 12) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(10 * (attempt + 1), 50));
      }
    }
  } finally {
    try { if (existsSync(temporary)) unlinkSync(temporary); } catch { /* preserve original error */ }
  }
}

export function isTransientFileError(error: unknown): boolean {
  return ['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException)?.code ?? '');
}

/** One writer per run. Dead process locks are reclaimed under a separate exclusive lock. */
export function acquireRunLock(reportPath: string): () => void {
  const path = `${reportPath}.lock`;
  const owner = JSON.stringify({ pid: process.pid, nonce: randomUUID() });
  const create = (): void => {
    const fd = openSync(path, 'wx');
    try { writeFileSync(fd, owner); } finally { closeSync(fd); }
  };
  try { create(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    let recovery: number;
    try { recovery = openSync(`${path}.recovery`, 'wx'); } catch {
      throw new Error('此运行正在恢复或已被另一个进程占用，请稍后重试。');
    }
    try {
      const previous = JSON.parse(readFileSync(path, 'utf8')) as { pid: number };
      if (!Number.isInteger(previous.pid) || previous.pid <= 0) throw new Error('运行锁损坏，无法自动恢复。');
      let alive = true;
      try { process.kill(previous.pid, 0); } catch (probeError) {
        if ((probeError as NodeJS.ErrnoException).code === 'ESRCH') alive = false;
      }
      if (alive) throw new Error(`此运行仍在执行（PID ${previous.pid}），不能重复启动。`);
      unlinkSync(path);
      create();
    } finally { closeSync(recovery); unlinkSync(`${path}.recovery`); }
  }
  return () => {
    if (existsSync(path) && readFileSync(path, 'utf8') === owner) unlinkSync(path);
  };
}

/** Stores response bodies, never request prompts or credentials. Enabled only by benchmark. */
export class BenchmarkCheckpoint {
  readonly stats = { replayedCalls: 0, savedCalls: 0 };
  private occurrences = new Map<string, number>();

  constructor(readonly directory: string, identity: unknown) {
    mkdirSync(directory, { recursive: true });
    const manifest = resolve(directory, 'identity.json');
    if (existsSync(manifest)) assertResumeIdentity(JSON.parse(readFileSync(manifest, 'utf8')), identity);
    else atomicJson(manifest, identity);
  }

  nextCallKey(scope: string, request: unknown): string {
    const signature = digest({ scope, request });
    const occurrence = this.occurrences.get(signature) ?? 0;
    this.occurrences.set(signature, occurrence + 1);
    return digest({ signature, occurrence });
  }

  read<T>(key: string): T | undefined {
    const path = resolve(this.directory, `${key}.json`);
    if (!existsSync(path)) return undefined;
    const entry = JSON.parse(readFileSync(path, 'utf8')) as { checksum: string; value: T };
    if (digest(entry.value) !== entry.checksum) throw new Error('恢复点校验失败，请检查缓存文件或从头开始。');
    return entry.value;
  }

  write<T>(key: string, value: T): void {
    atomicJson(resolve(this.directory, `${key}.json`), { checksum: digest(value), value });
  }

  resultKey(scope: string): string { return digest({ result: scope }); }
}
