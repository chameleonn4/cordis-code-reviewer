import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { config } from 'dotenv';
import { Context } from 'cordis';
import {
  createRuntimeLoaderConfig,
  configureOfficialLoader,
  getLoaderService,
  stopOfficialLoader,
} from './official-loader.js';
import type { MethodMemoryService } from '../src/plugins/services/method-memory.js';
import type { MemoryLearningService } from '../src/plugins/services/memory-learning.js';

interface Cli {
  command: string;
  args: string[];
  configPath: string;
}
function parse(argv: string[]): Cli {
  let command = argv[0] ?? 'help';
  const args = argv.slice(1);
  let configPath = resolve(process.cwd(), 'cordis.yml');
  const configIndex = args.indexOf('--config');
  if (configIndex >= 0) configPath = resolve(args.splice(configIndex, 2)[1] ?? '');
  if (command === '--help' || command === '-h') command = 'help';
  return { command, args, configPath };
}
function help(): void {
  console.log(
    [
      'Usage: pnpm memory -- <command>',
      '  show | history | episodes | proposals | export <file>',
      '  apply <proposal-id> | reject <proposal-id> | rollback <version>',
      '  activate <entry-id> | deactivate <entry-id>',
      '  feedback <episode-id> <feedback.json>   Submit an exact comparison or dataset correctness label.',
      '  compare <episode-id> <feedback-id> <prediction-file> <reference-file> [finding-id]',
      '  import-episodes <file.json>   Import PR episodes; ground-truth correct/incorrect labels trigger learning.',
    ].join('\n')
  );
}
async function main(): Promise<void> {
  config({ path: resolve(process.cwd(), '../../.env') });
  const options = parse(process.argv.slice(2));
  if (options.command === 'help') {
    help();
    return;
  }
  const runtime = createRuntimeLoaderConfig(options.configPath);
  const ctx = new Context();
  try {
    const { default: Loader } = await import('@cordisjs/loader');
    ctx.plugin(Loader, { name: 'cordis', filename: runtime.path });
    configureOfficialLoader(ctx);
    await ctx.start();
    const memory = getLoaderService<MethodMemoryService>(ctx, 'methodMemory');
    const learning = getLoaderService<MemoryLearningService>(ctx, 'memoryLearning');
    const [action] = options.args;
    switch (options.command) {
      case 'show':
        console.log(JSON.stringify(memory.snapshot(), null, 2));
        break;
      case 'history':
        console.log(JSON.stringify(memory.history(), null, 2));
        break;
      case 'episodes':
        console.log(JSON.stringify(memory.episodes(), null, 2));
        break;
      case 'proposals':
        console.log(JSON.stringify(memory.proposals(), null, 2));
        break;
      case 'export': {
        if (!action) throw new Error('export requires a file path');
        const { writeFile } = await import('node:fs/promises');
        await writeFile(resolve(action), JSON.stringify(memory.export(), null, 2), 'utf8');
        break;
      }
      case 'apply':
        if (!action) throw new Error('apply requires proposal ID');
        else learning.applyProposal(action);
        break;
      case 'reject':
        if (!action) throw new Error('reject requires proposal ID');
        else learning.rejectProposal(action);
        break;
      case 'rollback':
        if (!action) throw new Error('rollback requires playbook version');
        else memory.rollback(action);
        break;
      case 'activate':
        if (!action) throw new Error('activate requires entry ID');
        else memory.setEntryStatus(action, 'active');
        break;
      case 'deactivate':
        if (!action) throw new Error('deactivate requires entry ID');
        else memory.setEntryStatus(action, 'inactive');
        break;
      case 'feedback': {
        const [episodeId, file] = options.args;
        if (!episodeId || !file) throw new Error('feedback requires episode ID and feedback JSON file');
        await learning.addLabeledFeedback(episodeId, JSON.parse(await readFile(resolve(file), 'utf8')));
        break;
      }
      case 'compare': {
        const [episodeId, id, predictionFile, referenceFile, findingId] = options.args;
        if (!episodeId || !id || !predictionFile || !referenceFile)
          throw new Error('compare requires episode ID, feedback ID, prediction file and reference file');
        const [prediction, reference] = await Promise.all([
          readFile(resolve(predictionFile), 'utf8'), readFile(resolve(referenceFile), 'utf8'),
        ]);
        await learning.addLabeledFeedback(episodeId, {
          id, comparison: 'exact_match', prediction, reference,
          ...(findingId ? { findingId } : {}),
        });
        break;
      }
      case 'import-episodes': {
        if (!action) throw new Error('import-episodes requires a JSON file');
        const episodes: unknown = JSON.parse(await readFile(resolve(action), 'utf8'));
        console.log(JSON.stringify({ imported: await learning.importEpisodes(episodes) }));
        break;
      }
      default:
        help();
        throw new Error('Unknown memory command: ' + options.command);
    }
  } finally {
    try {
      await ctx.stop();
    } finally {
      await stopOfficialLoader(ctx);
      runtime.dispose();
    }
  }
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
