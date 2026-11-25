import { describe, expect, it } from 'vitest';

import { mailtoHref } from './mailto';

describe('mailtoHref', () => {
  it('links one plain address', () => {
    expect(mailtoHref(' sara.k+x@bank.example.ae ')).toBe(
      'mailto:sara.k%2Bx@bank.example.ae'
    );
  });

  it.each([
    'a@gmail.com?bcc=x%40evil.com',
    'a@gmail.com&body=x',
    'a@gmail.com,b@evil.com',
    'a?subject=x@gmail.com',
    'a@b@c.com',
    'javascript:alert(1)',
    '<a@b.com>',
    `${'a'.repeat(400)}@b.com`,
    '',
    null,
  ])('%j is no link', (email) => {
    expect(mailtoHref(email)).toBeNull();
  });
});
