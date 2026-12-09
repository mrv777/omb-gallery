import 'server-only';

import { getDb, getStmts } from './db';
import { bitcoindConfigured, getRawTransaction } from './bitcoind';
import { detectMarketplace, extractSalePriceSats } from './marketplaceFingerprint';
import { log } from './log';
import { detectOrdNetSettlement } from '../../scripts/lib/ord-net-settlement';

const PER_TICK_LIMIT = 200;
const REPAIR_PER_TICK_LIMIT = 50;
const RPC_CONCURRENCY = 8;
// Start before the earliest confirmed missed auction in this rollout.
const REPAIR_SINCE = Date.parse('2026-12-03T00:00:00-06:00') / 1000;
const REPAIR_VERSION = 2;

const STREAM = 'ord_net_fp';
const COLLECTION = 'omb';
const SPLIT_FEE_SHAPE = 'single-listing-omb-fees';
const AUCTION_SHAPE = 'auction';

type RepairCursor = { version: number; after: number; through: number };

type Candidate = {
  id: number;
  txid: string;
  old_owner: string | null;
  new_owner: string | null;
  new_satpoint: string | null;
  inscription_number: number;
};

type Probe = {
  cand: Candidate;
  historical: boolean;
  rpcFail?: true;
  sale?: { priceSats: number | null; shape: string };
};

type TickResult = {
  mode: 'ord-net-fp';
  scanned: number;
  repair_scanned: number;
  matched: number;
  upgraded: number;
  repaired: number;
  rpc_failures: number;
  cursor_advanced: boolean;
  duration_ms: number;
  skipped?: 'not-configured' | 'concurrent';
  error?: string;
};

// Keep each cursor behind its first failed probe. Later successful writes are
// safe to keep because the next scan only selects unclassified transfers.
function probedThrough(probes: Probe[], previous: number, through: number, limit: number): number {
  const firstFailure = probes.findIndex(probe => probe.rpcFail);
  if (firstFailure >= 0) return probes[firstFailure - 1]?.cand.id ?? previous;
  return probes.length < limit ? through : probes[probes.length - 1].cand.id;
}

/** Live sales and the one-time Dec. 2026 repair share the signed matcher.
 * The repair scans behind the existing live cursor, with its own progress. */
