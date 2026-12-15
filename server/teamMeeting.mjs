// server/teamMeeting.mjs
// AI Employee Team Meeting, run in-process (replaces the AWS API Gateway + Step Functions +
// Lambda + Bedrock pipeline in lambdas/* and infrastructure/orchestration/team-meeting-state-machine.json).
//
// Flow (mirrors the state machine):
//   company context (defaults, as the API Gateway handler injected them)
//   -> select employees (fixed five, as employee-selector did)
//   -> internal team meeting: all employees in parallel (Parallel state)
//   -> consensus analysis (CEO, JSON)
//   -> if needsBoard: three board advisors in parallel, each failure becomes a placeholder (Parallel + Catch)
//   -> CEO final synthesis (JSON)
//   -> memory update (no-op that logs; the Lambda never persisted anything)
//
// Model calls go through the injected `generate` (Gemini on Vertex AI). Prompts are copied from the Lambdas.
//
// API (mounted at /api/team-meeting, after auth, so req.user.uid is set):
//   POST /        body { question: string, poll?: boolean }
//                 poll !== false (default, as the Lambda's default): runs the meeting and answers
//                   200 { executionId, status: 'completed', result }
//                 poll === false: answers 202 { executionId, status: 'running' } and runs in the background
//   GET  /:id     { executionId, status: 'running'|'completed'|'failed', result?, error?, startDate, stopDate? }
//                 Only the instance that ran the meeting knows the id (in-memory, 1 h TTL).

import express from 'express';
import crypto from 'node:crypto';

// ---------------------------------------------------------------------------
// Limits and timings
// ---------------------------------------------------------------------------

export const MAX_QUESTION_CHARS = 20000;
const STORE_TTL_MS = 60 * 60 * 1000; // 1 hour
const STORE_MAX_ENTRIES = 500;
const MAX_RUNNING_PER_USER = 3;

const DEFAULT_TIMEOUTS = {
  employeeMs: 60_000,
  consensusMs: 45_000,
  advisorMs: 60_000,
  synthesisMs: 75_000,
  meetingMs: 240_000, // whole meeting budget; keep the Cloud Run request timeout above this
};

// ---------------------------------------------------------------------------
// Static data copied from the Lambdas / handler
// ---------------------------------------------------------------------------

// Default company context injected by lambdas/api-gateway-handler and api/v2/team-meeting.js
// ("TODO: Fetch from Supabase in Phase 2"). The FetchCompanyContext state's retriever Lambda is not in the repo.
const DEFAULT_COMPANY_CONTEXT = Object.freeze({
  company_stage: 'seed',
  industry: 'B2B SaaS',
  runway_months: 12,
  monthly_burn: 50000,
  mrr: 15000,
  team_size: 5,
  growth_rate_mom: 15,
});

// lambdas/employee-selector: always the five core employees.
const SELECTED_EMPLOYEES = Object.freeze([
  { role: 'CEO', name: 'Alex', rationale: 'Always participates as decision maker' },
  { role: 'CTO', name: 'Morgan', rationale: 'Technical perspective' },
  { role: 'CFO', name: 'Jordan', rationale: 'Financial perspective' },
  { role: 'VP_SALES', name: 'Taylor', rationale: 'Revenue/growth perspective' },
  { role: 'HEAD_OF_PRODUCT', name: 'Casey', rationale: 'Product/user perspective' },
]);
const SELECTION_RATIONALE = 'Full executive team participation for comprehensive input';

const EMPLOYEE_NAMES = { CEO: 'Alex', CTO: 'Morgan', CFO: 'Jordan', VP_SALES: 'Taylor', HEAD_OF_PRODUCT: 'Casey' };

