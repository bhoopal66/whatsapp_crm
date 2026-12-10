import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import en from '../../../messages/en.json';
import { AssistantPanel } from './assistant-panel';

describe('AssistantPanel', () => {
  it('renders nothing until it is opened, and does not throw on the server', () => {
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={en}>
        <AssistantPanel />
      </NextIntlClientProvider>
    );
    expect(html).not.toContain('Ask the assistant');
  });
});
