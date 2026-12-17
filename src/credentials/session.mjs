// The credentials of one fundkit MCP process, in memory only: a Doppler session (its token and
// the exchange API credentials read with it), manual exchange API credentials, the hot-wallet
// signer started with the Doppler token, and the pending private cards.
//
// A secret step is one private card the agent opens: a Doppler Service Token, or one field of a
// manual entry (API key, then API secret, then the API passphrase where the exchange has one, per
// exchange). Each step is single use and expires; a
// manual entry that is cancelled, expires or fails part-way keeps none of its fields for that
// exchange. No value is ever returned, logged or put into an error message.

import crypto from 'node:crypto';
import { DopplerClient, dopplerApiBase } from './doppler.mjs';
import { codedError } from '../errors.mjs';
import {
  dopplerNames,
  EXCHANGE_CHOICES,
  exchangeLabel,
  exchangeList,
  isWalletExchange,
  walletIds,
  WALLET_SECRETS,
} from './exchanges.mjs';
import { fieldLabel, manualFields } from './fields.mjs';
import { CONTENT_REFUSALS } from './intake.mjs';
import { runIntake } from './intake-client.mjs';
import { choiceStep, manualSecretStep, tokenSecretStep } from './steps.mjs';

const STEP_TTL_MS = 10 * 60_000;
const RESUME_LIMIT = 2048;
const RETIRED_LIMIT = 256;
const STEP_ID = /^st-[0-9a-f]{32}$/;
/** What a refusal says about a file whose content is not the card's value (review round 3, D6). */
const LEFT_IN_PLACE =
  "The file was left in place and nothing was kept: fundkit deletes a card's file only when it holds " +
  "that card's value, and its content never reached fundkit's MCP process. If the file was delivered " +
  'for this card, delete it without opening it.';

/** A non-secret resume call, kept with a step so the last answer can name it; null if unusable. */
export function boundedResume(resume) {
  if (!resume || typeof resume !== 'object' || typeof resume.tool !== 'string') return null;
  const text = JSON.stringify({ tool: resume.tool, arguments: resume.arguments ?? {} });
  return text.length <= RESUME_LIMIT ? JSON.parse(text) : null;
}

/** The signer's exchange wallets as the owner may see them: addresses and refusal codes, never more. */
function walletAddresses(wallets) {
  return Object.fromEntries(
    Object.entries(wallets).map(([id, wallet]) => [
      id,
      wallet.problem
        ? { ...(wallet.address ? { address: wallet.address } : {}), refused: wallet.problem.code }
        : wallet.address,
    ]),
  );
}

export class CredentialSession {
  #env;
  #startSigner;
  #log;
  #stepTtlMs;
  #intake;
  #dopplerIntake;
  /** @type {DopplerClient|null} */
  #doppler = null;
  #signer = null;
  /** exchange -> {apiKey, secret, password?, source} (`password`: OKX, Bitget, KuCoin passphrase) */
  #keys = new Map();
  /** exchange -> Map(field -> value), a manual entry in progress */
  #partial = new Map();
  #steps = new Map();
  #retired = new Map();
  /** exchange -> why its Doppler value was refused on the last read (DOPPLER_VALUE_REFUSED) */
  #refused = new Map();
  /** The last credential problem, for the next CREDENTIALS_NEEDED answer; null after a good Doppler load. */
  lastProblem = null;

  /**
   * @param {object} options
   * @param {object} options.env              environment (FUNDKIT_DOPPLER_API)
   * @param {Function|null} options.startSigner  (token) => Promise<signer>; null: no signer
   * @param {Function} options.log            (line) => void
   * @param {Function} [options.intake]      (request) => Promise<answer>: reads a delivered secret
   *   file in the intake process (intake-client.mjs); tests may run intake.mjs in-process
   * @param {Function} [options.dopplerIntake] (request) => Promise<answer>: downloads and checks the
   *   exchange credentials from Doppler in the intake process (intakeDoppler); this process
   *   receives only accepted values or a refusal
   */
  constructor({
    env = process.env,
    startSigner = null,
    log = () => {},
    stepTtlMs = STEP_TTL_MS,
    intake = runIntake,
    dopplerIntake = runIntake,
  } = {}) {
    this.#intake = intake;
    this.#dopplerIntake = dopplerIntake;
    this.#env = env;
    this.#startSigner = startSigner;
    this.#log = log;
    this.#stepTtlMs = stepTtlMs;
  }

