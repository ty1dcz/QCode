import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  createPlanTodoManager,
  createPlanTodoTools,
  formatPlanMarkdown
} from '../src/runtime/plan-todo.js';

function createHarness({ db } = {}) {
  const events = [];
  const manager = createPlanTodoManager({ dbHandle: db ? { db } : undefined });
  const tools = createPlanTodoTools({
    manager,
    getSessionId: (ctx) => ctx?.sessionId,
    getEmit: () => (event) => events.push(event)
  });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return { manager, tools, byName, events };
}

describe('Codex update_plan tool alignment', () => {
  it('exposes update_plan with Codex-compatible JSON schema alongside existing tools', () => {
    const { byName } = createHarness();
    for (const name of ['todo_write', 'todo_read', 'update_plan', 'submit_plan']) {
      assert.ok(byName.has(name), `Expected tool "${name}"`);
    }

    const schema = byName.get('update_plan').parameters;
    assert.equal(schema.type, 'object');
    assert.deepEqual(schema.required, ['plan']);
    assert.equal(schema.additionalProperties, false);
    assert.equal(schema.properties.explanation.type, 'string');
    assert.equal(schema.properties.plan.type, 'array');
    assert.equal(schema.properties.plan.maxItems, 50);
    assert.deepEqual(schema.properties.plan.items.required, ['step', 'status']);
    assert.deepEqual(schema.properties.plan.items.properties.status.enum, [
      'pending',
      'in_progress',
      'completed'
    ]);
    assert.equal(schema.properties.plan.items.additionalProperties, false);
  });

  it('creates and updates steps synced with todo_read and preserves stable IDs', async () => {
    const { byName, manager } = createHarness();
    const updatePlan = byName.get('update_plan');
    const todoRead = byName.get('todo_read');
    const sessionId = 'sess-plan-sync';

    const first = await updatePlan.execute(
      {
        plan: [
          { step: 'Inspect files', status: 'in_progress' },
          { step: 'Implement change', status: 'pending' },
          { step: 'Run tests', status: 'pending' }
        ]
      },
      { sessionId }
    );
    assert.equal(first.isError, false);
    assert.equal(first.details.count, 3);
    assert.equal(first.details.items[0].title, 'Inspect files');
    assert.equal(first.details.items[0].status, 'in_progress');
    assert.deepEqual(first.details.plan, [
      { step: 'Inspect files', status: 'in_progress' },
      { step: 'Implement change', status: 'pending' },
      { step: 'Run tests', status: 'pending' }
    ]);

    const firstIds = first.details.items.map((item) => item.id);

    const readAfterFirst = await todoRead.execute({}, { sessionId });
    assert.equal(readAfterFirst.isError, false);
    assert.equal(readAfterFirst.details.count, 3);
    assert.deepEqual(readAfterFirst.details.items, first.details.items);

    const second = await updatePlan.execute(
      {
        plan: [
          { step: 'Inspect files', status: 'completed' },
          { step: 'Implement change', status: 'in_progress' },
          { step: 'Run tests', status: 'pending' }
        ]
      },
      { sessionId }
    );
    assert.equal(second.isError, false);
    assert.deepEqual(second.details.items.map((item) => item.id), firstIds);
    assert.equal(manager.getTodos(sessionId)[0].status, 'completed');
    assert.equal(manager.getTodos(sessionId)[1].status, 'in_progress');

    const readAfterSecond = await todoRead.execute({}, { sessionId });
    assert.deepEqual(readAfterSecond.details.items, second.details.items);
  });

  it('rejects multiple in_progress steps with isError: true and does not overwrite prior plan', async () => {
    const { byName, manager, events } = createHarness();
    const updatePlan = byName.get('update_plan');
    const sessionId = 'sess-multi-ip';

    const okRes = await updatePlan.execute(
      {
        explanation: 'Initial plan',
        plan: [
          { step: 'Step A', status: 'in_progress' },
          { step: 'Step B', status: 'pending' }
        ]
      },
      { sessionId }
    );
    assert.equal(okRes.isError, false);
    assert.equal(events.length, 1);

    const badRes = await updatePlan.execute(
      {
        plan: [
          { step: 'Step A', status: 'in_progress' },
          { step: 'Step B', status: 'in_progress' }
        ]
      },
      { sessionId }
    );
    assert.equal(badRes.isError, true);
    assert.equal(badRes.details.code, 'MULTIPLE_IN_PROGRESS');
    assert.match(badRes.content, /at most one/i);
    assert.match(badRes.content, /in_progress/i);

    assert.equal(events.length, 1, 'Rejected update_plan must not emit todo_update');
    const stored = manager.getTodos(sessionId);
    assert.equal(stored.length, 2);
    assert.equal(stored[0].title, 'Step A');
    assert.equal(stored[0].status, 'in_progress');
    assert.equal(stored[1].status, 'pending');
    assert.equal(stored.explanation, 'Initial plan');
  });

  it('rejects empty step strings, invalid statuses, non-array plan, non-string explanation, and >50 steps', async () => {
    const { byName } = createHarness();
    const updatePlan = byName.get('update_plan');
    const ctx = { sessionId: 'sess-invalid' };

    const emptyStep = await updatePlan.execute({ plan: [{ step: '   ', status: 'pending' }] }, ctx);
    assert.equal(emptyStep.isError, true);
    assert.match(emptyStep.content, /step/i);

    const missingStep = await updatePlan.execute({ plan: [{ status: 'pending' }] }, ctx);
    assert.equal(missingStep.isError, true);

    const invalidStatus = await updatePlan.execute({ plan: [{ step: 'Do work', status: 'failed' }] }, ctx);
    assert.equal(invalidStatus.isError, true);
    assert.match(invalidStatus.content, /invalid status/i);

    const unknownStatus = await updatePlan.execute({ plan: [{ step: 'Do work', status: 'done' }] }, ctx);
    assert.equal(unknownStatus.isError, true);

    const nonArray = await updatePlan.execute({ plan: 'not-an-array' }, ctx);
    assert.equal(nonArray.isError, true);
    assert.match(nonArray.content, /array/i);

    const nonStringExplanation = await updatePlan.execute(
      { explanation: 42, plan: [{ step: 'Do work', status: 'pending' }] },
      ctx
    );
    assert.equal(nonStringExplanation.isError, true);
    assert.match(nonStringExplanation.content, /explanation/i);

    const tooMany = await updatePlan.execute(
      {
        plan: Array.from({ length: 51 }, (_, i) => ({ step: `Step ${i + 1}`, status: 'pending' }))
      },
      ctx
    );
    assert.equal(tooMany.isError, true);
    assert.match(tooMany.content, /50/);

    const maxAllowed = await updatePlan.execute(
      {
        plan: Array.from({ length: 50 }, (_, i) => ({ step: `Step ${i + 1}`, status: 'pending' }))
      },
      ctx
    );
    assert.equal(maxAllowed.isError, false);
    assert.equal(maxAllowed.details.count, 50);
  });

  it('preserves explanation in store, getTodos, todo_read, and live todo_update event (memory and SQLite)', async () => {
    const db = new DatabaseSync(':memory:');
    // Simulate a legacy session_todos table without the explanation column.
    db.exec(`
      CREATE TABLE session_todos (
        session_id TEXT PRIMARY KEY,
        items_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL
      );
    `);

    for (const [label, harness] of [
      ['memory', createHarness()],
      ['sqlite-legacy-migrated', createHarness({ db })]
    ]) {
      const { byName, manager, events } = harness;
      const updatePlan = byName.get('update_plan');
      const todoRead = byName.get('todo_read');
      const sessionId = `sess-exp-${label}`;

      const res = await updatePlan.execute(
        {
          explanation: 'Reordered after reading tests',
          plan: [
            { step: 'Update handler', status: 'completed' },
            { step: 'Verify edge cases', status: 'in_progress' }
          ]
        },
        { sessionId }
      );
      assert.equal(res.isError, false, label);
      assert.equal(res.details.explanation, 'Reordered after reading tests', label);
      assert.match(res.content, /Reordered after reading tests/, label);

      assert.equal(events.length, 1, label);
      assert.equal(events[0].type, 'todo_update', label);
      assert.equal(events[0].sessionId, sessionId, label);
      assert.equal(events[0].explanation, 'Reordered after reading tests', label);
      assert.equal(events[0].items.length, 2, label);
      assert.equal(events[0].items[0].title, 'Update handler', label);

      const stored = manager.getTodos(sessionId);
      assert.equal(Array.isArray(stored), true, label);
      assert.equal(stored.explanation, 'Reordered after reading tests', label);
      assert.equal(manager.getTodoExplanation(sessionId), 'Reordered after reading tests', label);

      const readRes = await todoRead.execute({}, { sessionId });
      assert.equal(readRes.details.explanation, 'Reordered after reading tests', label);
      assert.match(readRes.content, /Explanation: Reordered after reading tests/, label);

      // Array JSON serialization stays strictly an array.
      const serialized = JSON.parse(JSON.stringify(stored));
      assert.equal(Array.isArray(serialized), true, label);
      assert.equal(serialized.length, 2, label);

      // Clearing explanation via update_plan without explanation omits it from event.
      const resNoExp = await updatePlan.execute(
        { plan: [{ step: 'Verify edge cases', status: 'completed' }] },
        { sessionId }
      );
      assert.equal(resNoExp.isError, false, label);
      assert.equal('explanation' in resNoExp.details, false, label);
      assert.equal('explanation' in events[1], false, label);
      assert.equal(manager.getTodoExplanation(sessionId), null, label);
      assert.equal(manager.getTodos(sessionId).explanation, undefined, label);
    }

    db.close();
  });

  it('formats plan checklists cleanly with formatPlanMarkdown', () => {
    const md = formatPlanMarkdown(
      [
        { step: 'Read code', status: 'completed' },
        { title: 'Edit module', status: 'in_progress' },
        { content: 'Run tests', status: 'pending' },
        { text: 'Check logs', status: 'failed' }
      ],
      'Current progress:'
    );
    assert.equal(
      md,
      [
        'Current progress:',
        '',
        '- [x] Read code',
        '- [~] Edit module',
        '- [ ] Run tests',
        '- [!] Check logs'
      ].join('\n')
    );

    const noExplanation = formatPlanMarkdown([
      { step: 'Only step', status: 'pending' }
    ]);
    assert.equal(noExplanation, '- [ ] Only step');

    assert.equal(formatPlanMarkdown([]), '_No plan steps._');
    assert.equal(formatPlanMarkdown([], 'Cleared plan.'), 'Cleared plan.\n\n_No plan steps._');

    const withAttached = [{ step: 'Attached check', status: 'completed' }];
    Object.defineProperty(withAttached, 'explanation', { value: 'From array', enumerable: false });
    assert.equal(formatPlanMarkdown(withAttached), 'From array\n\n- [x] Attached check');
  });

  it('keeps todo_write, todo_read, and submit_plan behavior intact', async () => {
    const { byName, manager, events } = createHarness();
    const todoWrite = byName.get('todo_write');
    const todoRead = byName.get('todo_read');
    const updatePlan = byName.get('update_plan');
    const submitPlan = byName.get('submit_plan');
    const sessionId = 'sess-compat';

    // Set explanation via update_plan first, then verify todo_write replaces checklist and clears stale explanation.
    await updatePlan.execute(
      { explanation: 'Old explanation', plan: [{ step: 'Old step', status: 'in_progress' }] },
      { sessionId }
    );

    const writeRes = await todoWrite.execute(
      {
        items: [
          { id: 't1', title: 'Write code', status: 'in_progress' },
          { id: 't2', title: 'Handle fallback', status: 'failed' }
        ]
      },
      { sessionId }
    );
    assert.equal(writeRes.isError, false);
    assert.equal(writeRes.details.count, 2);
    assert.equal(events.at(-1).type, 'todo_update');
    assert.equal('explanation' in events.at(-1), false);
    assert.equal(manager.getTodoExplanation(sessionId), null);

    const readRes = await todoRead.execute({}, { sessionId });
    assert.equal(readRes.isError, false);
    assert.deepEqual(readRes.details.items, [
      { id: 't1', title: 'Write code', status: 'in_progress' },
      { id: 't2', title: 'Handle fallback', status: 'failed' }
    ]);
    assert.equal('explanation' in readRes.details, false);

    const planRes = await submitPlan.execute(
      { title: 'Ship update_plan', content: 'Detailed steps here.' },
      { sessionId }
    );
    assert.equal(planRes.isError, false);
    assert.equal(planRes.details.plan.title, 'Ship update_plan');
    assert.equal(planRes.details.plan.status, 'pending');
    assert.equal(events.at(-1).type, 'plan_submitted');
    assert.equal(manager.getLatestPlan(sessionId).id, planRes.details.plan.id);
  });
});
