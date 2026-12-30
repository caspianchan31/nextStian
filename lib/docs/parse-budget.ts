import { DocsError } from '../errors';

/*
 * Markdown parsers and the plugins around them have inputs that take far longer than their size
 * suggests, too many shapes to list. Parsing is synchronous, so each run gets a time budget.
 */

/** Writes are held to less than reads, so that what was accepted can still be shown. */
export const WRITE_PARSE_BUDGET_MS = 8_000;
export const READ_PARSE_BUDGET_MS = 12_000;

const MESSAGE = 'Document is too complex to parse. Split it up, or simplify very dense formatting';
/* A reader can ask for the same page over and over, so a page that ran out of time is not retried. */
const REMEMBER_MS = 10 * 60_000;
const REMEMBER_ENTRIES = 32;
const overBudget = new Map<string, number>();

type Sandbox = { run?: () => unknown };

/* Looked up at run time, so this module can still be bundled for a browser, where it only runs. */
const server = typeof window === 'undefined' ? process : undefined;
const vm = server?.getBuiltinModule?.('node:vm');
const crypto = server?.getBuiltinModule?.('node:crypto');
const sandbox: Sandbox = {};
const context = vm?.createContext(sandbox);
const script = vm ? new vm.Script('run()') : undefined;
let active = false;

export class ParseBudgetError extends DocsError {
  constructor() {
    super('invalid_content', MESSAGE);
  }
}

/**
 * Runs `run` and gives up after `milliseconds`. A run inside another shares the outer budget.
 * `remember` names the work: when it runs out of time, the same work fails at once for a while.
 */
export function withParseBudget<T>(milliseconds: number, run: () => T, remember?: string): T {
  if (!context || !script || active) return run();
  const key = () => crypto!.createHash('sha256').update(remember!).digest('base64url');
  if (remember !== undefined && overBudget.size && (overBudget.get(key()) ?? 0) > Date.now()) {
    throw new ParseBudgetError();
  }
  active = true;
  sandbox.run = run;
  try {
    return script.runInContext(context, { timeout: milliseconds }) as T;
  } catch (error) {
    if ((error as { code?: string }).code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw error;
    if (remember !== undefined) {
      const failed = key();
      overBudget.delete(failed);
      overBudget.set(failed, Date.now() + REMEMBER_MS);
      if (overBudget.size > REMEMBER_ENTRIES) overBudget.delete(overBudget.keys().next().value!);
    }
    throw new ParseBudgetError();
  } finally {
    active = false;
    sandbox.run = undefined;
  }
}
