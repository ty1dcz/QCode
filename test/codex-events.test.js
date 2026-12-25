import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  mapToCodexEvent,
  buildRolloutJsonl,
  formatPolicyBadge
} from '../src/runtime/codex-events.js';

describe('mapToCodexEvent', () => {
  it('maps agent_start to task_started and carries context options', () => {
    const mapped = mapToCodexEvent(
      { type: 'agent_start', sessionId: 'sess-1' },
      { turnId: 'turn-1', cwd: 'D:/repo', sandboxMode: 'workspace-write', approvalPolicy: 'on-request' }
    );
    assert.deepEqual(mapped, {
      type: 'task_started',
      turn_id: 'turn-1',
      session_id: 'sess-1',
      cwd: 'D:/repo',
      sandbox_policy: { type: 'workspace-write', network_access: false },
      approval_policy: 'on-request'
    });
  });

  it('maps message_update text_delta and thinking_delta cleanly', () => {
    const textEvt = mapToCodexEvent({
      type: 'message_update',
      role: 'assistant',
      assistantMessageEvent: { type: 'text_delta', delta: 'hello world' }
    }, { turnId: 2 });
    assert.deepEqual(textEvt, {
      type: 'agent_message_delta',
      turn_id: 2,
      delta: 'hello world'
    });

    const thinkEvt = mapToCodexEvent({
      type: 'message_update',
      role: 'assistant',
      assistantMessageEvent: { type: 'thinking_delta', delta: 'checking file' }
    }, { turnId: 2 });
    assert.deepEqual(thinkEvt, {
      type: 'agent_reasoning_delta',
      turn_id: 2,
      delta: 'checking file'
    });

    assert.equal(mapToCodexEvent({
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_delta', delta: '{}' }
    }), null);
  });

  it('maps patch tools (apply_patch, edit, write) to patch_apply_begin/end', () => {
    for (const toolName of ['apply_patch', 'edit', 'write']) {
      const begin = mapToCodexEvent({
        type: 'tool_execution_start',
        toolCallId: `call-${toolName}`,
        toolName,
        args: { path: 'src/app.js', content: 'const token = "Bearer abcdef123456";' }
      }, { turnId: 3 });
      assert.equal(begin.type, 'patch_apply_begin');
      assert.equal(begin.call_id, `call-${toolName}`);
      assert.equal(begin.tool_name, toolName);
      assert.ok(begin.changes['src/app.js']);
      assert.equal(begin.args.content.includes('abcdef123456'), false);

      const end = mapToCodexEvent({
        type: 'tool_execution_end',
        toolCallId: `call-${toolName}`,
        toolName,
        isError: false,
        result: 'Patched successfully with api_key=topsecret999',
        details: { durationMs: 42.6 }
      }, { turnId: 3 });
      assert.equal(end.type, 'patch_apply_end');
      assert.equal(end.call_id, `call-${toolName}`);
      assert.equal(end.isError, false);
      assert.equal(end.success, true);
      assert.equal(end.durationMs, 43);
      assert.equal(end.preview.includes('topsecret999'), false);
      assert.equal(end.preview.includes('[REDACTED]'), true);
      assert.equal(end.summary, end.preview);
    }
  });

  it('maps exec tools (run_command, start_background_command) to exec_command_begin/end', () => {
    for (const toolName of ['run_command', 'start_background_command']) {
      const begin = mapToCodexEvent({
        type: 'tool_execution_start',
        toolCallId: `exec-${toolName}`,
        toolName,
        args: { command: 'echo sk-1234567890abcdef' }
      }, { turnId: 4, cwd: 'D:/work' });
      assert.equal(begin.type, 'exec_command_begin');
      assert.equal(begin.call_id, `exec-${toolName}`);
      assert.equal(begin.cwd, 'D:/work');
      assert.equal(begin.command.includes('sk-1234567890abcdef'), false);

      const end = mapToCodexEvent({
        type: 'tool_execution_end',
        toolCallId: `exec-${toolName}`,
        toolName,
        isError: true,
        result: 'Command failed (exit 2)',
        durationMs: 120,
        details: { exitCode: 2 }
      }, { turnId: 4 });
      assert.equal(end.type, 'exec_command_end');
      assert.equal(end.isError, true);
      assert.equal(end.exit_code, 2);
      assert.equal(end.durationMs, 120);
      assert.equal(end.preview, 'Command failed (exit 2)');
    }
  });

  it('maps MCP tools and generic tools to matching begin/end events', () => {
    const mcpBegin = mapToCodexEvent({
      type: 'tool_execution_start',
      toolCallId: 'mcp-1',
      toolName: 'mcp__docs__search',
      args: { query: 'protocol' }
    });
    assert.equal(mcpBegin.type, 'mcp_tool_call_begin');
    assert.deepEqual(mcpBegin.invocation, {
      server: 'docs',
      tool: 'search',
      arguments: { query: 'protocol' }
    });

    const mcpEnd = mapToCodexEvent({
      type: 'tool_execution_end',
      toolCallId: 'mcp-1',
      toolName: 'mcp__docs__search',
      isError: false,
      result: 'ok',
      durationMs: 15
    });
    assert.equal(mcpEnd.type, 'mcp_tool_call_end');
    assert.deepEqual(mcpEnd.invocation, { server: 'docs', tool: 'search' });
    assert.equal(mcpEnd.durationMs, 15);

    const genericBegin = mapToCodexEvent({
      type: 'tool_execution_start',
      toolCallId: 'g-1',
      toolName: 'read',
      args: { path: 'README.md' }
    });
    assert.equal(genericBegin.type, 'tool_call_begin');

    const genericEnd = mapToCodexEvent({
      type: 'tool_execution_end',
      toolCallId: 'g-1',
      toolName: 'read',
      isError: false,
      result: 'x'.repeat(700)
    });
    assert.equal(genericEnd.type, 'tool_call_end');
    assert.equal(genericEnd.durationMs, null);
    assert.ok(genericEnd.preview.length <= 500);
    assert.ok(genericEnd.preview.endsWith('…'));
  });

  it('maps approval, plan/todo, warning, llm_trace, subagent, and agent_end events', () => {
    const approval = mapToCodexEvent({
      type: 'approval_request',
      requestId: 'req-1',
      toolName: 'run_command',
      command: 'curl -H "Authorization: Bearer abc123secret" https://example.com',
      reason: 'Network command'
    }, { cwd: 'D:/repo', approvalPolicy: 'on-request' });
    assert.equal(approval.type, 'exec_approval_request');
    assert.equal(approval.call_id, 'req-1');
    assert.equal(approval.command.includes('abc123secret'), false);

    const approvalRequired = mapToCodexEvent({
      type: 'approval_required',
      requestId: 'req-2',
      toolName: 'run_command',
      risk: 'high',
      argsPreview: 'rm -rf dist'
    });
    assert.equal(approvalRequired.type, 'exec_approval_request');
    assert.equal(approvalRequired.risk, 'high');

    const plan = mapToCodexEvent({
      type: 'plan_update',
      explanation: 'Ship adapter',
      items: [{ id: '1', status: 'in_progress', content: 'Write code' }]
    });
    assert.equal(plan.type, 'plan_update');
    assert.equal(plan.items.length, 1);

    const todo = mapToCodexEvent({
      type: 'todo_update',
      items: [{ id: 't1', status: 'completed', content: 'Read specs' }]
    });
    assert.equal(todo.type, 'plan_update');
    assert.equal(todo.plan.length, 1);

    const warning = mapToCodexEvent({
      type: 'loop_warning',
      toolName: 'read',
      count: 3,
      reason: 'repeated_call',
      message: 'Repeated call detected'
    });
    assert.equal(warning.type, 'warning');
    assert.equal(warning.count, 3);
    assert.equal(warning.tool_name, 'read');

    // Explicit cachedTokens: 0 must stay 0 with cacheReported: true.
    const traceZero = mapToCodexEvent({
      type: 'llm_trace',
      trace: {
        id: 'tr-1',
        round: 1,
        model: 'gpt-test',
        promptTokens: 100,
        completionTokens: 25,
        cachedTokens: 0,
        cacheReported: true,
        retryCount: 2,
        httpStatus: 429
      }
    });
    assert.equal(traceZero.type, 'token_count');
    assert.equal(traceZero.cachedTokens, 0);
    assert.equal(traceZero.cacheReported, true);
    assert.equal(traceZero.retryCount, 2);
    assert.equal(traceZero.httpStatus, 429);
    assert.equal(traceZero.totalTokens, 125);
    assert.equal(traceZero.info.total_token_usage.cached_input_tokens, 0);

    // Unreported cache (null) must preserve cacheReported: false.
    const traceUnreported = mapToCodexEvent({
      type: 'llm_trace',
      trace: {
        promptTokens: 50,
        completionTokens: 10,
        cachedTokens: null,
        retryCount: 0,
        httpStatus: null
      }
    });
    assert.equal(traceUnreported.cachedTokens, null);
    assert.equal(traceUnreported.cacheReported, false);
    assert.equal(traceUnreported.retryCount, 0);
    assert.equal(traceUnreported.httpStatus, null);

    // Subagent lifecycle
    assert.equal(mapToCodexEvent({ type: 'subagent_start', subagentId: 'sa-1', role: 'research', task: 'check' }).type, 'collab_agent_start');
    assert.equal(mapToCodexEvent({ type: 'subagent_progress', subagentId: 'sa-1', stage: 'tool_start', toolName: 'read', toolCount: 1 }).type, 'collab_agent_progress');
    assert.equal(mapToCodexEvent({ type: 'subagent_end', subagentId: 'sa-1', status: 'done', durationMs: 50, toolCount: 1, summary: 'done', isError: false }).type, 'collab_agent_end');

    // agent_end normal vs aborted vs error
    const completed = mapToCodexEvent({
      type: 'agent_end',
      aborted: false,
      leafId: 'leaf-1',
      limitReached: false,
      limitReason: null
    });
    assert.equal(completed.type, 'task_complete');
    assert.equal(completed.leaf_id, 'leaf-1');

    const aborted = mapToCodexEvent({ type: 'agent_end', aborted: true });
    assert.equal(aborted.type, 'turn_aborted');
    assert.equal(aborted.reason, 'interrupted');
    assert.equal(aborted.aborted, true);

    const errored = mapToCodexEvent({ type: 'agent_end', aborted: false, error: 'boom sk-secret123456' });
    assert.equal(errored.type, 'turn_aborted');
    assert.equal(errored.reason, 'error');
    assert.equal(errored.error.includes('sk-secret123456'), false);
  });

  it('returns null cleanly for unknown or malformed events without throwing', () => {
    assert.equal(mapToCodexEvent({ type: 'some_unknown_event' }), null);
    assert.equal(mapToCodexEvent(null), null);
    assert.equal(mapToCodexEvent(undefined), null);
    assert.equal(mapToCodexEvent('not-an-object'), null);
    assert.equal(mapToCodexEvent([]), null);
    assert.equal(mapToCodexEvent({}), null);
    const throwingObj = Object.defineProperty({}, 'type', {
      get() {
        throw new Error('getter exploded');
      }
    });
    assert.equal(mapToCodexEvent(throwingObj), null);
  });
});

