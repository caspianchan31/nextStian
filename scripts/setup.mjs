import { randomBytes } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';

const file = '.env.local';
const current = await readFile(file, 'utf8').catch(() => '');

if (/^NEXTSTIAN_ADMIN_KEY=.+/m.test(current)) {
  console.log(`NEXTSTIAN_ADMIN_KEY is already set in ${file}; nothing changed.`);
} else {
  const separator = current === '' || current.endsWith('\n') ? '' : '\n';
  await appendFile(file, `${separator}NEXTSTIAN_ADMIN_KEY=${randomBytes(24).toString('base64url')}\n`, { mode: 0o600 });
  console.log(`Wrote a new NEXTSTIAN_ADMIN_KEY to ${file}. Open that file to copy it into the web sign-in form.`);
}
