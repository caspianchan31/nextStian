import { stdin as input } from 'node:process';
import { loadEnvFileIntoProcess } from '../lib/auth/setup';
import { closeDb } from '../lib/db';
import { recoverAccount } from '../lib/governance/recovery';
import { promptHiddenPassword } from './setup';

const USAGE = `Usage: npm run admin:recover -- --email <email> [--reset-password] [--enable] [--make-owner] [--revoke-keys]

Break-glass account recovery. Sessions and OAuth grants of the account are always revoked.
With --reset-password the new password is prompted for, or read from stdin when piped.
Stop the server first when using the embedded PGlite database.`;

async function readPassword(): Promise<string> {
  if (input.isTTY) return promptHiddenPassword('New password (min 8 chars, hidden): ');
  let text = '';
  for await (const chunk of input) text += String(chunk);
  return text.split(/\r?\n/)[0] ?? '';
}

async function main(argv: readonly string[]) {
  const flags = new Set<string>();
  let email = '';
  let envFile = '.env.local';
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--email') email = argv[++index] ?? '';
    else if (token === '--env-file') envFile = argv[++index] ?? envFile;
    else if (['--reset-password', '--enable', '--make-owner', '--revoke-keys', '--help'].includes(token)) flags.add(token);
    else throw new Error(`Unknown argument "${token}"`);
  }
  if (flags.has('--help') || !email) {
    console.log(USAGE);
    process.exitCode = flags.has('--help') ? 0 : 2;
    return;
  }
  await loadEnvFileIntoProcess(envFile, process.env);
  try {
    const result = await recoverAccount({
      email,
      password: flags.has('--reset-password') ? await readPassword() : undefined,
      enable: flags.has('--enable'),
      makeOwner: flags.has('--make-owner'),
      revokeKeys: flags.has('--revoke-keys'),
    });
    console.log(
      `Done. Revoked ${result.sessions} session(s), ${result.tokens} OAuth token(s), ${result.keys} API key(s).`,
    );
  } finally {
    await closeDb();
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error('Recovery failed:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
