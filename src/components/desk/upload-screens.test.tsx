import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import en from '../../../messages/en.json';
import { DeskFileDropzone } from './desk-file-picker';
import { MyUploads } from './my-uploads';
import { UploadFlow } from './upload-flow';

// Node tests cannot mount a component: the first render is checked
// server-side with the real catalogue. The step rules, button wording,
// grouping and search are the pure helpers in lib/desk/*.test.ts.

const html = (node: React.ReactNode) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en}>
      {node}
    </NextIntlClientProvider>
  );

describe('UploadFlow', () => {
  it('opens on step 1 with three plain choices and nothing selected', () => {
    const out = html(<UploadFlow banks={[]} prefill={null} />);
    expect(out).toContain('Step 1 of 3');
    expect(out).toContain('New case');
    expect(out).toContain('Pending document');
    expect(out).toContain('Information');
    expect(out).not.toContain('aria-checked="true"');
  });
});

describe('DeskFileDropzone', () => {
  it('offers choose and camera without a visible native control', () => {
    const out = html(
      <DeskFileDropzone id="f" accept="application/pdf" onFiles={() => {}} />
    );
    expect(out).toContain('Choose files');
    expect(out).toContain('Take a photo');
    expect(out).toContain('capture="environment"');
    expect(out).toContain('class="sr-only"');
  });
});

describe('MyUploads', () => {
  it('says it is loading before the list arrives', () => {
    const out = html(<MyUploads banks={[]} onUploadNew={() => {}} />);
    expect(out).toContain('Loading your uploads');
  });
});
