import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { generateKeyPair, SignJWT, exportJWK, createLocalJWKSet } from 'jose';
import { verifyIdToken, requireAuth, webConfig } from './auth.mjs';
import { createAiRouter, geminiGenerate, chooseProvider } from './ai.mjs';

process.env.FIREBASE_PROJECT_ID = 'demo-proj';

async function keys() {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  return { privateKey, set: createLocalJWKSet({ keys: [jwk] }) };
}
const sign = (privateKey, claims, { iss = 'https://securetoken.google.com/demo-proj', aud = 'demo-proj', exp = '1h' } = {}) =>
  new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime(exp).sign(privateKey);

test('verifyIdToken accepts a Firebase token for this project only', async () => {
  const k = await keys();
  const good = await sign(k.privateKey, { sub: 'u1', email: 'a@b.c', email_verified: true });
  assert.deepEqual(await verifyIdToken(good, { keys: k.set }), { uid: 'u1', email: 'a@b.c', name: '', emailVerified: true });
  const otherProject = await sign(k.privateKey, { sub: 'u1' }, { aud: 'other', iss: 'https://securetoken.google.com/other' });
  await assert.rejects(verifyIdToken(otherProject, { keys: k.set }));
  const expired = await sign(k.privateKey, { sub: 'u1' }, { exp: Math.floor(Date.now() / 1000) - 10 });
  await assert.rejects(verifyIdToken(expired, { keys: k.set }));
  const other = await keys();
  const forged = await sign(other.privateKey, { sub: 'u1' });
  await assert.rejects(verifyIdToken(forged, { keys: k.set }));
});

test('requireAuth returns 401 without a valid bearer token', async () => {
  const app = express();
  app.get('/x', requireAuth(async t => { if (t !== 'ok') throw new Error('bad'); return { uid: 'u1' }; }), (req, res) => res.json(req.user));
  const s = app.listen(0);
  const u = `http://127.0.0.1:${s.address().port}/x`;
  assert.equal((await fetch(u)).status, 401);
  assert.equal((await fetch(u, { headers: { authorization: 'Bearer nope' } })).status, 401);
  assert.deepEqual(await (await fetch(u, { headers: { authorization: 'Bearer ok' } })).json(), { uid: 'u1' });
  s.close();
});

test('webConfig keeps only public fields', () => {
  process.env.FIREBASE_WEB_CONFIG = JSON.stringify({ apiKey: 'k', projectId: 'p', authDomain: 'd', secret: 'x' });
  assert.deepEqual(webConfig(), { apiKey: 'k', authDomain: 'd', projectId: 'p' });
  delete process.env.FIREBASE_WEB_CONFIG;
  assert.equal(webConfig(), null);
});

test('provider choice needs a key; Gemini is the default', () => {
  delete process.env.CLAUDE_API_KEY;
  delete process.env.OPENAI_API_KEY;
  assert.equal(chooseProvider('claude'), 'gemini');
  assert.equal(chooseProvider('bedrock'), 'gemini');
  process.env.CLAUDE_API_KEY = 'x';
  assert.equal(chooseProvider('claude'), 'claude');
  delete process.env.CLAUDE_API_KEY;
});

test('geminiGenerate sends system text separately and drops thoughts', async () => {
  process.env.GCP_ACCESS_TOKEN = 'tok';
  let sent;
  const fake = async (url, init) => {
    sent = { url, body: JSON.parse(init.body), auth: init.headers.Authorization };
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'thinking', thought: true }, { text: 'Answer' }] } }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
    }), { status: 200 });
  };
  const out = await geminiGenerate({ messages: [{ role: 'system', content: 'Be Mark Cuban' }, { role: 'user', content: 'hi' }] }, fake);
  assert.equal(out.text, 'Answer');
  assert.equal(sent.auth, 'Bearer tok');
  assert.equal(sent.body.systemInstruction.parts[0].text, 'Be Mark Cuban');
  assert.deepEqual(sent.body.contents, [{ role: 'user', parts: [{ text: 'hi' }] }]);
  assert.match(sent.url, /projects\/demo-proj\/locations\/global\/publishers\/google\/models\//);
  delete process.env.GCP_ACCESS_TOKEN;
});

test('/generate and /embed keep the old request and response shapes', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', createAiRouter({
    generateImpl: async args => ({ text: `echo ${args.messages.at(-1).content} ${args.maxTokens}`, usage: { total_tokens: 1 }, provider: 'gemini' }),
    embedImpl: async texts => texts.map(() => [0.1, 0.2]),
  }));
  const s = app.listen(0);
  const base = `http://127.0.0.1:${s.address().port}/api`;
  const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  let r = await post('/generate', { service: 'bedrock', messages: [{ role: 'user', content: 'yo' }], options: { maxTokens: 99999 } });
  assert.deepEqual(await r.json(), { content: 'echo yo 8192', usage: { total_tokens: 1 }, provider: 'gemini' });
  assert.equal((await post('/generate', {})).status, 400);
  r = await post('/embed', { texts: ['a', 'b'] });
  assert.deepEqual((await r.json()).embeddings.length, 2);
  assert.equal((await post('/embed', { texts: [] })).status, 400);
  s.close();
});
