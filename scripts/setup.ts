import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { pathToFileURL } from 'node:url';
import {
  createInitialOwner,
  ensureEnvSecrets,
  loadEnvFileIntoProcess,
  needsInitialSetup,
} from '../lib/auth/setup';
import { closeDb, ensureDbReady } from '../lib/db';

export interface SetupCliArgs {
  generateEnv: boolean;
  writeEnv: boolean;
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
    writeEnv: false,
    force: false,
    envFile: '.env.local',
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--generate-env') {
      args.generateEnv = true;
    } else if (token === '--write-env') {
      args.writeEnv = true;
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

/**
 * Decides whether the CLI should write `.env.local`.
 * In container/managed environments where `BETTER_AUTH_SECRET` or `DATABASE_URL` is
 * already injected via process environment, we skip writing `.env.local` unless the
 * user explicitly passed `--generate-env` or `--write-env` (avoiding EACCES on read-only /app).
 */
export function shouldWriteEnvFile(
  args: Pick<SetupCliArgs, 'generateEnv' | 'writeEnv' | 'email' | 'name' | 'password'>,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (args.generateEnv || args.writeEnv) return true;
  const wantsOwnerCreation = Boolean(args.email || args.name || args.password);
  if (wantsOwnerCreation) return false;
  const hasInjectedRuntimeEnv =
    (env.BETTER_AUTH_SECRET?.trim().length ?? 0) >= 32 || Boolean(env.DATABASE_URL?.trim());
  return !hasInjectedRuntimeEnv;
}

export { ensureEnvSecrets, loadEnvFileIntoProcess };

function printHelp() {
  console.log(`NextStian v2.10.0 Setup CLI

Usage:
  npm run setup -- --generate-env [--force] [--env-path .env.local]
  npm run setup -- --email owner@example.com --name "Site Owner" --password "<password>"
  npm run setup    (interactive mode)

Options:
  --generate-env        Generate BETTER_AUTH_SECRET and NEXTSTIAN_SETUP_TOKEN in .env.local
  --write-env           Explicitly write missing secrets to .env.local even when env vars exist
  --force               Overwrite existing non-empty keys in the env file
  --env-path <path>     Target env file path (default: .env.local)
  --email <email>       Initial Owner email address
  --name <name>         Initial Owner display name
  --password <password> Initial Owner password (min 8 characters)
  -h, --help            Show this help message
`);
}

/**
 * Prompts for a password on a TTY without echoing characters to stdout.
 */
export async function promptHiddenPassword(promptText: string): Promise<string> {
  output.write(promptText);
  const wasRaw = Boolean(input.isRaw);
  input.setRawMode(true);
  input.resume();
  input.setEncoding('utf8');

  return new Promise<string>((resolve, reject) => {
    let password = '';

    const cleanup = () => {
      input.removeListener('data', onData);
      input.setRawMode(wasRaw);
      input.pause();
    };

    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\u0003') {
          cleanup();
          output.write('\n');
          reject(new Error('Setup cancelled by user'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          output.write('\n');
          resolve(password);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          password = password.slice(0, -1);
          continue;
        }
        if (ch >= ' ') {
          password += ch;
        }
      }
    };

    input.on('data', onData);
  });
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

  let email = args.email?.trim() ?? '';
  let name = args.name?.trim() ?? '';
  if (!email || !name) {
    const rl = createInterface({ input, output });
    try {
      if (!email) email = (await rl.question('Owner email: ')).trim();
      if (!name) name = (await rl.question('Owner display name: ')).trim();
    } finally {
      rl.close();
    }
  }

  const password = args.password || (await promptHiddenPassword('Owner password (min 8 chars, hidden): '));
  return { email, name, password };
}

export async function runSetupCli(
  argv: readonly string[],
  options: {
    env?: Record<string, string | undefined>;
    isTTY?: boolean;
  } = {},
): Promise<{ wroteEnv: boolean; createdOwner: boolean }> {
  const args = parseSetupArgs(argv);
  if (args.help) {
    printHelp();
    return { wroteEnv: false, createdOwner: false };
  }

  const env = options.env ?? process.env;
  const isTTY = options.isTTY ?? Boolean(input.isTTY);

  // Capture whether env vars were injected externally (e.g. Docker/Kubernetes) BEFORE loading .env.local.
  const writeEnv = shouldWriteEnvFile(args, env);

  // Load .env.local immediately without overriding existing process.env so DATABASE_URL
  // configured locally is honored before ensureDbReady() runs.
  await loadEnvFileIntoProcess(args.envFile, env);

  const wantsOwnerCreation = Boolean(args.email || args.name || args.password);
  let wroteEnv = false;

  if (writeEnv) {
    const envResult = await ensureEnvSecrets({
      envFile: args.envFile,
      force: args.force,
    });
    wroteEnv = envResult.writtenKeys.length > 0;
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
    return { wroteEnv, createdOwner: false };
  }

  if (!wantsOwnerCreation && !isTTY) {
    return { wroteEnv, createdOwner: false };
  }

  if (!wantsOwnerCreation && isTTY) {
    const rl = createInterface({ input, output });
    try {
      const answer = (
        await rl.question('Create the initial Owner user in the database now? [y/N]: ')
      )
        .trim()
        .toLowerCase();
      if (answer !== 'y' && answer !== 'yes') {
        return { wroteEnv, createdOwner: false };
      }
    } finally {
      rl.close();
    }
  }

  try {
    await ensureDbReady();
    if (!(await needsInitialSetup())) {
      console.log('Initial Owner already exists in the database; skipping account creation.');
      return { wroteEnv, createdOwner: false };
    }

    const ownerFields = await promptForMissingOwnerFields(args);
    const owner = await createInitialOwner({
      email: ownerFields.email,
      name: ownerFields.name,
      password: ownerFields.password,
      skipTokenCheck: true,
    });
    console.log(`Created initial Owner account: ${owner.name} <${owner.email}> (role: ${owner.role}).`);
    return { wroteEnv, createdOwner: true };
  } finally {
    await closeDb();
  }
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  runSetupCli(process.argv.slice(2)).catch((error) => {
    console.error('Setup failed:', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
