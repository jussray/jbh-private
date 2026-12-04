import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import receiver from '../payment-worker/src/jusspay-sandbox-receiver.mjs';

const enc = new TextEncoder();
const hmacSecret = 'test-receiver-hmac-secret-'.padEnd(48, 'x');
const dataApi = 'https://neon.example.test/db/rest/v1';
const payload = {
  eventId: 'evt_sandbox_receiver_test_1',
  livemode: false,
  orderId: 'jbho_11111111-1111-4111-8111-111111111111',
  paymentIntentId: 'pi_sandbox_receiver_test_1',
  state: 'awaiting_owner_dispatch',
};

async function makeKeyPair() {
  return crypto.subtle.generateKey(
    {name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256'},
    true,
    ['sign', 'verify']
  );
}

async function base64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

async function signedRequest(body = payload, secret = hmacSecret) {
  const raw = JSON.stringify(body);
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  const signature = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(raw)))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
  return new Request('https://receiver.example.test/internal/jusspay/sandbox/paid-receipt', {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-jbh-jusspay-signature': signature},
    body: raw,
  });
}

function decodeB64Url(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(Buffer.from(normalized + '='.repeat((4 - normalized.length % 4) % 4), 'base64'));
}

function env(privateKey, overrides = {}) {
  return {
    JBH_JUSSPAY_RECEIPTS_ENABLED: 'true',
    JBH_JUSSPAY_RECEIPT_SECRET: hmacSecret,
    JWT_PRIVATE_KEY_PKCS8: privateKey,
    NEON_DATA_API_URL: dataApi,
    ...overrides,
  };
}

test('grants the dedicated JWT role only to the Neon Data API authenticator', async () => {
  const migration = await readFile(new URL('../migrations/021_jusspay_sandbox_receipt_rpc.sql', import.meta.url), 'utf8');
  assert.match(migration, /GRANT jbh_sandbox_api TO authenticator;/);
  assert.match(migration, /REVOKE jbh_sandbox_api FROM authenticated;/);
  assert.doesNotMatch(migration, /GRANT jbh_sandbox_api TO authenticated;/);
});

test('sandbox migration keeps superseded hold event IDs in a durable ledger', async () => {
  const migration = await readFile(new URL('../migrations/021_jusspay_sandbox_receipt_rpc.sql', import.meta.url), 'utf8');
  assert.match(migration, /CREATE TABLE public\.jusspay_sandbox_receipt_events\s*\(\s*event_id text PRIMARY KEY/);
  assert.match(migration, /FROM public\.jusspay_sandbox_receipt_events\s+WHERE event_id = p_event_id\s+FOR UPDATE/);
  assert.match(migration, /v_event\.order_id IS DISTINCT FROM p_order_id/);
  assert.match(migration, /v_event\.payment_intent_id IS DISTINCT FROM p_payment_intent_id/);
  assert.match(migration, /v_event\.event_state IS DISTINCT FROM p_state/);
  assert.match(migration, /v_event\.receipt_sha256 IS DISTINCT FROM p_receipt_sha256/);
  assert.match(migration, /FROM public\.jusspay_sandbox_receipts;/);
  assert.match(migration, /FROM public\.jusspay_sandbox_holds;/);
  assert.doesNotMatch(migration, /DELETE FROM public\.jusspay_sandbox_receipt_events|UPDATE public\.jusspay_sandbox_receipt_events/i);
  assert.match(migration, /GRANT SELECT, INSERT ON public\.jusspay_sandbox_receipt_events TO jbh_sandbox_api;/);
  assert.match(migration, /REVOKE jbh_sandbox_api FROM authenticated;/);
});

test('serializes per-order transitions and rejects Stripe event ID reuse across ledgers', async () => {
  const migration = await readFile(new URL('../migrations/021_jusspay_sandbox_receipt_rpc.sql', import.meta.url), 'utf8');
  const orderLock = migration.match(/pg_advisory_xact_lock\(hashtextextended\('jusspay-sandbox-order:' \|\| p_order_id, 0\)\)/);
  const eventLock = migration.match(/pg_advisory_xact_lock\(hashtextextended\('jusspay-sandbox-event:' \|\| p_event_id, 0\)\)/);
  assert.ok(orderLock && eventLock && orderLock.index < eventLock.index);
  const journalLookup = migration.match(/FROM public\.jusspay_sandbox_receipt_events\s+WHERE event_id = p_event_id\s+FOR UPDATE/);
  assert.ok(journalLookup && eventLock.index < journalLookup.index);
  assert.match(migration, /EXISTS \(SELECT 1 FROM public\.jusspay_sandbox_receipts WHERE event_id = p_event_id\)/);
  assert.match(migration, /OR EXISTS \(SELECT 1 FROM public\.jusspay_sandbox_holds WHERE event_id = p_event_id\)/);
  assert.match(migration, /EXCEPTION WHEN unique_violation THEN\s+RETURN jsonb_build_object\('error', 'receipt_conflict'\)/);
});

test('publishes only the public signing key through JWKS', async () => {
  const response = await receiver.fetch(new Request('https://receiver.example.test/.well-known/jwks.json'), {});
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.keys.length, 1);
  assert.equal(body.keys[0].alg, 'RS256');
  assert.equal(body.keys[0].kid, 'jbh-sandbox-2026-01');
  assert.equal('d' in body.keys[0], false);
});

