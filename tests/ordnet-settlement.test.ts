import { describe, expect, it } from 'vitest';
import { detectOrdNetSettlement } from '../scripts/lib/ord-net-settlement';
import {
  detectMarketplace,
  extractSalePriceSats,
  type FingerprintTx,
} from '../src/lib/marketplaceFingerprint';
import fixtures from './chain-fixtures/ordnet-settlements.json';
import singleListings from './chain-fixtures/ordnet-single-listings.json';
import auction from './chain-fixtures/ordnet-auction.json';

const txs: Record<string, FingerprintTx> = fixtures.txs;
const singleTxs: Record<string, FingerprintTx> = singleListings.txs;
const offer = fixtures.offers[0];
const bulk = fixtures.bulk[0];

describe('ord.net auction settlements', () => {
  it('extracts the published auction price from the confirmed seller payout', () => {
    expect(detectOrdNetSettlement(auction.tx, auction.event)).toEqual({
      shape: 'auction',
      priceSats: auction.event.priceSats,
      inputIndex: 2,
      outputIndex: 1,
    });
  });

  it.each([
    'unrelated escrow leaf',
    'unrelated bid leaf',
    'wrong seller commitment',
    'bid without a full output commitment',
    'wrong buyer script',
    'wrong buyer change script',
    'wrong anchor value',
    'wrong postage',
    'missing payout',
  ])('rejects a lookalike with %s', change => {
    const tx: FingerprintTx = structuredClone(auction.tx);
    if (change === 'unrelated escrow leaf') tx.vin[2].txinwitness![2] += '51';
    if (change === 'unrelated bid leaf') tx.vin[3].txinwitness![2] += '51';
    if (change === 'wrong seller commitment') {
      tx.vin[2].txinwitness![1] = tx.vin[2].txinwitness![1].replace(/83$/, '82');
    }
    if (change === 'bid without a full output commitment') {
      tx.vin[3].txinwitness![0] = tx.vin[3].txinwitness![0].replace(/01$/, '83');
    }
    if (change === 'wrong buyer script') tx.vout[1].scriptPubKey!.hex = '5120' + '00'.repeat(32);
    if (change === 'wrong buyer change script')
      tx.vout[3].scriptPubKey!.hex = '5120' + '00'.repeat(32);
    if (change === 'wrong anchor value') tx.vin[0].prevout!.value = 0.00000331;
    if (change === 'wrong postage') tx.vin[2].prevout!.value = 0.00000331;
    if (change === 'missing payout') tx.vout[2].value = 0.0000033;
    expect(detectOrdNetSettlement(tx, auction.event)).toBeNull();
  });
});

