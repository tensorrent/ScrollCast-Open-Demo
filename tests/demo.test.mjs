import test from 'node:test';
import assert from 'node:assert/strict';
import { page, skip, read } from './harness.mjs';

const serve = change => async url => { const name = String(url).split('?')[0]; let b = new Uint8Array(read(name)); if (change) b = change(name, b) ?? b; return new Response(b); };
const open = o => page({ scripts: ['scrollcast-verify.js', 'media-controls.js', 'demo.js'], ...o });

class Emitter { on = {}; addEventListener(t, f) { (this.on[t] ??= []).push(f); } removeEventListener(t, f) { this.on[t] = (this.on[t] ?? []).filter(x => x !== f); } emit(t) { (this.on[t] ?? []).slice().forEach(f => f()); } }
function fakeMSE(log) {
  return class extends Emitter {
    static isTypeSupported() { return true; }
    readyState = 'open';
    constructor() { super(); log.source = this; setTimeout(() => this.emit('sourceopen'), 0); }
    addSourceBuffer() { const b = new Emitter(); b.appendBuffer = bytes => { log.appended.push(bytes.length); setTimeout(() => b.emit('updateend'), 0); }; return b; }
    endOfStream() { this.readyState = 'ended'; }
  };
}
test('the whole sample verifies', { skip }, async () => {
  const p = open({ fetchImpl: serve() }); await p.until(() => /every byte verified/.test(p.text('sc-badge')), 'complete', 20000);
  assert.equal(p.text('sc-stat-segs'), '30');
});
test('the film length is known from the start, so the position control works', { skip }, async () => {
  const log = { appended: [] }, p = open({ fetchImpl: serve(), MediaSource: fakeMSE(log) });
  await p.until(() => log.appended.length > 2, 'segments');
  assert.equal(log.source.duration, 60);
});
test('altered media, a forged manifest and a lost connection stop with a reason', { skip }, async () => {
  const log = { appended: [] };
  const p = open({ MediaSource: fakeMSE(log), fetchImpl: serve((n, b) => { if (/seg001/.test(n)) b[7] ^= 1; }) });
  await p.until(() => /playback stopped/.test(p.text('sc-badge')), 'halt'); assert.equal(log.appended.length, 2);
  const q = open({ fetchImpl: serve((n, b) => n === 'scrollcast.json' ? new TextEncoder().encode(new TextDecoder().decode(b).replace('sample stream', 'other stream')) : b) });
  await q.until(() => /signature invalid/.test(q.text('sc-badge')), 'forged'); assert.equal(q.text('sc-stat-segs'), '0');
  let down = true; const r = open({ fetchImpl: async u => { if (down && /seg002/.test(u)) throw new Error('offline'); return serve()(u); } });
  await r.until(() => /demo error/.test(r.text('sc-badge')), 'offline'); down = false;
  r.click('sc-tamper'); await r.until(() => /playback stopped/.test(r.text('sc-badge')), 'Change one byte still works after an error');
});
test('Play begins the sample again after the screening was closed', { skip }, async () => {
  const p = open({ fetchImpl: serve() }); await p.until(() => p.text('sc-stat-segs') === '2', 'running');
  p.doc.dispatchEvent(new p.win.CustomEvent('scrollcast:sample', { detail: { action: 'stop' } }));
  assert.match(p.text('sc-badge'), /ready to screen/);
  p.click('sc-play'); await p.until(() => /publisher verified/.test(p.text('sc-badge')), 'restarted');
});
test('after a halt the film is unloaded, and Play starts a clean screening', { skip }, async () => {
  const log = { appended: [] }, p = open({ fetchImpl: serve(), MediaSource: fakeMSE(log) });
  await p.until(() => log.appended.length > 1, 'segments'); p.click('sc-tamper');
  await p.until(() => p.$('sc-halt').classList.contains('is-shown'), 'halt');
  assert.equal(p.$('sc-video').getAttribute('src'), null);
  p.click('sc-play'); await p.until(() => /publisher verified/.test(p.text('sc-badge')), 'restarted');
  assert.equal(p.$('sc-halt').classList.contains('is-shown'), false);
});
