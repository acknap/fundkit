// Starts one short-lived intake process (intake-child.mjs) per card file and returns its answer.
// The MCP process never opens a card file itself: what it receives is only the intake's answer,
// an accepted value or a refusal code (see intake.mjs).

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CHILD = fileURLToPath(new URL('./intake-child.mjs', import.meta.url));
const TIMEOUT_MS = 15_000;
/** An answer is one short JSON line; anything longer is not an intake answer. */
const MAX_ANSWER = 16_384;

function failed(message) {
  return {
    ok: false,
    code: 'INTAKE_FAILED',
    message: `${message}; check whether the file is still there before submitting it again`,
    left: true,
  };
}

function wellFormed(answer) {
  if (!answer || typeof answer !== 'object' || typeof answer.ok !== 'boolean') return false;
  if (answer.ok) {
    if (answer.values !== undefined) {
      return (
        answer.values !== null &&
        typeof answer.values === 'object' &&
        !Array.isArray(answer.values) &&
        Object.values(answer.values).every((value) => typeof value === 'string')
      );
    }
    return typeof answer.value === 'string' || answer.discarded === true;
  }
  return typeof answer.code === 'string';
}

/**
 * Run the intake for `request` in a new process. `onData(chunk)` sees every chunk this process
 * receives from it and `onSpawn(pid)` its process id (tests instrument the boundary with them).
 * Resolves to the intake's answer, or INTAKE_FAILED; never rejects.
 */
export function runIntake(request, { onData = () => {}, onSpawn = () => {}, timeoutMs = TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [CHILD], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch {
      resolve(failed('the intake process could not start'));
      return;
    }
    onSpawn(child.pid);
    const chunks = [];
    let size = 0;
    let done = false;
    let timer = null;
    const finish = (answer) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(answer);
    };
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(failed('the intake process did not answer in time'));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      onData(chunk);
      size += chunk.length;
      if (size > MAX_ANSWER) {
        child.kill('SIGKILL');
        finish(failed('the intake process answered too much'));
        return;
      }
      chunks.push(chunk);
    });
    child.on('error', () => finish(failed('the intake process could not start')));
    child.on('close', (code) => {
      const text = Buffer.concat(chunks);
      let answer = null;
      try {
        answer = JSON.parse(text.toString('utf8'));
      } catch {
        answer = null;
      }
      text.fill(0);
      for (const chunk of chunks) chunk.fill(0);
      finish(wellFormed(answer) ? answer : failed(`the intake process failed (exit ${code ?? 'signal'})`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(`${JSON.stringify(request)}\n`);
  });
}