describe('ord.net executed settlement fingerprints', () => {
  it.each(fixtures.offers)('extracts gross offer price for #$inscription_number', event => {
    expect(detectOrdNetSettlement(txs[event.txid], event)).toMatchObject({
      shape: 'offer-v2',
      priceSats: event.priceSats,
      outputIndex: 0,
    });
  });

  it.each(fixtures.bulk)(
    'recognizes bulk item #$inscription_number without inventing a price',
    event => {
      expect(detectOrdNetSettlement(txs[event.txid], event)).toMatchObject({
        shape: 'bulk-listing-acp',
        priceSats: null,
        outputIndex: Number(event.new_satpoint.split(':')[1]),
      });
    }
  );

  it('proves why the old marker-only detector missed the reported offers', () => {
    expect(detectMarketplace(txs[fixtures.offers[0].txid])).toBeNull();
    expect(detectMarketplace(txs[fixtures.offers[1].txid])).toBeNull();
  });

  it.each(fixtures.negatives)('rejects real transfer/loan/delivery counterexample %s', txid => {
    const tx = txs[txid];
    for (let i = 0; i < tx.vout.length; i++) {
      expect(
        detectOrdNetSettlement(tx, {
          txid,
          new_satpoint: `${txid}:${i}`,
          old_owner: tx.vin[0].prevout?.scriptPubKey?.address ?? null,
          new_owner: tx.vout[i].scriptPubKey?.address ?? null,
        })
      ).toBeNull();
    }
  });

  it.each([
    'missing-service-signature',
    'foreign-service-key',
    'changed-metadata',
    'wrong-preimage',
    'wrong-buyer',
    'wrong-funding',
    'no-payout',
    'different-owner',
    'wrong-control-block',
    'overflow-price',
    'trailing-script',
  ])('rejects an offer with %s', change => {
    const tx = structuredClone(txs[offer.txid]);
    const event = { ...offer };
    const witness = tx.vin[1].txinwitness!;
    if (change === 'missing-service-signature') witness[0] = '';
    if (change === 'foreign-service-key')
      witness[5] = witness[5].replace(
        '8efe604eb9dfa01d33404656dafa2aefea83660f01fa04ae0686a6110957b86f',
        '11'.repeat(32)
      );
    if (change === 'changed-metadata') witness[5] = witness[5].replace('6f66666572', '6f66666573');
    if (change === 'wrong-preimage') witness[4] = '00'.repeat(32);
    if (change === 'wrong-buyer') tx.vout[0].scriptPubKey!.hex = '5120' + '00'.repeat(32);
    if (change === 'wrong-funding') tx.vin[1].prevout!.value! += 0.001;
    if (change === 'no-payout') tx.vout[1].value = 0.00000333;
    if (change === 'different-owner') event.old_owner = 'different-seller';
    if (change === 'wrong-control-block') witness[6] = 'c0' + '00'.repeat(32);
    if (change === 'overflow-price')
      witness[5] = witness[5].replace('509e1b0000000000', 'ffffffffffffffff');
    if (change === 'trailing-script') witness[5] += '51';
    expect(detectOrdNetSettlement(tx, event)).toBeNull();
  });

  it.each([
    null,
    'not-an-outpoint',
    `${'0'.repeat(64)}:0`,
    `${offer.txid}:99`,
    `${offer.txid}:0:999`,
  ])('rejects missing or unrelated inscription destination %s', new_satpoint => {
    expect(detectOrdNetSettlement(txs[offer.txid], { ...offer, new_satpoint })).toBeNull();
  });

  it('accepts a sat offset inside the verified inscription output', () => {
    expect(
      detectOrdNetSettlement(txs[offer.txid], {
        ...offer,
        new_satpoint: `${offer.txid}:0:1`,
      })?.priceSats
    ).toBe(1_810_000);
  });

  it.each([
    'wrong-sighash',
    'no-service',
    'ambiguous-input',
    'missing-prevout',
    'no-payment',
    'no-marker',
  ])('rejects a bulk buy with %s', change => {
    const tx = structuredClone(txs[bulk.txid]);
    if (change === 'wrong-sighash') tx.vin[3].txinwitness![1] = '00'.repeat(64) + '01';
    if (change === 'no-service') tx.vin[3].txinwitness![0] = '';
    if (change === 'ambiguous-input') tx.vin[0].prevout!.value! += 0.00000001;
    if (change === 'missing-prevout') delete tx.vin[0].prevout;
    if (change === 'no-payment') tx.vout[3].value = 0.000009;
    if (change === 'no-marker') {
      for (const out of tx.vout)
        if (out.scriptPubKey?.address?.endsWith('rdnet')) out.scriptPubKey.address = 'other';
    }
    expect(detectOrdNetSettlement(tx, bulk)).toBeNull();
  });

  it('does not classify a buyer change or marker output as an inscription sale', () => {
    const tx = txs[bulk.txid];
    for (const i of [0, 7, 10]) {
      expect(
        detectOrdNetSettlement(tx, {
          ...bulk,
          new_satpoint: `${bulk.txid}:${i}`,
          new_owner: tx.vout[i].scriptPubKey!.address!,
        })
      ).toBeNull();
    }
  });
});