  hasDoppler() {
    return this.#doppler !== null;
  }

  /** The running signer, or null (no Doppler session, or the signer stopped). */
  signer() {
    return this.#signer;
  }

  /**
   * The running signer; when it stopped but the Doppler session remains, start it again once. A
   * failed restart drops the Doppler session and the Doppler-sourced keys, so the next
   * fundkit_credentials opens a new card; `lastProblem` names the dropped exchanges and says to
   * connect Doppler again (follow-ups, decision 4).
   */
  async ensureSigner() {
    if (this.#signer) return this.#signer;
    if (!this.#doppler || !this.#startSigner) return null;
    try {
      this.#adoptSigner(await this.#startSigner(this.#doppler.token()));
      this.#log('signer restarted');
    } catch (error) {
      const code = error.code ?? 'error';
      this.#log(`signer restart failed (${code}); Doppler session dropped`);
      this.#doppler.drop();
      this.#doppler = null;
      const dropped = [...this.#keys].filter(([, keys]) => keys.source === 'doppler').map(([name]) => name);
      for (const exchange of dropped) this.#keys.delete(exchange);
      this.lastProblem =
        `the hot-wallet signer could not be started again (${code}), so the Doppler session was dropped` +
        (dropped.length > 0
          ? ` together with the Doppler keys of ${dropped.map(exchangeLabel).join(', ')}`
          : '') +
        '; connect the Doppler Service Token again';
    }
    return this.#signer;
  }

  #adoptSigner(signer) {
    if (!signer) return;
    this.#signer = signer;
    signer.onExit?.(() => {
      if (this.#signer === signer) this.#signer = null;
    });
  }

  /**
   * The API credentials for one exchange: the manual entry, else the Doppler session's (read from
   * Doppler when they are not held, and kept). Returns {apiKey, secret, password?, source} or
   * null; a Doppler read that fails or refuses the exchange's value returns null and records the
   * reason in `lastProblem` (and a refusal for `refusal`).
   */
  async keysFor(exchange) {
    if (isWalletExchange(exchange)) return this.#walletFor(exchange);
    const known = this.#keys.get(exchange);
    if (known) return { ...known };
    if (!this.#doppler) return null;
    try {
      await this.#loadFromDoppler(this.#doppler, [exchange]);
    } catch (error) {
      this.#log(`Doppler read for ${exchange} failed (${error.code ?? 'error'})`);
      this.lastProblem = `${exchangeLabel(exchange)}: ${error.message}`;
      return null;
    }
    const refused = this.refusal(exchange);
    if (refused) {
      this.#log(`Doppler read for ${exchange} refused (DOPPLER_VALUE_REFUSED)`);
      this.lastProblem = `${exchangeLabel(exchange)}: ${refused}`;
      return null;
    }
    const loaded = this.#keys.get(exchange);
    return loaded ? { ...loaded } : null;
  }

  /**
   * A wallet exchange's "credentials" (spec "Hyperliquid and Aster in fundkit" v3, decisions 2 and 3): the addresses of
   * its exchange wallet (and, for Aster, the API wallet) as the signer derived them from the keys only it holds, as
   * {wallet, apiWallet, source: 'signer'}; or null with `lastProblem` naming the missing secret or the signer's refusal.
   * Aster needs both of its keys: Aster accepts a request only from an API wallet that the account approved.
   * A wallet the running signer lacks is looked for once more with a fresh signer (the secret may have been added to
   * the Doppler config since it started); the running signer is replaced only when the new one started.
   */
  async #walletFor(exchange) {
    const label = exchangeLabel(exchange);
    const ids = walletIds(exchange);
    const keyNames = (wanted) => wanted.map((id) => WALLET_SECRETS[id].key).join(' and ');
    const absent = (from) => ids.filter((id) => !from.wallets?.[id]);
    let signer = await this.ensureSigner();
    if (!signer) {
      this.lastProblem = this.#doppler
        ? `${label}: the wallet signer is not running, so ${keyNames(ids)} cannot be read; connect the Doppler Service Token again`
        : `${label}: fundkit's signer process reads ${keyNames(ids)} from Doppler, and this session has no Doppler Service Token`;
      return null;
    }
    if (absent(signer).length > 0 && this.#doppler && this.#startSigner) {
      signer = (await this.#refreshSigner()) ?? signer;
    }
    const missing = absent(signer);
    if (missing.length > 0) {
      const [are, them] = missing.length === 1 ? ['is', 'it'] : ['are', 'them'];
      const lacks = missing.includes(exchange)
        ? `fundkit has no ${label} wallet`
        : 'fundkit has no Aster API wallet, and Aster accepts requests only from an API wallet that the account approved';
      const add = missing.includes('asterApi')
        ? `Create and approve the API wallet on the Aster site, with the withdrawal permission. Add ${them} to the Doppler config`
        : `Add ${them} there`;
      this.lastProblem =
        `${label}: ${keyNames(missing)} ${are} not in the Doppler config, so ${lacks}. ${add} ` +
        `(only the signer process reads ${them}; never paste ${them} into a card or the chat), then call again`;
      return null;
    }
    const refused = ids.map((id) => signer.wallets[id]).find((held) => held.problem);
    if (refused) {
      this.lastProblem = `${label}: ${refused.problem.message} (${refused.problem.code})`;
      return null;
    }
    return {
      wallet: signer.wallets[exchange].address,
      apiWallet: exchange === 'aster' ? signer.wallets.asterApi.address : null,
      source: 'signer',
    };
  }

  /** The Doppler names of a wallet exchange's keys that are missing or refused in the running signer (all without one). */
  #missingSecrets(exchange) {
    const ids = walletIds(exchange);
    const wallets = this.#signer?.wallets ?? {};
    const unusable = ids.filter((id) => !wallets[id] || wallets[id].problem);
    return (unusable.length > 0 ? unusable : ids).map((id) => WALLET_SECRETS[id].key);
  }

  /** A new signer from the Doppler session, adopted in place of the running one; null when it did not start. */
  async #refreshSigner() {
    let fresh;
    try {
      fresh = await this.#startSigner(this.#doppler.token());
    } catch (error) {
      this.#log(`signer reload failed (${error.code ?? 'error'}); the running signer is kept`);
      return null;
    }
    const old = this.#signer;
    this.#adoptSigner(fresh);
    this.#log('signer reloaded from Doppler');
    await old?.close?.();
    return fresh;
  }

  /** Why the last Doppler read refused `exchange`'s value (never the value), or null. */
  refusal(exchange) {
    return this.#refused.get(exchange) ?? null;
  }

  /** The exchange names, from `exchanges`, that have no credentials in this session. */
  async missing(exchanges) {
    const missing = [];
    for (const exchange of exchanges) if (!(await this.keysFor(exchange))) missing.push(exchange);
    return missing;
  }

  /** Drop one exchange's keys (the exchange rejected them). */
  forget(exchange) {
    this.#keys.delete(exchange);
  }

  /** Every secret value the process holds, for redaction of log lines. */
  values() {
    const values = [];
    if (this.#doppler?.token()) values.push(this.#doppler.token());
    for (const keys of this.#keys.values()) values.push(keys.apiKey, keys.secret, keys.password);
    for (const fields of this.#partial.values()) values.push(...fields.values());
    return values.filter((value) => typeof value === 'string' && value.length > 0);
  }

  /** The answer when `exchanges` have no credentials: one choice before any secret card. */
  credentialsNeeded(exchanges, { resume = null, why = null, code = 'CREDENTIALS_NEEDED', message } = {}) {
    if (exchanges.length > 0 && exchanges.every(isWalletExchange)) {
      return this.#walletNeeded(exchanges, { resume, why, code, message });
    }
    return {
      error: code,
      message:
        message ?? why ?? `${exchanges.map(exchangeLabel).join(', ')}: no API credentials in this session`,
      missing: exchanges,
      choiceStep: choiceStep({ exchanges, resume, why }),
      ...(resume ? { resume } : {}),
      next:
        'Show choiceStep now (one question, two options, Doppler Service Token first). Nothing was read or ' +
        'sent; only the option the operator selects runs.',
    };
  }

  /**
   * Decision 3: a wallet exchange without its usable wallet. No card asks for a wallet key: without a Doppler session
   * the answer opens the Doppler Service Token card (the signer reads the wallet secrets from that config); with one,
   * it names the secret to add to Doppler (or the signer's refusal) and opens nothing.
   */
  #walletNeeded(exchanges, { resume, why, code, message }) {
    const missingSecrets = exchanges.flatMap((exchange) => this.#missingSecrets(exchange));
    const text =
      message ??
      why ??
      `${exchanges.map(exchangeLabel).join(', ')}: no exchange wallet in this session (${missingSecrets.join(', ')} ` +
        'in the Doppler config, read only by the signer process)';
    const base = {
      error: code,
      message: text,
      missing: exchanges,
      missingSecrets,
      walletExchange: true,
      ...(resume ? { resume } : {}),
    };
    if (this.#doppler) {
      return {
        ...base,
        next:
          'Tell the owner in one sentence which Doppler secret is missing or refused and that a wallet key is never ' +
          'pasted into a card or the chat. Nothing was read or sent. Once the owner has fixed the Doppler config, call ' +
          'resume.tool with resume.arguments.',
      };
    }
    return {
      ...base,
      then: {
        tool: 'fundkit_credentials',
        arguments: { provider: 'doppler', exchanges, ...(resume ? { resume } : {}) },
      },
      next:
        'Call `then` now (it opens one private card for the Doppler Service Token; the signer process reads the ' +
        'wallet key from that Doppler config). Never ask for a wallet key itself. Nothing was read or sent.',
    };
  }

  // -------------------------------------------------------------------- tools

  /** fundkit_credentials: the operator chose a provider; open its first card. */
  async start({ provider, exchanges, resume }) {
    const list = exchangeList(exchanges);
    if (!list) {
      return { error: 'UNKNOWN_EXCHANGE', message: `name the exchanges, each one of: ${EXCHANGE_CHOICES}` };
    }
    const kept = boundedResume(resume);
    if (provider === 'doppler') {
      if (this.#doppler) return this.#ready({ provider, already: true, resume: kept });
      const step = this.#issue({ kind: 'doppler-token', exchanges: list, resume: kept });
      this.#log(`Doppler Service Token card opened for ${list.join(', ')}`);
      return this.#secretNeeded(provider, tokenSecretStep(step));
    }
    if (provider !== 'manual') return { error: 'BAD_REQUEST', message: 'provider must be doppler or manual' };
    const wallets = list.filter(isWalletExchange);
    if (wallets.length > 0) {
      // Decision 3: nobody is asked to paste a wallet key; the exchange wallets come from Doppler only.
      return {
        error: 'WALLET_KEY_NOT_ENTERED',
        message:
          `${wallets.map(exchangeLabel).join(', ')} ${wallets.length === 1 ? 'uses' : 'use'} an exchange wallet whose key ` +
          `only fundkit's signer process reads from Doppler (${wallets.flatMap((exchange) => walletIds(exchange).map((id) => WALLET_SECRETS[id].key)).join(', ')}); ` +
          'no card asks for a wallet key. Connect the Doppler Service Token instead (provider "doppler").',
        nothingKept: true,
      };
    }
    const needed = list.filter((exchange) => this.#keys.get(exchange)?.source !== 'manual');
    if (!this.#doppler) {
      // Sending needs the Doppler Service Token anyway: it comes first, then the key cards
      // (follow-ups, decision 6). The exchange keys are not read from Doppler on this path.
      const step = this.#issue({ kind: 'doppler-token', exchanges: list, resume: kept, manual: needed });
      this.#log(`Doppler Service Token card opened before manual entry for ${list.join(', ')}`);
      return this.#secretNeeded(provider, tokenSecretStep(step));
    }
    return this.#startManual(list, needed, kept);
  }

  /** The first manual card for `needed` (of `list`), or ready when none is needed. */
  #startManual(list, needed, resume, extra = {}) {
    if (needed.length === 0) {
      return this.#ready({ provider: 'manual', already: true, connected: list, resume, ...extra });
    }
    const next = this.#nextField(needed);
    const step = this.#issue({ kind: 'manual', ...next, exchanges: needed, resume });
    this.#log(`manual entry opened for ${needed.join(', ')}`);
    return { ...this.#secretNeeded('manual', manualSecretStep(step, { remaining: needed })), ...extra };
  }

  /**
   * fundkit_secret_submit: the intake process (never this one) reads the delivered file, checks the
   * value's format on its raw bytes and deletes the file only when it holds this card's kind of
   * value. Anything else is refused there and the file is left in place; this process receives
   * only the accepted value or a refusal code.
   */
  async submit({ stepId, file }) {
    const step = this.#peek(stepId);
    if (!step) return this.#lateFile(stepId, file);
    const answer = await this.#intake(this.#intakeRequest(step, file));
    if (this.#peek(stepId) !== step) {
      // The card was used, cancelled or expired while its file was being read.
      return this.#retiredAnswer(stepId, answer);
    }
    if (!answer.ok && !CONTENT_REFUSALS.includes(answer.code)) {
      // Not read, or not consumable: the step stays open for the right file.
      return {
        error: answer.code,
        message: answer.message ?? 'the file could not be used',
        retry: this.#present(step),
      };
    }
    this.#take(step, 'used');
    if (Date.now() >= step.expiresAt) {
      if (step.kind === 'manual') this.#partial.delete(step.exchange);
      return this.#retryChoice(
        step,
        'STEP_EXPIRED',
        `this card expired before its value arrived; ${answer.ok ? 'the file was deleted unused' : LEFT_IN_PLACE}`,
      );
    }
    if (!answer.ok) {
      if (step.kind === 'doppler-token') {
        return this.#retryChoice(step, 'TOKEN_FORMAT', `${answer.problem}. ${LEFT_IN_PLACE}`);
      }
      return this.#refuseField(step, answer.problem, { deleted: false });
    }
    if (step.kind === 'doppler-token') return this.#acceptToken(step, answer.value);
    return this.#acceptField(step, answer.value);
  }

  #intakeRequest(step, file, { discard = false } = {}) {
    return {
      file,
      card: step.kind === 'doppler-token' ? 'token' : 'field',
      field: step.kind === 'doppler-token' ? null : step.field,
      notBefore: step.issuedAt,
      discard,
    };
  }

  /** fundkit_secret_cancel: the card was dismissed. A manual entry in progress keeps nothing. */
  cancel({ stepId }) {
    const step = this.#peek(stepId);
    if (!step) {
      const retired = this.#retiredStep(stepId);
      return { status: 'cancelled', already: true, resume: retired?.step.resume ?? null };
    }
    this.#take(step, 'cancelled');
    if (step.kind === 'manual') this.#partial.delete(step.exchange);
    this.#log(`card cancelled (${step.kind}${step.exchange ? `, ${step.exchange}` : ''})`);
    return {
      status: 'cancelled',
      next: 'Tell the user nothing was connected. Do not open another card on your own.',
    };
  }

  /** Stop the signer and forget every value. */
  async close() {
    for (const step of this.#steps.values()) clearTimeout(step.timer);
    this.#steps.clear();
    this.#keys.clear();
    this.#partial.clear();
    this.#refused.clear();
    this.#doppler?.drop();
    this.#doppler = null;
    const signer = this.#signer;
    this.#signer = null;
    await signer?.close();
  }

  // -------------------------------------------------------------------- internals

  async #acceptToken(step, value) {
    const manual = Array.isArray(step.manual) ? step.manual : null;
    if (this.#doppler) {
      if (manual) return this.#startManual(step.exchanges, this.#remaining(manual), step.resume);
      return this.#ready({ provider: 'doppler', already: true, resume: step.resume });
    }
    let doppler;
    let signer = null;
    // Before manual entry (decision 6) the exchange keys are not read from Doppler.
    const wanted = manual
      ? []
      : step.exchanges.filter(
          (exchange) => !isWalletExchange(exchange) && this.#keys.get(exchange)?.source !== 'manual',
        );
    let refused = [];
    try {
      doppler = new DopplerClient(value, { env: this.#env });
      signer = this.#startSigner ? await this.#startSigner(value) : null;
      if (wanted.length > 0) refused = await this.#loadFromDoppler(doppler, wanted);
      this.#adoptSigner(signer);
    } catch (error) {
      doppler?.drop();
      // A signer started for this connect is not kept when its exchange keys are refused.
      await signer?.close?.();
      for (const [exchange, keys] of this.#keys) if (keys.source === 'doppler') this.#keys.delete(exchange);
      this.#log(`Doppler Service Token from a card refused (${error.code ?? 'error'})`);
      return this.#retryChoice(step, error.code ?? 'DOPPLER_ERROR', `${error.message}. Nothing was kept.`);
    }
    this.#doppler = doppler;
    this.#log('Doppler connected from a card');
    const hotWallet = this.#signer
      ? {
          hotWallet: this.#signer.address,
          ...(Object.keys(this.#signer.wallets ?? {}).length > 0
            ? { exchangeWallets: walletAddresses(this.#signer.wallets) }
            : {}),
        }
      : {};
    if (manual) {
      return this.#startManual(step.exchanges, this.#remaining(manual), step.resume, {
        doppler: 'connected',
        ...hotWallet,
      });
    }
    if (refused.length > 0 && refused.length === wanted.length) {
      // Every exchange this request needs was refused: that refusal is the answer (decision 5).
      // The Doppler session stays connected; a later read takes a corrected value.
      const message =
        `${refused.map((entry) => entry.message).join('; ')}. The Doppler Service Token is connected, but ` +
        `no API credentials of ${refused.map((entry) => exchangeLabel(entry.exchange)).join(', ')} were kept: ` +
        'correct the value in Doppler, or enter the keys manually';
      return {
        ...this.credentialsNeeded(step.exchanges, {
          resume: step.resume,
          code: 'DOPPLER_VALUE_REFUSED',
          message,
          why: message,
        }),
        refused,
        ...hotWallet,
        next:
          'Tell the user in one sentence which Doppler secret was refused and why (never ask for its value). ' +
          'Then show choiceStep once more: the Doppler Service Token (once the value is corrected in Doppler) ' +
          'or manual entry. Nothing is chosen for them; with no selection, stop.',
      };
    }
    return this.#ready({
      provider: 'doppler',
      resume: step.resume,
      ...hotWallet,
      ...(refused.length > 0 ? { refused } : {}),
    });
  }

  /**
   * Read `exchanges`' API credentials from Doppler. The download and the format checks run in the
   * intake process (intakeDoppler): this process receives only accepted values, and for a refused
   * value only its name and why, never the value. Used on connect and whenever an exchange's keys
   * are not held. An exchange with a refused value keeps nothing and is returned in the refused
   * list, [{exchange, error: 'DOPPLER_VALUE_REFUSED', message}]; the accepted exchanges' keys are
   * kept (follow-ups, decision 5). A load that completes clears `lastProblem` (decision 4).
   */
  async #loadFromDoppler(doppler, exchanges) {
    const names = exchanges.flatMap(dopplerNames);
    const answer = await this.#dopplerIntake({
      kind: 'doppler',
      token: doppler.token(),
      api: dopplerApiBase(this.#env),
      names,
    });
    if (!answer.ok) {
      throw codedError(
        answer.code,
        answer.problem ?? answer.message ?? 'the Doppler read failed',
        Array.isArray(answer.missing) ? { missing: answer.missing } : {},
      );
    }
    const values = answer.values ?? {};
    const problems = new Map(
      (Array.isArray(answer.refused) ? answer.refused : []).map((entry) => [entry.name, entry.problem]),
    );
    const refused = [];
    const accepted = [];
    for (const exchange of exchanges) {
      const own = dopplerNames(exchange).filter((name) => problems.has(name));
      if (own.length > 0) {
        refused.push({
          exchange,
          error: 'DOPPLER_VALUE_REFUSED',
          message: own.map((name) => problems.get(name)).join('; '),
        });
      } else {
        accepted.push(exchange);
      }
    }
    if (
      !accepted
        .flatMap(dopplerNames)
        .every((name) => typeof values[name] === 'string' && values[name].length > 0)
    ) {
      throw codedError('DOPPLER_BAD_RESPONSE', 'the Doppler read returned an incomplete answer');
    }
    for (const entry of refused) {
      this.#refused.set(entry.exchange, entry.message);
      this.#log(`Doppler value of ${entry.exchange} refused (DOPPLER_VALUE_REFUSED)`);
    }
    for (const exchange of accepted) {
      this.#refused.delete(exchange);
      const [keyName, secretName, passwordName] = dopplerNames(exchange);
      if (this.#keys.get(exchange)?.source === 'manual') continue;
      this.#keys.set(exchange, {
        apiKey: values[keyName],
        secret: values[secretName],
        ...(passwordName ? { password: values[passwordName] } : {}),
        source: 'doppler',
      });
    }
    this.lastProblem = null;
    return refused;
  }

  /**
   * A manual card's value refused: the same card again. `problem` never contains the value;
   * `deleted` says whether the intake deleted the file (it held an acceptable-looking value).
   */
  #refuseField(step, problem, { deleted }) {
    const label = fieldLabel(step.exchange, step.field);
    const again = this.#issue({ ...step });
    this.#log(`manual entry: ${label} refused`);
    return {
      error: 'VALUE_REFUSED',
      message: `${label}: ${problem}. ${deleted ? 'The file was deleted and nothing was kept for it.' : LEFT_IN_PLACE}`,
      retry: manualSecretStep(again, { remaining: this.#remaining(step.exchanges) }),
      next:
        'Tell the user in one sentence why it was refused. Then open retry.request once more and submit ' +
        'it; if they cancel that card, call retry.ifCancelled.',
    };
  }

  /** A manual card's value that passed the byte checks (fieldBytesProblem). */
  #acceptField(step, value) {
    const { exchange, field } = step;
    const label = fieldLabel(exchange, field);
    const fields = this.#partial.get(exchange) ?? new Map();
    if ([...fields.values()].includes(value)) {
      return this.#refuseField(step, 'the value repeats another field of this exchange', { deleted: true });
    }
    fields.set(field, value);
    this.#partial.set(exchange, fields);
    if (manualFields(exchange).every((name) => fields.has(name))) {
      this.#keys.set(exchange, {
        apiKey: fields.get('apiKey'),
        secret: fields.get('secret'),
        ...(fields.has('password') ? { password: fields.get('password') } : {}),
        source: 'manual',
      });
      this.#partial.delete(exchange);
    }
    this.#log(`manual entry: ${label} kept in memory`);
    const remaining = this.#remaining(step.exchanges);
    if (remaining.length > 0) {
      const following = this.#issue({
        kind: 'manual',
        ...this.#nextField(remaining),
        exchanges: step.exchanges,
        resume: step.resume,
      });
      return {
        ...this.#secretNeeded('manual', manualSecretStep(following, { remaining })),
        stored: `${label}: kept in fundkit's memory`,
      };
    }
    return this.#ready({
      provider: 'manual',
      stored: `${label}: kept in fundkit's memory`,
      connected: step.exchanges,
      resume: step.resume,
    });
  }

  #remaining(exchanges) {
    return exchanges.filter((exchange) => this.#keys.get(exchange)?.source !== 'manual');
  }

  #nextField(exchanges) {
    for (const exchange of exchanges) {
      const have = this.#partial.get(exchange);
      const field = manualFields(exchange).find((name) => !have?.has(name));
      if (field) return { exchange, field };
    }
    return null;
  }

  #secretNeeded(provider, step) {
    return {
      status: 'secret-needed',
      provider,
      secretStep: step,
      next:
        'Open secretStep.request in the private card now, then call secretStep.submit with the file path ' +
        'it returned. Say nothing about the value.',
    };
  }

  #ready({ resume = null, ...rest }) {
    return {
      status: 'ready',
      ...rest,
      resume,
      next: resume
        ? 'Call resume.tool with resume.arguments now, in the same turn. Do not ask the user anything.'
        : 'Continue the request.',
    };
  }

  #retryChoice(step, code, message) {
    const exchanges = step.exchanges.length > 0 ? step.exchanges : ['binance'];
    return {
      ...this.credentialsNeeded(exchanges, { resume: step.resume, code, message, why: message }),
      next:
        'Tell the user in one sentence what happened. Then show choiceStep once more: the Doppler Service ' +
        'Token again or manual entry. Nothing is chosen for them; with no selection, stop.',
    };
  }

  #present(step) {
    if (step.kind === 'doppler-token') return tokenSecretStep(step);
    return manualSecretStep(step, { remaining: this.#remaining(step.exchanges) });
  }

  #issue({ kind, exchange = null, field = null, exchanges = [], resume = null, manual = null }) {
    const now = Date.now();
    const step = {
      id: `st-${crypto.randomBytes(16).toString('hex')}`,
      kind,
      exchange,
      field,
      exchanges: [...exchanges],
      // A token card before manual entry: the exchanges whose key cards follow it (decision 6).
      manual: manual ? [...manual] : null,
      resume: boundedResume(resume),
      issuedAt: now,
      expiresAt: now + this.#stepTtlMs,
      timer: null,
    };
    step.timer = setTimeout(() => this.#expire(step), this.#stepTtlMs);
    step.timer.unref();
    this.#steps.set(step.id, step);
    return step;
  }

  #peek(id) {
    return typeof id === 'string' && STEP_ID.test(id) ? (this.#steps.get(id) ?? null) : null;
  }

  #retiredStep(id) {
    return typeof id === 'string' && STEP_ID.test(id) ? (this.#retired.get(id) ?? null) : null;
  }

  #take(step, why) {
    clearTimeout(step.timer);
    this.#steps.delete(step.id);
    this.#retired.set(step.id, { step: { ...step, timer: null }, why });
    while (this.#retired.size > RETIRED_LIMIT) this.#retired.delete(this.#retired.keys().next().value);
  }

  #expire(step) {
    if (!this.#steps.has(step.id)) return;
    this.#take(step, 'expired');
    if (step.kind === 'manual') this.#partial.delete(step.exchange);
    this.#log(`card expired (${step.kind})`);
  }

  /**
   * A file for a used, cancelled or expired step: the intake deletes it unused when it is a
   * delivery for that card holding its kind of value; anything else is left in place.
   */
  async #lateFile(stepId, file) {
    const retired = this.#retiredStep(stepId);
    if (!retired) {
      return {
        error: 'STEP_UNKNOWN',
        message:
          'this process never issued that step (it may have restarted); the file was not read or removed',
      };
    }
    return this.#retiredAnswer(
      stepId,
      await this.#intake(this.#intakeRequest(retired.step, file, { discard: true })),
    );
  }

  /** The answer for a retired step, given what the intake did with the file. */
  #retiredAnswer(stepId, answer) {
    const retired = this.#retiredStep(stepId);
    const why = retired?.why ?? 'used';
    const code = { used: 'STEP_USED', cancelled: 'STEP_CANCELLED', expired: 'STEP_EXPIRED' }[why];
    let fate;
    if (answer.ok) fate = 'the file was deleted unused';
    else if (CONTENT_REFUSALS.includes(answer.code)) fate = LEFT_IN_PLACE;
    else fate = 'the file was not read or removed';
    return { error: code, message: `this card is ${why}; ${fate}` };
  }
}
