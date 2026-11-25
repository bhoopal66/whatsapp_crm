/**
 * A stored file URL is a NAME, not an address (`own-object.ts`): a screen
 * loads it through `browserMediaUrl`, at the moment it renders. This scan
 * fails on a new `<img src={row.media_url}>` (or link, or tab) that forgot.
 *
 * Judged per attribute, from the syntax tree:
 *   - the source of every `<img>`, `<audio>`, `<video>`, `<iframe>`,
 *     `<source>`, `<embed>`, `<object>` and `<AvatarImage>`, whatever the
 *     expression is called;
 *   - an `href`, or the target of `window.open` / `location.assign` /
 *     `location.replace` / `fetch`, whose expression is named like a file
 *     (`…media_url`, `….url`, `avatarUrl`, `publicUrl`, …).
 * It passes when it is one of our own paths, is wrapped, is a variable of
 * the same file made from a wrapped value, or is on the list below with
 * the reason it never names one of our media objects.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOTS = ['src/components', 'src/hooks', 'src/app'];
const ELEMENTS = new Set(
  'img audio video iframe source embed object AvatarImage'.split(' ')
);
const SOURCE_ATTRIBUTES = new Set(['src', 'poster', 'data']);
const FILE_NAME =
  /(media|avatar|icon|image|file|attachment)_?url|publicUrl|previewUrl|\b(item|doc|d|draft|file|view|link|entry)\??\.(url|link)\b/i;
const SAFE = /\b(browserMediaUrl|useMediaBlobUrl|groupDownloadUrl)\(/;

const STAFF = 'staff picture: the avatars bucket, which stays public';
const LOCAL = 'a blob: or data: URL made on this device';
/** `<file> <expression>` → why it is not one of our media objects. */
const ALLOWED: Record<string, string> = {
  'src/components/chat/attachment-views.tsx url':
    'team chat: a signed link to a bucket of its own',
  'src/components/chat/composer.tsx chip.preview': LOCAL,
  'src/components/chat/image-lightbox.tsx url':
    'team chat: a signed link to a bucket of its own',
  'src/components/context-menu/app-context-menu.tsx link.url':
    'the address of a link already on the page',
  'src/components/desk/file-preview.tsx state.link.url':
    'made by the server: /api/media or a signed link',
  'src/components/desk/tray-tab.tsx item.mediaUrl':
    'made by the server: /api/media or a signed link',
  'src/components/groups/group-info-panel.tsx groupIconUrl(groupId, version)':
    'the group picture route of our own API',
  'src/components/groups/group/settings-tab.tsx `${url}/icon?v=${iconVersion}`':
    'the group picture route of our own API',
  'src/components/inbox/voice-note-player.tsx audioSrc ?? undefined':
    'from useVoiceSource: a blob: URL or the wrapped address',
  'src/components/layout/header.tsx profile.avatar_url': STAFF,
  'src/components/layout/sidebar.tsx profile.avatar_url': STAFF,
  'src/components/meetings/person-avatars.tsx person.avatarUrl': STAFF,
  'src/components/meetings/room/lobby-people.tsx photo': STAFF,
  'src/components/meetings/room/lobby-preview.tsx photo': STAFF,
  'src/components/meetings/room/room-tile.tsx photo': STAFF,
  'src/components/meetings/session/float-stage.tsx photo': STAFF,
  'src/components/pbx/voicemail-panel.tsx voicemailAudioPath(m.id)':
    'the voicemail route of our own API',
  'src/components/settings/members-tab.tsx member.avatar_url': STAFF,
  'src/components/settings/openwa-connect-dialog.tsx state.qrCode': LOCAL,
  'src/components/settings/profile-form.tsx currentAvatar': STAFF,
  'src/components/settings/settings-overview.tsx profile.avatar_url': STAFF,
  'src/components/settings/teams/people.tsx member.avatar_url': STAFF,
  'src/components/team-activity/people-grid.tsx s.avatarUrl': STAFF,
};

interface Found {
  file: string;
  expression: string;
}

