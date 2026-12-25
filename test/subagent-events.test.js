import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createSubagentTool } from '../src/runtime/subagent.js';
import { createMockModel } from './mock-model.js';

function createReadTool(fn) {
  return {
    name: 'read',
    label: 'Read',
    description: 'Read a file',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path']
    },
    execute: fn
  };
}

describe('subagent lifecycle telemetry events', () => {
  it('emits ordered subagent_start -> subagent_progress -> subagent_end with accurate metrics and details', async () => {
    const events = [];
    const model = createMockModel([
      {
        toolCalls: [
          { id: 'c1', name: 'read', arguments: { path: 'a.txt' } },
          { id: 'c2', name: 'read', arguments: { path: 'b.txt' } }
        ]
      },
      'Final research summary: both files checked.'
    ]);
    model.model = 'mock-model-v1';

    const tool = createSubagentTool({
      getModel: () => model,
      getTools: () => [
        createReadTool(async (args) => ({ content: `contents of ${args.path}` }))
      ],
      getEmit: () => (event) => events.push(event)
    });

    const longTask = `Analyze files ${'x'.repeat(300)}`;
    const result = await tool.execute(
      { role: 'research', task: longTask },
      { cwd: process.cwd(), sessionId: 'sess-telemetry' }
    );

    assert.equal(result.isError, false);
    assert.equal(result.details.status, 'done');
    assert.equal(result.details.toolCount, 2);
    assert.equal(result.details.toolCalls, 2);
    assert.ok(result.details.subagentId);
    assert.equal(typeof result.details.durationMs, 'number');
    assert.ok(result.details.durationMs >= 0);
    assert.equal(result.details.summary, 'Final research summary: both files checked.');

    assert.ok(events.length >= 5, `expected start, progress, and end events, got ${events.length}`);
    assert.equal(events[0].type, 'subagent_start');
    assert.equal(events[0].subagentId, result.details.subagentId);
    assert.equal(events[0].model, 'mock-model-v1');
    assert.equal(typeof events[0].startedAt, 'number');
    assert.ok(events[0].task.length <= 240, `expected task truncated <= 240, got ${events[0].task.length}`);

    const endEvent = events[events.length - 1];
    assert.equal(endEvent.type, 'subagent_end');
    assert.equal(endEvent.subagentId, result.details.subagentId);
    assert.equal(endEvent.status, 'done');
    assert.equal(endEvent.isError, false);
    assert.equal(endEvent.toolCount, 2);
    assert.equal(typeof endEvent.durationMs, 'number');
    assert.ok(endEvent.durationMs >= 0);
    assert.equal(endEvent.summary, 'Final research summary: both files checked.');

    const progressEvents = events.slice(1, -1);
    assert.ok(progressEvents.every((e) => e.type === 'subagent_progress'));
    assert.ok(progressEvents.every((e) => e.subagentId === result.details.subagentId));

    const toolStarts = progressEvents.filter((e) => e.stage === 'tool_start');
    const toolEnds = progressEvents.filter((e) => e.stage === 'tool_end');
    const turnStarts = progressEvents.filter((e) => e.stage === 'turn_start');
    assert.equal(toolStarts.length, 2);
    assert.equal(toolEnds.length, 2);
    assert.ok(turnStarts.length >= 1);
    assert.deepEqual(
      toolStarts.map((e) => [e.toolName, e.toolCount]),
      [['read', 1], ['read', 2]]
    );
    assert.deepEqual(
      toolEnds.map((e) => [e.toolName, e.toolCount]),
      [['read', 1], ['read', 2]]
    );
  });

  it('truncates long summary in subagent_end and details', async () => {
    const events = [];
    const longSummary = 'S'.repeat(700);
    const model = createMockModel([longSummary]);

    const tool = createSubagentTool({
      getModel: () => model,
      getTools: () => [],
      getEmit: () => (event) => events.push(event)
    });

    const result = await tool.execute(
      { role: 'research', task: 'Generate long summary' },
      { cwd: process.cwd(), sessionId: 'sess-truncate' }
    );

    const endEvent = events.at(-1);
    assert.equal(endEvent.type, 'subagent_end');
    assert.ok(endEvent.summary.length <= 500, `expected summary <= 500, got ${endEvent.summary.length}`);
    assert.equal(result.details.summary, endEvent.summary);
    assert.equal(result.content, longSummary);
  });

  it('handles mid-run AbortSignal cleanly and emits status aborted', async () => {
    const events = [];
    const controller = new AbortController();
    const model = createMockModel([
      {
        toolCalls: [{ id: 'c_abort', name: 'read', arguments: { path: 'slow.txt' } }]
      },
      {
        content: 'Should not finish',
        delayMs: 250
      }
    ]);

    const tool = createSubagentTool({
      getModel: () => model,
      getTools: () => [
        createReadTool(async (_args, ctx) => {
          assert.ok(ctx?.signal, 'child tool should receive AbortSignal');
          controller.abort(new DOMException('Stopped by test', 'AbortError'));
          return { content: 'partial' };
        })
      ],
      getEmit: () => (event) => events.push(event)
    });

    const result = await tool.execute(
      { role: 'research', task: 'Run until aborted' },
      { cwd: process.cwd(), sessionId: 'sess-abort', signal: controller.signal }
    );

    assert.equal(result.isError, true);
    assert.equal(result.details.status, 'aborted');
    assert.equal(result.details.stopReason, 'aborted');
    assert.equal(result.details.toolCount, 1);

    assert.equal(events[0].type, 'subagent_start');
    const endEvent = events.at(-1);
    assert.equal(endEvent.type, 'subagent_end');
    assert.equal(endEvent.subagentId, result.details.subagentId);
    assert.equal(endEvent.status, 'aborted');
    assert.equal(endEvent.isError, true);
    assert.equal(endEvent.toolCount, 1);
  });

  it('handles pre-aborted signal cleanly without invoking the model', async () => {
    const events = [];
    const controller = new AbortController();
    controller.abort();
    const model = createMockModel(['Never called']);

    const tool = createSubagentTool({
      getModel: () => model,
      getTools: () => [],
      getEmit: () => (event) => events.push(event)
    });

    const result = await tool.execute(
      { role: 'research', task: 'Already cancelled' },
      { cwd: process.cwd(), sessionId: 'sess-preabort', signal: controller.signal }
    );

    assert.equal(model.getCallCount(), 0);
    assert.equal(result.isError, true);
    assert.equal(result.details.status, 'aborted');
    assert.equal(result.details.stopReason, 'aborted');
    assert.equal(result.details.toolCount, 0);
    assert.ok(result.details.subagentId);
    assert.equal(events.length, 2);
    assert.equal(events[0].type, 'subagent_start');
    assert.equal(events[1].type, 'subagent_end');
    assert.equal(events[1].status, 'aborted');
    assert.equal(events[1].isError, true);
  });

  it('works gracefully when getEmit is omitted', async () => {
    const model = createMockModel(['Done without emitter']);
    const tool = createSubagentTool({
      getModel: () => model,
      getTools: () => []
    });

    const result = await tool.execute(
      { role: 'research', task: 'No telemetry configured' },
      { cwd: process.cwd(), sessionId: 'sess-no-emit' }
    );

    assert.equal(result.isError, false);
    assert.equal(result.content, 'Done without emitter');
    assert.equal(result.details.status, 'done');
    assert.equal(result.details.toolCount, 0);
    assert.ok(result.details.subagentId);
  });

  it('swallows getEmit and emitFn errors so telemetry failures never crash execution', async () => {
    const model = createMockModel(['Still completed']);
    const toolWithThrowingGetEmit = createSubagentTool({
      getModel: () => model,
      getTools: () => [],
      getEmit: () => {
        throw new Error('getEmit boom');
      }
    });

    const res1 = await toolWithThrowingGetEmit.execute(
      { role: 'research', task: 'Resilient 1' },
      { cwd: process.cwd(), sessionId: 'sess-throw-1' }
    );
    assert.equal(res1.isError, false);
    assert.equal(res1.content, 'Still completed');

    const model2 = createMockModel(['Also completed']);
    const toolWithThrowingEmitFn = createSubagentTool({
      getModel: () => model2,
      getTools: () => [],
      getEmit: () => () => {
        throw new Error('emitFn boom');
      }
    });

    const res2 = await toolWithThrowingEmitFn.execute(
      { role: 'research', task: 'Resilient 2' },
      { cwd: process.cwd(), sessionId: 'sess-throw-2' }
    );
    assert.equal(res2.isError, false);
    assert.equal(res2.content, 'Also completed');
  });

  it('emits status error when child model throws', async () => {
    const events = [];
    const model = createMockModel([{ error: new Error('upstream boom') }]);

    const tool = createSubagentTool({
      getModel: () => model,
      getTools: () => [],
      getEmit: () => (event) => events.push(event)
    });

    const result = await tool.execute(
      { role: 'research', task: 'Trigger error' },
      { cwd: process.cwd(), sessionId: 'sess-error' }
    );

    assert.equal(result.isError, true);
    assert.equal(result.details.status, 'error');
    const endEvent = events.at(-1);
    assert.equal(endEvent.type, 'subagent_end');
    assert.equal(endEvent.subagentId, result.details.subagentId);
    assert.equal(endEvent.status, 'error');
    assert.equal(endEvent.isError, true);
    assert.match(endEvent.summary, /upstream boom/);
  });
});
