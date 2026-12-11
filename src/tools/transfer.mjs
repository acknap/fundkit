// exchange_balances, exchange_transfer and exchange_transfer_status (Phase B), and the automatic
// transfer after a credited top-up (decision 7).

import { inspectTransfer } from '../transfers/record.mjs';

/** Where the owner's procedure for a damaged transfer record is documented. */
const DAMAGED_TRANSFER = 'docs/troubleshooting.md, section "A damaged transfer record"';

/**
 * The warning every transfer result carries while transfers/ holds a damaged record (never a plan
 * record: plans/ has its own warning), or null.
 */
export async function transferWarning(journal) {
  let entries;
  try {
    entries = journal.listTransfers();
  } catch (error) {
    return {
      damagedRecords: [],
      unblock: DAMAGED_TRANSFER,
      message: `the transfer journal ${journal.transfersDir} could not be listed (${error.code ?? error.message}), so damaged transfer records cannot be ruled out.`,
    };
  }
  const damagedRecords = [];
  for (const entry of entries) {
    const info = inspectTransfer(entry);
    if (info.trusted) continue;
    damagedRecords.push({ file: info.file, damage: info.damage, unverified: info.unverified });
  }
  if (damagedRecords.length === 0) return null;
  return {
    damagedRecords,
    unblock: DAMAGED_TRANSFER,
    message:
      `the transfer journal in ${journal.transfersDir} holds ${damagedRecords.length === 1 ? 'a damaged record' : `${damagedRecords.length} damaged records`}: ` +
      `${damagedRecords.map((record) => record.file).join(', ')}. fundkit never sends such a transfer; it may have moved ` +
      `funds, so check the exchange's transfer history. Other transfers are not affected: ${DAMAGED_TRANSFER}.`,
  };
}
