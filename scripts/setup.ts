import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { pathToFileURL } from 'node:url';
import { createInitialOwner, ensureEnvSecrets, needsInitialSetup } from '../lib/auth/setup';
import { closeDb, ensureDbReady } from '../lib/db';

export interface SetupCliArgs {
  generateEnv: boolean;
  force: boolean;
  envFile: string;
  email?: string;
  name?: string;
  password?: string;
  help: boolean;
}

export function parseSetupArgs(argv: readonly string[]): SetupCliArgs {
  const args: SetupCliArgs = {
    generateEnv: false,
    force: false,
    envFile: '.env.local',
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--generate-env') {
      args.generateEnv = true;
    } else if (token === '--force') {
      args.force = true;
    } else if (token === '--help' || token === '-h') {
      args.help = true;
    } else if ((token === '--env-path' || token === '--env-file') && argv[i + 1]) {
      args.envFile = argv[++i];
    } else if (token === '--email' && argv[i + 1]) {
      args.email = argv[++i];
    } else if (token === '--name' && argv[i + 1]) {
      args.name = argv[++i];
    } else if (token === '--password' && argv[i + 1]) {
      args.password = argv[++i];
    } else if (token.startsWith('--email=')) {
      args.email = token.slice('--email='.length);
    } else if (token.startsWith('--name=')) {
      args.name = token.slice('--name='.length);
    } else if (token.startsWith('--password=')) {
      args.password = token.slice('--password='.length);
    } else if (token.startsWith('--env-path=')) {
      args.envFile = token.slice('--env-path='.length);
    } else if (token.startsWith('--env-file=')) {
      args.envFile = token.slice('--env-file='.length);
    }
  }

  return args;
}

export { ensureEnvSecrets };

function printHelp() {
  console.log(`NextStian v0.2 Setup CLI

Usage:
  npm run setup -- --generate-env [--force] [--env-path .env.local]
  npm run setup -- --email owner@example.com --name "Site Owner" --password "<password>"
  npm run setup    (interactive mode)

Options:
  --generate-env        Generate BETTER_AUTH_SECRET and NEXTSTIAN_SETUP_TOKEN in .env.local
  --force               Overwrite existing non-empty keys in the env file
  --env-path <path>     Target env file path (default: .env.local)
  --email <email>       Initial Owner email address
  --name <name>         Initial Owner display name
  --password <password> Initial Owner password (min 8 characters)
  -h, --help            Show this help message
`);
}

async function promptForMissingOwnerFields(args: SetupCliArgs): Promise<{
  email: string;
  name: string;
  password: string;
}> {
  if (args.email && args.name && args.password) {
    return { email: args.email, name: args.name, password: args.password };
  }

  if (!input.isTTY) {
    throw new Error(
      'Non-interactive mode requires --email, --name, and --password (or use --generate-env).',
    );
  }

  const rl = createInterface({ input, output });
  try {
    const email = args.email?.trim() || (await rl.question('Owner email: ')).trim();
    const name = args.name?.trim() || (await rl.question('Owner display name: ')).trim();
    const password = args.password || (await rl.question('Owner password (min 8 chars): '));
    return { email, name, password };
  } finally {
    rl.close();
  }
}

async function main() {
  const args = parseSetupArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const wantsOwnerCreation = Boolean(args.email || args.name || args.password);
  const shouldGenerateEnv = args.generateEnv || !wantsOwnerCreation;

  if (shouldGenerateEnv) {
    const envResult = await ensureEnvSecrets({
      envFile: args.envFile,
      force: args.force,
    });
    if (envResult.writtenKeys.length > 0) {
      console.log(
        `Updated ${path.basename(envResult.envPath)} with: ${envResult.writtenKeys.join(', ')} (values intentionally omitted from stdout).`,
      );
    }
    if (envResult.keptKeys.length > 0) {
      console.log(
        `Kept existing values in ${path.basename(envResult.envPath)} for: ${envResult.keptKeys.join(', ')} (pass --force to rotate).`,
      );
    }
  }

  if (args.generateEnv && !wantsOwnerCreation) {
    console.log(
      `Open ${args.envFile} locally to read NEXTSTIAN_SETUP_TOKEN for /setup, or re-run with --email/--name/--password to create the Owner directly.`,
    );
    return;
  }

  if (!wantsOwnerCreation && !input.isTTY) {
    return;
  }

  if (!wantsOwnerCreation && input.isTTY) {
    const rl = createInterface({ input, output });
    try {
      const answer = (
        await rl.question('Create the initial Owner user in the database now? [y/N]: ')
      )
        .trim()
        .toLowerCase();
      if (answer !== 'y' && answer !== 'yes') {
        return;
      }
    } finally {
      rl.close();
    }
  }

  try {
    await ensureDbReady();
    if (!(await needsInitialSetup())) {
      console.log('Initial Owner already exists in the database; skipping account creation.');
      return;
    }

    const ownerFields = await promptForMissingOwnerFields(args);
    const owner = await createInitialOwner({
      email: ownerFields.email,
      name: ownerFields.name,
      password: ownerFields.password,
      skipTokenCheck: true,
    });
    console.log(`Created initial Owner account: ${owner.name} <${owner.email}> (role: ${owner.role}).`);
  } finally {
    await closeDb();
  }
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  main().catch((error) => {
    console.error('Setup failed:', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