/** What a file opens that is neither wrapped nor one of our own paths. */
export function rawMediaSources(file: string, text: string): Found[] {
  const tree = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const found: Found[] = [];
  const wrapped = new Set<string>();
  const names = (n: ts.BindingName): string[] =>
    ts.isIdentifier(n)
      ? [n.text]
      : n.elements.flatMap((e) =>
          ts.isOmittedExpression(e) ? [] : names(e.name)
        );
  const collect = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      SAFE.test(node.initializer.getText(tree))
    )
      names(node.name).forEach((n) => wrapped.add(n));
    ts.forEachChild(node, collect);
  };
  collect(tree);

  const judge = (e: ts.Expression, byName: boolean) => {
    const expression = e.getText(tree).replace(/\s+/g, ' ');
    if (/^['"`]\//.test(expression) || SAFE.test(expression)) return;
    if (ts.isIdentifier(e) && wrapped.has(e.text)) return;
    if (byName && !FILE_NAME.test(expression)) return;
    found.push({ file, expression });
  };
  const visit = (node: ts.Node) => {
    if (
      ts.isJsxAttribute(node) &&
      node.initializer &&
      ts.isJsxExpression(node.initializer) &&
      node.initializer.expression
    ) {
      const element = node.parent.parent as ts.JsxOpeningLikeElement;
      const tag = element.tagName.getText(tree);
      const name = node.name.getText(tree);
      if (ELEMENTS.has(tag) && SOURCE_ATTRIBUTES.has(name))
        judge(node.initializer.expression, false);
      else if (name === 'href') judge(node.initializer.expression, true);
    }
    if (
      ts.isCallExpression(node) &&
      node.arguments.length > 0 &&
      /(^|\.)(fetch|open|assign|replace)$/.test(
        node.expression.getText(tree)
      ) &&
      /^(fetch|window\.|(\w+\.)*location\.)/.test(node.expression.getText(tree))
    )
      judge(node.arguments[0], true);
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

function scan(): Found[] {
  return ROOTS.flatMap((root) =>
    readdirSync(root, { recursive: true, encoding: 'utf8' })
      .map((f) => path.posix.join(root, f))
      .filter(
        (f) =>
          /\.tsx?$/.test(f) &&
          !/\.test\.tsx?$/.test(f) &&
          !f.startsWith('src/app/api/')
      )
      .flatMap((f) => {
        const text = readFileSync(f, 'utf8');
        return /<(img|audio|video|iframe|source|embed|object|AvatarImage)\b|href=\{|fetch\(|window\.open|location\./.test(
          text
        )
          ? rawMediaSources(f, text)
          : [];
      })
  );
}

describe('stored file URLs reach the browser through browserMediaUrl', () => {
  const found = scan();

  it('finds none that forgot', { timeout: 60_000 }, () => {
    expect(
      found
        .map((f) => `${f.file} ${f.expression}`)
        .filter((key) => !(key in ALLOWED))
    ).toEqual([]);
  });

  it('keeps no exception nothing uses', () => {
    const used = new Set(found.map((f) => `${f.file} ${f.expression}`));
    expect(Object.keys(ALLOWED).filter((key) => !used.has(key))).toEqual([]);
  });

  it('sees a raw source, link and tab, and lets a wrapped one be', () => {
    const raw = (body: string) =>
      rawMediaSources('x.tsx', body).map((f) => f.expression);
    expect(raw('<img src={message.media_url} />')).toEqual([
      'message.media_url',
    ]);
    expect(raw('<video poster={p} src={url} />')).toEqual(['p', 'url']);
    expect(raw('<a href={cfg.media_url}>x</a>')).toEqual(['cfg.media_url']);
    expect(raw('window.open(item.url, "_blank")')).toEqual(['item.url']);
    expect(raw('fetch(row.avatarUrl)')).toEqual(['row.avatarUrl']);
    expect(raw('<img src={browserMediaUrl(m.media_url)} />')).toEqual([]);
    expect(
      raw(
        'const u = browserMediaUrl(m.media_url); <a href={u}>{<img src={u} />}</a>'
      )
    ).toEqual([]);
    expect(raw('<a href={room.href}><img src="/brand/x.svg" /></a>')).toEqual(
      []
    );
  });
});
