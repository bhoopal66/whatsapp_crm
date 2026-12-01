import { describe, expect, it } from 'vitest';

import {
  AGENT_TABS,
  EDITOR_TABS,
  FORM_TABS,
  isAgentTab,
  resolveAgentTab,
} from './agent-tabs';

const ctx = { configured: true, canEditAi: true };

describe('resolveAgentTab', () => {
  it('accepts every known tab', () => {
    for (const tab of AGENT_TABS) expect(resolveAgentTab(tab, ctx)).toBe(tab);
  });

  it('defaults to overview when configured, assistant when not', () => {
    expect(resolveAgentTab(null, ctx)).toBe('overview');
    expect(resolveAgentTab('nope', ctx)).toBe('overview');
    expect(resolveAgentTab(undefined, { ...ctx, configured: false })).toBe(
      'assistant'
    );
  });

  it('keeps usage and brain from roles that cannot edit AI settings', () => {
    for (const tab of ['usage', 'brain']) {
      expect(resolveAgentTab(tab, { ...ctx, canEditAi: false })).toBe(
        'overview'
      );
    }
  });

  it('has a Brain tab after Approved answers, outside the config form', () => {
    expect(AGENT_TABS.indexOf('brain')).toBe(AGENT_TABS.indexOf('answers') + 1);
    expect(FORM_TABS).not.toContain('brain');
    expect(EDITOR_TABS).toContain('brain');
  });

  it('maps legacy ids', () => {
    expect(resolveAgentTab('setup', ctx)).toBe('assistant');
    expect(resolveAgentTab('ai-safety', ctx)).toBe('safety');
  });

  it('has an Approved answers tab outside the config form', () => {
    expect(resolveAgentTab('answers', ctx)).toBe('answers');
    expect(FORM_TABS).not.toContain('answers');
  });

  it('isAgentTab rejects non-strings', () => {
    expect(isAgentTab(3)).toBe(false);
    expect(isAgentTab('safety')).toBe(true);
  });
});
