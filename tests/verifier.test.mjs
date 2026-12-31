import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { loadVerifier, read, root } from './harness.mjs';

const SC = loadVerifier();
const manifest = JSON.parse(read('scrollcast.json'));

test('sample manifest is signed by the pinned publisher', () => {
  const v = SC.verifyManifest(manifest);
  assert.equal(v.valid, true); assert.equal(v.trusted, true);
});
test('any edit to the manifest breaks the signature', () => {
  for (const edit of [m => { m.title += '!'; }, m => { m.renditions[0].segments[3].bytes++; }, m => { m.renditions[0].segments.pop(); }, m => { delete m.signature; }]) {
    const copy = structuredClone(manifest); edit(copy);
    assert.equal(SC.verifyManifest(copy).valid, false);
  }
});
test('a manifest re-signed with another key is valid but not trusted', () => {
  const { signature, ...rest } = manifest, other = SC.generateKeypair();
  const v = SC.verifyManifest(SC.signManifest(rest, other.privateKey));
  assert.equal(v.valid, true); assert.equal(v.trusted, false);
});
test('every shipped segment matches the manifest, byte for byte', () => {
  const r = manifest.renditions[0];
  for (const entry of [r.init, ...r.segments]) assert.equal(SC.verifySegment(new Uint8Array(read(entry.uri)), entry).ok, true, entry.uri);
});
test('a flipped byte at the start, middle or end is refused, and so is a short, long or empty segment', () => {
  const entry = manifest.renditions[0].segments[11], good = new Uint8Array(read(entry.uri));
  for (const at of [0, good.length >> 1, good.length - 1]) {
    const bad = good.slice(); bad[at] ^= 1;
    assert.equal(SC.verifySegment(bad, entry).ok, false, 'byte ' + at);
  }
  for (const bad of [good.slice(0, -1), new Uint8Array([...good, 0]), new Uint8Array(0)]) assert.equal(SC.verifySegment(bad, entry).failure.kind, 'length');
});
test('asset query strings match the files, so a returning visitor never keeps an old script', () => {
  const html = read('index.html').toString();
  const refs = [...html.matchAll(/(?:src|href)="([\w-]+\.(?:js|css|svg))\?v=([0-9a-f]{12})"/g)];
  assert.ok(refs.length >= 9);
  for (const [, name, hash] of refs) assert.equal(createHash('sha256').update(read(name)).digest('hex').slice(0, 12), hash, name);
});
test('every local link, anchor and asset in the page exists, and ids are unique', () => {
  const html = read('index.html').toString(), ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const [, ref] of html.matchAll(/(?:src|href|poster)="([^"]*)"/g)) {
    if (!ref || /^(https?:|mailto:)/.test(ref)) continue;
    if (ref[0] === '#') assert.ok(ids.includes(ref.slice(1)), ref);
    else assert.ok(existsSync(path.join(root, ref.split('?')[0])), ref);
  }
  for (const [, id] of html.matchAll(/<label[^>]*\sfor="([^"]+)"/g)) assert.ok(ids.includes(id), 'label for ' + id);
});
