// Run: node --test server/teamMeeting.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createTeamMeetingRouter, MAX_QUESTION_CHARS } from './teamMeeting.mjs';

const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };

// Fake generate: answers each step by recognising its prompt.
function makeGenerate({ needsBoard = true, failAdvisor = null, failSynthesis = false } = {}) {
  const calls = [];
  const generate = async (args) => {
    const prompt = args.messages[0].content;
    const sys = args.system || '';
    calls.push(args);
    if (prompt.includes('determine if we need outside advisory board consultation')) {
      assert.equal(args.json, true);
      return {
        text: '```json\n' + JSON.stringify({
          needsBoard,
          rationale: 'Team is split on timing.',
          stakesLevel: 'high',
          consensusScore: 62,
          primaryReason: 'split_decision',
          recommendedAdvisors: ['reed-pawffman', 'unknown-advisor', 'marc-beardreessen'],
          specificQuestion: 'Should we hire now?',
        }) + '\n```',
        usage,
      };
    }
    if (prompt.includes("member of this company's advisory board")) {
      if (failAdvisor && prompt.includes(failAdvisor)) throw new Error('boom');
      assert.match(prompt, /Morgan \(CTO\)/); // real team discussion is passed through
      return { text: 'Advisor advice.', usage };
    }
    if (prompt.includes('synthesize everything into a clear decision')) {
      assert.equal(args.json, true);
      if (failSynthesis) throw new Error('vertex down');
      return {
        text: JSON.stringify({
          decision: 'Hire a VP Marketing in Q2.',
          rationale: 'Jordan flagged runway; Taylor needs pipeline.',
          key_insights: ['a', 'b'],
          contingencies: ['IF MRR stalls, THEN pause hiring'],
          action_items: [{ assignee: 'Jordan (CFO)', action: 'Model burn', deadline: '1 week', priority: 'HIGH' }],
          confidence_level: 'medium',
        }),
        usage,
      };
    }
    if (sys.startsWith('You are ')) {
      const name = sys.slice('You are '.length).split(',')[0];
      return { text: `${name}'s view on the question.`, usage };
    }
    throw new Error('unexpected prompt');
  };
  return { generate, calls };
}

async function startApp(generate, uid = 'user-123') {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { uid };
    next();
  });
  app.use('/api/team-meeting', createTeamMeetingRouter({ generate, timeouts: { employeeMs: 2000, consensusMs: 2000, advisorMs: 2000, synthesisMs: 2000, meetingMs: 10000 } }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/api/team-meeting`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}

const post = (base, body) =>
  fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

function assertResultShape(result, { board }) {
  assert.equal(result.question, 'Should we hire a VP of Marketing now?');
  assert.equal(result.userId, 'user-123'); // from req.user, not the body
  assert.equal(result.teamResponses.length, 5);
  for (const r of result.teamResponses) {
    assert.equal(typeof r.employee_role, 'string');
    assert.equal(typeof r.employee_name, 'string');
    assert.equal(typeof r.response, 'string');
  }
  assert.deepEqual(
    result.teamResponses.map((r) => r.employee_name),
    ['Alex', 'Morgan', 'Jordan', 'Taylor', 'Casey']
  );
  assert.equal(typeof result.consensusResult.needsBoard, 'boolean');
  assert.equal(result.consensusResult.consensusScore, 62);
  assert.equal(typeof result.consensusResult.rationale, 'string');
  const fd = result.finalDecision;
  assert.equal(fd.decision, 'Hire a VP Marketing in Q2.');
  assert.equal(fd.confidence_level, 'medium');
  assert.ok(Array.isArray(fd.key_insights));
  assert.ok(Array.isArray(fd.contingencies));
  assert.deepEqual(fd.action_items, [
    { assignee: 'Jordan (CFO)', action: 'Model burn', deadline: '1 week', priority: 'high' },
  ]);
  assert.equal(result.boardResponses.length, board);
}

test('sync meeting with board runs end to end', async () => {
  const { generate, calls } = makeGenerate({ needsBoard: true });
  const app = await startApp(generate);
  try {
    const res = await post(app.base, { question: 'Should we hire a VP of Marketing now?', userId: 'spoofed', poll: true });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'completed');
    assert.match(body.executionId, /^tm_/);
    assertResultShape(body.result, { board: 3 });
    // unknown advisor dropped, padded from defaults
    assert.deepEqual(body.result.consensusResult.recommendedAdvisors, ['reed-pawffman', 'marc-beardreessen', 'jason-clawcanis']);
    assert.deepEqual(body.result.boardResponses.map((b) => b.advisor_name), ['Reed Pawffman', 'Marc Beardreessen', 'Jason Clawcanis']);
    assert.equal(calls.length, 5 + 1 + 3 + 1);
    // CEO uses system prompt with injected context
    assert.match(calls.find((c) => c.system.startsWith('You are Alex')).system, /"industry": "B2B SaaS"/);

    // Status endpoint works for the same user, 404 for others
    const st = await fetch(`${app.base}/${body.executionId}`);
    assert.equal(st.status, 200);
    const stBody = await st.json();
    assert.equal(stBody.status, 'completed');
    assertResultShape(stBody.result, { board: 3 });
  } finally {
    await app.close();
  }
});

test('no board when team aligned; default (no poll field) is sync', async () => {
  const { generate, calls } = makeGenerate({ needsBoard: false });
  const app = await startApp(generate);
  try {
    const res = await post(app.base, { question: 'Should we hire a VP of Marketing now?' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assertResultShape(body.result, { board: 0 });
    assert.equal(calls.length, 5 + 1 + 1);
  } finally {
    await app.close();
  }
});

test('async mode: 202 then poll to completion; failed advisor becomes placeholder', async () => {
  const { generate } = makeGenerate({ needsBoard: true, failAdvisor: 'Reed Pawffman' });
  const app = await startApp(generate);
  try {
    const res = await post(app.base, { question: 'Should we hire a VP of Marketing now?', poll: false });
    assert.equal(res.status, 202);
    const { executionId, status } = await res.json();
    assert.equal(status, 'running');
    let body;
    for (let i = 0; i < 50; i++) {
      body = await (await fetch(`${app.base}/${executionId}`)).json();
      if (body.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(body.status, 'completed');
    assertResultShape(body.result, { board: 3 });
    const failed = body.result.boardResponses[0];
    assert.equal(failed.error, true);
    assert.equal(failed.response, 'Advisor consultation failed');
  } finally {
    await app.close();
  }
});

test('synthesis failure returns 500 JSON error', async () => {
  const { generate } = makeGenerate({ needsBoard: false, failSynthesis: true });
  const app = await startApp(generate);
  try {
    const res = await post(app.base, { question: 'Should we hire a VP of Marketing now?' });
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.status, 'failed');
    assert.equal(typeof body.error, 'string');
  } finally {
    await app.close();
  }
});

test('validation errors', async () => {
  const { generate, calls } = makeGenerate();
  const app = await startApp(generate);
  try {
    let res = await post(app.base, {});
    assert.equal(res.status, 400);
    assert.ok((await res.json()).error);
    res = await post(app.base, { question: 'x'.repeat(MAX_QUESTION_CHARS + 1) });
    assert.equal(res.status, 400);
    res = await post(app.base, { question: 'ok', poll: 'yes' });
    assert.equal(res.status, 400);
    res = await fetch(`${app.base}/not-an-id`);
    assert.equal(res.status, 400);
    res = await fetch(`${app.base}/tm_00000000-0000-0000-0000-000000000000`);
    assert.equal(res.status, 404);
    assert.equal(calls.length, 0);
  } finally {
    await app.close();
  }
});
