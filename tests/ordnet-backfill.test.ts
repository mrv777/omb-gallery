import { afterAll, beforeAll, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import fixtures from './chain-fixtures/ordnet-settlements.json';
import singleListings from './chain-fixtures/ordnet-single-listings.json';
import auction from './chain-fixtures/ordnet-auction.json';

const dir = mkdtempSync(path.join(tmpdir(), 'ordnet-repair-'));
const dbPath = path.join(dir, 'test.db');
const rpcMockPath = path.join(dir, 'rpc-mock.mjs');
let failRpc = false;
const txs: Record<string, unknown> = {
  ...fixtures.txs,
  ...singleListings.txs,
  [auction.event.txid]: auction.tx,
};

beforeAll(() => {
  // Exercise the actual CLI in a child process without opening a listening port.
  writeFileSync(
    rpcMockPath,
    `
    const txs = ${JSON.stringify(txs)};
    globalThis.fetch = async (url, init) => {
      if (url !== 'http://bitcoind.invalid/' || init.method !== 'POST')
        throw new Error('unexpected network request');
      const call = JSON.parse(init.body);
      if (call.method === 'getblockchaininfo')
        return Response.json({ result: { blocks: 979322, chain: 'main' } });
      if (call.method !== 'getrawtransaction' || call.params[1] !== 2)
        throw new Error('unexpected RPC method');
      if (process.env.ORDNET_TEST_FAIL_RPC === '1')
        return Response.json({ error: { message: 'unavailable' } });
      return Response.json({ result: txs[call.params[0]] });
    };`
  );
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function run(...args: string[]) {
  return new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        rpcMockPath,
        'scripts/backfill-ord-net-fingerprint.js',
        '--settlements-only',
        ...args,
      ],
      {
        env: {
          ...process.env,
          OMB_DB_PATH: dbPath,
          BITCOIN_RPC_URL: 'http://bitcoind.invalid',
          ORDNET_TEST_FAIL_RPC: failRpc ? '1' : '0',
        },
      }
    );
    let output = '';
    child.stdout.on('data', data => {
      output += data;
    });
    child.stderr.on('data', data => {
      output += data;
    });
    child.on('error', reject);
    child.on('close', code => resolve({ code, output }));
  });
}

it('dry-runs, repairs, and reruns idempotently without changing the notification queue', async () => {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE inscriptions (inscription_number INTEGER PRIMARY KEY,
    transfer_count INTEGER DEFAULT 1,sale_count INTEGER DEFAULT 0,
    total_volume_sats INTEGER DEFAULT 0,highest_sale_sats INTEGER DEFAULT 0);
    CREATE TABLE events (id INTEGER PRIMARY KEY,inscription_id TEXT,inscription_number INTEGER,
    event_type TEXT,marketplace TEXT,sale_price_sats INTEGER,old_owner TEXT,new_owner TEXT,
    new_satpoint TEXT,txid TEXT,block_timestamp INTEGER,raw_json TEXT);
    CREATE TABLE notify_pending(event_id INTEGER PRIMARY KEY); INSERT INTO notify_pending VALUES (12345);`);
  const events = [
    fixtures.offers[0],
    fixtures.offers[1],
    ...fixtures.bulk.slice(0, 2),
    auction.event,
  ];
  events.forEach((event, i) => {
    db.prepare('INSERT INTO inscriptions(inscription_number) VALUES (?)').run(
      event.inscription_number
    );
    db.prepare(
      `INSERT INTO events VALUES (@id,@inscription_id,@inscription_number,
      'transferred',NULL,NULL,@old_owner,@new_owner,@new_satpoint,@txid,1789288785,'{"source":"ord"}')`
    ).run({ ...event, id: i + 1 });
  });
  const before = db.prepare('SELECT * FROM events').all();
  const dry = await run('--dry-run');
  expect(dry.code, dry.output).toBe(0);
  expect(dry.output).toContain('upgraded=5');
  expect(db.prepare('SELECT * FROM events').all()).toEqual(before);

  failRpc = true;
  const failure = await run('--dry-run');
  expect(failure.code).toBe(1);
  expect(failure.output).toContain('rpcFails=5');
  failRpc = false;

  const applied = await run();
  expect(applied.code, applied.output).toBe(0);
  expect(applied.output).toContain('upgraded=5');
  expect(db.prepare('SELECT event_type,sale_price_sats FROM events ORDER BY id').all()).toEqual([
    { event_type: 'sold', sale_price_sats: 1_810_000 },
    { event_type: 'sold', sale_price_sats: 1_805_000 },
    { event_type: 'sold', sale_price_sats: null },
    { event_type: 'sold', sale_price_sats: null },
    { event_type: 'sold', sale_price_sats: 969_000 },
  ]);
  expect(
    db
      .prepare(
        'SELECT SUM(transfer_count) AS transfers,SUM(sale_count) AS sales,SUM(total_volume_sats) AS volume FROM inscriptions'
      )
      .get()
  ).toEqual({ transfers: 0, sales: 5, volume: 4_584_000 });
  expect(db.prepare('SELECT * FROM notify_pending').all()).toEqual([{ event_id: 12345 }]);
  const after = db.prepare('SELECT * FROM events').all();
  const repeated = await run();
  expect(repeated.code, repeated.output).toBe(0);
  expect(repeated.output).toContain('upgraded=0');
  expect(db.prepare('SELECT * FROM events').all()).toEqual(after);

  const newEvents = [...singleListings.sales, singleListings.legacy];
  const insert = db.prepare(`INSERT INTO events VALUES (@id,@inscription_id,@inscription_number,
    'transferred',NULL,NULL,@old_owner,@new_owner,@new_satpoint,@txid,@block_timestamp,'{"source":"ord"}')`);
  for (const event of newEvents) {
    insert.run(event);
    db.prepare(
      `INSERT INTO inscriptions(inscription_number) VALUES (?)
      ON CONFLICT(inscription_number) DO UPDATE SET transfer_count = transfer_count + 1`
    ).run(event.inscription_number);
  }
  const args = ['--single-listings-only', '--since=1796623200'];
  const preview = await run(...args, '--dry-run');
  expect(preview.code, preview.output).toBe(0);
  expect(preview.output).toContain('upgraded=5');
  expect(db.prepare('SELECT COUNT(*) FROM events WHERE marketplace IS NULL').pluck().get()).toBe(6);

  const repaired = await run(...args);
  expect(repaired.code, repaired.output).toBe(0);
  expect(repaired.output).toContain('upgraded=5');
  expect(
    db.prepare('SELECT sale_price_sats FROM events WHERE id >= 83597 ORDER BY id').pluck().all()
  ).toEqual(singleListings.sales.map(event => event.priceSats));
  expect(db.prepare('SELECT event_type FROM events WHERE id = 83520').pluck().get()).toBe(
    'transferred'
  );
  expect(db.prepare('SELECT * FROM notify_pending').all()).toEqual([{ event_id: 12345 }]);
  expect((await run(...args, '--dry-run')).output).toContain('upgraded=0');
  expect((await run('--single-listings-only', '--since=typo')).code).toBe(1);
  db.close();
});
