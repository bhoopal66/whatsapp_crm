import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  DOC_FILE_EXTENSIONS,
  fileKind,
  readOne,
  runDocReadingTick,
  type ClaimedReading,
  type DocReadingPorts,
  type JudgeOutcome,
} from './tick';
import type { Readability } from '@/lib/typesafe/questions/doc-read';

const EID_TEXT =
  'Resident Identity Card\nID Number 784-1985-1234567-1\nName: Ahmed Ali\nNationality: Egypt\nExpiry Date 12/05/2028';

function item(over: Partial<ClaimedReading> = {}): ClaimedReading {
  return {
    id: 'r1',
    account_id: 'acc',
    document_id: 'doc',
    attempts: 1,
    claimed_at: '2026-12-01T10:00:00.000Z',
    kind: 'image',
    mime: 'image/jpeg',
    original_name: null,
    source: 'chat',
    media_url:
      'https://x/storage/v1/object/public/chat-media/account-acc/inbound/a.jpg',
    storage_bucket: null,
    storage_path: null,
    sha256: null,
    enabled: true,
    ai_vision: false,
    enhance: false,
    enhance_creativity: 1,
    enhance_factor: 2,
    ...over,
  };
}

const judged = (readability: Readability, p = 0.9): JudgeOutcome => ({
  kind: 'judged',
  judgment: { readability, p, typeIndex: 0, pType: 0.9 },
});

function ports(over: Partial<DocReadingPorts> = {}): DocReadingPorts & {
  settled: unknown[][];
} {
  const settled: unknown[][] = [];
  const p: DocReadingPorts = {
    claim: vi.fn(async () => [item()]),
    settle: vi.fn(async (...args) => {
      settled.push(args);
    }),
    readBytes: vi.fn(async () => ({
      kind: 'bytes' as const,
      bytes: new Uint8Array([1, 2, 3]),
    })),
    pdfText: vi.fn(async () => ({ ok: true as const, text: EID_TEXT })),
    ocr: vi.fn(async () => ({ ok: true as const, text: EID_TEXT })),
    jevAvailable: vi.fn(() => true),
    judge: vi.fn(async () => judged('readable')),
    vision: vi.fn(async () => ({ ok: true as const, text: EID_TEXT })),
    enhanceConfigured: vi.fn(() => true),
    enhance: vi.fn(async () => ({
      ok: true as const,
      png: new Uint8Array([9, 9]),
    })),
    storeEnhanced: vi.fn(
      async (i) => `account-${i.account_id}/doc-enhanced/${i.document_id}.png`
    ),
    now: vi.fn(() => 0),
    ...over,
  };
  return Object.assign(p, { settled });
}

describe('fileKind', () => {
  it('knows PDFs and pictures, by type or by name', () => {
    expect(fileKind('application/pdf', null, 'document')).toBe('pdf');
    expect(fileKind('image/png', null, 'image')).toBe('image');
    expect(fileKind(null, 'scan.PDF', 'document')).toBe('pdf');
    expect(fileKind('application/octet-stream', 'a.jpeg', null)).toBe('image');
    expect(fileKind(null, null, 'image')).toBe('image');
    expect(fileKind('text/plain', 'a.txt', 'document')).toBeNull();
    expect(fileKind('image/svg+xml', null, 'image')).toBeNull();
  });
});

