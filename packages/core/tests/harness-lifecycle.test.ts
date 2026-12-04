import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { HarnessLifecycleService } from '../src/plugins/harness/harness-lifecycle.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('Harness task admission and plugin changes', () => {
  const contexts: Context[] = [];
  async function setup() {
    const ctx = new Context();
    contexts.push(ctx);
    ctx.plugin(HarnessLifecycleService);
    await ctx.start();
    return ctx.harnessLifecycle;
  }
  afterEach(async () => {
    await Promise.all(contexts.splice(0).map(ctx => ctx.stop()));
  });

  it('waits for all admitted tasks before disposing resources and admits new work afterward', async () => {
    const lifecycle = await setup();
    const releaseFirst = lifecycle.enter();
    const releaseSecond = lifecycle.enter();
    const events: string[] = [];
    const updated = deferred();
    const change = lifecycle.change(async () => {
      events.push('dispose');
      await updated.promise;
      events.push('reload');
    }, () => { events.push('validate'); });
    const waiting = lifecycle.waitForAdmission().then(release => {
      events.push('new-task');
      release();
    });
    expect(() => lifecycle.enter()).toThrow('变更');
    releaseFirst();
    releaseFirst();
    await Promise.resolve();
    expect(events).toEqual([]);
    releaseSecond();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(events).toEqual(['dispose']);
    updated.resolve();
    await Promise.all([change, waiting]);
    expect(events).toEqual(['dispose', 'reload', 'validate', 'new-task']);
  });

  it('serializes changes without admitting a task between them', async () => {
    const lifecycle = await setup();
    const release = lifecycle.enter();
    const events: string[] = [];
    const first = lifecycle.change(() => { events.push('first'); }, () => {});
    const second = lifecycle.change(() => { events.push('second'); }, () => {});
    const next = lifecycle.waitForAdmission().then(done => { events.push('task'); done(); });
    release();
    await Promise.all([first, second, next]);
    expect(events).toEqual(['first', 'second', 'task']);
  });

  it('rejects work after an invalid change and recovers after a successful repair', async () => {
    const lifecycle = await setup();
    const broken = lifecycle.change(() => {}, () => { throw new Error('context/missing'); });
    const waiting = lifecycle.waitForAdmission();
    await expect(broken).rejects.toThrow('context/missing');
    await expect(waiting).rejects.toThrow('context/missing');
    expect(() => lifecycle.enter()).toThrow('context/missing');
    await lifecycle.change(() => {}, () => {});
    lifecycle.enter()();
  });

  it('isolates roots and rejects pending admissions when its Context stops', async () => {
    const left = await setup();
    const right = await setup();
    const release = left.enter();
    const change = left.change(() => {}, () => {});
    right.enter()();
    await contexts[0].stop();
    await expect(left.waitForAdmission()).rejects.toThrow('已停止');
    release();
    await expect(change).rejects.toThrow('已停止');
    right.enter()();
  });
});
