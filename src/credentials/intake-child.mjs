// The intake process: reads one JSON request line ({file, card, field, notBefore, discard}) on
// stdin, runs intakeSecretFile and writes its answer as one JSON line on stdout, then exits. The
// request names only a path; the answer carries a value only when the card accepted it.

import { intakeSecretFile } from './intake.mjs';

const MAX_REQUEST = 8192;
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  if (input.length > MAX_REQUEST) process.exit(2);
});
process.stdin.on('end', () => {
  let answer;
  try {
    answer = intakeSecretFile(JSON.parse(input));
  } catch {
    answer = {
      ok: false,
      code: 'INTAKE_FAILED',
      message: 'the intake could not handle the request',
      left: true,
    };
  }
  process.stdout.write(`${JSON.stringify(answer)}\n`, () => process.exit(0));
});