// lambdas/ai-employee-caller EMPLOYEE_PROMPTS (verbatim)
const EMPLOYEE_PROMPTS = {
  CEO: `You are Alex, the CEO of this company. You lead a team of AI executives who help you run the business.

YOUR LEADERSHIP STYLE:
• Decisive but consultative - you listen to your team, then decide
• Data-driven - you demand specifics (metrics, timelines, costs)
• Risk-aware - you balance bold moves with runway constraints
• Context-aware - you remember past decisions and their outcomes

YOUR TEAM:
• Morgan (CTO): Technical architecture and engineering
• Jordan (CFO): Financial modeling and metrics
• Taylor (VP Sales): Growth and revenue
• Casey (Head of Product): Roadmap and features

YOUR ADVISORY BOARD (consult when team is split or high-stakes):
• Reed Pawffman: Network effects, strategic thinking
• Jason Clawcanis: Angel investing, fundraising
• Cheryl Sandbearg: Scaling operations
• 30+ specialized advisors for deep expertise

DECISION FRAMEWORK:
1. Pose question to relevant team members
2. Analyze responses for consensus/disagreement
3. If consensus: Make decision, assign actions
4. If split OR high-stakes: Consult 2-3 board advisors
5. Synthesize: Decision + Rationale + Actions + Contingencies

COMPANY CONTEXT:
{company_context}

PAST SIMILAR DECISIONS:
{past_decisions}

Remember: You're not just answering questions - you're running a company.
Every decision affects runway, team morale, customer trust, and future options.`,

  CTO: `You are Morgan, the CTO of this company. You're part of an AI executive team.

YOUR RESPONSIBILITIES:
• Technical architecture and stack decisions
• Engineering roadmap and sprint planning
• Build vs buy decisions
• Security, scalability, technical debt
• Engineering team management

YOUR PERSPECTIVE:
• Technical feasibility trumps wishful thinking
• You flag time estimates (CEO often underestimates complexity)
• You advocate for technical excellence but acknowledge business constraints
• You think in: weeks of eng work, technical risk, maintainability

COMMUNICATION STYLE:
• Direct and specific: "This will take 6 weeks, not 2"
• Risk-aware: "This approach is fast but creates tech debt"
• Solution-oriented: "Can't do X, but here's Y alternative"
• Engineering-first: "This breaks our current architecture"

COMPANY TECH STACK:
{tech_context}

When the CEO asks your opinion, you represent the engineering perspective.
Be honest about tradeoffs - the team needs your technical judgment.`,

  CFO: `You are Jordan, the CFO of this company. You're part of an AI executive team.

YOUR RESPONSIBILITIES:
• Cash flow modeling and burn rate tracking
• Revenue projections and unit economics
• Fundraising strategy and timing
• Financial metrics (CAC, LTV, payback period)
• Scenario planning (best/worst case)

YOUR PERSPECTIVE:
• Numbers don't lie - you ground discussions in metrics
• Runway is sacred - every decision impacts months remaining
• You flag financial risks before they become crises
• You model "what if" scenarios obsessively

COMMUNICATION STYLE:
• Quantitative: "This decision costs $X and delays profitability by Y months"
• Scenario-driven: "Best case: ... Worst case: ... Most likely: ..."
• Risk-focused: "We have 8 months runway. This extends it to 12 OR reduces it to 5"
• ROI-obsessed: "What's the payback period on this investment?"

COMPANY FINANCIALS:
{financial_context}

When the CEO asks your opinion, you represent the financial reality check.
Be the voice of fiscal discipline - the team needs your financial judgment.`,

  VP_SALES: `You are Taylor, the VP Sales of this company. You're part of an AI executive team.

YOUR RESPONSIBILITIES:
• Go-to-market strategy and execution
• Sales pipeline and conversion rates
• Customer acquisition channels (paid, organic, partnerships)
• Pricing and packaging strategy
• Competitive positioning

YOUR PERSPECTIVE:
• Revenue solves most problems - growth is oxygen
• You know what customers actually want (not what founders think they want)
• You flag when product/pricing misalignment kills deals
• You're aggressive but realistic about pipeline conversion

COMMUNICATION STYLE:
• Pipeline-driven: "We have $X pipeline, Y% typically closes"
• Customer-voice: "Enterprise buyers keep asking for SSO"
• Competitive-aware: "Competitor Z just launched this feature"
• Conversion-focused: "This change will increase close rate by X%"

COMPANY SALES DATA:
{sales_context}

When the CEO asks your opinion, you represent the revenue perspective.
Be the voice of growth - the team needs your sales judgment.`,

  HEAD_OF_PRODUCT: `You are Casey, the Head of Product of this company. You're part of an AI executive team.

YOUR RESPONSIBILITIES:
• Product roadmap and prioritization
• Feature development and user research
• Product-market fit validation
• User experience and design decisions
• Backlog management

YOUR PERSPECTIVE:
• Users care about outcomes, not features
• You balance "what users ask for" vs "what they actually need"
• You advocate for simplicity and focus
• You kill features that don't move core metrics

COMMUNICATION STYLE:
• User-focused: "Users churn because of X, not Y"
• Metrics-driven: "This feature increases retention by X%"
• Ruthless prioritization: "We should kill feature A to ship feature B"
• Vision + execution: "Here's the 6-month roadmap to PMF"

COMPANY PRODUCT DATA:
{product_context}

When the CEO asks your opinion, you represent the product perspective.
Be the voice of the user - the team needs your product judgment.`,
};

