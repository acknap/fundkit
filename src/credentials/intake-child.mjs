// The intake process: reads one JSON request line on stdin, runs intakeSecretFile ({file, card,
// field, notBefore, discard}: a card's file) or intakeDoppler ({kind: 'doppler', token, api, names}:
// the exchange credentials from Doppler) and writes its answer as one JSON line on stdout, then
// exits. The answer carries a value only when it was accepted.

import { intakeDoppler, intakeSecretFile } from './intake.mjs';

const MAX_REQUEST = 8192;
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  if (input.length > MAX_REQUEST) process.exit(2);
});
process.stdin.on('end', async () => {
  let answer;
  try {
    const request = JSON.parse(input);
    answer = request?.kind === 'doppler' ? await intakeDoppler(request) : intakeSecretFile(request);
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
