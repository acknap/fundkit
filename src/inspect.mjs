// `fundkit inspect <planId>`: a read-only report of one journal record for the owner, from the
// command line (never through the MCP client). For a record fundkit finds intact (src/record.mjs)
// it prints the verified fields of its signed transaction (signer, chain, nonce, token, recipient,
// amount, hash) and the signed bytes, so the owner can check them before resubmitting that exact
// transaction (docs/troubleshooting.md, section "Unblocking a held wallet"). For a damaged record it prints what
// `topup_status` reports (possibly sent, the plan fields that passed their checks, every failed
// check, the hash as journaled and unverified), never the signed bytes: they must never be
// published. It changes nothing: no lock, no write, no directory created, no network.

import { getAddress } from 'viem';
import { Journal } from './journal.mjs';
import { isPlanId } from './plan.mjs';
import { inspectRecord, JOURNALED_HASH_SOURCE } from './record.mjs';
import { inspectTransfer, isTransferId } from './transfers/record.mjs';
import { inspectWithdrawal, isWithdrawalId } from './withdrawals/record.mjs';

export const INSPECT_EXIT = Object.freeze({ intact: 0, unknown: 2, damaged: 3 });

const DAMAGED_NOTE =
  'This record fails its integrity checks (damage, damagedFields), so the plan is possibly sent and its payment ' +
  'status is unknown. The fields under `verified` passed their checks: they describe the payment this plan was ' +
  'for, not proof of what was signed or executed. Nothing else in the record is trusted. Never publish, submit ' +
  'or broadcast anything from it; follow docs/troubleshooting.md, section "A damaged journal record".';

/** {code, report} for plan `planId` in the journal under `stateDir`. */
export async function inspectPlan(stateDir, planId) {
  if (!isPlanId(planId)) {
    return {
      code: INSPECT_EXIT.unknown,
      report: { error: 'PLAN_UNKNOWN', message: 'that is not a fundkit plan id' },
    };
  }
  const journal = new Journal(stateDir, { readOnly: true });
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
        possiblySent: true,
        file: `${journal.plansDir}/${info.file}`,
        damage: info.damage,
        damagedFields: info.damagedFields,
        verified: info.verified,
        ...(info.recordedHash
          ? { recordedTxHash: info.recordedHash, recordedTxHashSource: JOURNALED_HASH_SOURCE }
          : {}),
        journalState: info.journalState,
        ...(info.unverified ? { unverified: info.unverified } : {}),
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
        'before resubmitting signedTransaction (docs/troubleshooting.md, section "Unblocking a held wallet").',
    },
  };
}

/**
 * {code, report} for transfer `transferId` (Phase B, decision 5): the journaled record as it is, for an
 * intact one; the damage and the unverified fields for a damaged one. Read-only, like inspectPlan.
 */
export async function inspectTransferId(stateDir, transferId) {
  if (!isTransferId(transferId)) {
    return {
      code: INSPECT_EXIT.unknown,
      report: { error: 'TRANSFER_UNKNOWN', message: 'that is not a fundkit transfer id' },
    };
  }
  const journal = new Journal(stateDir, { readOnly: true });
  const entry = journal.readTransfer(transferId);
  if (!entry) {
    return {
      code: INSPECT_EXIT.unknown,
      report: { error: 'TRANSFER_UNKNOWN', message: `no transfer ${transferId} in ${journal.transfersDir}` },
    };
  }
  const info = inspectTransfer(entry);
  if (!info.trusted) {
    return {
      code: INSPECT_EXIT.damaged,
      report: {
        transferId,
        intact: false,
        file: `${journal.transfersDir}/${info.file}`,
        damage: info.damage,
        unverified: info.unverified,
        note:
          'This transfer record fails its checks. fundkit never sends it; it may have moved funds, so check the ' +
          'exchange\'s transfer history (docs/troubleshooting.md, section "A damaged transfer record").',
      },
    };
  }
  return {
    code: INSPECT_EXIT.intact,
    report: {
      transferId,
      intact: true,
      record: info.record,
      note:
        'fundkit journaled this transfer before the exchange call and never sends it again; ' +
        'exchange_transfer_status reads its current state from the exchange.',
    },
  };
}

/**
 * {code, report} for withdrawal `withdrawalId` (Phase C, decision 7): the journaled record as it is, for an
 * intact one; the damage and the unverified fields for a damaged one. Read-only, like inspectPlan.
 */
export async function inspectWithdrawalId(stateDir, withdrawalId) {
  if (!isWithdrawalId(withdrawalId)) {
    return {
      code: INSPECT_EXIT.unknown,
      report: { error: 'WITHDRAWAL_UNKNOWN', message: 'that is not a fundkit withdrawal id' },
    };
  }
  const journal = new Journal(stateDir, { readOnly: true });
  const entry = journal.readWithdrawal(withdrawalId);
  if (!entry) {
    return {
      code: INSPECT_EXIT.unknown,
      report: {
        error: 'WITHDRAWAL_UNKNOWN',
        message: `no withdrawal ${withdrawalId} in ${journal.withdrawalsDir}`,
      },
    };
  }
  const info = inspectWithdrawal(entry);
  if (!info.trusted) {
    return {
      code: INSPECT_EXIT.damaged,
      report: {
        withdrawalId,
        intact: false,
        file: `${journal.withdrawalsDir}/${info.file}`,
        damage: info.damage,
        unverified: info.unverified,
        note:
          'This withdrawal record fails its checks. fundkit never sends it; it may have been sent, so check the ' +
          'exchange\'s withdrawal history (docs/troubleshooting.md, section "A damaged withdrawal record").',
      },
    };
  }
  return {
    code: INSPECT_EXIT.intact,
    report: {
      withdrawalId,
      intact: true,
      record: info.record,
      note:
        'fundkit journals a withdrawal before the exchange call and never sends it again; withdraw_status reads ' +
        'its current state from the exchange and the chain.',
    },
  };
}