test('rejects unsigned or invalid HMAC receipts before database access', async () => {
  const oldFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error('database should not be called'); };
  try {
    const pair = await makeKeyPair();
    const privateKey = await base64(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
    const request = await signedRequest(payload, 'different-hmac-secret-'.padEnd(48, 'z'));
    const response = await receiver.fetch(request, env(privateKey));
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), {error: 'invalid_signature'});
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('accepts a signed sandbox receipt and sends a short-lived role-scoped JWT to Neon', async () => {
  const oldFetch = globalThis.fetch;
  const pair = await makeKeyPair();
  const privateKey = await base64(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = {url: String(url), init};
    const [header, claims, signature] = init.headers.authorization.slice('Bearer '.length).split('.');
    const publicKey = await crypto.subtle.importKey('jwk', await crypto.subtle.exportKey('jwk', pair.publicKey), {name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256'}, false, ['verify']);
    const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey,
      decodeB64Url(signature),
      enc.encode(header + '.' + claims));
    assert.equal(valid, true);
    const tokenClaims = JSON.parse(Buffer.from(decodeB64Url(claims)).toString('utf8'));
    assert.equal(tokenClaims.role, 'jbh_sandbox_api');
    assert.equal(tokenClaims.aud, 'jbh-sandbox-data-api');
    assert.ok(tokenClaims.exp - tokenClaims.iat <= 120);
    return Response.json({received: true, state: 'awaiting_owner_review', duplicate: false});
  };
  try {
    const response = await receiver.fetch(await signedRequest(), env(privateKey));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {received: true, state: 'awaiting_owner_review', duplicate: false});
    assert.equal(captured.url, dataApi + '/rpc/record_jusspay_sandbox_receipt');
    const rpcBody = JSON.parse(captured.init.body);
    assert.equal(rpcBody.p_order_id, payload.orderId);
    assert.equal(rpcBody.p_event_id, payload.eventId);
    assert.equal(rpcBody.p_payment_intent_id, payload.paymentIntentId);
    assert.equal(rpcBody.p_state, payload.state);
    assert.match(rpcBody.p_receipt_sha256, /^[a-f0-9]{64}$/);
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('maps database conflicts to HTTP 409 without exposing provider errors', async () => {
  const oldFetch = globalThis.fetch;
  const pair = await makeKeyPair();
  const privateKey = await base64(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  globalThis.fetch = async () => Response.json({error: 'receipt_conflict'});
  try {
    const response = await receiver.fetch(await signedRequest(), env(privateKey));
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), {error: 'receipt_conflict'});
  } finally {
    globalThis.fetch = oldFetch;
  }
});
