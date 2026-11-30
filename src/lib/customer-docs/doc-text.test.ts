import { existsSync } from 'node:fs';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import sharp from 'sharp';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  extractDocText,
  imageDimensions,
  makeRun,
  ocrImage,
  ocrPdfFirstPage,
  pdfText,
  sniffKind,
  type FileKind,
  type Run,
  type RunResult,
} from './doc-text';

const enc = new TextEncoder();

function bytes(...parts: (string | number[] | Uint8Array)[]): Uint8Array {
  const chunks = parts.map((p) =>
    typeof p === 'string' ? enc.encode(p) : Uint8Array.from(p)
  );
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

const be32 = (n: number) => [
  (n >>> 24) & 0xff,
  (n >>> 16) & 0xff,
  (n >>> 8) & 0xff,
  n & 0xff,
];
const be16 = (n: number) => [(n >>> 8) & 0xff, n & 0xff];

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function pngHeader(width: number, height: number): Uint8Array {
  return bytes(
    PNG_SIG,
    be32(13),
    'IHDR',
    be32(width),
    be32(height),
    [8, 0, 0, 0, 0],
    [0, 0, 0, 0]
  );
}

// A marker segment: FF <marker> <length incl. itself> <payload>.
function segment(marker: number, payload: number[]): number[] {
  return [0xff, marker, ...be16(payload.length + 2), ...payload];
}

function sof(marker: number, width: number, height: number): number[] {
  return segment(marker, [8, ...be16(height), ...be16(width), 1, 1, 0x11, 0]);
}

const JFIF = segment(0xe0, [
  ...enc.encode('JFIF\0'),
  1,
  1,
  0,
  0,
  1,
  0,
  1,
  0,
  0,
]);

const SAMPLES: Record<FileKind, Uint8Array> = {
  pdf: bytes('%PDF-1.7\n%\xe2\xe3\n1 0 obj\n'),
  jpeg: bytes([0xff, 0xd8], JFIF, sof(0xc0, 640, 480)),
  png: pngHeader(800, 600),
  webp: bytes('RIFF', [0x24, 0, 0, 0], 'WEBPVP8 '),
  tiff: bytes([0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0]),
  bmp: bytes('BM', [0x36, 0, 0, 0, 0, 0, 0, 0, 0x36, 0, 0, 0], [40, 0, 0, 0]),
  gif: bytes('GIF89a', [1, 0, 1, 0]),
};
// Only these two have a header imageDimensions reads, so only they are OCR'd.
const IMAGE_KINDS = ['jpeg', 'png'] as const;
const UNSIZED_KINDS = ['webp', 'tiff', 'bmp', 'gif'] as const;

type Call = {
  cmd: string;
  args: readonly string[];
  input: Uint8Array;
  opts: { timeoutMs: number; maxOutputBytes: number };
};

const ok = (out: string | Uint8Array): RunResult => ({
  ok: true,
  stdout: typeof out === 'string' ? enc.encode(out) : out,
});
const failed: RunResult = { ok: false, reason: 'failed' };

function fakeRun(answers: Partial<Record<string, RunResult>>) {
  const calls: Call[] = [];
  const run: Run = async (cmd, args, input, opts) => {
    calls.push({ cmd, args, input, opts });
    const answer = answers[cmd];
    if (!answer) throw new Error(`unexpected command ${cmd}`);
    return answer;
  };
  return { run, calls };
}

const LONG_TEXT =
  'TRADE LICENSE\nDepartment of Economic Development, Dubai\nLicence No 123';
const PAGE_PNG = pngHeader(1700, 2400);

const PDFTOTEXT_ARGS = ['-f', '1', '-l', '3', '-enc', 'UTF-8', '-q', '-', '-'];
const PDFTOPPM_ARGS = [
  '-f',
  '1',
  '-l',
  '1',
  '-scale-to',
  '2400',
  '-gray',
  '-png',
  '-q',
  '-',
];
const TESSERACT_ARGS = ['stdin', 'stdout', '-l', 'eng+ara'];

describe('extractDocText', () => {
  it('returns a PDF text layer with enough letters, without OCR', async () => {
    const { run, calls } = fakeRun({ pdftotext: ok(`  ${LONG_TEXT}\n\f`) });
    const result = await extractDocText(SAMPLES.pdf, { run });
    expect(result).toEqual({ text: LONG_TEXT, source: 'pdf-text' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      cmd: 'pdftotext',
      args: PDFTOTEXT_ARGS,
      input: SAMPLES.pdf,
      opts: { timeoutMs: 20_000, maxOutputBytes: 2 * 1024 * 1024 },
    });
  });

  it('counts Arabic letters as letters', async () => {
    const arabic = 'رخصة تجارية دائرة التنمية الاقتصادية دبي الإمارات';
    const { run, calls } = fakeRun({ pdftotext: ok(arabic) });
    expect(await extractDocText(SAMPLES.pdf, { run })).toEqual({
      text: arabic,
      source: 'pdf-text',
    });
    expect(calls).toHaveLength(1);
  });

  it('OCRs page 1 of a scanned PDF: pdftoppm into tesseract', async () => {
    const { run, calls } = fakeRun({
      pdftotext: ok('Page 1 of 1\n'),
      pdftoppm: ok(PAGE_PNG),
      tesseract: ok('TRADE LICENSE\n'),
    });
    const result = await extractDocText(SAMPLES.pdf, { run });
    expect(result).toEqual({ text: 'TRADE LICENSE', source: 'ocr' });
    expect(calls.map((c) => c.cmd)).toEqual([
      'pdftotext',
      'pdftoppm',
      'tesseract',
    ]);
    expect(calls[1]).toMatchObject({
      args: PDFTOPPM_ARGS,
      input: SAMPLES.pdf,
      opts: { timeoutMs: 30_000, maxOutputBytes: 40 * 1024 * 1024 },
    });
    expect(calls[2]).toMatchObject({
      args: TESSERACT_ARGS,
      input: PAGE_PNG,
      opts: { timeoutMs: 60_000, maxOutputBytes: 1024 * 1024 },
    });
  });

  it('OCRs a PDF whose text layer failed', async () => {
    const { run } = fakeRun({
      pdftotext: failed,
      pdftoppm: ok(PAGE_PNG),
      tesseract: ok('EMIRATES ID'),
    });
    expect(await extractDocText(SAMPLES.pdf, { run })).toEqual({
      text: 'EMIRATES ID',
      source: 'ocr',
    });
  });

  it('keeps a short text layer when OCR finds nothing', async () => {
    const { run } = fakeRun({
      pdftotext: ok('Page 1'),
      pdftoppm: ok(PAGE_PNG),
      tesseract: ok(' \n'),
    });
    expect(await extractDocText(SAMPLES.pdf, { run })).toEqual({
      text: 'Page 1',
      source: 'pdf-text',
    });
  });

  it.each([
    ['pdftotext and pdftoppm fail', { pdftotext: failed, pdftoppm: failed }],
    [
      'tesseract fails on the page',
      { pdftotext: ok(' '), pdftoppm: ok(PAGE_PNG), tesseract: failed },
    ],
    [
      'pdftoppm times out',
      {
        pdftotext: failed,
        pdftoppm: { ok: false, reason: 'timeout' } as RunResult,
      },
    ],
    ['the tools are missing', { pdftotext: { ok: false, reason: 'missing' } }],
  ] as [string, Partial<Record<string, RunResult>>][])(
    'gives null for a PDF when %s',
    async (_name, answers) => {
      const { run } = fakeRun(answers);
      expect(await extractDocText(SAMPLES.pdf, { run })).toBeNull();
    }
  );

  it('never calls tesseract when pdftoppm renders nothing', async () => {
    const { run, calls } = fakeRun({
      pdftotext: ok(''),
      pdftoppm: ok(new Uint8Array(0)),
      tesseract: ok('should not be read'),
    });
    expect(await extractDocText(SAMPLES.pdf, { run })).toBeNull();
    expect(calls.map((c) => c.cmd)).toEqual(['pdftotext', 'pdftoppm']);
  });

  it.each(IMAGE_KINDS)('OCRs a %s image', async (kind) => {
    const { run, calls } = fakeRun({ tesseract: ok('PASSPORT\n') });
    expect(await extractDocText(SAMPLES[kind], { run })).toEqual({
      text: 'PASSPORT',
      source: 'ocr',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      cmd: 'tesseract',
      args: TESSERACT_ARGS,
      input: SAMPLES[kind],
    });
  });

  it.each(UNSIZED_KINDS)(
    'never sends a %s image to tesseract: its size is unknown',
    async (kind) => {
      const { run, calls } = fakeRun({ tesseract: ok('x') });
      expect(await extractDocText(SAMPLES[kind], { run })).toBeNull();
      expect(await ocrImage(SAMPLES[kind], { run })).toBeNull();
      expect(calls).toHaveLength(0);
    }
  );

  it.each([
    ['tesseract fails', failed],
    ['tesseract reads only whitespace', ok('  \n\f')],
    ['tesseract output is too large', { ok: false, reason: 'too-large' }],
  ] as [string, RunResult][])(
    'gives null for an image when %s',
    async (_name, answer) => {
      const { run } = fakeRun({ tesseract: answer });
      expect(await extractDocText(SAMPLES.png, { run })).toBeNull();
    }
  );

  it.each([
    ['a zip (docx, xlsx)', bytes('PK', [3, 4, 20, 0, 0, 0])],
    ['a HEIC photo', bytes([0, 0, 0, 0x18], 'ftypheic', [0, 0, 0, 0])],
    ['plain text', bytes('hello there, this is not a document')],
    ['an empty file', new Uint8Array(0)],
  ])('gives null for %s without running anything', async (_name, input) => {
    const { run, calls } = fakeRun({});
    expect(await extractDocText(input, { run })).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('never sends an image over 25 MB to tesseract', async () => {
    const big = new Uint8Array(25 * 1024 * 1024 + 1);
    big.set(SAMPLES.jpeg);
    const { run, calls } = fakeRun({ tesseract: ok('x') });
    expect(await extractDocText(big, { run })).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('never sends a decompression bomb to tesseract', async () => {
    const { run, calls } = fakeRun({ tesseract: ok('x') });
    // 10,000 x 5,000 = 50 million pixels declared in a 33-byte file.
    expect(await extractDocText(pngHeader(10_000, 5_000), { run })).toBeNull();
    expect(
      await extractDocText(
        bytes([0xff, 0xd8], JFIF, sof(0xc2, 65_000, 65_000)),
        { run }
      )
    ).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('OCRs an image of exactly 40 million pixels', async () => {
    const { run, calls } = fakeRun({ tesseract: ok('x') });
    expect(await extractDocText(pngHeader(8_000, 5_000), { run })).toEqual({
      text: 'x',
      source: 'ocr',
    });
    expect(calls).toHaveLength(1);
  });

  it('resolves to null when the run itself throws', async () => {
    const run: Run = async () => {
      throw new Error('boom');
    };
    await expect(extractDocText(SAMPLES.pdf, { run })).resolves.toBeNull();
    await expect(extractDocText(SAMPLES.png, { run })).resolves.toBeNull();
  });
});

describe('ocrLangs', () => {
  it.each([
    'eng; rm -rf /',
    '',
    'ENG',
    '-l',
    'eng+',
    '+ara',
    'eng ara',
    '../eng',
  ])('falls back to eng+ara for %j', async (ocrLangs) => {
    const { run, calls } = fakeRun({ tesseract: ok('x') });
    await ocrImage(SAMPLES.png, { run, ocrLangs });
    expect(calls[0].args).toEqual(TESSERACT_ARGS);
  });

  it('passes a valid list through', async () => {
    const { run, calls } = fakeRun({
      pdftoppm: ok(PAGE_PNG),
      tesseract: ok('x'),
    });
    await ocrPdfFirstPage(SAMPLES.pdf, { run, ocrLangs: 'eng+chi_sim' });
    expect(calls[1].args).toEqual(['stdin', 'stdout', '-l', 'eng+chi_sim']);
  });
});

describe('psm', () => {
  it('adds --psm after -l for an image', async () => {
    const { run, calls } = fakeRun({ tesseract: ok('x') });
    await ocrImage(SAMPLES.png, { run, ocrLangs: 'eng', psm: 1 });
    expect(calls[0].args).toEqual([
      'stdin',
      'stdout',
      '-l',
      'eng',
      '--psm',
      '1',
    ]);
  });

  it('adds --psm for a PDF page and through extractDocText', async () => {
    const { run, calls } = fakeRun({
      pdftotext: ok(' '),
      pdftoppm: ok(PAGE_PNG),
      tesseract: ok('x'),
    });
    await ocrPdfFirstPage(SAMPLES.pdf, { run, psm: 0 });
    await extractDocText(SAMPLES.pdf, { run, psm: 13 });
    const tess = calls.filter((c) => c.cmd === 'tesseract');
    expect(tess.map((c) => c.args)).toEqual([
      ['stdin', 'stdout', '-l', 'eng+ara', '--psm', '0'],
      ['stdin', 'stdout', '-l', 'eng+ara', '--psm', '13'],
    ]);
  });

  it('adds nothing without a psm', async () => {
    const { run, calls } = fakeRun({ tesseract: ok('x') });
    await ocrImage(SAMPLES.png, { run });
    expect(calls[0].args).toEqual(TESSERACT_ARGS);
  });

  it.each([14, -1, 2.5, Number.NaN, '3', null])(
    'ignores the invalid psm %j',
    async (psm) => {
      const { run, calls } = fakeRun({ tesseract: ok('x') });
      await ocrImage(SAMPLES.png, { run, psm: psm as unknown as number });
      expect(calls[0].args).toEqual(TESSERACT_ARGS);
    }
  );
});

describe('pdfText', () => {
  it('decodes UTF-8 without failing on a stray byte', async () => {
    const { run } = fakeRun({
      pdftotext: ok(bytes('Dubai ', [0xff], ' دبي')),
    });
    expect(await pdfText(SAMPLES.pdf, { run })).toBe('Dubai � دبي');
  });
});

describe('sniffKind', () => {
  it.each(Object.keys(SAMPLES) as FileKind[])('knows %s', (kind) => {
    expect(sniffKind(SAMPLES[kind])).toBe(kind);
  });

  it('finds a PDF header behind leading junk in the first 1024 bytes', () => {
    expect(sniffKind(bytes('\r\n\r\n', '%PDF-1.4'))).toBe('pdf');
    const late = new Uint8Array(1100);
    late.set(enc.encode('%PDF-1.4'), 1050);
    expect(sniffKind(late)).toBeNull();
  });

  it.each([
    ['BM followed by text', bytes('BMW is a car maker, not a bitmap')],
    ['RIFF that is not WEBP', bytes('RIFF', [0, 0, 0, 0], 'WAVEfmt ')],
    ['a truncated PNG signature', bytes(PNG_SIG.slice(0, 4))],
    ['GIF without a version', bytes('GIF8')],
    ['two bytes of JPEG', bytes([0xff, 0xd8])],
  ])('refuses %s', (_name, input) => {
    expect(sniffKind(input)).toBeNull();
  });
});

describe('imageDimensions', () => {
  it('reads a PNG IHDR', () => {
    expect(imageDimensions(pngHeader(800, 600))).toEqual({
      width: 800,
      height: 600,
    });
    expect(imageDimensions(pngHeader(3_000_000_000, 2))).toEqual({
      width: 3_000_000_000,
      height: 2,
    });
  });

  it('reads a baseline JPEG (SOF0)', () => {
    expect(imageDimensions(SAMPLES.jpeg)).toEqual({ width: 640, height: 480 });
  });

  it('reads a progressive JPEG (SOF2) after APP, DQT and DHT segments', () => {
    const jpeg = bytes(
      [0xff, 0xd8],
      segment(0xe1, [...enc.encode('Exif\0\0'), 0, 0, 0, 0]),
      segment(0xe2, [1, 2, 3]),
      [0xff], // a fill byte before the next marker
      segment(0xdb, [0, ...new Array<number>(64).fill(1)]),
      segment(0xc4, [0, ...new Array<number>(16).fill(0)]),
      sof(0xc2, 4032, 3024)
    );
    expect(imageDimensions(jpeg)).toEqual({ width: 4032, height: 3024 });
  });

  it.each([
    ['a truncated PNG', pngHeader(800, 600).subarray(0, 20)],
    ['a PNG without IHDR first', bytes(PNG_SIG, be32(13), 'tEXt', be32(1))],
    ['a JPEG cut inside a segment', bytes([0xff, 0xd8], JFIF.slice(0, 6))],
    [
      'a JPEG cut inside the frame header',
      bytes([0xff, 0xd8], sof(0xc0, 640, 480).slice(0, 7)),
    ],
    ['a JPEG that scans before any frame', bytes([0xff, 0xd8], [0xff, 0xda])],
    ['a JPEG with a broken marker', bytes([0xff, 0xd8, 0x00, 0xc0])],
    ['a JPEG of height zero', bytes([0xff, 0xd8], sof(0xc0, 640, 0))],
    ['a GIF', SAMPLES.gif],
    ['nothing', new Uint8Array(0)],
  ])('gives null for %s', (_name, input) => {
    expect(imageDimensions(input)).toBeNull();
  });
});

describe('makeRun', () => {
  const run = makeRun();
  const quick = { timeoutMs: 10_000, maxOutputBytes: 10 * 1024 * 1024 };

  afterEach(() => {
    delete process.env.DOC_TEXT_SENTINEL;
  });

  it('round-trips stdin to stdout through cat', async () => {
    const input = new Uint8Array(200_000);
    for (let i = 0; i < input.length; i++) input[i] = (i * 31) & 0xff;
    const result = await run('cat', [], input, quick);
    expect(result.ok).toBe(true);
    if (result.ok) expect(Buffer.from(result.stdout).equals(input)).toBe(true);
  });

  it('kills a child whose output passes the cap', async () => {
    const result = await run(
      'head',
      ['-c', '5000000', '/dev/zero'],
      new Uint8Array(0),
      { timeoutMs: 10_000, maxOutputBytes: 1000 }
    );
    expect(result).toEqual({ ok: false, reason: 'too-large' });
  });

  it('kills a child that outlives its timeout', async () => {
    const started = Date.now();
    const result = await run('sleep', ['30'], new Uint8Array(0), {
      timeoutMs: 300,
      maxOutputBytes: 1000,
    });
    expect(result).toEqual({ ok: false, reason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('reports a missing binary', async () => {
    expect(
      await run('doc-text-no-such-tool', [], new Uint8Array(0), quick)
    ).toEqual({ ok: false, reason: 'missing' });
  });

  it('reports a non-zero exit and a death by signal as failed', async () => {
    expect(await run('false', [], new Uint8Array(0), quick)).toEqual({
      ok: false,
      reason: 'failed',
    });
    expect(
      await run('sh', ['-c', 'kill -KILL $$'], new Uint8Array(0), quick)
    ).toEqual({ ok: false, reason: 'failed' });
  });

  it('survives a child that never reads its 5 MB of stdin', async () => {
    const result = await run(
      'true',
      [],
      new Uint8Array(5 * 1024 * 1024),
      quick
    );
    expect(result.ok).toBe(true);
  });

  it('gives the child only the fixed environment', async () => {
    process.env.DOC_TEXT_SENTINEL = 'x';
    const result = await run('env', [], new Uint8Array(0), quick);
    expect(result.ok).toBe(true);
    const out = result.ok ? new TextDecoder().decode(result.stdout) : '';
    expect(out).toContain('OMP_THREAD_LIMIT=1');
    expect(out).not.toContain('DOC_TEXT_SENTINEL');
    expect(out).not.toMatch(/SUPABASE_/);
    expect(out.trim().split('\n').sort()).toEqual([
      'LANG=C.UTF-8',
      'OMP_THREAD_LIMIT=1',
      'PATH=/usr/local/bin:/usr/bin:/bin',
    ]);
  });
});

const HAVE_TOOLS = [
  '/usr/bin/pdftotext',
  '/usr/bin/pdftoppm',
  '/usr/bin/tesseract',
].every((path) => existsSync(path));

// CI has none of these tools, so this block runs only on a host that
// has them installed (the production host does).
describe.skipIf(!HAVE_TOOLS)('with the real tools', () => {
  let wordsPng: Uint8Array | null = null;

  beforeAll(async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="320">' +
      '<rect width="100%" height="100%" fill="#ffffff"/>' +
      '<text x="60" y="200" font-family="DejaVu Sans, Liberation Sans, sans-serif" ' +
      'font-size="120" font-weight="bold" fill="#000000">TRADE LICENSE</text>' +
      '</svg>';
    const png = await sharp(Buffer.from(svg)).grayscale().png().toBuffer();
    // librsvg draws nothing for <text> when the host has no fonts: then
    // there is no image to OCR, and the OCR cases skip.
    const { channels } = await sharp(png).stats();
    wordsPng = channels[0].min < 64 ? new Uint8Array(png) : null;
  }, 30_000);

  it('reads a text PDF from its text layer', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([595, 842]);
    page.drawText('TRADE LICENSE', { x: 50, y: 780, size: 24, font });
    page.drawText('Department of Economic Development, Dubai', {
      x: 50,
      y: 740,
      size: 14,
      font,
    });
    const pdf = await doc.save();
    const result = await extractDocText(pdf);
    expect(result?.source).toBe('pdf-text');
    expect(result?.text).toContain('TRADE LICENSE');
  }, 30_000);

  it('OCRs a scanned PDF', async ({ skip }) => {
    if (!wordsPng) return skip('sharp cannot render text here (no fonts)');
    const doc = await PDFDocument.create();
    const image = await doc.embedPng(wordsPng);
    const page = doc.addPage([image.width, image.height]);
    page.drawImage(image, {
      x: 0,
      y: 0,
      width: image.width,
      height: image.height,
    });
    const pdf = await doc.save();
    const result = await extractDocText(pdf);
    expect(result?.source).toBe('ocr');
    expect(result?.text).toContain('LICENSE');
  }, 60_000);

  it('OCRs a photo', async ({ skip }) => {
    if (!wordsPng) return skip('sharp cannot render text here (no fonts)');
    const result = await extractDocText(wordsPng);
    expect(result?.source).toBe('ocr');
    expect(result?.text).toContain('LICENSE');
  }, 60_000);
});
