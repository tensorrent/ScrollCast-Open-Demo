// Loads the shipped page into a DOM and runs the shipped scripts unchanged.
// happy-dom is optional: set HAPPY_DOM to its folder, or the DOM tests skip.
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const read = name => readFileSync(path.join(root, name));

async function loadHappyDom() {
  for (const base of [process.env.HAPPY_DOM, path.join(root, 'node_modules/happy-dom')]) {
    if (base && existsSync(path.join(base, 'lib/index.js'))) return import(pathToFileURL(path.join(base, 'lib/index.js')));
  }
  return null;
}
export const happyDom = await loadHappyDom();
export const skip = happyDom ? false : 'happy-dom is not installed';

export function loadVerifier() {
  const scope = { crypto: globalThis.crypto };
  new Function('globalThis', read('scrollcast-verify.js').toString())(scope);
  return scope.ScrollcastVerify;
}

// A minimal in-memory IndexedDB: enough for the studio's two object stores.
export function fakeIndexedDB(data = {}) {
  const later = fn => queueMicrotask(fn);
  const db = {
    createObjectStore(name) { data[name] ??= new Map(); },
    transaction() {
      const tx = { aborted: false };
      let pending = 0;
      const settle = () => later(() => { if (!pending && !tx.done) { tx.done = true; (tx.aborted ? tx.onabort : tx.oncomplete)?.(); } });
      tx.abort = () => { tx.aborted = true; };
      const request = action => {
        const r = {}; pending++;
        later(() => { r.result = action(); r.onsuccess?.(); pending--; settle(); });
        return r;
      };
      tx.objectStore = name => ({
        get: key => request(() => data[name].get(key)),
        put: (value, key) => request(() => { if (!tx.aborted) data[name].set(key, value); }),
      });
      return tx;
    },
  };
  return { data, open() { const r = { result: db }; later(() => { if (!data.projects) r.onupgradeneeded(); r.onsuccess(); }); return r; } };
}

export function page({ scripts, durations = {}, storage, indexedDB, fetchImpl, MediaSource, now, mediaFails } = {}) {
  const win = new happyDom.Window({ url: 'https://example.test/', settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true, handleDisabledFileLoadingAsSuccess: true } });
  const doc = win.document;
  doc.write(read('index.html').toString().replace(/<script\b[\s\S]*?<\/script>/g, '').replace(/<link\b[^>]*>/g, ''));
  const live = new Map();
  let serial = 0;
  class PageURL extends URL {
    static createObjectURL(blob) { const u = 'blob:test/' + ++serial; live.set(u, blob); return u; }
    static revokeObjectURL(u) { live.delete(u); }
  }
  // Media elements never decode here. Setting src reports metadata or an error.
  const proto = win.HTMLMediaElement.prototype;
  const emit = (el, type) => el.dispatchEvent(new win.Event(type));
  Object.defineProperties(proto, {
    src: { configurable: true, get() { return this.getAttribute('src') || ''; }, set(v) {
      this.setAttribute('src', v); this._time = 0;
      setTimeout(() => { if (this.getAttribute('src') !== v) return; if (mediaFails) emit(this, 'error'); else { this._duration = durations.seconds ?? 60; emit(this, 'loadedmetadata'); emit(this, 'durationchange'); } }, 0);
    } },
    duration: { configurable: true, get() { return this._duration ?? NaN; } },
    paused: { configurable: true, get() { return this._paused ?? true; } },
    currentTime: { configurable: true, get() { return this._time ?? 0; }, set(v) { this._time = v; } },
    muted: { configurable: true, get() { return this._muted ?? this.hasAttribute('muted'); }, set(v) { this._muted = !!v; } },
  });
  proto.play = function () { this._paused = false; emit(this, 'play'); return Promise.resolve(); };
  proto.pause = function () { this._paused = true; emit(this, 'pause'); };
  proto.load = function () { this._duration = NaN; };
  win.HTMLElement.prototype.scrollIntoView = () => {};
  win.Element.prototype.animate = undefined;
  const extra = {
    URL: PageURL, Blob, File, crypto: globalThis.crypto, TextEncoder, TextDecoder, structuredClone,
    console, performance, Uint8Array, ArrayBuffer, DataView, Map, Set, Promise, JSON, Math, Number, String, Array, Object, BigInt, Error, RegExp,
    Date: now ? class extends Date { constructor(...a) { super(...(a.length ? a : [now()])); } static now() { return now(); } } : Date,
    localStorage: storage ?? win.localStorage, indexedDB, MediaSource, ManagedMediaSource: undefined, IntersectionObserver: undefined,
    fetch: fetchImpl, // Short waits run fast; nothing a page leaves running holds the test open.
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms ?? 0, ms >= 5000 ? ms : 4)).unref(), clearTimeout,
    // The DOM's own reader does not accept Node's Blob.
    FileReader: class { readAsDataURL(blob) { blob.arrayBuffer().then(b => { this.result = `data:${blob.type};base64,${Buffer.from(b).toString('base64')}`; this.onload(); }); } },
    navigator: { clipboard: { writeText: async t => { extra.copied = t; } } },
  };
  const scope = new Proxy(win, {
    has: () => true,
    get(target, key) {
      if (key === Symbol.unscopables) return undefined;
      if (['window', 'globalThis', 'self'].includes(key)) return scope;
      if (key === 'document') return doc;
      if (key in extra) return extra[key];
      const value = target[key];
      return value === undefined && key in globalThis ? globalThis[key] : value;
    },
    set(target, key, value) { extra[key] = value; return true; },
  });
  // Language built-ins are passed in directly: looking them up through the proxy makes hashing crawl.
  const fast = 'Uint8Array,Uint32Array,DataView,ArrayBuffer,BigInt,Math,Number,String,Array,Object,Map,Set,JSON,TextEncoder,TextDecoder,Promise,Error,Symbol'.split(',');
  for (const name of scripts) new Function('scope', ...fast, `with (scope) { (function (${fast}) { ${read(name)}\n })(${fast}) }`)(scope, ...fast.map(k => globalThis[k]));
  const $ = id => doc.getElementById(id);
  return {
    win, doc, $, live, extra,
    click: id => (typeof id === 'string' ? $(id) : id).click(),
    change(id, value) { const el = $(id); if (typeof value === 'boolean') el.checked = value; else el.value = value; el.dispatchEvent(new win.Event('change', { bubbles: true })); el.dispatchEvent(new win.Event('input', { bubbles: true })); },
    pick(id, file) { const el = $(id); Object.defineProperty(el, 'files', { configurable: true, value: file ? [file] : [] }); el.dispatchEvent(new win.Event('change', { bubbles: true })); },
    text: id => $(id).textContent,
    async until(test, label = 'condition', ms = 8000) {
      const end = performance.now() + ms;
      for (;;) { const v = test(); if (v) return v; if (performance.now() > end) throw new Error('timed out waiting for ' + label); await new Promise(r => setTimeout(r, 5)); }
    },
  };
}