export async function runOrdNetFingerprintTick(opts: { live: boolean }): Promise<TickResult> {
  const startedAt = Date.now();
  const result: TickResult = {
    mode: 'ord-net-fp',
    scanned: 0,
    repair_scanned: 0,
    matched: 0,
    upgraded: 0,
    repaired: 0,
    rpc_failures: 0,
    cursor_advanced: false,
    duration_ms: 0,
  };

  if (!bitcoindConfigured()) {
    return { ...result, skipped: 'not-configured', duration_ms: Date.now() - startedAt };
  }

  const db = getDb();
  const stmts = getStmts();
  const readState = db.prepare(
    `SELECT last_cursor FROM poll_state WHERE stream = ? AND collection_slug = ?`
  );
  const stateRow = readState.get(STREAM, COLLECTION) as { last_cursor: string | null } | undefined;
  if (!stateRow) {
    log.warn('poll/ord-net-fp', 'poll_state row missing', { stream: STREAM });
    return { ...result, error: 'poll-state-row-missing', duration_ms: Date.now() - startedAt };
  }

  const { m: maxId } = db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM events`).get() as {
    m: number;
  };
  const previous = stateRow.last_cursor;
  // Keep the live ID prefix and repair bounds readable by earlier releases.
  const liveCursor = previous == null ? maxId : Number.parseInt(previous, 10);
  if (!Number.isSafeInteger(liveCursor) || liveCursor < 0) {
    throw new Error('invalid ord.net poll cursor');
  }
  const separator = previous?.indexOf(':') ?? -1;
  const savedRepair: RepairCursor | null =
    previous != null && separator !== -1 ? JSON.parse(previous.slice(separator + 1)) : null;
  const repair =
    savedRepair?.version === REPAIR_VERSION
      ? savedRepair
      : { version: REPAIR_VERSION, after: previous == null ? liveCursor : 0, through: liveCursor };

  const selectLive = db.prepare(
    `SELECT id, txid, old_owner, new_owner, new_satpoint, inscription_number
       FROM events
      WHERE id > ? AND id <= ? AND event_type = 'transferred' AND marketplace IS NULL
      ORDER BY id ASC LIMIT ?`
  );
  const liveThrough = Math.max(maxId, liveCursor);
  const live = selectLive.all(liveCursor, liveThrough, PER_TICK_LIMIT) as Candidate[];
  const history =
    repair.after < repair.through
      ? (db
          .prepare(
            `SELECT e.id, e.txid, e.old_owner, e.new_owner, e.new_satpoint, e.inscription_number
             FROM events e JOIN inscriptions i USING (inscription_number)
            WHERE e.id > ? AND e.id <= ? AND e.block_timestamp >= ? AND i.collection_slug = ?
              AND e.event_type = 'transferred' AND e.marketplace IS NULL
            ORDER BY e.id ASC LIMIT ?`
          )
          .all(
            repair.after,
            repair.through,
            REPAIR_SINCE,
            COLLECTION,
            REPAIR_PER_TICK_LIMIT
          ) as Candidate[])
      : [];
  const candidates = [...live, ...history];
  result.scanned = live.length;
  result.repair_scanned = history.length;

  // Include already classified siblings and rows outside this batch. Fills
  // with multiple tracked inscriptions must not multiply the basket price.
  const bulkTxids = new Set(
    candidates.length === 0
      ? []
      : (
          db
            .prepare(
              `SELECT txid FROM events WHERE txid IN (${candidates.map(() => '?').join(',')})
               GROUP BY txid HAVING COUNT(*) > 1`
            )
            .all(...candidates.map(cand => cand.txid)) as Array<{ txid: string }>
        ).map(row => row.txid)
  );

  // A tx can appear on several event rows. Reuse its RPC result within the tick.
  const transactions = new Map<string, ReturnType<typeof getRawTransaction>>();
  const probes: Probe[] = [];
  let next = 0;
  async function worker(): Promise<void> {
    while (next < candidates.length) {
      const index = next++;
      const cand = candidates[index];
      const historical = index >= live.length;
      const probe: Probe = { cand, historical };
      probes[index] = probe;
      let tx;
      try {
        let request = transactions.get(cand.txid);
        if (!request) {
          request = getRawTransaction(cand.txid);
          transactions.set(cand.txid, request);
        }
        tx = await request;
        if (!tx?.vin?.length || !tx?.vout?.length) throw new Error('missing transaction data');
      } catch (e) {
        probe.rpcFail = true;
        log.warn('poll/ord-net-fp', 'rpc failed', {
          inscription_number: cand.inscription_number,
          txid: cand.txid,
          error: e instanceof Error ? e.message : String(e),
        });
        continue;
      }
      const settlement = detectOrdNetSettlement(tx, cand);
      const isBulk = bulkTxids.has(cand.txid);
      const repairable =
        settlement?.shape === SPLIT_FEE_SHAPE || settlement?.shape === AUCTION_SHAPE;
      if (settlement && (!historical || repairable)) {
        probe.sale = {
          shape: settlement.shape,
          priceSats: isBulk && repairable ? null : settlement.priceSats,
        };
      } else if (!historical && cand.old_owner && !isBulk) {
        const match = detectMarketplace(tx);
        if (match?.marketplace !== 'ord-net') continue;
        const priceSats = extractSalePriceSats(tx, match, cand.old_owner);
        if (priceSats != null) probe.sale = { shape: 'cooperative', priceSats };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(candidates.length, RPC_CONCURRENCY) }, worker));

  result.rpc_failures = probes.filter(probe => probe.rpcFail).length;
  result.matched = probes.filter(probe => probe.sale).length;
  const nextLive = probedThrough(
    probes.slice(0, live.length),
    liveCursor,
    liveThrough,
    PER_TICK_LIMIT
  );
  const nextRepair = {
    ...repair,
    after: probedThrough(
      probes.slice(live.length),
      repair.after,
      repair.through,
      REPAIR_PER_TICK_LIMIT
    ),
  };

  const apply = db.transaction(() => {
    // Another poll may have committed while RPCs were in flight. Protect
    // both cursors and the historical/live notification distinction.
    const current = readState.get(STREAM, COLLECTION) as typeof stateRow | undefined;
    if (!current || current.last_cursor !== previous) return false;
    const annotateRawJson = db.prepare(
      `UPDATE events SET raw_json = json_set(COALESCE(raw_json, '{}'), '$.ord_net_fp', json(?))
        WHERE id = ?`
    );
    const dropDelivery = db.prepare(`DELETE FROM notify_deliveries WHERE event_id = ?`);
    const dropPending = db.prepare(`DELETE FROM notify_pending WHERE event_id = ?`);
    for (const { cand, sale, historical } of probes) {
      if (!sale) continue;
      const { changes } = stmts.upgradeEventToSoldById.run({
        id: cand.id,
        marketplace: 'ord-net',
        sale_price_sats: sale.priceSats,
        raw_json: null,
      });
      if (changes === 0) continue;
      annotateRawJson.run(
        JSON.stringify({
          source: 'onchain-ord-net-fp',
          detector_version:
            sale.shape === AUCTION_SHAPE ? 4 : sale.shape === SPLIT_FEE_SHAPE ? 3 : 2,
          shape: sale.shape,
          extracted_price_sats: sale.priceSats,
          matched_at: Math.floor(Date.now() / 1000),
        }),
        cand.id
      );
      stmts.unbumpTransferOnUpgrade.run({
        inscription_number: cand.inscription_number,
        sale_price_sats: sale.priceSats ?? 0,
      });
      if (historical) {
        result.repaired++;
        // An old queued transfer must not turn into a replayed sale alert.
        dropDelivery.run(cand.id);
        dropPending.run(cand.id);
      } else {
        result.upgraded++;
        if (opts.live) {
          // Receipts on a still-transferred row are for the transfer alert.
          dropDelivery.run(cand.id);
          stmts.enqueueNotify.run(cand.id);
        }
      }
    }
    const status = result.rpc_failures
      ? 'rpc-fail-hold'
      : previous == null
        ? 'bootstrapped'
        : result.upgraded || result.repaired
          ? 'ok:upgrades'
          : 'idle';
    db.prepare(
      `UPDATE poll_state SET last_cursor = ?, last_run_at = unixepoch(), last_status = ?,
              last_event_count = ? WHERE stream = ? AND collection_slug = ?`
    ).run(
      `${nextLive}:${JSON.stringify(nextRepair)}`,
      status,
      result.upgraded + result.repaired,
      STREAM,
      COLLECTION
    );
    return true;
  });
  const applied = apply.immediate();
  result.duration_ms = Date.now() - startedAt;
  if (!applied) return { ...result, skipped: 'concurrent' };
  result.cursor_advanced = previous == null || nextLive > liveCursor;
  if (previous == null) {
    log.warn('poll/ord-net-fp', 'cursor bootstrapped', {
      cursor: nextLive,
      action: 'run scripts/backfill-ord-net-fingerprint.js for existing history',
    });
  }
  if (result.upgraded || result.repaired || result.rpc_failures || history.length > 0) {
    log.info('poll/ord-net-fp', 'tick complete', {
      ...result,
      cursor: nextLive,
      repair_pending: nextRepair.after < nextRepair.through,
    });
  }
  return result;
}
