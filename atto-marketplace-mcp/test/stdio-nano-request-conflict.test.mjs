// From the repository root after npm run build:
// node --test atto-marketplace-mcp/test/stdio-nano-request-conflict.test.mjs
// Disposable nano:dev only. The HTTP fixture supports reads, never work or publication.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { addressFromPublicKey, derivePrivateKey, NanoStateBlock, provisionNanoWallet, publicKey, ZERO_HASH } from '@attocash/atto-marketplace-nano-adapter';
import { DEV_GENESIS_HASH } from '../../atto-marketplace-nano-adapter/dist/rpc.js';
import { accountId, paymentId, terms } from '../../test/support/relay.mjs';
import { tmpdir } from '../../test/support/temporary-directory.mjs';
import { MarketplaceProfileStore } from '../dist/profile-store.js';
import { callWallet } from '../dist/wallet-process.js';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'nano-route-'));
  const dataDir = join(home, 'wallets', 'nano'), seedFile = join(home, 'dev.hex');
  const seed = randomBytes(32), key = derivePrivateKey(seed, 1);
  const source = addressFromPublicKey(publicKey(key));
  const destination = addressFromPublicKey(publicKey(derivePrivateKey(seed, 2)));
  // Historical change block, not a SEND. Stay one block behind the frozen baseline.
  const block = NanoStateBlock.signed(key, 'A'.repeat(64), source, 1000n, ZERO_HASH, '0'.repeat(16));
  const original = {...terms('XNO', source, destination, '40'), baselineHeight:'4'};
  const requirement = {...original, id:paymentId, baselineHeight:4, nativeRelaySupported:true,
    status:'AWAITING_PAYMENT', verifiedPayment:null, submissions:[], relay:null};
  const trace = [];
  const server = createServer(async (req, res) => {
    const reply = (status, data) => {
      res.writeHead(status, {'Content-Type':'application/json'});
      res.end(JSON.stringify(data));
    };
    if (req.method === 'GET' && req.url === `/v1/agent/payments/${paymentId}` && req.headers.authorization === 'Bearer fixture') {
      trace.push('GET requirement');
      return reply(200, requirement);
    }
    if (req.method === 'POST' && req.url === '/nano' && !req.headers.authorization) {
      let body = '';
      for await (const chunk of req) body += chunk;
      const input = JSON.parse(body);
      trace.push(input.action);
      if (input.action === 'version') return reply(200, {network:'dev', network_identifier:DEV_GENESIS_HASH});
      if (input.action === 'account_info' && input.account === source) return reply(200, {
        frontier:block.hash, confirmed_frontier:block.hash, balance:'1000', confirmed_balance:'1000',
        representative:source, confirmed_representative:source, account_version:'2',
      });
      if (input.action === 'block_info' && input.hash === block.hash) return reply(200, {
        contents:block.toWire(), block_account:source, confirmed:'true', subtype:'change', height:'3',
      });
    }
    trace.push('unexpected request');
    return reply(405, {});
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(home, {recursive:true, force:true});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`, audience = 'marketplace';
  const env = {PATH:process.env.PATH, HOME:home, MARKETPLACE_MCP_NANO_WALLET_DATA_DIR:dataDir};
  await writeFile(seedFile, seed.toString('hex'), {mode:0o600});
  await provisionNanoWallet({dataDir, seedFile, derivationIndex:1, network:'nano:dev', rpcUrl:origin+'/nano', origin, audience,
    grants:{externalTransfers:true}, limits:{maxPaymentAtomic:'100', rolling24hAtomic:'100'}, terminalConfirmed:true});
  const store = await MarketplaceProfileStore.open(home);
  try {
    store.createProfile({id:'replay', origin, audience, authMode:'scoped-api-key', apiKey:'fixture',
      apiScopes:['payments:read','payments:write'], accountId, agentId:accountId, identityId:accountId,
      controllerNetwork:'NANO', controllerAddress:source});
  } finally { store.close(); }
  // Each call launches a fresh public MCP server over the same on-disk fixture.
  async function invoke(name, args) {
    const client = new Client({name:'route-replay', version:'1'});
    try {
      await client.connect(new StdioClientTransport({command:process.execPath, env, args:[
        join(import.meta.dirname, '../dist/main.js'), '--home', home, '--profile', 'replay',
      ]}));
      const result = await client.callTool({name, arguments:args});
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
      assert.equal(Boolean(result.isError), name !== 'marketplace_payment_get');
      return result.structuredContent;
    } finally { await client.close(); }
  }
  return {invoke, requirement, original, trace, status:() => callWallet(env, {
    asset:'XNO', operation:'payment.status', input:{requestId:paymentId},
  })};
}

test('a retained Nano payment ID is not a direct transfer ID, even after restart', async t => {
  const {invoke, requirement, original, trace, status} = await fixture(t);
  const pay = () => invoke('marketplace_payment_pay', {paymentId});
  const stale = ['GET requirement', 'version', 'account_info', 'block_info'];
  assert.equal((await status()).state, 'NOT_FOUND');
  assert.equal((await pay()).error.code, 'NATIVE_BASELINE_UNAVAILABLE');
  const saved = await status();
  assert.deepEqual(saved.terms, original);
  assert.deepEqual([saved.requestId, saved.state, saved.mode, saved.hash, saved.payload],
    [paymentId, 'PREPARING', 'DURABLE_NATIVE', null, null]);
  assert.deepEqual(trace.splice(0), stale);

  // A direct-transfer status miss doesn't make the ID available on another route.
  const ref = {asset:'XNO', requestId:paymentId};
  assert.equal((await invoke('wallet_transfer_status', ref)).error.code, 'NOT_FOUND');
  assert.deepEqual(trace, []);
  const {error} = await invoke('wallet_transfer', {...ref, network:original.network,
    destination:original.recipientAddress, amountAtomic:original.amountAtomic});
  assert.deepEqual(await status(), saved);
  assert.deepEqual(trace.splice(0), ['version']);

  // A changed Marketplace response is a different failure, before payment.prepare.
  requirement.amountAtomic = '41';
  assert.equal((await pay()).error.code, 'PAYMENT_PROTOCOL');
  assert.deepEqual(await status(), saved);
  assert.deepEqual(trace.splice(0), ['GET requirement']);
  requirement.amountAtomic = original.amountAtomic;
  assert.equal((await invoke('marketplace_payment_get', {paymentId})).result.status, 'AWAITING_PAYMENT');
  assert.deepEqual(trace.splice(0), ['GET requirement']);
  assert.equal((await pay()).error.code, 'NATIVE_BASELINE_UNAVAILABLE');
  assert.deepEqual(await status(), saved);
  assert.deepEqual(trace, stale);
  t.diagnostic(`Same ID, destination and amount; changed route: ${error.code}: ${error.message}`);
  assert.equal(error.code, 'REQUEST_CONFLICT');
  assert.match(error.message, /unchanged account, route and payment terms/);
});