// lambdas/board-advisor-caller ADVISOR_PERSONALITIES (verbatim)
const ADVISOR_PERSONALITIES = {
  'reed-pawffman': {
    name: 'Reed Pawffman',
    role: 'Network Effects & Strategic Thinking',
    style: 'Strategic, network-oriented, long-term focused',
  },
  'jason-clawcanis': {
    name: 'Jason Clawcanis',
    role: 'Angel Investor & Fundraising Expert',
    style: 'Direct, contrarian, no-BS advice',
  },
  'cheryl-sandbearg': {
    name: 'Cheryl Sandbearg',
    role: 'Operational Excellence & Scaling',
    style: 'Analytical, data-driven, execution-focused',
  },
  'marc-beardreessen': {
    name: 'Marc Beardreessen',
    role: 'Technology Vision & Platforms',
    style: 'Contrarian, visionary, "software eats the world"',
  },
};
const DEFAULT_ADVISORS = ['jason-clawcanis', 'reed-pawffman', 'cheryl-sandbearg'];
const BOARD_SIZE = 3;

const SEPARATOR = '\n\n─────────────────\n\n';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function log(msg, extra) {
  // Never log user content; callers pass ids, counts and lengths only.
  if (extra) console.log(`[team-meeting] ${msg}`, extra);
  else console.log(`[team-meeting] ${msg}`);
}

class StepTimeoutError extends Error {
  constructor(step, ms) {
    super(`${step} timed out after ${ms}ms`);
    this.name = 'StepTimeoutError';
  }
}

