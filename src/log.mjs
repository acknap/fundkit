// The process log (stderr). Every line passes through redaction of the values the process holds.

export const REDACTED = '[redacted]';
const MIN_REDACTED_LENGTH = 4;

/** The raw, JSON-escaped and URL-encoded spellings of one value. */
function spellings(value) {
  return [...new Set([value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)])];
}

/** Replace every spelling of every value in `values` by REDACTED, longest first. */
export function redact(text, values) {
  const forms = values
    .filter((value) => typeof value === 'string' && value.length >= MIN_REDACTED_LENGTH)
    .flatMap(spellings)
    .sort((a, b) => b.length - a.length);
  return forms.reduce((result, form) => result.replaceAll(form, REDACTED), String(text));
}

/** A logger writing `fundkit: <line>` to `write`, redacting `secrets()` from each line. */
export function createLogger({ write = (line) => process.stderr.write(line), secrets = () => [] } = {}) {
  return (line) => write(`fundkit: ${redact(line, secrets())}\n`);
}
