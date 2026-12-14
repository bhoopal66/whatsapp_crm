import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The account role `owner` is shown to people as "Superadmin" (ar
// المسؤول العام, ko 슈퍼관리자) since 2026-12-11: the product owner found
// "Owner" awkward for it. Only the wording changed; the value stays `owner`
// in the enum, the code, SQL and the v1 API.
//
// So in the catalogues "owner" means only a record's owner: whose contact,
// chat, task, call or company it is. A new string that names the role says
// superadmin; one that means a record's owner joins RECORD_OWNER_KEYS. The
// vault's own role, "vault super admin" (ar مسؤول أعلى, ko 최고 관리자), is a
// different thing and keeps its name.

const MESSAGES_DIR = join(process.cwd(), 'messages');

/** Keys where "owner" is whose record it is, not the account role. */
const RECORD_OWNER_KEYS = new Set([
  'Banks.actions.owner',
  'Banks.threads.ownerLabel',
  'CasePage.tasks.dialogBody',
  'CasePage.tasks.owner',
  'CasePage.tasks.ownerLabel',
  'CaseRules.describe.action.create_task',
  'Chat.card.owner',
  'Contacts.page.tableColumns.createdBy',
  'ContactsTable.column.owner',
  'CustomerTimeline.ownerRm',
  'CustomerTimeline.ownerSuffix',
  'CustomerTimeline.roles.ownerRm',
  'Desk.companies.intro',
  'Desk.companies.roles.owner',
  'Desk.cover.intro',
  'Hr.pane.owner',
  'Hr.pane.ownerLine',
  'Hr.setup.lines.ownerNotHr',
  'Hr.setup.lines.personal',
  'Inbox.conversationList.ownedBy',
  'Inbox.messageThread.handlerOwner',
  'PbxCall.detailsHidden',
  'PbxCall.noOwner',
  'PbxCall.owner',
  'PbxCall.transferToOwner',
  'Recycle.noOwner',
  // The person who owns the chat the AI drafts a reply for (432).
  'Settings.aiConfig.ownerDraft',
  'AiUsage.ownerDrafts',
  // ko 휴대폰 소유자: whoever holds the phone that scans the code.
  'Settings.numbers.openwa.loggedOut',
  // The staff member whose personal number it is.
  'Settings.numbers.openwa.personalLoggedOut',
]);

// Some ar and ko strings are still untranslated English, so the English
// words are looked for there too.
const ENGLISH_OWNER = /\bowners?\b|\bownership\b/i;
const OWNER_WORDS: Record<string, RegExp[]> = {
  en: [ENGLISH_OWNER],
  ar: [/مالك|ملكية/, ENGLISH_OWNER],
  ko: [/소유자|오너|소유권/, ENGLISH_OWNER],
};

function strings(locale: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const walk = (node: unknown, path: string) => {
    if (node && typeof node === 'object' && !Array.isArray(node)) {
      for (const [k, v] of Object.entries(node)) {
        walk(v, path ? `${path}.${k}` : k);
      }
    } else if (typeof node === 'string') {
      out.push([path, node]);
    }
  };
  const raw = readFileSync(join(MESSAGES_DIR, `${locale}.json`), 'utf8');
  walk(JSON.parse(raw), '');
  return out;
}

/** `{owner}` is an argument's name, not wording. */
const withoutArguments = (s: string) =>
  s.replace(/\{[A-Za-z_][A-Za-z0-9_]*\}/g, '');

describe('the owner role is called Superadmin', () => {
  for (const [locale, words] of Object.entries(OWNER_WORDS)) {
    it(`${locale}: no string names an owner outside the record-owner keys`, () => {
      const offenders = strings(locale)
        .filter(
          ([key, value]) =>
            !RECORD_OWNER_KEYS.has(key) &&
            words.some((w) => w.test(withoutArguments(value)))
        )
        .map(([key]) => key);
      expect(offenders).toEqual([]);
    });
  }

  it('every record-owner key still exists', () => {
    const keys = new Set(strings('en').map(([key]) => key));
    expect([...RECORD_OWNER_KEYS].filter((key) => !keys.has(key))).toEqual([]);
  });

  it('the role labels say Superadmin', () => {
    const label = (locale: string, key: string) =>
      new Map(strings(locale)).get(key);
    // The case role `super_admin` is what `owner` becomes on a case.
    const keys = [
      'Sidebar.roleOwner',
      'Settings.roles.owner',
      'CasePage.audit.roles.super_admin',
    ];
    for (const key of keys) {
      expect(label('en', key)).toBe('Superadmin');
      expect(label('ko', key)).toBe('슈퍼관리자');
    }
    expect(label('ar', 'Settings.roles.owner')).toBe('مسؤول عام');
    expect(label('ar', 'Sidebar.roleOwner')).toBe('المسؤول العام');
    expect(label('ar', 'CasePage.audit.roles.super_admin')).toBe(
      'المسؤول العام'
    );
  });
});