describe('buildRolloutJsonl', () => {
  it('produces valid Codex JSONL with session_meta, turn_context, response_item, event_msg, and redaction', () => {
    const pngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk';
    const jsonl = buildRolloutJsonl(
      {
        id: 'sess-42',
        cwd: 'D:/code/demo',
        mode: 'agent',
        model: 'gpt-5-codex',
        timestamp: '2026-12-25T12:00:00.000Z'
      },
      [
        {
          role: 'user',
          content: `Check Bearer eyJhbGciOi.payload.sig and api_key=MY_SECRET_KEY_99 and image ${pngDataUrl}`,
          attachments: [{ type: 'image', mimeType: 'image/jpeg', data: '/9j/4AAQSkZJRgABAQ==' }]
        },
        {
          role: 'assistant',
          thinking: 'Avoid leaking sk-proj-9876543210abcdef',
          content: 'Running tool with {"api_key":"json_secret_value"}',
          toolCalls: [
            {
              id: 'call-1',
              name: 'run_command',
              arguments: {
                command: 'curl -H "Authorization: Bearer secret_token_xyz" https://api.example.com',
                apiKey: 'should_redact_obj_key'
              }
            }
          ]
        },
        {
          role: 'toolResult',
          toolCallId: 'call-1',
          isError: false,
          content: `Result sk-1234567890abcdef and ${pngDataUrl}`
        },
        {
          type: 'function_call',
          call_id: 'call-2',
          name: 'custom_tool',
          arguments: '{"token":"abc","note":"api_key=another_secret"}'
        },
        {
          type: 'function_call_output',
          call_id: 'call-2',
          output: 'done'
        },
        {
          type: 'llm_trace',
          trace: {
            promptTokens: 100,
            completionTokens: 20,
            cachedTokens: 0,
            cacheReported: true,
            retryCount: 1,
            httpStatus: 200
          }
        }
      ],
      { sandboxMode: 'workspace-write', approvalPolicy: 'on-request' }
    );

    const rawLines = jsonl.split('\n');
    assert.ok(rawLines.length >= 9);
    const parsed = rawLines.map((line) => JSON.parse(line));

    assert.equal(parsed[0].type, 'session_meta');
    assert.deepEqual(parsed[0].payload, {
      id: 'sess-42',
      cwd: 'D:/code/demo',
      mode: 'agent',
      model: 'gpt-5-codex',
      originator: 'Q'
    });

    assert.equal(parsed[1].type, 'turn_context');
    assert.deepEqual(parsed[1].payload, {
      cwd: 'D:/code/demo',
      approval_policy: 'on-request',
      sandbox_policy: { type: 'workspace-write', network_access: false },
      model: 'gpt-5-codex'
    });

    const responseItems = parsed.filter((l) => l.type === 'response_item');
    assert.ok(responseItems.some((l) => l.payload.type === 'message' && l.payload.role === 'user'));
    assert.ok(responseItems.some((l) => l.payload.type === 'reasoning'));
    assert.ok(responseItems.some((l) => l.payload.type === 'message' && l.payload.role === 'assistant'));
    assert.ok(responseItems.some((l) => l.payload.type === 'function_call' && l.payload.call_id === 'call-1'));
    assert.ok(responseItems.some((l) => l.payload.type === 'function_call_output' && l.payload.call_id === 'call-1'));
    assert.ok(responseItems.some((l) => l.payload.type === 'function_call' && l.payload.call_id === 'call-2'));
    assert.ok(responseItems.some((l) => l.payload.type === 'function_call_output' && l.payload.call_id === 'call-2'));

    const eventMsgs = parsed.filter((l) => l.type === 'event_msg');
    assert.ok(eventMsgs.some((l) => l.payload.type === 'token_count' && l.payload.cachedTokens === 0 && l.payload.cacheReported === true));
    assert.ok(eventMsgs.some((l) => l.payload.type === 'task_complete'));

    // Verify zero secret or base64 leakage anywhere in the entire JSONL output.
    for (const leaked of [
      'eyJhbGciOi.payload.sig',
      'MY_SECRET_KEY_99',
      'sk-proj-9876543210abcdef',
      'json_secret_value',
      'secret_token_xyz',
      'should_redact_obj_key',
      'sk-1234567890abcdef',
      'another_secret',
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk',
      '/9j/4AAQSkZJRgABAQ=='
    ]) {
      assert.equal(jsonl.includes(leaked), false, `expected rollout JSONL not to contain ${leaked}`);
    }

    assert.ok(jsonl.includes('[image omitted: image/png]'));
    assert.ok(jsonl.includes('[image omitted: image/jpeg]'));
    assert.ok(jsonl.includes('[REDACTED]'));
  });
});

