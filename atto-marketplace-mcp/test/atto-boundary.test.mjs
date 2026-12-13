// Pactrover | Independent check for attocash/integrations#84.
// Save in atto-marketplace-mcp/test/ on a built checkout; run with node --test.
// Uses the repository's disposable LOCAL wallet, never a personal profile.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {AttoAmount} from '@attocash/commons-core';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {fixture} from '../../atto-cli/test/support/payments.mjs';
import {MarketplaceProfileStore} from '../dist/profile-store.js';
import {saveWalletSelection} from '../dist/wallet-preferences.js';

const MAX = BigInt(AttoAmount.MAX.toString());

test('ATTO: wallet_transfer distinguishes the native maximum from one RAW over it', {timeout: 30000}, async t => {
  assert.equal(MAX, 18_000_000_000_000_000_000n);
  assert.equal(Number(MAX), Number(MAX + 1n)); // Do not convert amountAtomic through Number.
  const f = await fixture(t, ['100'], {indexes:[0], consolidate:false}, '100');
  const status = await f.app.call('wallet_status', {});
  assert.equal(status.settings.network, 'LOCAL');
  assert.match(f.url, /^http:\/\/127\.0\.0\.1:[0-9]+$/);
  const home = join(f.directory, 'marketplace');
  await mkdir(home, {mode:0o700});
  const asset = 'ATTO', network = 'atto:local', address = f.addresses[0].address;
  await saveWalletSelection(home, {attoDirectory:f.directory, attoAccess:{
    address, index:0, network, fingerprint:status.identity.fingerprint, externalTransfers:true,
  }});
  const store = await MarketplaceProfileStore.open(home);
  try {
    store.createProfile({id:'local', origin:f.url, audience:'marketplace', accountId:randomUUID(),
      agentId:randomUUID(), identityId:randomUUID(), controllerNetwork:asset, controllerAddress:address,
      authMode:'controller-session', accessToken:'fixture', accessExpiresAt:Date.now()+600000});
  } finally { store.close(); }
  const client = new Client({name:'atto-boundary', version:'1.0.0'});
  const call = (name, args) => client.callTool({name, arguments:{asset, ...args}});
  try {
    await client.connect(new StdioClientTransport({command:process.execPath, args:[
      join(import.meta.dirname, '../dist/main.js'), '--home', home, '--profile', 'local'],
      env:{HOME:f.directory, MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR:f.directory}, stderr:'pipe'}));
    const selected = (await call('wallet_status', {})).structuredContent.result;
    assert.equal(selected.network, network);
    assert.equal(selected.address, address);
    assert.equal(selected.permissions.externalTransfers, true);
    const rows = [];
    for (const raw of [101n, MAX - 1n, MAX, MAX + 1n, 2n ** 64n - 1n, 10n ** 65n - 1n]) {
      const amountAtomic = raw.toString(), requestId = randomUUID();
      const reply = await call('wallet_transfer', {network, destination:f.recipient.address, amountAtomic, requestId});
      assert.equal(reply.isError, true);
      const code = reply.structuredContent.error.code;
      assert.equal(JSON.parse(reply.content[0].text).error.code, code);
      rows.push([amountAtomic, code]);
    }
    t.diagnostic(JSON.stringify({node:process.version, rows, requests:f.state.requests.length,
      work:f.state.works.length, publishAttempts:f.state.publicationAttempts.length,
      journal:f.app.ledger.journalList().items.length, pendingRaw:f.app.ledger.usage().pendingRaw}));
    assert.equal(f.state.requests.length, 0);
    assert.equal(f.state.works.length, 0);
    assert.equal(f.state.publicationAttempts.length, 0);
    assert.equal(f.app.ledger.journalList().items.length, 0);
    assert.equal(f.app.ledger.usage().pendingRaw, '0');
    assert.deepEqual(rows.map(([, code]) => code), [
      'SPENDING_LIMIT', 'SPENDING_LIMIT', 'SPENDING_LIMIT',
      'INVALID_REQUEST', 'INVALID_REQUEST', 'INVALID_REQUEST',
    ]);
  } finally { await client.close(); }
});
