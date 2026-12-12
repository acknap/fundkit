// withdraw_prepare, withdraw_confirm and withdraw_status (Phase C): USDT from an exchange's deposit account to
// the owner's own hot wallet.

import { inspectWithdrawal } from '../withdrawals/record.mjs';

/** Where the owner's procedure for a damaged withdrawal record is documented. */
const DAMAGED_WITHDRAWAL = 'docs/troubleshooting.md, section "A damaged withdrawal record"';

/**
 * The warning every withdrawal result carries while withdrawals/ holds a damaged record (never a plan or a
 * transfer record: they have their own warnings), or null.
 */
export function withdrawalWarning(journal) {
  let entries;
  try {
    entries = journal.listWithdrawals();
  } catch (error) {
    return {
      damagedRecords: [],
      unblock: DAMAGED_WITHDRAWAL,
      message: `the withdrawal journal ${journal.withdrawalsDir} could not be listed (${error.code ?? error.message}), so damaged withdrawal records cannot be ruled out.`,
    };
  }
  const damagedRecords = [];
  for (const entry of entries) {
    const info = inspectWithdrawal(entry);
    if (info.trusted) continue;
    damagedRecords.push({ file: info.file, damage: info.damage, unverified: info.unverified });
  }
  if (damagedRecords.length === 0) return null;
  return {
    damagedRecords,
    unblock: DAMAGED_WITHDRAWAL,
    message:
      `the withdrawal journal in ${journal.withdrawalsDir} holds ${damagedRecords.length === 1 ? 'a damaged record' : `${damagedRecords.length} damaged records`}: ` +
      `${damagedRecords.map((record) => record.file).join(', ')}. fundkit never sends such a withdrawal; it may have been ` +
      `sent, so check the exchange's withdrawal history. Other withdrawals are not affected: ${DAMAGED_WITHDRAWAL}.`,
  };
}
