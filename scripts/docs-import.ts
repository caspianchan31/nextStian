import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { closeDb, DEFAULT_SPACE_SLUG, ensureDbReady } from '../lib/db';
import { importFromDirectory, importFromZip, type ImportMode } from '../lib/docs/import-export';
import { docsDir } from '../lib/docs/paths';

interface CliArgs {
  dir?: string;
  zip?: string;
  space: string;
  mode: ImportMode;
  help: boolean;
}

function printUsage(): void {
  console.log(`Usage: npm run docs:import -- [options]

Options:
  --dir <path>                         Import from directory (default: content/docs)
  --zip <file.zip>                     Import from a ZIP archive
  --space <slug>                       Target space slug (default: main)
  --mode <merge|replace|skip-existing> Import mode (default: merge)
  -h, --help                           Show this help message
`);
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    space: DEFAULT_SPACE_SLUG,
    mode: 'merge',
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '-h' || raw === '--help') {
      args.help = true;
      continue;
    }

    const eqIndex = raw.indexOf('=');
    const flag = eqIndex === -1 ? raw : raw.slice(0, eqIndex);
    const nextValue = (): string => {
      if (eqIndex !== -1) return raw.slice(eqIndex + 1);
      const val = argv[i + 1];
      if (!val || val.startsWith('-')) {
        throw new Error(`Missing value for ${flag}`);
      }
      i += 1;
      return val;
    };

    switch (flag) {
      case '--dir':
        args.dir = nextValue();
        break;
      case '--zip':
        args.zip = nextValue();
        break;
      case '--space':
        args.space = nextValue();
        break;
      case '--mode': {
        const val = nextValue();
        if (val !== 'merge' && val !== 'replace' && val !== 'skip-existing') {
          throw new Error(`Invalid --mode "${val}": expected merge, replace, or skip-existing`);
        }
        args.mode = val;
        break;
      }
      default:
        if (!raw.startsWith('-') && !args.dir && !args.zip) {
          if (raw.toLowerCase().endsWith('.zip')) {
            args.zip = raw;
          } else {
            args.dir = raw;
          }
          break;
        }
        throw new Error(`Unknown option: ${flag}`);
    }
  }

  if (args.dir && args.zip) {
    throw new Error('Specify either --dir or --zip, not both');
  }

  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }

  await ensureDbReady();

  const actor = { type: 'system', id: null, name: 'CLI Import' } as const;
  const result = args.zip
    ? await importFromZip(new Uint8Array(await readFile(path.resolve(args.zip))), {
        spaceSlug: args.space,
        mode: args.mode,
        actor,
      })
    : await importFromDirectory(args.dir ? path.resolve(args.dir) : docsDir(), {
        spaceSlug: args.space,
        mode: args.mode,
        actor,
      });

  if (result.errors.length > 0) {
    console.error(
      `[docs:import] Import rejected for space "${result.spaceSlug}" with ${result.errors.length} error(s):`,
    );
    for (const err of result.errors) {
      console.error(`  - ${err.path}: ${err.message}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    `[docs:import] Imported into space "${result.spaceSlug}" (mode=${args.mode}): ` +
      `${result.importedDocs} doc(s) imported, ${result.skippedDocs} skipped, ${result.importedMeta} meta.json updated.`,
  );
}

main()
  .catch((error) => {
    console.error('[docs:import] Failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
  });