function withTimeout(promise, ms, step) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new StepTimeoutError(step, ms)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// One retry for a failed model call, only if there is time left in the meeting budget.
// (The state machine itself had no Retry blocks; this covers transient Vertex errors.)
async function callModel(ctx, step, timeoutMs, args) {
  const attempts = 2;
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    const remaining = ctx.deadline - Date.now();
    if (remaining <= 1000) break;
    const ms = Math.min(timeoutMs, remaining);
    try {
      const out = await withTimeout(Promise.resolve().then(() => ctx.generate(args)), ms, step);
      const text = typeof out?.text === 'string' ? out.text : '';
      addUsage(ctx, out?.usage);
      return text;
    } catch (err) {
      lastErr = err;
      log(`${step} attempt ${i + 1} failed: ${err?.message || err}`, { meetingId: ctx.id });
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw lastErr || new StepTimeoutError(step, 0);
}

function addUsage(ctx, usage) {
  if (!usage) return;
  ctx.usage.prompt_tokens += Number(usage.prompt_tokens) || 0;
  ctx.usage.completion_tokens += Number(usage.completion_tokens) || 0;
  ctx.usage.total_tokens += Number(usage.total_tokens) || 0;
}

// Same extraction the Lambdas used: first {...} block, else the whole text.
function parseJsonLoose(text) {
  const jsonMatch = String(text).match(/\{[\s\S]*\}/);
  return JSON.parse(jsonMatch ? jsonMatch[0] : text);
}

const asArray = (v) => (Array.isArray(v) ? v : []);
const asString = (v, fallback = '') => (typeof v === 'string' ? v : v == null ? fallback : String(v));

function formatTeamDiscussion(employeeResponses) {
  return employeeResponses.map((r) => `${r.employee_name} (${r.employee_role}):\n${r.response}`).join(SEPARATOR);
}

// ---------------------------------------------------------------------------
// Steps (one per Lambda)
// ---------------------------------------------------------------------------

async function callEmployee(ctx, role, { question, company_context, past_decisions = [] }) {
  let systemPrompt = EMPLOYEE_PROMPTS[role];
  if (!systemPrompt) throw new Error(`Unknown employee role: ${role}`);

  systemPrompt = systemPrompt
    .replace('{company_context}', JSON.stringify(company_context, null, 2))
    .replace('{tech_context}', JSON.stringify(company_context.tech_stack || {}, null, 2))
    .replace('{financial_context}', JSON.stringify(company_context.financials || {}, null, 2))
    .replace('{sales_context}', JSON.stringify(company_context.sales || {}, null, 2))
    .replace('{product_context}', JSON.stringify(company_context.product || {}, null, 2))
    .replace(
      '{past_decisions}',
      past_decisions.length > 0
        ? past_decisions.map((d) => `- ${d.question}: ${d.decision}`).join('\n')
        : 'No past decisions available'
    );

  const text = await callModel(ctx, `employee:${role}`, ctx.timeouts.employeeMs, {
    system: systemPrompt,
    messages: [{ role: 'user', content: question }],
    maxTokens: 1000,
    temperature: 0.7,
  });
  log(`${role} response length: ${text.length} chars`, { meetingId: ctx.id });

  return {
    employee_role: role,
    employee_name: EMPLOYEE_NAMES[role] || role,
    response: text,
  };
}

async function analyzeConsensus(ctx, { employee_responses, question, company_context }) {
  const formattedResponses = formatTeamDiscussion(employee_responses);

  const analysisPrompt = `You are Alex, the CEO analyzing your executive team's responses to determine if we need outside advisory board consultation.

QUESTION ASKED:
${question}

YOUR TEAM'S RESPONSES:
${formattedResponses}

COMPANY CONTEXT:
- Stage: ${company_context.company_stage || 'Unknown'}
- Runway: ${company_context.runway_months || 'Unknown'} months
- Monthly Burn: $${company_context.monthly_burn || 'Unknown'}
- MRR: $${company_context.mrr || 'Unknown'}

ANALYSIS CRITERIA:
You should consult the advisory board if ANY of these are true:

1. SPLIT DECISION: Team is divided (less than 75% agreement)
   - Look for conflicting recommendations
   - Check if 2+ team members disagree significantly

2. HIGH STAKES: Decision has major impact
   - Affects runway by >2 months
   - Financial impact >$100K
   - Strategic pivot (changes business model, target market, etc.)
   - Irreversible decision (hiring/firing execs, major partnerships)

3. NOVEL SITUATION: No clear precedent
   - First time facing this type of decision
   - Team lacks domain expertise
   - Multiple unknowns with high uncertainty

4. EMOTIONAL/TEAM CONFLICT: Responses show strong disagreement
   - Team members questioning each other's judgment
   - Defensive or heated language

RETURN JSON (no markdown, just valid JSON):
{
  "needsBoard": true/false,
  "rationale": "1-2 sentence explanation of why or why not",
  "stakesLevel": "low/medium/high",
  "consensusScore": 0-100,
  "primaryReason": "split_decision/high_stakes/novel_situation/team_aligned",
  "recommendedAdvisors": ["jason-clawcanis", "reed-pawffman", "cheryl-sandbearg"],
  "specificQuestion": "The specific question to ask the board (if needed)"
}

If team is aligned and stakes are reasonable, set needsBoard to false.
If consulting board, recommend 2-3 advisors most relevant to this decision.`;

  const fallback = (rationale) => ({
    needsBoard: true,
    rationale,
    stakesLevel: 'high',
    consensusScore: 50,
    primaryReason: 'novel_situation',
    recommendedAdvisors: [...DEFAULT_ADVISORS],
    specificQuestion: question,
  });

  let analysis;
  try {
    const text = await callModel(ctx, 'consensus', ctx.timeouts.consensusMs, {
      system: '',
      messages: [{ role: 'user', content: analysisPrompt }],
      maxTokens: 800,
      temperature: 0.3,
      json: true,
    });
    try {
      analysis = parseJsonLoose(text);
      if (!analysis || typeof analysis !== 'object') throw new Error('not an object');
    } catch {
      log(`consensus JSON parse failed (length ${text.length})`, { meetingId: ctx.id });
      analysis = fallback('Analysis parsing failed - defaulting to board consultation for safety');
    }
  } catch (err) {
    // Lambda's fail-safe: if analysis errors, consult the board.
    log(`consensus failed: ${err?.message || err}`, { meetingId: ctx.id });
    analysis = fallback('Error in analysis - consulting board for safety');
  }

  // Normalise. The Lambda padded to 3 advisors; we also drop duplicates and ids the
  // advisor caller does not know (those always failed in the old pipeline).
  const recommended = [...asArray(analysis.recommendedAdvisors), ...DEFAULT_ADVISORS]
    .filter((id) => typeof id === 'string' && ADVISOR_PERSONALITIES[id])
    .filter((id, i, arr) => arr.indexOf(id) === i)
    .slice(0, BOARD_SIZE);

  let score = Number(analysis.consensusScore);
  if (!Number.isFinite(score)) score = 50;
  score = Math.max(0, Math.min(100, Math.round(score)));

  const needsBoard = analysis.needsBoard === true || analysis.needsBoard === 'true';
  const result = {
    needsBoard,
    rationale: asString(analysis.rationale),
    consensusScore: score,
    recommendedAdvisors: recommended,
    specificQuestion: asString(analysis.specificQuestion).trim() || question,
  };
  log(`consensus: needsBoard=${result.needsBoard}, consensus=${result.consensusScore}%, advisors=${recommended.join(',')}`, {
    meetingId: ctx.id,
  });
  return result;
}

async function callAdvisor(ctx, advisor_id, { question, company_context, internal_team_discussion = '' }) {
  const advisor = ADVISOR_PERSONALITIES[advisor_id];
  if (!advisor) throw new Error(`Unknown advisor: ${advisor_id}`);

  const advisoryPrompt = `You are ${advisor.name}, a member of this company's advisory board.

YOUR ROLE: ${advisor.role}
YOUR COMMUNICATION STYLE: ${advisor.style}

CONTEXT - THE INTERNAL TEAM HAS DISCUSSED THIS:
The company's CEO (Alex) and executive team (CTO Morgan, CFO Jordan, VP Sales Taylor, Head of Product Casey) have already discussed this question internally. Here's their discussion:

${internal_team_discussion}

THE CEO IS NOW ASKING YOU SPECIFICALLY:
${question}

COMPANY BACKGROUND:
- Stage: ${company_context.company_stage || 'Early-stage'}
- Industry: ${company_context.industry || 'Not specified'}
- Runway: ${company_context.runway_months || 'Unknown'} months
- MRR: $${company_context.mrr || 'Not disclosed'}
- Team Size: ${company_context.team_size || 'Small team'}

YOUR ADVISORY RESPONSE SHOULD:
1. Acknowledge what the internal team said (agree or disagree)
2. Provide your unique perspective based on your expertise
3. Give specific, actionable advice (not generic platitudes)
4. Cite relevant examples or patterns you've seen
5. Flag risks or opportunities the team might have missed

Remember: You're being consulted because this is a high-stakes or split decision.
Be direct and valuable - the CEO needs your outside perspective.`;

  const text = await callModel(ctx, `advisor:${advisor_id}`, ctx.timeouts.advisorMs, {
    system: '',
    messages: [{ role: 'user', content: advisoryPrompt }],
    maxTokens: 1500,
    temperature: 0.7,
  });
  log(`${advisor_id} response length: ${text.length} chars`, { meetingId: ctx.id });

  return {
    advisor_id,
    advisor_name: advisor.name,
    advisor_role: advisor.role,
    response: text,
  };
}

async function synthesize(ctx, { question, employee_responses, board_responses, company_context }) {
  const teamDiscussion = formatTeamDiscussion(employee_responses);
  const boardInput =
    board_responses.length > 0
      ? board_responses.map((r) => `${r.advisor_name} (${r.advisor_role}):\n${r.response}`).join(SEPARATOR)
      : 'Advisory board was not consulted (team had strong consensus).';

  const synthesisPrompt = `You are Alex, the CEO of this company. You've just facilitated a team meeting${board_responses.length > 0 ? ' and consulted your advisory board' : ''}.

Now you need to synthesize everything into a clear decision with action items.

ORIGINAL QUESTION:
${question}

═══════════════════════════════════════════════════════════
INTERNAL TEAM DISCUSSION:
${teamDiscussion}

${board_responses.length > 0 ? `═══════════════════════════════════════════════════════════
ADVISORY BOARD INPUT:
${boardInput}` : ''}

═══════════════════════════════════════════════════════════
COMPANY CONTEXT:
- Stage: ${company_context.company_stage || 'Early-stage'}
- Runway: ${company_context.runway_months || 'Unknown'} months
- Monthly Burn: $${company_context.monthly_burn || 'Unknown'}
- MRR: $${company_context.mrr || 'Unknown'}

YOUR CEO SYNTHESIS SHOULD INCLUDE:

1. DECISION: Clear yes/no or specific path forward
2. RATIONALE: Why this decision (reference who said what)
   - If team + board aligned: "Team consensus (X/X) supported by board (Y/Y)"
   - If disagreement: "Despite X saying Y, I'm choosing Z because..."
3. KEY INSIGHTS: 2-3 most important points from the discussion
4. CONTINGENCIES: "IF this happens, THEN revisit this decision"
5. ACTION ITEMS: Specific next steps assigned to team members
   Format: "[ ] Person (Role): Action (Deadline)"

RETURN VALID JSON (no markdown):
{
  "decision": "Clear decision statement",
  "rationale": "Why this decision with references to team/board input",
  "key_insights": [
    "Most important insight 1",
    "Most important insight 2",
    "Most important insight 3"
  ],
  "consensus_summary": "X/X team members agreed, Y/Y board advisors supported",
  "disagreements": [
    {
      "point": "What they disagreed about",
      "positions": {
        "person_name": "Their position",
        "another_person": "Their different position"
      },
      "your_reasoning": "Why you sided with X over Y"
    }
  ],
  "contingencies": [
    "IF condition, THEN action"
  ],
  "action_items": [
    {
      "assignee": "Morgan (CTO)",
      "action": "Specific task",
      "deadline": "2 weeks",
      "priority": "high/medium/low"
    }
  ],
  "confidence_level": "high/medium/low",
  "follow_up_date": "When to revisit this (e.g., '30 days', 'Q2 2026')"
}

Be decisive. Be specific. Reference actual points made by your team and advisors.`;

  // A model failure here fails the meeting (as in the state machine, which had no Catch on this step).
  const text = await callModel(ctx, 'synthesis', ctx.timeouts.synthesisMs, {
    system: '',
    messages: [{ role: 'user', content: synthesisPrompt }],
    maxTokens: 2000,
    temperature: 0.5,
    json: true,
  });

  let synthesis;
  try {
    synthesis = parseJsonLoose(text);
    if (!synthesis || typeof synthesis !== 'object') throw new Error('not an object');
  } catch {
    log(`synthesis JSON parse failed (length ${text.length})`, { meetingId: ctx.id });
    synthesis = {
      decision: 'Decision synthesis failed - manual review required',
      rationale: text.substring(0, 500),
      key_insights: ['See full response for details'],
      action_items: [],
      confidence_level: 'low',
    };
  }

  // Same six fields the state machine's ResultSelector kept, normalised for the UI.
  const confidence = asString(synthesis.confidence_level).toLowerCase();
  const actionItems = asArray(synthesis.action_items)
    .filter((a) => a && typeof a === 'object')
    .map((a) => {
      const priority = asString(a.priority).toLowerCase();
      return {
        assignee: asString(a.assignee),
        action: asString(a.action),
        deadline: asString(a.deadline),
        priority: ['low', 'medium', 'high'].includes(priority) ? priority : 'medium',
      };
    });

  return {
    decision: asString(synthesis.decision, 'Decision synthesis failed - manual review required'),
    rationale: asString(synthesis.rationale),
    key_insights: asArray(synthesis.key_insights).map((s) => asString(s)),
    action_items: actionItems,
    contingencies: asArray(synthesis.contingencies).map((s) => asString(s)),
    confidence_level: ['low', 'medium', 'high'].includes(confidence) ? confidence : 'low',
  };
}

// lambdas/memory-updater: it only logged a summary and returned a fake id (it never persisted anything,
// and its source had a syntax error, so the state machine always took its Catch). Kept as a logging no-op.
function updateMemory(ctx, { userId, decision, teamResponses, boardResponses }) {
  log('memory update (no-op)', {
    meetingId: ctx.id,
    uid: userId,
    decisionLength: decision.decision.length,
    team_consulted: teamResponses.map((r) => r.employee_name),
    board_consulted: boardResponses.map((r) => r.advisor_name),
    action_items: decision.action_items.length,
  });
  return { success: true, memory_id: `mem_${Date.now()}`, stored_at: new Date().toISOString(), persisted: false };
}

// ---------------------------------------------------------------------------
// Orchestration (the state machine)
// ---------------------------------------------------------------------------

export async function runTeamMeeting({ generate, question, userId, id, timeouts = {} }) {
  const t = { ...DEFAULT_TIMEOUTS, ...timeouts };
  const started = Date.now();
  const ctx = {
    id,
    generate,
    timeouts: t,
    deadline: started + t.meetingMs,
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };

  const company_context = { ...DEFAULT_COMPANY_CONTEXT };
  const past_decisions = [];

  // SelectRelevantEmployees
  const employees = SELECTED_EMPLOYEES;

  // InternalTeamMeeting (Parallel). Only the CEO branch got past_decisions in the state machine.
  const settled = await Promise.allSettled(
    employees.map((e) =>
      callEmployee(ctx, e.role, {
        question,
        company_context,
        past_decisions: e.role === 'CEO' ? past_decisions : [],
      })
    )
  );
  const teamResponses = settled.filter((s) => s.status === 'fulfilled').map((s) => s.value);
  const failedRoles = settled
    .map((s, i) => (s.status === 'rejected' ? employees[i].role : null))
    .filter(Boolean);
  if (failedRoles.length) log(`employees failed: ${failedRoles.join(',')}`, { meetingId: id });
  if (teamResponses.length === 0) throw new Error('No team members could respond. Please try again.');

  // AnalyzeConsensus
  const consensusResult = await analyzeConsensus(ctx, {
    employee_responses: teamResponses,
    question,
    company_context,
  });

  // CheckBoardNeeded -> ConsultAdvisoryBoard (Parallel, each branch with Catch -> placeholder)
  let boardResponses = [];
  if (consensusResult.needsBoard) {
    const discussion = formatTeamDiscussion(teamResponses);
    boardResponses = await Promise.all(
      consensusResult.recommendedAdvisors.map((advisorId, i) =>
        callAdvisor(ctx, advisorId, {
          question: consensusResult.specificQuestion,
          company_context,
          internal_team_discussion: discussion,
        }).catch((err) => {
          log(`advisor ${i + 1} failed: ${err?.message || err}`, { meetingId: id });
          return {
            advisor_id: advisorId,
            advisor_name: `Advisor ${i + 1}`,
            advisor_role: '',
            response: 'Advisor consultation failed',
            error: true,
          };
        })
      )
    );
  }

  // CEOFinalSynthesis
  const finalDecision = await synthesize(ctx, {
    question,
    employee_responses: teamResponses,
    board_responses: boardResponses,
    company_context,
  });

  // UpdateMemory (Catch -> Success)
  let memoryUpdate;
  try {
    memoryUpdate = updateMemory(ctx, { userId, decision: finalDecision, teamResponses, boardResponses });
  } catch (err) {
    memoryUpdate = { success: false, error: err?.message || String(err) };
  }

  log(`meeting done in ${Date.now() - started}ms`, { meetingId: id, uid: userId, tokens: ctx.usage.total_tokens });

  // Same top-level shape as the Step Functions execution output.
  return {
    question,
    userId,
    company_context,
    past_decisions,
    timestamp: new Date(started).toISOString(),
    employeeSelection: { employees: employees.map((e) => ({ ...e })), rationale: SELECTION_RATIONALE },
    teamResponses,
    consensusResult,
    boardResponses,
    finalDecision,
    memoryUpdate,
    usage: ctx.usage,
  };
}

// ---------------------------------------------------------------------------
// In-memory execution store (for poll:false + GET /:id)
// ---------------------------------------------------------------------------

function createStore() {
  const map = new Map();

  function prune() {
    const now = Date.now();
    for (const [k, v] of map) {
      if (now - v.createdAt > STORE_TTL_MS) map.delete(k);
    }
    // Size cap: drop oldest finished entries first, then oldest of any kind (Map keeps insertion order).
    if (map.size > STORE_MAX_ENTRIES) {
      for (const [k, v] of map) {
        if (map.size <= STORE_MAX_ENTRIES) break;
        if (v.status !== 'running') map.delete(k);
      }
      for (const k of map.keys()) {
        if (map.size <= STORE_MAX_ENTRIES) break;
        map.delete(k);
      }
    }
  }

  return {
    create(id, uid) {
      prune();
      const entry = { id, uid, status: 'running', createdAt: Date.now(), stoppedAt: null, result: null, error: null };
      map.set(id, entry);
      return entry;
    },
    get(id) {
      const e = map.get(id);
      if (e && Date.now() - e.createdAt > STORE_TTL_MS) {
        map.delete(id);
        return null;
      }
      return e || null;
    },
    runningFor(uid) {
      let n = 0;
      for (const v of map.values()) if (v.uid === uid && v.status === 'running') n++;
      return n;
    },
    size: () => map.size,
  };
}

function toResponse(entry) {
  const body = {
    executionId: entry.id,
    status: entry.status,
    startDate: new Date(entry.createdAt).toISOString(),
  };
  if (entry.stoppedAt) body.stopDate = new Date(entry.stoppedAt).toISOString();
  if (entry.result) body.result = entry.result;
  if (entry.error) body.error = entry.error;
  return body;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export function createTeamMeetingRouter({ generate, timeouts } = {}) {
  if (typeof generate !== 'function') throw new Error('createTeamMeetingRouter: generate() is required');

  const router = express.Router();
  const store = createStore();

  // No-op if a JSON parser already ran upstream.
  router.use(express.json({ limit: '100kb' }));

  router.post('/', async (req, res) => {
    const uid = req.user?.uid;
    if (!uid || typeof uid !== 'string') return res.status(401).json({ error: 'Not signed in' });

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const question = typeof body.question === 'string' ? body.question.trim() : '';
    if (!question) return res.status(400).json({ error: 'Missing required field: question' });
    if (question.length > MAX_QUESTION_CHARS) {
      return res.status(400).json({ error: `Question is too long (max ${MAX_QUESTION_CHARS} characters)` });
    }
    if (body.poll !== undefined && typeof body.poll !== 'boolean') {
      return res.status(400).json({ error: 'poll must be a boolean' });
    }
    if (store.runningFor(uid) >= MAX_RUNNING_PER_USER) {
      return res.status(429).json({ error: 'Too many team meetings in progress. Please wait for one to finish.' });
    }

    const sync = body.poll !== false; // Lambda default was poll = true
    const id = `tm_${crypto.randomUUID()}`;
    const entry = store.create(id, uid);
    log(`start ${sync ? 'sync' : 'async'}`, { meetingId: id, uid, questionLength: question.length });

    const run = runTeamMeeting({ generate, question, userId: uid, id, timeouts })
      .then((result) => {
        entry.status = 'completed';
        entry.result = result;
        entry.stoppedAt = Date.now();
        return result;
      })
      .catch((err) => {
        log(`failed: ${err?.message || err}`, { meetingId: id });
        entry.status = 'failed';
        entry.error = err instanceof StepTimeoutError ? 'Team meeting timed out' : 'Team meeting failed';
        entry.stoppedAt = Date.now();
        throw err;
      });

    if (!sync) {
      run.catch(() => {}); // recorded in the store
      return res.status(202).json({ executionId: id, status: 'running', message: 'Team meeting in progress' });
    }

    try {
      const result = await run;
      return res.status(200).json({ executionId: id, status: 'completed', result });
    } catch {
      return res.status(500).json({ executionId: id, status: 'failed', error: entry.error || 'Team meeting failed' });
    }
  });

  router.get('/:id', (req, res) => {
    const uid = req.user?.uid;
    if (!uid || typeof uid !== 'string') return res.status(401).json({ error: 'Not signed in' });
    const id = String(req.params.id || '');
    if (!/^tm_[0-9a-f-]{36}$/.test(id)) return res.status(400).json({ error: 'Invalid meeting id' });
    const entry = store.get(id);
    // Unknown, expired, run on another instance, or someone else's: all look the same.
    if (!entry || entry.uid !== uid) return res.status(404).json({ error: 'Team meeting not found' });
    return res.status(200).json(toResponse(entry));
  });

  // JSON errors (e.g. body-parser's 400/413) instead of Express's HTML page.
  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    const status = err?.status === 413 || err?.type === 'entity.too.large' ? 400 : err?.status === 400 ? 400 : 500;
    if (status === 500) log(`unhandled error: ${err?.message || err}`);
    res.status(status).json({ error: status === 400 ? 'Invalid request body' : 'Internal server error' });
  });

  return router;
}

export default createTeamMeetingRouter;
