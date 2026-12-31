import { parseArgs } from 'node:util';
import { closeDb } from '../lib/db';
import { rollbackBlockEditor, type BlockEditorRollbackPage } from '../lib/editor/rollback';
import { flushPendingWebhooksForTests } from '../lib/webhooks/dispatcher';

const USAGE = `Usage: npm run editor:rollback -- --space <slug> [options]

Options:
  --space <slug>     Space to turn block editing off for (required)
  --restore-pages    Also restore pages whose latest versions are block editor saves
  --dry-run          Report what would happen without writing anything
  --actor <email>    Act as this user (default: the first active site owner)
  -h, --help         Show this help message
`;

function describePage(page: BlockEditorRollbackPage): string {
  const versions = [
    page.currentVersion === undefined ? '' : ` current=v${page.currentVersion}`,
    page.targetVersion === undefined ? '' : ` before-blocks=v${page.targetVersion}`,
    page.newVersion === undefined ? '' : ` new=v${page.newVersion}`,
  ].join('');
  return `  ${page.status.padEnd(13)} ${page.path}${versions}${page.reason ? ` (${page.reason})` : ''}`;
}

async function main() {
  const { values } = parseArgs({
    options: {
      space: { type: 'string' },
      'restore-pages': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      actor: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (!values.space) throw new Error(`--space is required\n\n${USAGE}`);

  const report = await rollbackBlockEditor({
    space: values.space,
    restorePages: values['restore-pages'],
    dryRun: values['dry-run'],
    actorEmail: values.actor,
  });
  const state = !report.wasEnabled ? 'was already off' : report.dryRun ? 'would be turned off' : 'turned off';
  console.log(
    `[editor:rollback]${report.dryRun ? ' (dry run)' : ''} space "${report.space}" as ${report.actor}: block editing ${state}.`,
  );
  console.log(`[editor:rollback] ${report.pages.length} page(s) saved by the block editor.`);
  for (const page of report.pages) console.log(describePage(page));
  if (report.pages.some((page) => page.status === 'failed')) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error('[editor:rollback] failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await flushPendingWebhooksForTests();
    await closeDb();
  });
