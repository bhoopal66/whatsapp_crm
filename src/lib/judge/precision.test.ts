import { describe, expect, it, vi } from 'vitest';

import { recordJudgeDecision } from './decision';
import { demotionTask, isoWeek, runJevPrecision } from './precision';

const A = '00000000-0000-4000-8000-0000000000a1';
const LEAD = '00000000-0000-4000-8000-0000000000b9';

describe('weekly precision', () => {
  it('raises one task per newly demoted band, for the desk lead', async () => {
    const rpc = vi.fn(async () => ({
      data: [
        {
          account_id: A,
          result: {
            target: 0.98,
            notify: LEAD,
            rows: [],
            demoted: [
              {
                question_id: 'j4_case',
                question_version: 'qs-desk-judge-v1',
                bank_code: 'RAK',
                precision: 0.9,
                strong_total: 30,
              },
            ],
          },
        },
        { account_id: 'other', result: { demoted: [], target: 0.98 } },
      ],
      error: null,
    }));
    const createTask = vi.fn(async () => ({ id: 't', created: true }));
    const now = new Date('2026-11-29T10:00:00Z');
    const out = await runJevPrecision({ rpc } as never, createTask, now);
    expect(rpc).toHaveBeenCalledWith('desk_jev_precision_all', { p_days: 7 });
    expect(out).toEqual({ accounts: 2, demoted: 1, tasks: 1, failed: 0 });
    expect(createTask).toHaveBeenCalledTimes(1);
    const task = (
      createTask.mock.calls[0] as unknown as [unknown, Record<string, unknown>]
    )[1];
    expect(task).toMatchObject({
      accountId: A,
      kind: 'follow_up',
      source: 'automation',
      assignedTo: LEAD,
      sourceRef: `desk_jev:j4_case:qs-desk-judge-v1:RAK:${isoWeek(now)}`,
    });
    expect(String(task.title)).toContain('"case"');
    expect(String(task.note)).toContain('90% of 30');
  });

  it('never throws: a failed read is logged and null', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const rpc = vi.fn(async () => ({ data: null, error: { code: '42883' } }));
    expect(await runJevPrecision({ rpc } as never, vi.fn())).toBeNull();
    err.mockRestore();
  });

  it('a task failure is counted, the rest go on', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const d = {
      question_id: 'j1_kind',
      question_version: 'qs-desk-judge-v1',
      bank_code: '*',
      precision: 0.5,
      strong_total: 20,
    };
    const rpc = vi.fn(async () => ({
      data: [
        {
          account_id: A,
          result: {
            demoted: [d, { ...d, question_id: 'j2_bank' }],
            notify: null,
          },
        },
      ],
      error: null,
    }));
    const createTask = vi
      .fn()
      .mockRejectedValueOnce(new Error('x'))
      .mockResolvedValueOnce({ id: 't', created: true });
    const out = await runJevPrecision({ rpc } as never, createTask);
    expect(out).toMatchObject({ demoted: 2, tasks: 1, failed: 1 });
    err.mockRestore();
  });

  it('names the scope in plain words', () => {
    const t = demotionTask(
      A,
      null,
      {
        question_id: 'j3_doc_type',
        question_version: 'qs-desk-judge-v1',
        bank_code: '*',
        precision: 0.955,
        strong_total: 40,
      },
      0.98,
      new Date('2026-01-01T00:00:00Z')
    );
    expect(t.title).toBe(
      'Jev\'s "document type" suggestions were demoted for all banks'
    );
    expect(t.sourceRef.endsWith(':2026w01')).toBe(true);
  });
});

describe('recordJudgeDecision', () => {
  it('records through 247 and never throws', async () => {
    const ok = vi.fn(async () => ({ data: 3, error: null }));
    await recordJudgeDecision({ rpc: ok } as never, 'u', A, 'i');
    expect(ok).toHaveBeenCalledWith('desk_jev_decide_from_item', {
      p_actor: 'u',
      p_account: A,
      p_item: 'i',
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const bad = vi.fn(async () => {
      throw new Error('db down');
    });
    await expect(
      recordJudgeDecision({ rpc: bad } as never, 'u', A, 'i')
    ).resolves.toBeUndefined();
    err.mockRestore();
  });
});
