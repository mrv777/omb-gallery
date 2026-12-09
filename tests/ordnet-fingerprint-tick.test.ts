import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import fixtures from './chain-fixtures/ordnet-settlements.json';
import singleListings from './chain-fixtures/ordnet-single-listings.json';
import auction from './chain-fixtures/ordnet-auction.json';
import type { FingerprintTx } from '../src/lib/marketplaceFingerprint';

const rpc = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../src/lib/bitcoind', () => ({
  bitcoindConfigured: () => true,
  getRawTransaction: rpc.get,
}));
const txs: Record<string, FingerprintTx> = {
  ...fixtures.txs,
  ...singleListings.txs,
  [auction.event.txid]: auction.tx,
};
let dbModule: typeof import('../src/lib/db');
let tick: typeof import('../src/lib/ordNetFingerprintTick').runOrdNetFingerprintTick;
const dir = mkdtempSync(path.join(tmpdir(), 'ordnet-tick-'));

beforeAll(async () => {
  vi.stubEnv('OMB_DB_PATH', path.join(dir, 'test.db'));
  dbModule = await import('../src/lib/db');
  tick = (await import('../src/lib/ordNetFingerprintTick')).runOrdNetFingerprintTick;
  dbModule.getDb();
});
afterAll(() => {
  dbModule.getDb().close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  const db = dbModule.getDb();
  db.exec(`DELETE FROM notify_deliveries; DELETE FROM notify_pending; DELETE FROM subscriptions;
    DELETE FROM events;
    UPDATE inscriptions SET transfer_count=0,sale_count=0,total_volume_sats=0,highest_sale_sats=0;
    UPDATE poll_state SET last_cursor='0',last_status=NULL WHERE stream IN ('ord_net_fp','notify')`);
  rpc.get.mockReset().mockImplementation(async (txid: string) => txs[txid]);
});

function seed(event: {
  inscription_id: string;
  inscription_number: number;
  txid: string;
  new_satpoint: string;
  old_owner: string;
  new_owner: string;
  block_timestamp?: number;
}) {
  const db = dbModule.getDb();
  const inserted = db
    .prepare(
      `INSERT INTO events
    (inscription_id,inscription_number,txid,new_satpoint,old_owner,new_owner,event_type,block_timestamp,raw_json)
    VALUES (@inscription_id,@inscription_number,@txid,@new_satpoint,@old_owner,@new_owner,'transferred',@block_timestamp,'{"source":"ord"}')`
    )
    .run({ block_timestamp: 1789288785, ...event });
  db.prepare(
    'UPDATE inscriptions SET transfer_count=transfer_count+1 WHERE inscription_number=?'
  ).run(event.inscription_number);
  return Number(inserted.lastInsertRowid);
}
function eventRow(id: number) {
  return dbModule.getDb().prepare('SELECT * FROM events WHERE id=?').get(id) as {
    event_type: string;
    sale_price_sats: number | null;
    raw_json: string;
  };
}
function pending() {
  return dbModule.getDb().prepare('SELECT event_id FROM notify_pending').all();
}

function cursor() {
  const saved = dbModule
    .getDb()
    .prepare("SELECT last_cursor FROM poll_state WHERE stream='ord_net_fp'")
    .pluck()
    .get() as string;
  const repair = JSON.parse(saved.slice(saved.indexOf(':') + 1)) as {
    version: number;
    after: number;
    through: number;
  };
  expect(repair.version).toBe(2);
  return {
    live: Number.parseInt(saved, 10),
    repair: repair.after < repair.through ? { after: repair.after, through: repair.through } : null,
  };
}

