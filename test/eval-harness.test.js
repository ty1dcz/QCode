import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  EVAL_TASKS,
  formatEvalReport,
  runEvalSuite
} from '../scripts/eval-harness.mjs';

const EXPECTED_TASK_IDS = [
  'patch_move_refactor',
  'repo_map_java_lookup',
  'exec_policy_safety',
  'output_truncation_log',
  'paired_history_hygiene'
];

describe('Mini Coding Eval Harness', () => {
  it('defines the 5 expected deterministic tasks', () => {
    assert.equal(EVAL_TASKS.length, 5);
    assert.deepEqual(
      EVAL_TASKS.map((t) => t.id),
      EXPECTED_TASK_IDS
    );
  });

  it('runs the full offline eval suite with 5/5 passed (passRate === 1)', async () => {
    const report = await runEvalSuite();

    assert.equal(report.total, 5);
    assert.equal(report.passed, 5);
    assert.equal(report.failed, 0);
    assert.equal(report.passRate, 1);
    assert.ok(Number.isFinite(report.totalDurationMs) && report.totalDurationMs >= 0);
    assert.equal(report.tasks.length, 5);

    for (const task of report.tasks) {
      assert.equal(task.passed, true, `Task ${task.id} failed: ${task.detail}`);
      assert.ok(typeof task.title === 'string' && task.title.length > 0);
      assert.ok(Number.isFinite(task.durationMs) && task.durationMs >= 0);
      assert.ok(typeof task.detail === 'string' && task.detail.length > 0);
    }

    const formatted = formatEvalReport(report);
    assert.ok(formatted.includes('| Task ID | Title | Status | Duration (ms) | Detail |'));
    assert.ok(formatted.includes('Summary: 5/5 passed (100.0%), 0 failed'));
    for (const id of EXPECTED_TASK_IDS) {
      assert.ok(formatted.includes(`\`${id}\``), `Missing task id ${id} in formatted report`);
    }
    assert.equal(formatted.includes('| FAIL |'), false);
  });

  it('supports filtering by taskIds and rejects unknown ids', async () => {
    const filtered = await runEvalSuite({ taskIds: ['exec_policy_safety'] });
    assert.equal(filtered.total, 1);
    assert.equal(filtered.passed, 1);
    assert.equal(filtered.passRate, 1);
    assert.equal(filtered.tasks[0].id, 'exec_policy_safety');

    await assert.rejects(
      () => runEvalSuite({ taskIds: ['nonexistent_task'] }),
      /Unknown eval task id/
    );
  });

  it('escapes pipes and formats failed rows cleanly in formatEvalReport()', () => {
    const markdown = formatEvalReport({
      total: 2,
      passed: 1,
      failed: 1,
      passRate: 0.5,
      totalDurationMs: 12.34,
      nodeVersion: process.version,
      platform: `${process.platform}/${process.arch}`,
      tasks: [
        { id: 'ok_task', title: 'Passing Task', passed: true, durationMs: 3.1, detail: 'all good' },
        { id: 'bad_task', title: 'Failing Task', passed: false, durationMs: 9.24, detail: 'mismatch a | b\nline2' }
      ]
    });

    assert.ok(markdown.includes('| `ok_task` | Passing Task | PASS | 3.10 | all good |'));
    assert.ok(markdown.includes('| `bad_task` | Failing Task | FAIL | 9.24 | mismatch a \\| b line2 |'));
    assert.ok(markdown.includes('Summary: 1/2 passed (50.0%), 1 failed, total 12.34 ms'));
  });
});
