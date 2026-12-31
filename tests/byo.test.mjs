import test from 'node:test';
import assert from 'node:assert/strict';
import { page, skip, loadVerifier } from './harness.mjs';

const scripts = ['scrollcast-verify.js', 'media-controls.js', 'byo.js'];
const open = options => page({ scripts, ...options });
const bytes = n => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = i * 31 & 255; return b; };
const photo = (name = 'photo.png', n = 3000) => new File([bytes(n)], name, { type: 'image/png' });
const chip = (p, rule) => p.doc.querySelector(`[data-rule="${rule}"],[data-role="${rule}"]`);

async function seal(p, file = photo()) {
  p.pick('byo-file', file);
  await p.until(() => !p.$('byo-share').hidden, 'sealed: ' + p.text('byo-note'));
  return { code: p.$('byo-code').value, name: p.$('byo-download').download, blob: p.live.get(p.$('byo-download').href) };
}
async function choose(p, sealed, code) {
  p.pick('byo-open-file', new File([sealed.blob], sealed.name || 'x.scrollcast'));
  await p.until(() => p.text('byo-open-result') && p.$('byo').getAttribute('aria-busy') === 'false', 'chosen');
  if (code !== undefined) p.$('byo-open-code').value = code;
}
async function go(p) {
  p.click('byo-open-go');
  await p.until(() => p.$('byo').getAttribute('aria-busy') !== 'true', 'open finished');
  return p.text('byo-open-result');
}
async function header(blob) {
  const raw = new Uint8Array(await blob.arrayBuffer()), n = new DataView(raw.buffer).getUint32(8);
  return { raw, n, json: JSON.parse(new TextDecoder().decode(raw.subarray(12, 12 + n))) };
}
function repack(json, media) {
  const head = new TextEncoder().encode(JSON.stringify(json)), out = new Uint8Array(12 + head.length + media.length);
  out.set(new TextEncoder().encode('SCRLCST1')); new DataView(out.buffer).setUint32(8, head.length); out.set(head, 12); out.set(media, 12 + head.length);
  return { blob: new Blob([out]) };
}

