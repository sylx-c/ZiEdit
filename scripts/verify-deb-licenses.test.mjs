import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDebListing, resolveLinkTarget, unsafeDebMembers, compareExecutable } from './verify-deb-licenses.mjs';

// The .deb check must never install or execute the package, and importing the module must stay side-effect free:
// every verdict below comes from the pure helpers the CLI uses.

test('verify-deb-licenses: importing the module does not execute the CLI (no Usage throw, no side effects)', () => {
  assert.equal(typeof parseDebListing, 'function');
  assert.equal(typeof unsafeDebMembers, 'function');
  assert.equal(typeof compareExecutable, 'function');
});

test('verify-deb-licenses: dpkg-deb listing parses directories, files and symbolic links', () => {
  const members = parseDebListing([
    'drwxr-xr-x root/root         0 XXXX-XX-XX XX:XX ./',
    'drwxr-xr-x root/root         0 XXXX-XX-XX XX:XX ./usr/bin/',
    '-rwxr-xr-x root/root       123 XXXX-XX-XX XX:XX ./usr/bin/ziedit',
    'lrwxrwxrwx root/root         0 XXXX-XX-XX XX:XX usr/bin/link -> ../lib/ziedit/ziedit',
    '',
  ].join('\n'));
  assert.deepEqual(members.map(member => [member.type, member.path, member.size]), [
    ['d', './', 0],
    ['d', './usr/bin/', 0],
    ['-', './usr/bin/ziedit', 123],
    ['l', 'usr/bin/link', 0],
  ]);
  assert.equal(members[3].linkTarget, '../lib/ziedit/ziedit');
  assert.equal(members[2].linkTarget, null);
  assert.throws(() => parseDebListing('not a dpkg listing'), /Unrecognized dpkg-deb listing line/);
});

test('verify-deb-licenses: members escaping the package are rejected, ordinary members pass', () => {
  const member = (type, targetPath, linkTarget = null) => ({ type, path: targetPath, linkTarget, size: 0 });
  const safe = [
    member('d', './'), member('d', './usr/'), member('d', 'usr/bin/'),
    member('-', './usr/bin/ziedit'), member('-', 'usr/lib/ziedit/LICENSE'),
    member('l', 'usr/bin/current', 'ziedit'),
    // 相对目标里的 `..` 只要仍落在包内就合法（发行包里常见的 usr/bin → ../lib 链接）
    member('l', 'usr/bin/ziedit-link', '../lib/ziedit/ziedit'),
    member('l', 'usr/bin/parent', '..'),
  ];
  assert.deepEqual(unsafeDebMembers(safe), []);
  const unsafe = [
    member('-', '/usr/bin/ziedit', null),            // absolute member path
    member('d', '/', null),                           // the absolute root itself
    member('-', './usr/../etc/passwd', null),         // parent-directory segment
    member('-', '../../outside', null),
    member('-', '.\\..\\outside', null),              // backslash is not a package separator
    member('l', 'usr/bin/link', '/etc/passwd'),       // link to an absolute path
    member('l', 'usr/bin/link', '../../../etc/passwd'),
    member('l', 'usr/bin/link', null),                // a link whose target the listing does not state
    member('h', 'usr/lib/ziedit/copy', 'usr/lib/ziedit/LICENSE'),  // hard link
    member('p', 'usr/share/ziedit/pipe', null),       // special file
  ];
  assert.deepEqual(unsafeDebMembers(unsafe).map(item => item.path), unsafe.map(item => item.path));
});

test('verify-deb-licenses: hard links and special members are recognised in the listing and rejected', () => {
  const members = parseDebListing([
    'hrwxr-xr-x root/root         0 XXXX-XX-XX XX:XX ./usr/lib/ziedit/copy link to ./usr/lib/ziedit/LICENSE',
    'prw-r--r-- root/root         0 XXXX-XX-XX XX:XX ./usr/share/ziedit/pipe',
    '',
  ].join('\n'));
  assert.equal(members[0].type, 'h');
  assert.equal(members[0].linkTarget, './usr/lib/ziedit/LICENSE');
  assert.equal(members[1].type, 'p');
  assert.equal(unsafeDebMembers(members).length, 2);
  assert.equal(resolveLinkTarget('usr/bin', '../lib/ziedit/ziedit'), 'usr/lib/ziedit/ziedit');
  assert.equal(resolveLinkTarget('usr', '../../etc'), null);
  assert.equal(resolveLinkTarget('usr/bin', '/etc/passwd'), 'etc/passwd');
});

test('verify-deb-licenses: the packaged binary may differ from build output only at the bundle-type marker', () => {
  const head = Buffer.from('prefix '), tail = Buffer.from(' suffix');
  const built = Buffer.concat([head, Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK'), tail]);
  assert.deepEqual(compareExecutable(built, Buffer.from(built)), { verdict: 'identical', markerOffset: null });
  const packaged = Buffer.concat([head, Buffer.from('__TAURI_BUNDLE_TYPE_VAR_DEB'), tail]);
  assert.deepEqual(compareExecutable(built, packaged), { verdict: 'bundle-type-marker', markerOffset: head.length });
  // the marker written in the other direction is the same tolerance: the comparison is about that one place
  assert.equal(compareExecutable(packaged, built).verdict, 'different', 'only UNK-to-DEB is accepted');
  const tampered = Buffer.concat([Buffer.from('PREFIX '), Buffer.from('__TAURI_BUNDLE_TYPE_VAR_DEB'), tail]);
  assert.equal(compareExecutable(built, tampered).verdict, 'different', 'a changed byte outside the marker');
  const flipped = Buffer.concat([head, Buffer.from('X'), Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK'.slice(1)), tail]);
  assert.equal(compareExecutable(built, flipped).verdict, 'different', 'the marker itself must stay intact');
  // two candidate markers: the single tolerated place cannot be pinned down, so nothing is tolerated
  const twice = Buffer.concat([head, Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK mid __TAURI_BUNDLE_TYPE_VAR_UNK'), tail]);
  const twicePatched = Buffer.concat([head, Buffer.from('__TAURI_BUNDLE_TYPE_VAR_DEB mid __TAURI_BUNDLE_TYPE_VAR_DEB'), tail]);
  assert.equal(compareExecutable(twice, twicePatched).verdict, 'different');
});
