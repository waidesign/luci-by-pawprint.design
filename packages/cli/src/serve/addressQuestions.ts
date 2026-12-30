/**
 * "Is it yours?": asks in `luci serve`'s terminal whether an app address may connect, one question at
 * a time and once per address in each run. Enter means No.
 */
import { execFileSync } from 'node:child_process';
import readline from 'node:readline';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { MEMORY_FILES, PRODUCT } from '@luci-dev/format';
import { readBrainJsonObject } from '@luci-dev/brain';
import { allowOrigin, readAllowedOrigins } from './allowedOrigins.js';

/** A page can use any number of *.localhost names; past this many in one run, `luci toolbar allow` is the way. */
const MAX_QUESTIONS = 20;

/** Reads one line for a question; null when nobody can answer. */
export type ReadAnswer = (question: string, signal: AbortSignal) => Promise<string | null>;

export interface AddressQuestions {
  /** An address the project doesn't know asked to connect. */
  add(address: string): void;
  /** Ask from now on (after `luci serve`'s own lines and questions). */
  start(): void;
  stop(): void;
}

export function addressQuestions(options: { projectDir: string; read: ReadAnswer; out: (line: string) => void; err: (line: string) => void }): AddressQuestions {
  const { projectDir, read, out, err } = options;
  const asked = new Set<string>();
  const waiting: string[] = [];
  const stopped = new AbortController();
  let started = false;
  let busy = false;

  const ask = async (address: string): Promise<void> => {
    // Without a brain.json there is nowhere to save a yes, and it may have been allowed since
    if (!readBrainJsonObject(projectDir)) { asked.delete(address); return; }
    if (readAllowedOrigins(projectDir).includes(address)) return;
    const answer = await read(`An app at ${address} wants to connect to this project. Is it yours? [y/N] `, stopped.signal);
    if (stopped.signal.aborted) return;
    if (answer === null) { asked.delete(address); return; }
    if (/^\s*y(es)?\s*$/i.test(answer)) {
      allowOrigin(projectDir, address);
      out(`Allowed. Saved in ${PRODUCT.projectDir}/${MEMORY_FILES.brain}.`);
    } else {
      out(`Not allowed. To allow it later, run \`${PRODUCT.command} toolbar allow ${address}\`.`);
    }
  };

  const next = async (): Promise<void> => {
    if (!started || busy || stopped.signal.aborted) return;
    const address = waiting.shift();
    if (address === undefined) return;
    busy = true;
    try {
      await ask(address);
    } catch (e) {
      err(e instanceof Error ? e.message : String(e));
    } finally {
      busy = false;
    }
    void next();
  };

  return {
    add(address) {
      if (asked.has(address) || asked.size >= MAX_QUESTIONS) return;
      asked.add(address);
      waiting.push(address);
      void next();
    },
    start() { started = true; void next(); },
    stop() { stopped.abort(); }
  };
}

/** Whether this process may read the terminal: in the background (`luci serve &`) reading would suspend it. */
function inForeground(): boolean {
  if (process.platform === 'win32') return true;
  try {
    return execFileSync('ps', ['-o', 'stat=', '-p', String(process.pid)], { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] }).includes('+');
  } catch {
    return true;
  }
}

/**
 * One line from the terminal `luci serve` runs in. The terminal keeps its normal mode, so Ctrl+C still
 * stops `luci serve`, and it is only read while a question is open.
 */
export const terminalAnswers = (
  stdin: Readable & { isTTY?: boolean } = process.stdin,
  stdout: NodeJS.WritableStream & { isTTY?: boolean } = process.stdout,
  mayRead: () => boolean = inForeground
): ReadAnswer => async (question, signal) => {
  if (!stdin.isTTY || !stdout.isTTY || stdin.readableEnded || stdin.destroyed || !mayRead()) return null;
  const rl = readline.createInterface({ input: stdin, terminal: false });
  const close = () => rl.close();
  signal.addEventListener('abort', close, { once: true });
  try {
    // Lines typed before the question are no answer to it: read and forget them
    await delay(50);
    if (signal.aborted) return null;
    return await new Promise<string>(resolve => {
      rl.once('line', resolve);
      // Ctrl+C or Ctrl+D: no answer, and the next line starts below the question
      rl.once('close', () => { stdout.write('\n'); resolve(''); });
      stdout.write(question);
    });
  } finally {
    signal.removeEventListener('abort', close);
    rl.removeAllListeners('close');
    rl.close();
  }
};