describe('readOne', () => {
  it('skips a workspace that switched reading off and an unsupported type', async () => {
    const p = ports();
    expect((await readOne(p, item({ enabled: false }))).result).toMatchObject({
      status: 'skipped',
      reason: 'off',
    });
    expect(
      (await readOne(p, item({ mime: 'text/plain', kind: 'document' }))).result
    ).toMatchObject({ status: 'skipped', reason: 'unsupported_type' });
    expect(p.readBytes).not.toHaveBeenCalled();
  });

  it('reads a clear picture with Tesseract and stops there', async () => {
    const p = ports();
    const r = await readOne(p, item({ ai_vision: true, enhance: true }));
    expect(r.outcome).toBe('done');
    expect(r.result).toMatchObject({
      status: 'read',
      engine: 'tesseract',
      enhanced: false,
      doc_type: 'emirates_id',
      missing_fields: [],
      readability: 'readable',
    });
    expect(r.result!.fields.id_number).toBe('784-1985-1234567-1');
    expect(p.vision).not.toHaveBeenCalled();
    expect(p.enhance).not.toHaveBeenCalled();
  });

  it('reads a PDF text layer and never escalates it', async () => {
    const p = ports({ judge: vi.fn(async () => judged('partly')) });
    const r = await readOne(
      p,
      item({
        mime: 'application/pdf',
        kind: 'document',
        ai_vision: true,
        enhance: true,
      })
    );
    expect(r.result).toMatchObject({ status: 'partly', engine: 'text_layer' });
    expect(p.ocr).not.toHaveBeenCalled();
    expect(p.vision).not.toHaveBeenCalled();
  });

  it('marks a scanned PDF skipped as unreadable_scan', async () => {
    const p = ports({
      pdfText: vi.fn(async () => ({
        ok: false as const,
        reason: 'scanned' as const,
      })),
    });
    const r = await readOne(p, item({ mime: 'application/pdf' }));
    expect(r.result).toMatchObject({
      status: 'skipped',
      reason: 'unreadable_scan',
    });
  });

  it('keeps the text unjudged and does not escalate without Jev', async () => {
    const p = ports({ jevAvailable: vi.fn(() => false) });
    const r = await readOne(p, item({ ai_vision: true, enhance: true }));
    expect(r.result).toMatchObject({ status: 'unjudged', reason: 'no_jev' });
    expect(p.judge).not.toHaveBeenCalled();
    expect(p.vision).not.toHaveBeenCalled();
    expect(p.enhance).not.toHaveBeenCalled();
  });

  it('does not escalate when Jev fails', async () => {
    const p = ports({
      judge: vi.fn(async () => ({ kind: 'failed' as const })),
    });
    const r = await readOne(p, item({ ai_vision: true, enhance: true }));
    expect(r.result).toMatchObject({
      status: 'unjudged',
      reason: 'jev_failed',
    });
    expect(p.vision).not.toHaveBeenCalled();
  });

  it('does not escalate on an unsure readable, nor accept it as read', async () => {
    const p = ports({ judge: vi.fn(async () => judged('readable', 0.5)) });
    const r = await readOne(p, item());
    expect(r.result).toMatchObject({ status: 'partly' });
  });

  it('tries AI vision when Tesseract is not readable, and keeps the better text', async () => {
    const judge = vi
      .fn<DocReadingPorts['judge']>()
      .mockResolvedValueOnce(judged('unreadable'))
      .mockResolvedValueOnce(judged('readable'));
    const p = ports({
      judge,
      ocr: vi.fn(async () => ({
        ok: true as const,
        text: 'Emirates ID ~~ ##',
      })),
    });
    const r = await readOne(p, item({ ai_vision: true, enhance: true }));
    expect(r.result).toMatchObject({
      status: 'read',
      engine: 'ai_vision',
      enhanced: false,
    });
    expect(r.result!.passes).toHaveLength(2);
    expect(p.enhance).not.toHaveBeenCalled();
  });

  it('marks text from an enhanced copy needs_check, and stores the copy', async () => {
    const judge = vi
      .fn<DocReadingPorts['judge']>()
      .mockResolvedValueOnce(judged('unreadable'))
      .mockResolvedValueOnce(judged('readable'));
    const ocr = vi
      .fn<DocReadingPorts['ocr']>()
      .mockResolvedValueOnce({ ok: true, text: 'Emirates ID ~~' })
      .mockResolvedValueOnce({ ok: true, text: EID_TEXT });
    const p = ports({ judge, ocr });
    const r = await readOne(
      p,
      item({ enhance: true, enhance_factor: 4, enhance_creativity: 0 })
    );
    expect(p.enhance).toHaveBeenCalledWith(expect.any(Uint8Array), {
      factor: 4,
      creativity: 0,
      mime: 'image/jpeg',
    });
    expect(r.result).toMatchObject({
      status: 'needs_check',
      enhanced: true,
      enhanced_path: 'account-acc/doc-enhanced/doc.png',
    });
  });

  it('is unreadable when the enhanced copy is unreadable too', async () => {
    const p = ports({ judge: vi.fn(async () => judged('unreadable')) });
    const r = await readOne(p, item({ enhance: true, ai_vision: true }));
    expect(r.result).toMatchObject({
      status: 'unreadable',
      enhanced_path: 'account-acc/doc-enhanced/doc.png',
    });
    // Original, vision, enhanced Tesseract, enhanced vision.
    expect(r.result!.passes).toHaveLength(4);
  });

  it('says why enhancement did not run', async () => {
    const p = ports({
      judge: vi.fn(async () => judged('partly')),
      enhanceConfigured: vi.fn(() => false),
    });
    const r = await readOne(p, item({ enhance: true }));
    expect(r.result).toMatchObject({
      status: 'partly',
      reason: 'enhance_not_configured',
    });
    const q = ports({
      judge: vi.fn(async () => judged('partly')),
      enhance: vi.fn(async () => ({
        ok: false as const,
        reason: 'busy' as const,
      })),
    });
    expect((await readOne(q, item({ enhance: true }))).result).toMatchObject({
      reason: 'enhance_busy',
    });
  });

  it('retries what is ours and fails what is the file', async () => {
    expect(
      await readOne(
        ports({
          readBytes: vi.fn(async () => ({ kind: 'unavailable' as const })),
        }),
        item()
      )
    ).toMatchObject({ outcome: 'retry', error: 'storage_unavailable' });
    expect(
      await readOne(
        ports({
          readBytes: vi.fn(async () => ({ kind: 'mismatch' as const })),
        }),
        item()
      )
    ).toMatchObject({ outcome: 'failed', error: 'hash_mismatch' });
    expect(
      await readOne(
        ports({
          ocr: vi.fn(async () => ({
            ok: false as const,
            reason: 'too_large' as const,
          })),
        }),
        item()
      )
    ).toMatchObject({ outcome: 'failed', error: 'image_too_large' });
    expect(
      await readOne(
        ports({
          ocr: vi.fn(async () => ({
            ok: false as const,
            reason: 'timeout' as const,
          })),
        }),
        item()
      )
    ).toMatchObject({ outcome: 'retry', error: 'timeout' });
  });

  it('judges empty text unreadable without asking Jev', async () => {
    const p = ports({
      ocr: vi.fn(async () => ({ ok: true as const, text: '  ' })),
    });
    const r = await readOne(p, item());
    expect(p.judge).not.toHaveBeenCalled();
    expect(r.result).toMatchObject({ status: 'unreadable', text: null });
  });
});