test('seal then open returns the original bytes; the code is not in the file', { skip }, async () => {
  const p = open(), file = photo('été <img src=x onerror=alert(1)> 映画.png', 700000);
  p.click(chip(p, 'edit'));
  const s = await seal(p, file);
  assert.match(s.code, /^[0-9a-f]{32}$/);
  assert.equal(Buffer.from(await s.blob.arrayBuffer()).includes(s.code), false);
  await choose(p, s, s.code.toUpperCase());
  assert.match(await go(p), /^opened/);
  assert.deepEqual(new Uint8Array(await p.live.get(p.$('byo-open-save').href).arrayBuffer()), bytes(700000));
  assert.equal(p.$('byo-open-save').hidden, false);
  assert.equal(p.$('byo-name').textContent, file.name);
  assert.equal(p.doc.querySelector('#byo img[onerror]'), null);
});
test('wrong, short and empty codes are refused before a play is used', { skip }, async () => {
  const p = open(), s = await seal(p);
  await choose(p, s);
  assert.match(await go(p), /32 hex/);
  p.$('byo-open-code').value = s.code.slice(1); assert.match(await go(p), /32 hex/);
  p.$('byo-open-code').value = '0'.repeat(32); assert.match(await go(p), /wrong code/);
  assert.equal(p.win.localStorage.length, 0);
  assert.equal(p.$('byo-open-save').hidden, true);
});
for (const [rule, max] of [['count:1', 1], ['count:3', 3], ['count:custom', 2]]) {
  test(`${rule} is enforced in this browser and survives a reload`, { skip }, async () => {
    const p = open();
    p.change('byo-play-count', String(max)); if (rule !== 'count:1') p.click(chip(p, rule));
    assert.equal(p.$('byo-count-field').hidden, rule !== 'count:custom');
    const s = await seal(p);
    let q = p;
    for (let i = 1; i <= max; i++) {
      await choose(q, s, s.code); assert.match(await go(q), /^opened/);
      assert.match(q.text('byo-play-status'), new RegExp(`Play ${i} of ${max}`));
      q = open({ storage: p.win.localStorage });
    }
    await choose(q, s, s.code); assert.match(await go(q), /have been used|has been used/);
    assert.equal(q.$('byo-stage').hidden, true);
  });
}
test('a viewing window ends on time', { skip }, async () => {
  let clock = Date.now(); const now = () => clock;
  const p = open({ now }); p.click(chip(p, 'until:3'));
  const s = await seal(p);
  await choose(p, s, s.code); assert.match(await go(p), /^opened/);
  clock += 3 * 864e5 + 1000; assert.match(await go(p), /expired/);
});
test('tampered media, edited terms, truncated and foreign files are refused', { skip }, async () => {
  const p = open(), s = await seal(p), { raw, n, json } = await header(s.blob), media = raw.slice(12 + n);
  const flipped = raw.slice(); flipped[flipped.length - 5] ^= 1;
  await choose(p, { blob: new Blob([flipped]) }, s.code); assert.match(await go(p), /failed verification/);
  await choose(p, repack({ ...json, access: { ...json.access, rule: { kind: 'forever' } } }, media)); assert.match(p.text('byo-open-result'), /signature does not verify/);
  await choose(p, { blob: new Blob([raw.slice(0, -10)]) }); assert.match(p.text('byo-open-result'), /incomplete/);
  await choose(p, { blob: new Blob([]) }); assert.match(p.text('byo-open-result'), /complete \.scrollcast/);
  await choose(p, { blob: new Blob([bytes(400)]) }); assert.match(p.text('byo-open-result'), /not a sealed/);
  const garbled = raw.slice(); garbled.fill(33, 12, 12 + n);
  await choose(p, { blob: new Blob([garbled]) }); assert.match(p.text('byo-open-result'), /damaged|invalid header/i);
  assert.equal(p.win.localStorage.length, 0);
});
test('blocked or full storage shows a reason and displays nothing for a counted file', { skip }, async () => {
  const s = await seal(open());
  for (const storage of [{ getItem() { throw new Error('denied'); }, setItem() {} }, { getItem: () => null, setItem() { throw new Error('quota'); } }, { getItem: () => '-4', setItem() {} }]) {
    const p = open({ storage }); await choose(p, s, s.code);
    assert.match(await go(p), /storage is unavailable|cannot save/i);
    assert.equal(p.$('byo-stage').hidden, true); assert.equal(p.live.size, 0);
  }
});
test('zero-byte, oversize and unsupported files explain themselves under their own name', { skip }, async () => {
  const p = open(), big = photo('big.png'); Object.defineProperty(big, 'size', { value: 24 * 1048576 + 1 });
  for (const [f, badge] of [[new File([], 'empty.mp4', { type: 'video/mp4' }), /empty/], [big, /too large/], [new File(['x'], 'notes.txt', { type: 'text/plain' }), /unsupported/]]) {
    p.pick('byo-file', f);
    assert.equal(p.$('byo-stage').hidden, false); assert.match(p.text('byo-badge'), badge);
    assert.equal(p.text('byo-name'), f.name); assert.equal(p.$('byo-share').hidden, true);
  }
});
test('bad terms on a first file are shown, and correcting them seals it', { skip }, async () => {
  for (const [bad, good, field] of [['0', '4', 'byo-play-count'], ['1.5', '2', 'byo-play-count'], ['<b>x</b>', 'VIEWER-1', 'byo-viewer-id']]) {
    const p = open(); if (field === 'byo-play-count') p.click(chip(p, 'count:custom'));
    p.change(field, bad);
    p.pick('byo-file', photo());
    await p.until(() => /could not seal/.test(p.text('byo-badge')), 'refusal');
    assert.equal(p.$('byo-stage').hidden, false, 'the reason must be on screen');
    assert.match(p.text('byo-note'), /play count|viewer ID/);
    p.change(field, good);
    await p.until(() => !p.$('byo-share').hidden, 'sealed after correction');
  }
});
test('changing a sealed file to bad terms withdraws the old code and download', { skip }, async () => {
  const p = open(); p.click(chip(p, 'count:custom')); await seal(p);
  p.change('byo-play-count', '0');
  await p.until(() => /could not seal/.test(p.text('byo-badge')), 'refusal');
  assert.equal(p.$('byo-share').hidden, true); assert.equal(p.$('byo-code').value, '');
});
test('a double click on Open or Start next play uses one play', { skip }, async () => {
  const p = open(); p.click(chip(p, 'count:3')); const s = await seal(p);
  await choose(p, s, s.code);
  for (const id of ['byo-open-go', 'byo-replay']) {
    const before = Number(Object.values({ ...p.win.localStorage })[0] ?? 0);
    p.$(id).dispatchEvent(new p.win.MouseEvent('click', { detail: 1, bubbles: true }));
    await p.until(() => /^opened/.test(p.text('byo-open-result')) && p.$('byo').getAttribute('aria-busy') === 'false', 'open');
    p.$(id).dispatchEvent(new p.win.MouseEvent('click', { detail: 2, bubbles: true }));
    await new Promise(r => setTimeout(r, 80));
    assert.match(p.text('byo-play-status'), new RegExp(`Play ${before + 1} of 3`), id);
  }
});
test('Change one byte stops the check; a preview the browser cannot decode is explained', { skip }, async () => {
  const p = open(); await seal(p, photo('large.png', 1200000)); p.click('byo-tamper');
  await p.until(() => /playback stopped/.test(p.text('byo-badge')), 'halt');
  assert.notEqual(p.text('byo-halt-expect'), p.text('byo-halt-got'));
  const q = open({ mediaFails: true }); await seal(q, new File([bytes(3000)], 'phone.mov', { type: 'video/quicktime' }));
  await q.until(() => /every byte verified/.test(q.text('byo-badge')), 'verified');
  assert.match(q.text('byo-note'), /cannot (play|show)/i);
});
test('clearing, replacing and re-choosing files leaks no object URLs', { skip }, async () => {
  const p = open();
  for (let i = 0; i < 3; i++) await seal(p, photo(`n${i}.png`)).then(s => choose(p, s, s.code)).then(() => go(p));
  assert.ok(p.live.size <= 1, 'open: ' + p.live.size);
  p.click('byo-reset'); assert.equal(p.live.size, 0); assert.equal(p.$('byo-stage').hidden, true);
});
test('a second file dropped while the first is sealing does not mix the two', { skip }, async () => {
  const p = open(); p.pick('byo-file', photo('one.png', 900000)); p.pick('byo-file', photo('two.png'));
  await p.until(() => !p.$('byo-share').hidden, 'sealed');
  assert.equal(p.text('byo-name'), 'one.png'); assert.equal(p.$('byo-download').download, 'one.scrollcast');
});
test('a sealed file cannot smuggle a scriptable type into the page', { skip }, async () => {
  const p = open(), SC = loadVerifier(), s = await seal(p), { raw, n, json } = await header(s.blob);
  const { signature, ...rest } = json; rest.mime = 'text/html';
  await choose(p, repack(SC.signManifest(rest, SC.generateKeypair().privateKey), raw.slice(12 + n)), s.code);
  assert.match(await go(p), /^opened/);
  for (const blob of p.live.values()) assert.notEqual(blob.type, 'text/html');
});
test('sample: an invalid viewer ID can always be corrected', { skip }, async () => {
  const p = open(); p.change('sc-viewer-id', 'no spaces!'); p.change('sc-watermark-toggle', false); p.change('sc-watermark-toggle', true);
  assert.equal(p.$('sc-viewer-id').disabled, false);
  p.change('sc-viewer-id', 'ok-1'); assert.equal(p.$('sc-watermark').hidden, false);
  assert.equal(p.$('sc-watermark').querySelector('[data-viewer-id]').textContent, 'ok-1');
});
test('an excerpt sealed from the studio gives the recipient no more than the option chosen', { skip }, async () => {
  const SC = loadVerifier(), rights = { permissions: { play: true, edit: true, share: true, monetize: false }, basis: 'gross-receipts', splits: [] };
  const media = bytes(3000), key = SC.generateKeypair().privateKey;
  const revision = SC.signManifest({ action: { type: 'export-segment', output: { sha256: SC.addressSegment(media).sha256, bytes: 3000 }, rights } }, key);
  for (const [role, download] of [['play', false], ['edit', true]]) {
    const p = open(); if (role !== 'play') p.click(chip(p, role));
    p.doc.dispatchEvent(new p.win.CustomEvent('scrollcast:seal-excerpt', { detail: { file: new File([media], 'cut.webm', { type: 'video/webm' }), rights, receipt: { format: 'scrollcast-segment-receipt', revision } } }));
    await p.until(() => !p.$('byo-share').hidden, 'sealed: ' + p.text('byo-note'));
    const s = { code: p.$('byo-code').value, blob: p.live.get(p.$('byo-download').href) };
    await choose(p, s, s.code); assert.match(await go(p), /^opened/);
    assert.equal(p.$('byo-open-save').hidden, !download, role);
  }
});
test('an SVG never gets an address on this site, sealed or opened, and still saves intact', { skip }, async () => {
  const p = open(), source = '<svg xmlns="http://www.w3.org/2000/svg"><script>window.x=1</script></svg>';
  const documents = () => [...p.live.values()].filter(b => /xml|html/i.test(b.type));
  p.click(chip(p, 'edit')); p.click(chip(p, 'forever'));
  const s = await seal(p, new File([source], 'logo.svg', { type: 'image/svg+xml' }));
  await p.until(() => p.$('byo-image').getAttribute('src'), 'preview');
  assert.match(p.$('byo-image').getAttribute('src'), /^data:image\/svg\+xml;base64,/); assert.deepEqual(documents(), []);
  await choose(p, s, s.code); assert.match(await go(p), /^opened/);
  assert.match(p.$('byo-image').getAttribute('src'), /^data:image\/svg\+xml;base64,/); assert.deepEqual(documents(), []);
  assert.equal(await p.live.get(p.$('byo-open-save').href).text(), source);
  // Any other +xml type is a document as well.
  const SC = loadVerifier(), { raw, n, json } = await header(s.blob), { signature, ...rest } = json; rest.mime = 'image/x+xml';
  await choose(p, repack(SC.signManifest(rest, SC.generateKeypair().privateKey), raw.slice(12 + n)), s.code);
  assert.match(await go(p), /^opened/); assert.deepEqual(documents(), []);
});
test('after a changed byte nothing is left to play under the stop screen', { skip }, async () => {
  for (const marked of [false, true]) {
    const p = open(); if (marked) p.change('byo-watermark-toggle', true);
    await seal(p, new File([bytes(300000)], 'clip.mp4', { type: 'video/mp4' }));
    await p.until(() => p.$('byo-video').getAttribute('src'), 'preview');
    p.click('byo-tamper'); await p.until(() => p.$('byo-halt').classList.contains('is-shown'), 'halt');
    assert.equal(p.$('byo-video').getAttribute('src'), null); assert.equal(p.$('byo-video').controls, false); assert.equal(p.$('byo-play').hidden, true);
    assert.equal(p.$('byo-share').hidden, false);
  }
});
