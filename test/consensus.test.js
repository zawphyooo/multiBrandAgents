import assert from 'node:assert/strict';
import test from 'node:test';
import { parseReviewVerdict, parseRevisionOutput } from '../src/consensus.js';
import { Runner } from '../src/runner.js';

async function waitForState(runner, id, expectedStates, timeoutMs = 2000) {
  const targets = Array.isArray(expectedStates) ? expectedStates : [expectedStates];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = runner.get(id);
    if (targets.includes(run.state)) return run;
    await new Promise(r => setTimeout(r, 10));
  }
  const actual = runner.get(id);
  assert.fail(`Expected run state in [${targets.join(', ')}], got "${actual.state}"`);
}

test('multi-model consensus loop drafts Plan v1, resolves Round 1 findings/disagreements into v2, and settles in Round 2 with full report', async t => {
  const invocations = [];
  const runner = new Runner(':memory:', async (provider, options) => {
    invocations.push({ provider, prompt: options.prompt });
    options.onProgress?.({ events: 3, activity: `${provider} working...`, liveText: '# Streaming preview...' });

    // Step 0: Claude drafts Plan v1
    if (invocations.length === 1) {
      return {
        state: 'completed',
        text: '# Architecture Plan v1\n\n## 1. Storage\nUse plain JSON files.\n\n## 2. Transport\nUse polling every 5 seconds.',
        telemetry: { model: 'claude-opus-5-5', durationMs: 4200, usage: { inputTokens: 1200, outputTokens: 500, totalTokens: 1700 } },
      };
    }

    // Round 1 parallel reviews: Codex & Antigravity both find issues and disagree on transport
    if (!options.prompt.includes('Settlement Verification Round 2')) {
      if (provider === 'codex') {
        return {
          state: 'completed',
          text: [
            '# Peer Review — Round 1 (Codex)',
            '',
            'VERDICT: NEEDS_REVISION',
            'BLOCKING_FINDINGS: 1',
            'SUMMARY: JSON file storage risks corruption under concurrent writes; switch to SQLite WAL.',
            '',
            '## Blocking Findings',
            '- **[High] Section 1**: Plain JSON files can corrupt on crash. Use SQLite in WAL mode with atomic artifact files.',
            '',
            '## Disagreements & Tradeoff Positions',
            '- Prefer SSE over polling for live status.',
          ].join('\n'),
          telemetry: { model: 'gpt-5.4', durationMs: 3100, usage: { inputTokens: 1800, outputTokens: 410, totalTokens: 2210 } },
        };
      }
      if (provider === 'agy') {
        return {
          state: 'completed',
          text: [
            '# Peer Review — Round 1 (Antigravity)',
            '',
            'VERDICT: NEEDS_REVISION',
            'BLOCKING_FINDINGS: 1',
            'SUMMARY: Polling wastes latency and localhost Host/CSRF guards are missing.',
            '',
            '## Blocking Findings',
            '- **[High] Section 2**: Add 127.0.0.1 Host check + HttpOnly SameSite=Strict cookie for SSE streaming.',
            '',
            '## Disagreements & Tradeoff Positions',
            '- Agree on SSE over 5s polling; require strict CSRF header on POST mutations.',
          ].join('\n'),
          telemetry: {
            model: 'gemini-4-carbon-high',
            durationMs: 2900,
            usage: { inputTokens: 2100, outputTokens: 620, thinkingTokens: 310, cacheReadTokens: 900, totalTokens: 2720 },
          },
        };
      }
    }

    // Round 1 Revision by Claude -> Plan v2
    if (options.prompt.includes('consolidating Round 1 peer reviews')) {
      assert.ok(options.prompt.includes('SQLite in WAL mode'));
      assert.ok(options.prompt.includes('HttpOnly SameSite=Strict cookie'));
      return {
        state: 'completed',
        text: [
          '<<<RESOLUTION_NOTES>>>',
          '## Round 1 Resolution & Disagreement Settlement',
          '- **Codex [High] Storage**: Accepted — adopted SQLite WAL + atomic artifact files.',
          '- **Antigravity [High] Transport & Security**: Accepted — replaced 5s polling with SSE authenticated by SameSite=Strict cookie + Host/CSRF checks.',
          '<<<END_RESOLUTION_NOTES>>>',
          '',
          '<<<REVISED_PLAN>>>',
          '# Architecture Plan v2',
          '',
          '## 1. Storage',
          'Use SQLite in WAL mode alongside content-addressed atomic Markdown files.',
          '',
          '## 2. Transport & Security',
          'Bind to 127.0.0.1, validate Host header, use SSE with HttpOnly SameSite=Strict cookie and X-CSRF-Token on POST.',
          '<<<END_REVISED_PLAN>>>',
        ].join('\n'),
        telemetry: { model: 'claude-opus-5-5', durationMs: 5100, usage: { inputTokens: 3500, outputTokens: 800, totalTokens: 4300 } },
      };
    }

    // Round 2 Verification Reviews: both Codex & Antigravity verify Plan v2 and mark SETTLED
    return {
      state: 'completed',
      text: [
        `# Peer Review — Round 2 (${provider})`,
        '',
        'VERDICT: SETTLED',
        'BLOCKING_FINDINGS: 0',
        'SUMMARY: All Round 1 storage, SSE, and localhost security findings are cleanly resolved in Plan v2.',
        '',
        '## Blocking Findings',
        'None — ready to settle.',
        '',
        '## Disagreements & Tradeoff Positions',
        'None.',
      ].join('\n'),
      telemetry: { durationMs: 2000, usage: { inputTokens: 2800, outputTokens: 220, totalTokens: 3020 } },
    };
  });
  t.after(() => runner.close());

  const started = runner.start({
    mode: 'consensus',
    prompt: 'Design the local multi-agent command center.',
    author: { provider: 'claude' },
    reviewers: [{ provider: 'codex' }, { provider: 'agy' }],
    maxRounds: 3,
  });

  const finished = await waitForState(runner, started.id, 'completed');
  assert.equal(finished.consensus.outcome, 'settled');
  assert.equal(finished.consensus.currentRound, 2);
  assert.equal(finished.consensus.plans.length, 2);
  assert.equal(finished.consensus.settledPlan.version, 2);
  assert.match(finished.consensus.settledPlan.text, /# Architecture Plan v2/);
  assert.ok(!finished.consensus.settledPlan.text.includes('<<<REVISED_PLAN>>>'));

  // Consolidated report checks
  const report = finished.consensus.report;
  assert.match(report, /SETTLED — All peer reviewers converged in Round 2/);
  assert.match(report, /Codex/);
  assert.match(report, /Antigravity/);
  assert.match(report, /SQLite WAL/);
  assert.match(report, /SameSite=Strict/);
});

test('consensus loop pauses at maxRounds when unsettled, then +1 round settles or user can finalize directly', async t => {
  let roundCounter = 0;
  const runner = new Runner(':memory:', async (provider, options) => {
    if (options.prompt.includes('consolidating Round')) {
      return {
        state: 'completed',
        text: '<<<RESOLUTION_NOTES>>>\nUpdated plan.\n<<<END_RESOLUTION_NOTES>>>\n<<<REVISED_PLAN>>>\n# Revised Plan\n\nUpdated architecture details for settlement.\n<<<END_REVISED_PLAN>>>',
      };
    }
    roundCounter += 1;
    // Settle only on the 3rd review call (Round 3)
    const settleNow = roundCounter >= 3;
    return {
      state: 'completed',
      text: settleNow
        ? '# Peer Review\n\nVERDICT: SETTLED\nBLOCKING_FINDINGS: 0\nSUMMARY: Converged.\n\n## Blocking Findings\nNone — ready to settle.'
        : '# Peer Review\n\nVERDICT: NEEDS_REVISION\nBLOCKING_FINDINGS: 1\nSUMMARY: Still debating retry semantics.\n\n## Blocking Findings\n- **[Medium] Retries**: Clarify idempotency key.',
    };
  });
  t.after(() => runner.close());

  const started = runner.start({
    mode: 'consensus',
    source: '# Initial Existing Plan\n\nInitial draft supplied by user for settlement.',
    author: { provider: 'claude' },
    reviewers: [{ provider: 'codex' }],
    maxRounds: 2,
  });

  const unsettled = await waitForState(runner, started.id, 'unsettled');
  assert.equal(unsettled.consensus.outcome, 'max-rounds-reached');
  assert.equal(unsettled.consensus.currentRound, 2);
  assert.equal(unsettled.consensus.plans.length, 2);

  // Trigger +1 Settlement Round
  runner.resumeConsensus(started.id, { extraRounds: 1 });
  const settled = await waitForState(runner, started.id, 'completed');
  assert.equal(settled.consensus.outcome, 'settled');
  assert.equal(settled.consensus.currentRound, 3);
  assert.equal(settled.consensus.settledPlan.version, 3);
});

test('partial reviewer failure in a parallel round preserves completed sibling review on manual import or resume', async t => {
  let codexAttempts = 0;
  let agyCalls = 0;
  const runner = new Runner(':memory:', async provider => {
    if (provider === 'agy') {
      agyCalls += 1;
      return {
        state: 'completed',
        text: '# Peer Review — Antigravity\n\nVERDICT: SETTLED\nBLOCKING_FINDINGS: 0\nSUMMARY: Looks solid.\n\n## Blocking Findings\nNone.',
      };
    }
    codexAttempts += 1;
    if (codexAttempts === 1) return { state: 'failed', message: 'Temporary network error.' };
    return {
      state: 'completed',
      text: '# Peer Review — Codex\n\nVERDICT: SETTLED\nBLOCKING_FINDINGS: 0\nSUMMARY: Verified clean.\n\n## Blocking Findings\nNone.',
    };
  });
  t.after(() => runner.close());

  const run = runner.start({
    mode: 'consensus',
    source: '# Existing Plan\n\nDetailed design ready for multi-model verification.',
    author: { provider: 'claude' },
    reviewers: [{ provider: 'codex' }, { provider: 'agy' }],
    maxRounds: 2,
  });

  const paused = await waitForState(runner, run.id, 'failed');
  assert.equal(agyCalls, 1);
  assert.equal(paused.consensus.rounds[0].reviews[1].state, 'completed');
  assert.equal(paused.consensus.rounds[0].reviews[0].state, 'failed');

  // Resume only re-runs the failed Codex slot, preserving Antigravity's completed review
  runner.resumeConsensus(run.id, { slotId: 'r0' });
  const completed = await waitForState(runner, run.id, 'completed');
  assert.equal(agyCalls, 1, 'Completed sibling reviewer must not be re-billed');
  assert.equal(codexAttempts, 2);
  assert.equal(completed.consensus.outcome, 'settled');
});

test('parseReviewVerdict and parseRevisionOutput handle variations safely and conservatively', () => {
  const v1 = parseReviewVerdict('# Review\n**VERDICT**: SETTLED\n**BLOCKING_FINDINGS**: 0\n**SUMMARY**: Ready.\n## Blocking Findings\nNone.');
  assert.equal(v1.settled, true);
  assert.equal(v1.blockingCount, 0);

  // Conservative guard: even if header says SETTLED, non-zero blocking count prevents premature settle
  const v2 = parseReviewVerdict('# Review\nVERDICT: SETTLED\nBLOCKING_FINDINGS: 2\n## Blocking Findings\n- [High] Broken auth');
  assert.equal(v2.settled, false);
  assert.equal(v2.verdict, 'NEEDS_REVISION');

  const rev = parseRevisionOutput('<<<RESOLUTION_NOTES>>>\nFixed auth.\n<<<END_RESOLUTION_NOTES>>>\n<<<REVISED_PLAN>>>\n# Clean Plan\n\nBody text here.\n<<<END_REVISED_PLAN>>>');
  assert.equal(rev.resolutionNotes, 'Fixed auth.');
  assert.equal(rev.planText, '# Clean Plan\n\nBody text here.');
});

test('parseReviewVerdict reads BLOCKING_FINDINGS even though the header cleaner strips underscores', async () => {
  const { parseReviewVerdict } = await import('../src/consensus.js');
  const review = '# Peer Review\n\nVERDICT: NEEDS_REVISION\nBLOCKING_FINDINGS: 7\nSUMMARY: x\n\n## Blocking Findings\n' +
    Array.from({ length: 30 }, (_, i) => `- point ${i}`).join('\n');
  assert.equal(parseReviewVerdict(review).blockingCount, 7);
});