describe('runDocReadingTick', () => {
  it('settles every claimed item with what was read', async () => {
    const p = ports({
      claim: vi.fn(async () => [item(), item({ id: 'r2', enabled: false })]),
    });
    const out = await runDocReadingTick(p);
    expect(out).toEqual({
      claimed: 2,
      settled: { read: 1, skipped: 1 },
      stoppedEarly: false,
    });
    expect(p.settled.map((s) => (s[0] as ClaimedReading).id)).toEqual([
      'r1',
      'r2',
    ]);
  });

  it('starts nothing past the deadline', async () => {
    let t = 0;
    const p = ports({
      claim: vi.fn(async () => [item(), item({ id: 'r2' })]),
      now: vi.fn(() => t),
      ocr: vi.fn(async () => {
        t = 50_000;
        return { ok: true as const, text: EID_TEXT };
      }),
    });
    const out = await runDocReadingTick(p);
    expect(out.stoppedEarly).toBe(true);
    // The second was never started: handed back, its attempt returned.
    expect(p.settled.map((s) => [(s[0] as ClaimedReading).id, s[1]])).toEqual([
      ['r1', 'done'],
      ['r2', 'release'],
    ]);
    expect(p.ocr).toHaveBeenCalledTimes(1);
  });

  it('never throws: a failed claim reads nothing, a thrown read retries', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(
      await runDocReadingTick(
        ports({
          claim: vi.fn(async () => {
            throw new Error('down');
          }),
        })
      )
    ).toEqual({ claimed: 0, settled: {}, stoppedEarly: false });
    const p = ports({
      readBytes: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    const out = await runDocReadingTick(p);
    expect(out.settled).toEqual({ retry: 1 });
    expect(p.settled[0]!.slice(1)).toEqual(['retry', null, 'error']);
    quiet.mockRestore();
  });
});

describe('kinds offered to Jev', () => {
  it('offers every kind when the rules found none, and takes Jev’s pick', async () => {
    const judge = vi.fn<DocReadingPorts['judge']>(async () => ({
      kind: 'judged',
      judgment: { readability: 'readable', p: 0.9, typeIndex: 1, pType: 0.8 },
    }));
    const p = ports({
      judge,
      ocr: vi.fn(async () => ({ ok: true as const, text: 'SMITH JOHN 2030' })),
    });
    const r = await readOne(p, item());
    expect(judge.mock.calls[0]![0].candidates).toHaveLength(5);
    expect(r.result).toMatchObject({ doc_type: 'passport', p_doc_type: 0.8 });
  });

  it('keeps no kind when the rules found none and Jev is unsure', async () => {
    const p = ports({
      judge: vi.fn(async () => ({
        kind: 'judged' as const,
        judgment: {
          readability: 'readable' as const,
          p: 0.9,
          typeIndex: 0,
          pType: 0.4,
        },
      })),
      ocr: vi.fn(async () => ({ ok: true as const, text: 'hello there' })),
    });
    expect((await readOne(p, item())).result).toMatchObject({
      doc_type: null,
      missing_fields: [],
    });
  });
});

describe('the review fixes', () => {
  it('keeps enhanced text needs_check when Jev fails on the enhanced pass', async () => {
    const judge = vi
      .fn<DocReadingPorts['judge']>()
      .mockResolvedValueOnce(judged('unreadable'))
      .mockResolvedValueOnce({ kind: 'failed' });
    const ocr = vi
      .fn<DocReadingPorts['ocr']>()
      .mockResolvedValueOnce({ ok: true, text: 'Emirates ID ~~' })
      .mockResolvedValueOnce({ ok: true, text: EID_TEXT });
    const r = await readOne(ports({ judge, ocr }), item({ enhance: true }));
    expect(r.result).toMatchObject({ status: 'needs_check', enhanced: true });
  });

  it('reads the enhanced copy with the larger limits, and says why it failed', async () => {
    const ocr = vi
      .fn<DocReadingPorts['ocr']>()
      .mockResolvedValueOnce({ ok: true, text: 'Emirates ID ~~' })
      .mockResolvedValueOnce({ ok: false, reason: 'too_large' });
    const p = ports({ judge: vi.fn(async () => judged('partly')), ocr });
    const r = await readOne(p, item({ enhance: true }));
    expect(ocr.mock.calls[1]![1]).toEqual({ enhanced: true });
    expect(r.result).toMatchObject({
      status: 'partly',
      reason: 'enhanced_ocr_too_large',
    });
  });

  it('sends Jev the values it found, to be masked', async () => {
    const judge = vi.fn<DocReadingPorts['judge']>(async () =>
      judged('readable')
    );
    await readOne(ports({ judge }), item());
    expect(judge.mock.calls[0]![0].values).toEqual(
      expect.arrayContaining(['784-1985-1234567-1', 'Ahmed Ali', 'Egypt'])
    );
  });

  it('queues the same octet-stream files as 386 (one extension list)', () => {
    const sql = readFileSync(
      join(process.cwd(), 'supabase/migrations/386_doc_reading.sql'),
      'utf8'
    );
    expect(sql).toContain(`'\\.(${DOC_FILE_EXTENSIONS})$'`);
    expect(fileKind('application/octet-stream', 'scan.webp', 'document')).toBe(
      'image'
    );
  });
});
