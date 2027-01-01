import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { closeDb, DEFAULT_SPACE_SLUG, ensureDbReady, type AppDb } from '../lib/db';
import {
  importFromDirectory,
  importFromZip,
  type ImportMode,
  type ImportResult,
} from '../lib/docs/import-export';
import { docsDir } from '../lib/docs/paths';

export interface CliArgs {
  dir?: string;
  zip?: string;
  space: string;
  mode: ImportMode;
  confirmReplace: boolean;
  help: boolean;
}

export function printUsage(): void {
  console.log(`Usage: npm run docs:import -- [options]

Options:
  --dir <path>                         Import from directory (default: content/docs)
  --zip <file.zip>                     Import from a ZIP archive
  --space <slug>                       Target space slug (default: main)
  --mode <merge|replace|skip-existing> Import mode (default: merge)
  --confirm-replace                    Required with --mode replace to confirm soft-deleting omitted docs
  -h, --help                           Show this help message
`);
}

export function parseImportArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    space: DEFAULT_SPACE_SLUG,
    mode: 'merge',
    confirmReplace: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '-h' || raw === '--help') {
      args.help = true;
      continue;
    }
    if (raw === '--confirm-replace') {
      args.confirmReplace = true;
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

export async function runDocsImportCli(
  argv: readonly string[],
  options?: { db?: AppDb },
): Promise<{ args: CliArgs; result: ImportResult | null }> {
  const args = parseImportArgs(argv);
  if (args.help) {
    printUsage();
    return { args, result: null };
  }

  if (!options?.db) {
    await ensureDbReady();
  }

  const actor = { type: 'system', id: null, name: 'CLI Import' } as const;
  const result = args.zip
    ? await importFromZip(new Uint8Array(await readFile(path.resolve(args.zip))), {
        spaceSlug: args.space,
        mode: args.mode,
        confirmReplace: args.confirmReplace,
        actor,
        db: options?.db,
      })
    : await importFromDirectory(args.dir ? path.resolve(args.dir) : docsDir(), {
        spaceSlug: args.space,
        mode: args.mode,
        confirmReplace: args.confirmReplace,
        actor,
        db: options?.db,
      });

  return { args, result };
}

async function main() {
  const { args, result } = await runDocsImportCli(process.argv.slice(2));
  if (!result) return;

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
  for (const file of result.skippedFiles) {
    console.log(`  - skipped ${file.path} (${file.reason})`);
  }
  for (const item of result.skippedAssets ?? []) {
    console.warn(
      `[docs:import] Video ${item.id} (${item.filename}, ${item.bytes} bytes) was left out of the export (${item.reason}); its links still point at the exported space.`,
    );
  }
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  main()
    .catch((error) => {
      console.error('[docs:import] Failed:', error instanceof Error ? error.message : error);
      process.exitCode = 1;
    })
    .finally(async () => {
      await closeDb();
    });
}
