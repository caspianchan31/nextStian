import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createUserPrincipal } from '../lib/auth/types';
import { closeDb, DEFAULT_SPACE_SLUG, ensureDbReady } from '../lib/db';
import { exportToDirectory, exportToZip } from '../lib/docs/import-export';

interface CliArgs {
  dir?: string;
  zip?: string;
  space: string;
  help: boolean;
}

function printUsage(): void {
  console.log(`Usage: npm run docs:export -- [options]

Options:
  --dir <path>      Export as directory tree (default: ./nextstian-export)
  --zip <file.zip>  Export as a single ZIP archive
  --space <slug>    Source space slug (default: main)
  -h, --help        Show this help message
`);
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    space: DEFAULT_SPACE_SLUG,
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

  const cliAdmin = createUserPrincipal({
    id: 'cli_system',
    email: 'cli@nextstian.local',
    name: 'CLI Export',
    role: 'owner',
  });

  if (args.zip) {
    const outZip = path.resolve(args.zip);
    const zipBytes = await exportToZip(cliAdmin, args.space);
    await mkdir(path.dirname(outZip), { recursive: true });
    await writeFile(outZip, zipBytes);
    console.log(
      `[docs:export] Exported space "${args.space}" to ZIP ${outZip} (${zipBytes.byteLength} bytes).`,
    );
    return;
  }

  const outDir = path.resolve(args.dir ?? './nextstian-export');
  const { exportedDocs, exportedMeta } = await exportToDirectory(cliAdmin, outDir, args.space);
  console.log(
    `[docs:export] Exported space "${args.space}" to ${outDir}: ${exportedDocs} doc(s), ${exportedMeta} meta.json file(s).`,
  );
}

main()
  .catch((error) => {
    console.error('[docs:export] Failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
  });