describe('ord.net single-listing OMB fee redirection', () => {
  it.each(singleListings.sales)('recovers the exact gross price of event $id', event => {
    const tx = singleTxs[event.txid];
    const oldMatch = detectMarketplace(tx);
    expect(oldMatch).toMatchObject({ marketplace: 'ord-net', feeVoutIdx: 0 });
    expect(extractSalePriceSats(tx, oldMatch!, event.old_owner)).toBeNull();
    expect(detectOrdNetSettlement(tx, event)).toEqual({
      shape: 'single-listing-omb-fees',
      priceSats: event.priceSats,
      inputIndex: 2,
      outputIndex: 1,
    });
  });

  it('retains the legacy payout extraction when ORD.NET received the taker fee', () => {
    const event = singleListings.legacy;
    const tx = singleTxs[event.txid];
    expect(detectOrdNetSettlement(tx, event)).toBeNull();
    const oldMatch = detectMarketplace(tx);
    expect(oldMatch).toMatchObject({ marketplace: 'ord-net', feeVoutIdx: 3 });
    expect(extractSalePriceSats(tx, oldMatch!, event.old_owner)).toBe(event.payoutSats);
  });

  it('leaves the confirmed listing escrow creation as a movement', () => {
    const event = singleListings.listing;
    expect(detectOrdNetSettlement(singleTxs[event.txid], event)).toBeNull();
  });

  it.each([
    'no service signature',
    'unrelated script',
    'seller recovery',
    'wrong payout commitment',
    'missing prevouts',
    'misaligned sats',
    'wrong destination',
    'marker as destination',
    'anchor as destination',
    'redirected fee mismatch',
    'missing anchor',
    'nonfinite payment',
  ])('rejects a lookalike with %s', change => {
    const event = { ...singleListings.sales[0] };
    const tx = structuredClone(singleTxs[event.txid]);
    const w = tx.vin[2].txinwitness!;
    if (change === 'no service signature') w[0] = '';
    if (change === 'unrelated script') w[2] = w[2].replace(/ba529c$/, 'ba519c');
    if (change === 'seller recovery') tx.vin[2].txinwitness = [w[0]];
    if (change === 'wrong payout commitment') w[1] = w[1].replace(/83$/, '01');
    if (change === 'missing prevouts') delete tx.vin[0].prevout;
    if (change === 'misaligned sats') tx.vin[0].prevout!.value! += 0.00000001;
    if (change === 'wrong destination') event.new_owner = 'different-address';
    if (change === 'marker as destination') {
      event.new_satpoint = `${event.txid}:0`;
      event.new_owner = tx.vout[0].scriptPubKey!.address!;
    }
    if (change === 'anchor as destination') {
      event.new_satpoint = `${event.txid}:5`;
      event.new_owner = tx.vout[5].scriptPubKey!.address!;
    }
    if (change === 'redirected fee mismatch')
      tx.vout[3].scriptPubKey!.address = 'different-address';
    if (change === 'missing anchor') tx.vout[6].scriptPubKey!.address = 'different-address';
    if (change === 'nonfinite payment') tx.vout[2].value = NaN;
    expect(detectOrdNetSettlement(tx, event)).toBeNull();
  });

  it.each([3, 4])(
    'keeps the signed sale with unknown gross price when fee output %i changes',
    i => {
      const event = singleListings.sales[0];
      const tx = structuredClone(singleTxs[event.txid]);
      tx.vout[i].value! += 0.0001;
      expect(detectOrdNetSettlement(tx, event)).toMatchObject({
        shape: 'single-listing-omb-fees',
        priceSats: null,
      });
    }
  );

  it('allows no change and one-sat fee rounding for the same signed layout', () => {
    const event = singleListings.sales[0];
    const tx = structuredClone(singleTxs[event.txid]);
    tx.vout.pop();
    tx.vout[2].value! += 0.00000001;
    expect(detectOrdNetSettlement(tx, event)?.priceSats).toBe(event.priceSats + 1);
  });
});