describe('formatPolicyBadge', () => {
  it('outputs clean labels and risk metadata across modes and policies', () => {
    const safe = formatPolicyBadge({ mode: 'plan', sandboxMode: 'read-only', approvalPolicy: 'untrusted' });
    assert.equal(safe.label, 'Plan · Read-only · Ask Always');
    assert.equal(safe.shortLabel, 'ro/untrusted');
    assert.equal(safe.tone, 'safe');
    assert.equal(safe.readOnly, true);
    assert.equal(safe.requiresApproval, true);

    const caution = formatPolicyBadge({ mode: 'agent', sandboxMode: 'workspace-write', approvalPolicy: 'on-request' });
    assert.equal(caution.label, 'Agent · Workspace Write · On Request');
    assert.equal(caution.shortLabel, 'ws-rw/on-request');
    assert.equal(caution.tone, 'caution');
    assert.equal(caution.readOnly, false);
    assert.equal(caution.requiresApproval, true);

    const danger = formatPolicyBadge({ mode: 'agent', sandboxMode: 'danger-full-access', approvalPolicy: 'never' });
    assert.equal(danger.label, 'Agent · Full Access · No Approval');
    assert.equal(danger.shortLabel, 'full/auto');
    assert.equal(danger.tone, 'danger');
    assert.equal(danger.readOnly, false);
    assert.equal(danger.requiresApproval, false);

    const defaults = formatPolicyBadge({});
    assert.equal(defaults.mode, 'agent');
    assert.equal(defaults.sandboxMode, 'workspace-write');
    assert.equal(defaults.approvalPolicy, 'on-request');
  });
});
