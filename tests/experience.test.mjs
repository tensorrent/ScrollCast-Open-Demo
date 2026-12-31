import test from 'node:test';
import assert from 'node:assert/strict';
import { page, skip } from './harness.mjs';

async function enter() {
  const p = page({ scripts: ['media-controls.js', 'experience.js'] });
  p.doc.querySelector('.hero [data-experience]').dispatchEvent(new p.win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
  await p.until(() => p.$('experience').dataset.scene === 'watching', 'the screening');
  return p;
}
const play = (p, t) => { const v = p.$('sc-video'); v.currentTime = t; v.dispatchEvent(new p.win.Event('timeupdate')); };

test('the screening moves on to the file tools after 12 seconds, and Exit puts everything back', { skip }, async () => {
  const p = await enter(); play(p, 12);
  await p.until(() => p.$('experience').dataset.scene === 'own', 'your film');
  assert.ok(p.$('experience').contains(p.$('byo-file')));
  p.click('experience-close');
  assert.ok(p.$('byo').contains(p.$('byo-file'))); assert.ok(p.$('demo').contains(p.$('sc-stage'))); assert.equal(p.$('experience').dataset.scene, 'closed');
});
test('typing a viewer ID is not cut off by the 12-second hand-over', { skip }, async () => {
  const p = await enter(); p.$('sc-viewer-id').value = 'AN'; p.$('sc-viewer-id').dispatchEvent(new p.win.Event('input', { bubbles: true }));
  play(p, 13); await new Promise(r => setTimeout(r, 30));
  assert.equal(p.$('experience').dataset.scene, 'watching');
});