describe('ord.net live upgrades', () => {
  it.each([false, true])('records the auction once with historical=%s', async historical => {
    const db = dbModule.getDb();
    const id = seed(auction.event);
    if (historical) {
      db.prepare("UPDATE poll_state SET last_cursor=? WHERE stream='ord_net_fp'").run(`${id}:null`);
      dbModule.getStmts().enqueueNotify.run(id);
    }

    expect(await tick({ live: true })).toMatchObject({
      upgraded: historical ? 0 : 1,
      repaired: historical ? 1 : 0,
    });
    expect(eventRow(id)).toMatchObject({
      event_type: 'sold',
      sale_price_sats: auction.event.priceSats,
      marketplace: 'ord-net',
    });
    expect(JSON.parse(eventRow(id).raw_json).ord_net_fp).toMatchObject({
      shape: 'auction',
      detector_version: 4,
    });
    expect(pending()).toEqual(historical ? [] : [{ event_id: id }]);
    expect(cursor()).toEqual({ live: id, repair: null });
    expect(await tick({ live: true })).toMatchObject({
      upgraded: 0,
      repaired: 0,
      repair_scanned: 0,
    });
  });

  it('upgrades both reported offers once, preserves ord evidence, and enqueues sales', async () => {
    const ids = fixtures.offers.slice(0, 2).map(seed);
    expect(await tick({ live: true })).toMatchObject({ upgraded: 2, rpc_failures: 0 });
    expect(ids.map(id => eventRow(id).sale_price_sats)).toEqual([1_810_000, 1_805_000]);
    expect(JSON.parse(eventRow(ids[0]).raw_json)).toMatchObject({
      source: 'ord',
      ord_net_fp: { detector_version: 2, shape: 'offer-v2' },
    });
    expect(pending()).toHaveLength(2);
    expect(await tick({ live: true })).toMatchObject({ upgraded: 0 });
    expect(
      dbModule
        .getDb()
        .prepare(
          `SELECT transfer_count,sale_count,total_volume_sats
      FROM inscriptions WHERE inscription_number=60570592`
        )
        .get()
    ).toEqual({
      transfer_count: 0,
      sale_count: 1,
      total_volume_sats: 1_810_000,
    });
  });

  it('historical upgrades never enqueue notifications', async () => {
    seed(fixtures.offers[0]);
    expect(await tick({ live: false })).toMatchObject({ upgraded: 1 });
    expect(pending()).toHaveLength(0);
  });

  it('recognizes bulk members arriving on different ticks without duplicating basket volume', async () => {
    const first = seed(fixtures.bulk[0]);
    expect(await tick({ live: true })).toMatchObject({ upgraded: 1 });
    const second = seed(fixtures.bulk[1]);
    expect(await tick({ live: true })).toMatchObject({ upgraded: 1 });
    for (const id of [first, second])
      expect(eventRow(id)).toMatchObject({ event_type: 'sold', sale_price_sats: null });
    expect(pending()).toHaveLength(2);
    expect(
      dbModule.getDb().prepare(`SELECT SUM(total_volume_sats) AS volume FROM inscriptions`).get()
    ).toEqual({ volume: 0 });
  });

  it('holds the cursor on an RPC failure and retries without double-counting later successes', async () => {
    const first = seed(fixtures.offers[0]);
    const second = seed(fixtures.offers[1]);
    rpc.get.mockRejectedValueOnce(new Error('temporary RPC failure'));
    expect(await tick({ live: true })).toMatchObject({
      upgraded: 1,
      rpc_failures: 1,
      cursor_advanced: false,
    });
    expect(eventRow(first).event_type).toBe('transferred');
    expect(eventRow(second).event_type).toBe('sold');
    expect(await tick({ live: true })).toMatchObject({ upgraded: 1, rpc_failures: 0 });
    expect(pending()).toHaveLength(2);
  });

  it('does not revisit already-sold or loan-classified events', async () => {
    const sold = seed(fixtures.offers[0]);
    const loan = seed(fixtures.offers[1]);
    dbModule
      .getDb()
      .prepare(
        "UPDATE events SET event_type='sold',marketplace='satflow',sale_price_sats=123456 WHERE id=?"
      )
      .run(sold);
    dbModule.getDb().prepare("UPDATE events SET event_type='loan-originated' WHERE id=?").run(loan);
    expect(await tick({ live: true })).toMatchObject({ upgraded: 0 });
    expect(eventRow(sold).sale_price_sats).toBe(123456);
    expect(eventRow(loan).event_type).toBe('loan-originated');
    expect(rpc.get).not.toHaveBeenCalled();
  });

  it('repairs missed sales behind the cursor while sending only the fresh sale to Discord', async () => {
    const db = dbModule.getDb();
    const historical = singleListings.sales.slice(0, 4).map(seed);
    const lastHistorical = historical.at(-1)!;
    db.prepare("UPDATE poll_state SET last_cursor=? WHERE stream='ord_net_fp'").run(
      String(lastHistorical)
    );
    // Simulate an old transfer still pending after delivery to one target.
    dbModule.getStmts().enqueueNotify.run(historical[0]);
    db.prepare(
      "INSERT INTO notify_deliveries(event_id,channel,channel_target_hash) VALUES (?,'discord','old')"
    ).run(historical[0]);
    const fresh = seed(singleListings.sales[4]);
    const store = await import('../src/lib/subscriptionStore');
    const webhook = `https://discord.com/api/webhooks/123456789012345678/${'a'.repeat(40)}`;
    expect(
      store.createActive({
        channel: 'discord',
        channelTarget: webhook,
        kind: 'collection',
        targetKey: 'omb',
        eventMask: store.MASK_SOLD,
        creatorIp: '127.0.0.1',
      }).ok
    ).toBe(true);
    dbModule.getStmts().enqueueNotify.run(fresh);
    db.prepare(
      "INSERT INTO notify_deliveries(event_id,channel,channel_target_hash) VALUES (?,'discord',?)"
    ).run(fresh, createHash('sha256').update('discord\0').update(webhook).digest('hex'));
    const posts: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: URL, init: RequestInit) => {
        posts.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 204 });
      })
    );
    try {
      expect(await tick({ live: true })).toMatchObject({ upgraded: 1, repaired: 4 });
      expect(cursor()).toEqual({ live: fresh, repair: null });
      expect([...historical, fresh].map(id => eventRow(id).sale_price_sats)).toEqual(
        singleListings.sales.map(event => event.priceSats)
      );
      expect(JSON.parse(eventRow(historical[0]).raw_json)).toMatchObject({
        source: 'ord',
        ord_net_fp: { detector_version: 3, shape: 'single-listing-omb-fees' },
      });
      expect(pending()).toEqual([{ event_id: fresh }]);
      expect(db.prepare('SELECT * FROM notify_deliveries').all()).toEqual([]);
      expect(
        db
          .prepare(
            `SELECT sale_count,total_volume_sats,highest_sale_sats
        FROM inscriptions WHERE inscription_number = 83296810`
          )
          .get()
      ).toEqual({
        sale_count: 2,
        total_volume_sats: 4_039_000,
        highest_sale_sats: 2_099_000,
      });

      const { runNotifyFanout } = await import('../src/lib/notify');
      expect(await runNotifyFanout()).toMatchObject({ delivered: 1, failed: 0 });
      expect(posts).toEqual([
        expect.objectContaining({
          embeds: [
            expect.objectContaining({ title: 'OMB #60566775 sold for 0.0269 BTC on ORD.NET' }),
          ],
        }),
      ]);
      expect(await tick({ live: true })).toMatchObject({
        upgraded: 0,
        repaired: 0,
        repair_scanned: 0,
      });
      expect(pending()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('retries historical RPC errors without holding back the live cursor', async () => {
    const historical = seed(singleListings.sales[0]);
    const legacy = seed({ ...singleListings.legacy, block_timestamp: 1789288785 });
    const db = dbModule.getDb();
    db.prepare("UPDATE poll_state SET last_cursor=? WHERE stream='ord_net_fp'").run(String(legacy));
    const fresh = seed(singleListings.sales[1]);
    rpc.get.mockImplementationOnce(async (txid: string) => txs[txid]);
    rpc.get.mockRejectedValueOnce(new Error('temporarily unavailable'));
    expect(await tick({ live: true })).toMatchObject({ upgraded: 1, repaired: 0, rpc_failures: 1 });
    expect(cursor()).toEqual({ live: fresh, repair: { after: 0, through: legacy } });
    expect(eventRow(historical).event_type).toBe('transferred');
    expect(eventRow(legacy).event_type).toBe('transferred');
    expect(await tick({ live: true })).toMatchObject({ upgraded: 0, repaired: 1, rpc_failures: 0 });
    expect(cursor()).toEqual({ live: fresh, repair: null });
    expect(pending()).toEqual([{ event_id: fresh }]);
  });

  it('bounds the repair batch and resumes behind the same live watermark', async () => {
    const sale = singleListings.sales[0];
    const noSale =
      singleListings.txs[singleListings.listing.txid as keyof typeof singleListings.txs];
    rpc.get.mockImplementation(async (txid: string) => txs[txid] ?? noSale);
    for (let i = 1; i <= 50; i++) {
      const txid = i.toString(16).padStart(64, '0');
      seed({ ...sale, txid, new_satpoint: `${txid}:1` });
    }
    const repaired = seed(sale);
    dbModule
      .getDb()
      .prepare("UPDATE poll_state SET last_cursor=? WHERE stream='ord_net_fp'")
      .run(String(repaired));
    expect(await tick({ live: true })).toMatchObject({ repair_scanned: 50, repaired: 0 });
    expect(cursor()).toEqual({
      live: repaired,
      repair: { after: repaired - 1, through: repaired },
    });
    expect(await tick({ live: true })).toMatchObject({ repair_scanned: 1, repaired: 1 });
    expect(cursor()).toEqual({ live: repaired, repair: null });
    expect(pending()).toEqual([]);
  });
});
