import test from 'node:test';
import assert from 'node:assert/strict';
import { page, skip, fakeIndexedDB, read } from './harness.mjs';

const scripts = ['scrollcast-verify.js', 'media-controls.js', 'studio.js'];
const fetchImpl = async url => new Response(read(String(url).split('?')[0]));
const idle = p => p.until(() => p.$('studio').getAttribute('aria-busy') === 'false', 'studio idle', 20000);
async function studio(options = {}) {
  const p = page({ scripts, fetchImpl, indexedDB: fakeIndexedDB(options.data), ...options });
  await idle(p); return p;
}
async function press(p, id) { p.click('studio-' + id); await idle(p); return p.text('studio-status'); }
const set = (p, id, v) => p.change('studio-' + id, v);
const count = p => parseInt(p.text('studio-revision-count'));
const clip = (name, seed = 1) => new File([new Uint8Array(500).fill(seed)], name, { type: 'audio/mpeg' });
// A small video source keeps the slower sample download to the tests about it.
async function begin(p) { p.pick('studio-source', new File([new Uint8Array(400).fill(7)], 'scene.mp4', { type: 'video/mp4' })); await idle(p); return p.text('studio-status'); }

test('Try Big Buck Bunny verifies the sample, keeps it as the original and adds a stem', { skip }, async () => {
  const p = await studio(), status = await press(p, 'sample');
  assert.match(status, /Source preserved/); assert.equal(count(p), 2);
  assert.match(p.text('studio-stems'), /Scene 01/); assert.match(p.text('studio-credits'), /Blender Foundation/);
  assert.equal(p.$('studio-org-owner').value, 'CIFF-CREATOR');
  assert.match(await press(p, 'sample'), /already preserved/); assert.equal(count(p), 2);
});
test('a sample segment altered in transit is refused', { skip }, async () => {
  const p = await studio({ fetchImpl: async url => { const b = new Uint8Array(read(url.split('?')[0])); if (/seg004/.test(url)) b[9] ^= 1; return new Response(b); } });
  assert.match(await press(p, 'sample'), /failed verification/); assert.equal(count(p), 0);
});
test('stem ranges outside the source are refused and leave no revision', { skip }, async () => {
  const p = await studio(); await begin(p);
  for (const [a, b, t] of [['5', '5', '0'], ['9', '2', '0'], ['-1', '2', '0'], ['0', '61', '0'], ['0', '4', '-3'], ['0', '', '0']]) {
    set(p, 'in', a); set(p, 'out', b); set(p, 'at', t);
    assert.match(await press(p, 'save-stem'), /inside the original/); assert.match(await press(p, 'audition'), /inside the original/);
  }
  set(p, 'in', '1'); set(p, 'out', '4'); set(p, 'at', '2.5'); set(p, 'slot', '  '); assert.match(await press(p, 'save-stem'), /slot/);
  assert.equal(count(p), 2);
  set(p, 'slot', '<img src=x onerror=alert(1)>'); assert.match(await press(p, 'save-stem'), /New stem revision/);
  assert.equal(count(p), 3); assert.equal(p.doc.querySelector('#studio-stems img'), null);
  const remove = [...p.doc.querySelectorAll('#studio-stems .stem-row')].at(-1).querySelector('button:last-of-type');
  remove.click(); await idle(p); assert.equal(count(p), 4); assert.doesNotMatch(p.text('studio-stems'), /img src/);
  assert.match(p.text('studio-history'), /Removed from cut/);
});
test('swapping a slot keeps the earlier source; a very long file name is accepted', { skip }, async () => {
  const p = await studio(); await begin(p);
  p.pick('studio-source', clip('long '.repeat(45) + '.mp3')); await idle(p);
  assert.match(p.text('studio-status'), /Source preserved/);
  assert.equal(p.$('studio-source-select').options.length, 2);
  set(p, 'slot', 'Scene 01'); await press(p, 'save-stem');
  assert.match(p.text('studio-stems'), /AUDIO/); assert.match(p.text('studio-history'), /Builds on/);
});
test('empty, unsupported and oversize sources are refused', { skip }, async () => {
  const p = await studio(), big = clip('big.mp3'); Object.defineProperty(big, 'size', { value: 48 * 1048576 + 1 });
  for (const [f, why] of [[new File([], 'a.mp3', { type: 'audio/mpeg' }), /non-empty/], [new File(['x'], 'a.txt', { type: 'text/plain' }), /video or audio/], [big, /48 MiB/]]) {
    p.pick('studio-source', f); await idle(p); assert.match(p.text('studio-status'), why);
  }
  assert.equal(count(p), 0);
});
test('organization rules, members and revenue shares are checked before they are recorded', { skip }, async () => {
  const p = await studio(); await begin(p);
  for (const bad of ['', '101', '-1']) { set(p, 'org-minimum', bad); assert.match(await press(p, 'save-org'), /0%/); }
  assert.equal(count(p), 2);
  assert.match(await press(p, 'assign-role'), /member account ID/);
  set(p, 'member-id', 'CIFF-CREATOR'); set(p, 'org-minimum', '50'); assert.match(await press(p, 'assign-role'), /owner cannot be/);
  set(p, 'member-id', 'ann'); await press(p, 'assign-role'); assert.match(p.text('studio-members'), /ann · editor/);
  set(p, 'member-role', 'remove'); await press(p, 'assign-role'); assert.doesNotMatch(p.text('studio-members'), /ann/);
  set(p, 'can-monetize', true);
  assert.match(p.text('studio-allocation'), /100\.00 units/); assert.doesNotMatch(p.text('studio-allocation'), /requires/);
  p.click('studio-suggest-splits');
  assert.match(p.text('studio-split-total'), /100\.00%/); assert.match(p.text('studio-allocation'), /EDITOR: 50\.00/);
  assert.match(await press(p, 'save-rights'), /saved/);
  p.doc.querySelector('#studio-splits input[type=number]').value = '20'; assert.match(await press(p, 'save-rights'), /100%/);
});
test('roles decide what a contributor can do', { skip }, async () => {
  const p = await studio(); await begin(p); set(p, 'member-id', 'rev'); set(p, 'member-role', 'reviewer'); await press(p, 'assign-role');
  set(p, 'contributor', 'rev'); assert.equal(p.$('studio-save-stem').disabled, true); assert.equal(p.$('studio-audition').disabled, false); assert.equal(p.$('studio-save-org').disabled, true);
  set(p, 'contributor', 'stranger'); assert.equal(p.$('studio-audition').disabled, true); assert.equal(p.$('studio-preview-invite').disabled, true);
  set(p, 'contributor', 'CIFF-CREATOR'); assert.equal(p.$('studio-save-org').disabled, false);
  set(p, 'member-id', 'ed'); set(p, 'member-role', 'editor'); await press(p, 'assign-role'); set(p, 'can-edit', false); await press(p, 'save-rights');
  assert.match(await press(p, 'save-stem'), /New stem revision/); set(p, 'contributor', 'ed'); assert.equal(p.$('studio-save-stem').disabled, true);
});
test('invitation preview: check, swap, revoke, and no swap after revoke', { skip }, async () => {
  const p = await studio(); await begin(p); await press(p, 'preview-invite'); assert.match(p.text('studio-status'), /Enter an account/);
  set(p, 'invitee', '<b>zoë</b>');
  for (const [id, v] of [['access-count', '0'], ['access-count', '1.5'], ['access-hours', '0'], ['access-hours', '721'], ['access-hours', '']]) { const old = p.$('studio-' + id).value; set(p, id, v); assert.match(await press(p, 'preview-invite'), /Enter an account/); set(p, id, old); }
  assert.equal(count(p), 2); await press(p, 'preview-invite');
  assert.match(p.text('studio-invite-result'), /Preview for <b>zoë<\/b> · reviewer · 1 play /); assert.equal(p.doc.querySelector('#studio-invite-result b'), null);
  await press(p, 'preview-resolve'); assert.match(p.text('studio-invite-result'), /Play allowed.*0-12000/);
  set(p, 'in', '2'); set(p, 'out', '3'); await press(p, 'preview-swap'); await press(p, 'preview-resolve'); assert.match(p.text('studio-invite-result'), /2000-3000/);
  set(p, 'can-play', false); await press(p, 'save-rights'); await press(p, 'preview-resolve'); assert.match(p.text('studio-invite-result'), /deny play/);
  set(p, 'can-play', true); await press(p, 'save-rights');
  await press(p, 'preview-revoke'); await press(p, 'preview-resolve'); assert.match(p.text('studio-invite-result'), /revoked/);
  assert.match(await press(p, 'preview-swap'), /revoked/);
});
test('invitation preview expires with the clock', { skip }, async () => {
  let clock = Date.now(); const p = await studio({ now: () => clock }); await begin(p);
  set(p, 'invitee', 'zed'); set(p, 'access-hours', '1'); await press(p, 'preview-invite'); clock += 36e5; await press(p, 'preview-resolve'); assert.match(p.text('studio-invite-result'), /expired/);
});
test('the project survives a reload; a backup restores elsewhere and refuses a wrong code or altered archive', { skip }, async () => {
  const data = {}, p = await studio({ data }); await begin(p);
  assert.match(p.text('studio-save-status'), /Saved on this device/);
  const again = await studio({ data }); assert.equal(count(again), 2); assert.match(again.text('studio-save-status'), /Restored/);
  await press(p, 'backup'); const code = p.$('studio-backup-code').value, blob = p.live.get(p.$('studio-backup-download').href);
  assert.match(code, /^[0-9a-f]{32}$/);
  const raw = new Uint8Array(await blob.arrayBuffer()), bad = raw.slice(); bad[bad.length >> 1] ^= 1;
  const q = await studio(); assert.match(await press(q, 'restore'), /Choose a private/);
  const give = (bytes, c) => { Object.defineProperty(q.$('studio-archive'), 'files', { configurable: true, value: [new File([bytes], 'x.scrollcast-project')] }); q.$('studio-recovery-code').value = c; return press(q, 'restore'); };
  assert.match(await give(raw, 'short'), /32-character/); assert.match(await give(raw, '0'.repeat(32)), /Wrong recovery code/);
  assert.match(await give(bad, code), /altered/); assert.match(await give(raw.slice(0, 999), code), /altered/); assert.match(await give(new Uint8Array(100), code), /not a Scrollcast/);
  assert.equal(count(q), 0); assert.match(await give(raw, code), /verified and restored/); assert.equal(count(q), 2);
  await press(p, 'save-stem'); const file = new File([raw], 'old.scrollcast-project');
  Object.defineProperty(p.$('studio-archive'), 'files', { configurable: true, value: [file] }); p.$('studio-recovery-code').value = code;
  assert.match(await press(p, 'restore'), /newer history was kept/); assert.equal(count(p), 3);
});
test('without browser storage the studio works and says to download an archive', { skip }, async () => {
  const p = await studio({ indexedDB: null }); assert.match(p.text('studio-save-status'), /unavailable/);
  assert.match(await begin(p), /Source preserved/); assert.match(p.text('studio-save-status'), /Not saved on this device/);
});
test('a second press while the studio is busy is ignored', { skip }, async () => {
  const p = await studio(); await begin(p); const button = p.$('studio-save-stem'); button.click(); button.onclick?.(); await idle(p); assert.equal(count(p), 3);
});
test('a forged revision in stored history is refused, even after the real one verified', { skip }, async () => {
  const data = {}, p = await studio({ data }); await begin(p); await press(p, 'save-stem');
  const [[id, saved]] = data.projects; data.projects.set(id, structuredClone({ ...saved, media: [] })); const copy = data.projects.get(id); copy.media = saved.media;
  copy.project.revisions[1].action.stem.outMs = 1;
  const q = await studio({ data }); assert.equal(count(q), 0); assert.match(q.text('studio-save-status'), /does not match|signature/);
});
