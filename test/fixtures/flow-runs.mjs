// Run fixtures for the Flow view tests, built from the shapes src/runner.js produces (see createConsensus and the
// stage loop). If the runner's run schema changes, update these builders together with it.
// (test/ files all run under `node --test`; this module only exports data and runs nothing.)
const text = name => `# ${name}\n\nBody of ${name}.`;
const art = name => ({ text: text(name), hash: `hash-${name}` });

function review(slot, patch = {}) {
  return {
    slotId: `r${slot}`, label: ['Claude', 'Codex', 'Antigravity', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth'][slot] ?? `Reviewer ${slot}`,
    provider: ['claude', 'codex', 'agy', 'claude', 'codex', 'agy', 'claude', 'codex'][slot] ?? 'claude', model: 'm1', state: 'completed',
    settled: false, blockingCount: 2, summary: 'Short summary', artifact: art(`review-${slot}`), ...patch,
  };
}

function round(n, { reviews = 3, planVersion = n, state = 'needs-revision', revision, reviewPatch = {} } = {}) {
  const list = Array.isArray(reviews) ? reviews : Array.from({ length: reviews }, (_, i) => review(i, reviewPatch));
  return {
    round: n, planVersion, planHash: `plan-${planVersion}`, state, reviews: list,
    ...(revision === undefined ? {} : { revision: revision === true ? { targetVersion: planVersion + 1, provider: 'claude', model: 'm1', state: 'completed', artifact: art(`rev-${n}`), resolutionNotes: '- fixed it' } : revision }),
  };
}

function plans(count, source = 'claude') {
  return Array.from({ length: count }, (_, i) => ({ version: i + 1, text: text(`plan-${i + 1}`), hash: `plan-${i + 1}`, source: i === 0 ? source : 'claude', createdAt: '2026-12-08T00:00:00Z' }));
}

function base(patch = {}, consensus = {}, reviewerCount = 3) {
  return {
    id: 'run-1', title: 'Consensus: Test', prompt: 'Plan the thing', context: 'Some context', mode: 'consensus', state: 'running',
    callsUsed: 3, maxModelCalls: 0, index: 0, steps: [], createdAt: '2026-12-08T00:00:00Z',
    consensus: {
      author: { provider: 'claude', model: 'm1' },
      reviewers: Array.from({ length: reviewerCount }, (_, i) => ({ slotId: `r${i}`, provider: 'claude', label: `R${i}` })),
      maxRounds: 3, stage: 'reviewing', currentRound: 1, outcome: undefined,
      initialDraft: { provider: 'claude', model: 'm1', state: 'completed', artifact: art('draft'), telemetry: { durationMs: 1200 } },
      plans: plans(1), rounds: [], report: '', ...consensus,
    },
    ...patch,
  };
}

function longRun(rounds, reviewers, patch = {}, consensusPatch = {}) {
  const list = [];
  for (let n = 1; n <= rounds; n += 1) {
    const last = n === rounds;
    list.push(round(n, { reviews: reviewers, planVersion: n, state: last ? 'unsettled' : 'needs-revision', revision: last ? undefined : true }));
  }
  return base({ state: 'unsettled', ...patch }, { maxRounds: rounds, stage: 'unsettled', currentRound: rounds, outcome: 'max-rounds-reached', plans: plans(rounds), rounds: list, ...consensusPatch }, reviewers);
}

const heldReview = (denials = []) => review(0, { state: 'held', settled: undefined, artifact: undefined, candidate: '# candidate', denials });
const unfinishedReviews = states => states.map((state, i) => review(i, { state, settled: undefined, artifact: undefined, ...(state === 'running' ? { startedAt: '2026-12-08T00:00:00Z' } : {}) }));

function classic(mode, stepStates, patch = {}) {
  const roles = mode === 'review' ? ['Review'] : mode === 'review-revise' ? ['Review', 'Revise'] : ['Plan', 'Review', 'Revise'];
  return {
    id: 'run-classic', title: 'Classic', prompt: 'p', context: '', mode, state: 'completed', index: stepStates.length, createdAt: '2026-12-08T00:00:00Z',
    ...(mode === 'workflow' ? {} : { source: { name: 'plan.md', hash: 'src', snapshotText: text('source') } }),
    steps: roles.slice(0, stepStates.length).map((role, i) => ({ role, provider: 'claude', model: 'm1', state: stepStates[i], ...(stepStates[i] === 'completed' ? { artifact: art(`step-${i}`) } : {}) })),
    ...patch,
  };
}

export const fixtures = {
  'consensus-settled-r1': base({ state: 'completed' }, {
    stage: 'settled', outcome: 'settled', settledPlan: { version: 1, text: text('plan-1'), hash: 'plan-1' },
    rounds: [round(1, { state: 'settled', reviewPatch: { settled: true, blockingCount: 0 } })], report: '# report',
  }),
  'consensus-6round-unsettled': longRun(6, 3),
  'consensus-10x4-accepted': (() => {
    const run = longRun(10, 4, { state: 'completed' }, { stage: 'settled', outcome: 'accepted-by-user', maxRounds: 10 });
    run.consensus.settledPlan = run.consensus.plans.at(-1);
    return run;
  })(),
  'consensus-30x8-unsettled': longRun(30, 8, {}, { maxRounds: 30 }),

  'clarify-15-turns-limit': base({ state: 'waiting' }, {
    stage: 'clarifying', currentRound: 0,
    clarify: { provider: 'claude', model: 'm1', state: 'waiting', awaiting: 'user', maxTurns: 15, agentTurns: 15, ready: false, limitReached: true, briefDraft: 'draft brief', transcript: [{ role: 'agent', text: 'Q?' }, { role: 'user', text: 'A' }] },
    initialDraft: { provider: 'claude', model: 'm1', state: 'pending' }, plans: [],
  }),
  'clarify-awaiting-user': base({ state: 'waiting' }, {
    stage: 'clarifying', currentRound: 0,
    clarify: { provider: 'claude', model: 'm1', state: 'waiting', awaiting: 'user', maxTurns: 5, agentTurns: 1, ready: false, limitReached: false, briefDraft: '', transcript: [{ role: 'agent', text: 'Q?' }] },
    initialDraft: { provider: 'claude', model: 'm1', state: 'pending' }, plans: [],
  }),
  'clarify-skipped': base({ state: 'running' }, {
    stage: 'drafting', currentRound: 0,
    clarify: { provider: 'claude', model: 'm1', state: 'completed', awaiting: 'user', skipped: true, maxTurns: 5, agentTurns: 1, ready: false, limitReached: false, transcript: [{ role: 'agent', text: 'Q?' }] },
    initialDraft: { provider: 'claude', model: 'm1', state: 'running', startedAt: '2026-12-08T00:00:00Z' }, plans: [],
  }),
  'clarify-done-brief': base({ state: 'running' }, {
    stage: 'drafting', currentRound: 0,
    clarify: { provider: 'claude', model: 'm1', state: 'completed', awaiting: 'user', maxTurns: 5, agentTurns: 2, ready: true, limitReached: false, transcript: [{ role: 'agent', text: 'Q?' }, { role: 'user', text: 'A' }] },
    brief: { text: text('brief'), hash: 'brief-hash' },
    initialDraft: { provider: 'claude', model: 'm1', state: 'running', startedAt: '2026-12-08T00:00:00Z' }, plans: [],
  }),
  'clarify-ready': base({ state: 'waiting' }, {
    stage: 'clarifying', currentRound: 0,
    clarify: { provider: 'claude', model: 'm1', state: 'waiting', awaiting: 'user', maxTurns: 5, agentTurns: 2, ready: true, limitReached: false, briefDraft: '# Brief draft', transcript: [{ role: 'agent', text: 'Q?' }, { role: 'user', text: 'A' }, { role: 'agent', text: 'Ready.' }] },
    initialDraft: { provider: 'claude', model: 'm1', state: 'pending' }, plans: [],
  }),
  'clarify-agent-held': base({ state: 'held' }, {
    stage: 'clarifying', currentRound: 0,
    clarify: { provider: 'claude', model: 'm1', state: 'held', awaiting: 'agent', maxTurns: 5, agentTurns: 1, ready: false, limitReached: false, briefDraft: '', candidate: '# candidate question', message: 'Held for review', denials: [{ tool: 'Write', target: 'a.txt', class: 'write', allow: 'Write' }], transcript: [{ role: 'agent', text: 'Q?' }] },
    initialDraft: { provider: 'claude', model: 'm1', state: 'pending' }, plans: [],
  }),
  'existing-source-local': base({ state: 'running', source: { file: 'plan.md', name: 'plan.md', hash: 'p1', snapshotText: text('plan-1') } }, {
    initialDraft: undefined, plans: plans(1, 'local:plan.md'), rounds: [round(1, { state: 'running', reviews: unfinishedReviews(['running', 'running', 'pending']) })],
  }),

  'budget-paused-reviewing': base({ state: 'budget-reached', maxModelCalls: 4 }, {
    outcome: 'budget-reached', budgetPause: { stage: 'reviewing', needed: 3, callsUsed: 2, budget: 4 },
    rounds: [round(1, { state: 'pending', reviews: unfinishedReviews(['pending', 'pending', 'pending']) })],
  }),
  'budget-paused-revising': base({ state: 'budget-reached', maxModelCalls: 4 }, {
    stage: 'revising', outcome: 'budget-reached', budgetPause: { stage: 'revising', needed: 1, callsUsed: 4, budget: 4 },
    rounds: [round(1, { state: 'needs-revision', revision: { targetVersion: 2, provider: 'claude', state: 'pending' } })],
  }),
  'budget-paused-drafting-0-rounds': base({ state: 'budget-reached', maxModelCalls: 1 }, {
    stage: 'drafting', currentRound: 0, outcome: 'budget-reached', budgetPause: { stage: 'drafting', needed: 1, callsUsed: 1, budget: 1 },
    initialDraft: { provider: 'claude', model: 'm1', state: 'pending' }, plans: [],
  }),

  'run-failed-input-resolution': base({ state: 'failed' }, {
    stage: 'drafting', currentRound: 0, errorMessage: 'Linked file vanished', initialDraft: { provider: 'claude', model: 'm1', state: 'pending' }, plans: [],
  }),
  'cancelled-while-queued': base({ state: 'cancelled' }, {
    stage: 'drafting', currentRound: 0, initialDraft: { provider: 'claude', model: 'm1', state: 'pending' }, plans: [],
  }),

  'held-with-denials': base({ state: 'held' }, {
    rounds: [round(1, { state: 'held', reviews: [heldReview([{ tool: 'Write', target: 'a.txt', class: 'write', allow: 'Write' }]), review(1), review(2)] })],
  }),
  'held-draft': base({ state: 'held' }, {
    stage: 'drafting', currentRound: 0, initialDraft: { provider: 'claude', model: 'm1', state: 'held', candidate: '# candidate draft' }, plans: [],
  }),
  'pending-approval': base({
    state: 'running',
    pendingApprovals: [{ id: 'a1', itemKey: 'round-1-r1', tool: 'Bash', target: 'ls', class: 'exec' }],
    live: { 'round-1-r1': { activity: 'working' } },
  }, { rounds: [round(1, { state: 'running', reviews: unfinishedReviews(['pending', 'running', 'pending']) })] }),
  'pending-approval-draft': base({
    state: 'running',
    pendingApprovals: [{ id: 'a1', itemKey: 'draft', tool: 'Bash', target: 'ls', class: 'exec' }],
    live: { draft: { activity: 'thinking' } },
  }, { stage: 'drafting', currentRound: 0, initialDraft: { provider: 'claude', model: 'm1', state: 'running', startedAt: '2026-12-08T00:00:00Z' }, plans: [] }),
  'pending-approval-replaced': base({
    state: 'running',
    pendingApprovals: [{ id: 'a2', itemKey: 'round-1-r1', tool: 'Write', target: 'b', class: 'write' }],
  }, { rounds: [round(1, { state: 'running', reviews: unfinishedReviews(['pending', 'running', 'pending']) })] }),

  'manual-waiting': base({ state: 'waiting' }, {
    rounds: [round(1, { state: 'waiting', reviews: [review(0), review(1, { provider: 'manual', state: 'waiting', settled: undefined, artifact: undefined }), review(2)] })],
  }),
  'manual-waiting-draft': base({ state: 'waiting' }, {
    stage: 'drafting', currentRound: 0, author: { provider: 'manual' }, initialDraft: { provider: 'manual', state: 'waiting' }, plans: [],
  }),
  'failed-draft': base({ state: 'failed' }, {
    stage: 'drafting', currentRound: 0, initialDraft: { provider: 'claude', model: 'm1', state: 'failed', message: 'boom' }, plans: [],
  }),

  'interrupted-locked': base({ state: 'interrupted' }, {
    rounds: [round(1, { state: 'interrupted', reviews: unfinishedReviews(['interrupted', 'completed', 'completed']).map((r, i) => (i === 0 ? { ...r, lock: true, owned: true } : review(i))) })],
  }),
  'interrupted-unlocked': base({ state: 'interrupted' }, {
    rounds: [round(1, { state: 'interrupted', reviews: unfinishedReviews(['interrupted', 'completed', 'completed']).map((r, i) => (i === 0 ? r : review(i))) })],
  }),
  'parallel-sibling-failed-running': base({ state: 'running' }, {
    rounds: [round(1, { state: 'running', reviews: unfinishedReviews(['failed', 'running', 'completed']) })],
  }),

  'accepted-mid-revision': base({ state: 'completed' }, {
    stage: 'settled', outcome: 'accepted-by-user', settledPlan: { version: 1, text: text('plan-1'), hash: 'plan-1' },
    rounds: [round(1, { state: 'needs-revision', revision: { targetVersion: 2, provider: 'claude', state: 'pending' } })],
  }),
  'accepted-with-leftover-held': base({ state: 'completed' }, {
    stage: 'settled', outcome: 'accepted-by-user', settledPlan: { version: 1, text: text('plan-1'), hash: 'plan-1' },
    rounds: [round(1, { state: 'held', reviews: [heldReview(), review(1), review(2)] })],
  }),

  'classic-workflow-completed': classic('workflow', ['completed', 'completed', 'completed']),
  'classic-completed-retry-from': classic('workflow', ['completed', 'completed', 'completed'], { state: 'completed' }),
  'classic-review-failed': classic('review', ['failed'], { state: 'failed', index: 0 }),
  'classic-review-revise-retry-branch': classic('review-revise', ['completed', 'running'], { state: 'running', index: 1, retryOf: 'run-parent' }),

  'classic-failed-state-only': classic('review', ['completed'], { state: 'failed', index: 1 }),

  'legacy-minimal-fields': { id: 'old', mode: 'consensus', state: 'completed', consensus: {} },
};

export const consensusFixtureNames = Object.keys(fixtures).filter(name => fixtures[name].mode === 'consensus');
