// `fundkit inspect <planId>`: a read-only report of one journal record for the owner, from the
// command line (never through the MCP client). For a record fundkit finds intact (src/record.mjs)
// it prints the verified fields of its signed transaction (signer, chain, nonce, token, recipient,
// amount, hash) and the signed bytes, so the owner can check them before resubmitting that exact
// transaction (README, "Unblocking a held wallet"). For a damaged record it prints only the damage
// and the hash as journaled (unverified), never the signed bytes: they must never be published.
// It changes nothing: no lock, no write, no network.

import { getAddress } from 'viem';
import { Journal } from './journal.mjs';
import { isPlanId } from './plan.mjs';
import { inspectRecord } from './record.mjs';

export const INSPECT_EXIT = Object.freeze({ intact: 0, unknown: 2, damaged: 3 });

const DAMAGED_NOTE =
  'This record fails its integrity checks: nothing in it is verified. Never publish, submit or broadcast ' +
  'anything from it; follow README.md, section "A damaged journal record halts all signing".';

/** {code, report} for plan `planId` in the journal under `stateDir`. */
export async function inspectPlan(stateDir, planId) {
  if (!isPlanId(planId)) {
    return {
      code: INSPECT_EXIT.unknown,
      report: { error: 'PLAN_UNKNOWN', message: 'that is not a fundkit plan id' },
    };
  }
  const journal = new Journal(stateDir);
  const entry = journal.read(planId);
  if (!entry) {
    return {
      code: INSPECT_EXIT.unknown,
      report: { error: 'PLAN_UNKNOWN', message: `no plan ${planId} in ${journal.plansDir}` },
    };
  }
  const info = await inspectRecord(entry);
  if (!info.trusted) {
    return {
      code: INSPECT_EXIT.damaged,
      report: {
        planId,
        intact: false,
        file: `${journal.plansDir}/${info.file}`,
        damage: info.damage,
        damagedFields: info.damagedFields,
        ...(info.recordedHash ? { recordedTxHash: info.recordedHash } : {}),
        note: DAMAGED_NOTE,
      },
    };
  }
  const { record } = info;
  if (info.preSigning) {
    return {
      code: INSPECT_EXIT.intact,
      report: {
        planId,
        intact: true,
        state: record.state,
        note: 'This record holds no signed transaction: nothing was signed or sent for this plan.',
      },
    };
  }
  return {
    code: INSPECT_EXIT.intact,
    report: {
      planId,
      intact: true,
      verified: {
        planId,
        state: record.state,
        signer: info.wallet,
        network: info.network.key,
        chainId: info.chainId,
        nonce: info.nonce,
        token: info.transfer.token,
        recipient: getAddress(info.transfer.recipient),
        amount: record.plan.amount,
        amountUnits: info.transfer.amountUnits,
        txHash: info.hash,
      },
      signedTransaction: record.tx.raw,
      note:
        "fundkit checked this record: the signed transaction hashes to txHash and is exactly the plan's " +
        'transfer (signer, chain, nonce, token, recipient, amount above). Compare these fields with the plan ' +
        'before resubmitting signedTransaction (README.md, section "Unblocking a held wallet").',
    },
  };
}
