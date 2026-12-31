// demo.js — the hero verification demo.
//
// Everything shown here is real. The page loads the signed manifest that
// tools/pack.mjs produced, checks its Ed25519 signature against the publisher
// key compiled into scrollcast-verify.js, then fetches each CMAF segment and
// re-derives BOTH addresses (the 16-hex substrate root and the sha256) from the
// bytes that actually arrived. Only segments that verify are handed to the
// decoder. "Change one byte" flips a real byte in a real segment before
// verification runs, so the halt you see is the shipping verifier rejecting it,
// not a scripted animation.
//
// There is no code path in this file that reports a pass without calling
// ScrollcastVerify.verifySegment on the fetched bytes.

"use strict";

(function () {
  var SC = window.ScrollcastVerify;
  var $ = function (id) { return document.getElementById(id); };
  var el = {
    video: $("sc-video"),
    strip: $("sc-strip"),
    badge: $("sc-badge"),
    halt: $("sc-halt"),
    haltSeg: $("sc-halt-seg"),
    haltExpect: $("sc-halt-expect"),
    haltGot: $("sc-halt-got"),
    statSegs: $("sc-stat-segs"),
    statBlocks: $("sc-stat-blocks"),
    statBytes: $("sc-stat-bytes"),
    note: $("sc-note"),
    tamper: $("sc-tamper"),
    restart: $("sc-restart"),
    stage: $("sc-stage"),
  };

  if (!SC || !el.stage) return;

  var BASE = (document.currentScript && document.currentScript.dataset.base) || "";

  // Verification runs ahead of the playhead by this many segments and no more.
  // That is what the real player does (a bounded buffer window rather than
  // fetching the whole ladder), and it is also what makes the demo legible:
  // the strip fills at the pace of playback instead of completing in a blink.
  var AHEAD_SEGMENTS = 3;
  // Pace when there is no playhead to follow (no MSE, or autoplay blocked).
  // Scaled so the strip fills in about this long regardless of how many
  // segments the film has — a fixed per-segment delay turns a long ladder into
  // a minute of watching nothing in particular.
  var FALLBACK_FILL_MS = 20000;
  var FALLBACK_PACE_MS = 900;   // recomputed once the segment count is known
  // A SourceBuffer that never fires updateend must not wedge the pump.
  var APPEND_TIMEOUT_MS = 8000;
  // If MSE has produced nothing at all by now, stop trusting it and run the
  // verification against the still frame instead. This page is sent cold to
  // people on browsers nobody here can test; it must never sit at zero.
  var MSE_WATCHDOG_MS = 9000;

  var DEFAULT_NOTE = el.note ? el.note.textContent : "";

  var fmt = function (n) { return n.toLocaleString("en-US"); };
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

  // ── state ────────────────────────────────────────────────────────────────
  var manifest = null, rendition = null, segs = [];
  var run = 0;              // bumped on every (re)start; stale async work bails
  var armAt = -1;           // segment index to corrupt, or -1
  var nextIndex = 0;        // next segment the pump will fetch
  var phase = "idle";       // idle | running | halted | complete
  var totals = { segs: 0, blocks: 0, bytes: 0 };
  var cells = [];
  var ms = null, sourceBuffer = null, mseMode = false;
  var mediaUrl = null;
  var forceNoPlayback = false;   // set by the watchdog after MSE fails to deliver

  var MediaSourceCtor = window.ManagedMediaSource || window.MediaSource || null;

  function setBadge(text, kind) {
    el.badge.textContent = text;
    el.badge.className = "sc-badge" + (kind ? " is-" + kind : "");
    document.dispatchEvent(new CustomEvent("scrollcast:sample-state", { detail: { text: text, kind: kind } }));
  }
  function setNote(text) { if (el.note) el.note.textContent = text; }

  function paintStats() {
    el.statSegs.textContent = fmt(totals.segs);
    el.statBlocks.textContent = fmt(totals.blocks);
    el.statBytes.textContent = (totals.bytes / 1048576).toFixed(2);
  }

  function buildStrip(n) {
    el.strip.innerHTML = "";
    cells = [];
    for (var i = 0; i < n; i++) {
      var c = document.createElement("span");
      c.className = "sc-cell";
      el.strip.appendChild(c);
      cells.push(c);
    }
  }

  // Cell tint comes from the REAL root, through the same charToColor the
  // substrate renders with — so the strip is a picture of the address, not decor.
  function paintCell(i, root, failed) {
    var c = cells[i];
    if (!c) return;
    if (failed) { c.className = "sc-cell is-fail"; return; }
    var colors = SC.rootColors(root);
    var r = 0, g = 0, b = 0;
    for (var k = 0; k < colors.length; k++) {
      r += (colors[k] >> 16) & 255; g += (colors[k] >> 8) & 255; b += colors[k] & 255;
    }
    var n = colors.length || 1;
    c.style.background = "rgb(" + Math.round(r / n) + "," + Math.round(g / n) + "," + Math.round(b / n) + ")";
    c.className = "sc-cell is-ok";
  }

  function setTamperLabel() {
    el.tamper.textContent = phase === "complete" ? "Run it again, tampered" : "Change one byte";
  }

  // ── the halt ─────────────────────────────────────────────────────────────
  function halt(segIndex, failure, segBytes) {
    phase = "halted";
    releaseMedia(); // nothing is left to play under the stop screen
    paintCell(segIndex, null, true);
    setBadge("playback stopped", "halt");
    el.haltSeg.textContent =
      "segment " + String(segIndex + 1).padStart(2, "0") +
      " — one byte changed out of " + fmt(segBytes);

    if (failure && failure.kind === "root") {
      el.haltExpect.textContent = failure.expected;
      el.haltGot.textContent = failure.derived;
    } else if (failure && failure.kind === "sha256") {
      el.haltExpect.textContent = failure.expected.slice(0, 16) + "…";
      el.haltGot.textContent = failure.derived.slice(0, 16) + "…";
    } else if (failure && failure.kind === "length") {
      el.haltExpect.textContent = fmt(failure.expected) + " bytes";
      el.haltGot.textContent = fmt(failure.got) + " bytes";
    }
    el.halt.classList.add("is-shown");
    el.tamper.disabled = true;
    el.restart.hidden = false;
    setNote("The decoder never received those bytes. Verification happens before decode, so a corrupted or substituted segment ends the stream instead of quietly degrading it.");
  }

  // ── media pipeline ───────────────────────────────────────────────────────
  function canUseMse(mimeCodec) {
    if (forceNoPlayback) return false;
    if (!MediaSourceCtor) return false;
    try { return MediaSourceCtor.isTypeSupported(mimeCodec); } catch (e) { return false; }
  }

  function openMediaSource(mimeCodec, myRun) {
    return new Promise(function (resolve, reject) {
      var currentSource = new MediaSourceCtor();
      ms = currentSource;
      // ManagedMediaSource (Safari 17+, iOS) requires this on the element it
      // is attached to; harmless for plain MediaSource.
      try { el.video.disableRemotePlayback = true; } catch (e) { /* older engines */ }
      mediaUrl = URL.createObjectURL(currentSource);
      el.video.src = mediaUrl;
      var to = setTimeout(function () { reject(new Error("MediaSource open timed out")); }, 5000);
      currentSource.addEventListener("sourceopen", function () {
        clearTimeout(to);
        if (myRun !== run) return reject(new Error("Screening cancelled"));
        try {
          // Leave SourceBuffer.mode at its default ("segments"): the packager
          // emits fMP4 with correct baseMediaDecodeTime, and this matches the
          // sequence the shipping player is device-verified against.
          sourceBuffer = currentSource.addSourceBuffer(mimeCodec);
          // The fragmented init segment carries no length. Without one the film
          // position stays disabled and reads 0:00 until the last segment.
          try { currentSource.duration = segs.reduce(function (sum, s) { return sum + (s.durationSec || 0); }, 0); } catch (e) { /* position stays off */ }
          resolve();
        } catch (e) { reject(e); }
      }, { once: true });
    });
  }

  function appendBuffer(bytes) {
    var buffer = sourceBuffer;
    return new Promise(function (resolve, reject) {
      if (!buffer) return resolve();
      var timer = setTimeout(function () {
        cleanup();
        reject(new Error("SourceBuffer append timed out"));
      }, APPEND_TIMEOUT_MS);
      var done = function () { cleanup(); resolve(); };
      var fail = function (e) { cleanup(); reject(e instanceof Error ? e : new Error("append failed")); };
      var cleanup = function () {
        clearTimeout(timer);
        buffer.removeEventListener("updateend", done);
        buffer.removeEventListener("error", fail);
      };
      buffer.addEventListener("updateend", done);
      buffer.addEventListener("error", fail);
      try { buffer.appendBuffer(bytes); } catch (e) { fail(e); }
    });
  }

  function waitForIdle() {
    var buffer = sourceBuffer;
    return new Promise(function (resolve) {
      if (!buffer || !buffer.updating) return resolve();
      buffer.addEventListener("updateend", function h() {
        buffer.removeEventListener("updateend", h);
        resolve();
      });
    });
  }

  // ── the run ──────────────────────────────────────────────────────────────
  // Media is content-addressed: the sha256 the signed manifest names for a
  // segment goes into its URL, so a cached response can only ever be the bytes
  // that entry describes and `force-cache` is correct rather than merely fast.
  //
  // Without this the paths are stable across rebuilds, and a returning visitor
  // replays the PREVIOUS deployment's segments out of disk cache — which looks
  // exactly like the page serving different footage than the one it published.
  async function fetchBytes(uri, version) {
    var url = BASE + uri;
    if (version) url += (uri.indexOf("?") < 0 ? "?v=" : "&v=") + version.slice(0, 16);
    var res = await fetch(url, { cache: version ? "force-cache" : "no-cache" });
    if (!res.ok) throw new Error("fetch " + uri + " -> " + res.status);
    return new Uint8Array(await res.arrayBuffer());
  }

  // A real mutation of the real bytes. Nothing downstream is told it happened.
  function flipOneByte(bytes) {
    var i = Math.floor(bytes.length / 2);
    bytes[i] = bytes[i] ^ 0x01;
  }

  // Hold the pump inside a bounded window ahead of the playhead.
  async function holdForWindow(i, myRun) {
    if (!mseMode) { await sleep(FALLBACK_PACE_MS); return; }
    for (;;) {
      if (myRun !== run || phase === "halted") return;
      // If playback is not actually running — autoplay refused, low power
      // mode, the viewer paused it — there is no playhead to follow and
      // gating on currentTime would stall the demo permanently. Pace on a
      // timer instead so verification still visibly proceeds.
      if (el.video.paused) { await sleep(FALLBACK_PACE_MS); return; }
      var t = el.video.currentTime || 0;
      // Before playback actually starts, let a few segments through so there
      // is something to decode; after that, follow the playhead.
      if (t === 0 && i < AHEAD_SEGMENTS) return;
      var segDur = segs[i].durationSec || 2;
      if ((i * segDur) - t < AHEAD_SEGMENTS * segDur) return;
      await sleep(150);
    }
  }

  async function verifyOne(entry, i, myRun) {
    var bytes = await fetchBytes(entry.uri, entry.sha256);
    if (myRun !== run) return false;

    var tampered = false;
    if (i === armAt) { flipOneByte(bytes); armAt = -1; tampered = true; }

    // The shipping verifier: length gate first, then both addresses re-derived
    // from these exact bytes.
    var verdict = SC.verifySegment(bytes, entry);

    if (!verdict.ok) {
      halt(i, verdict.failure, entry.bytes);
      return false;
    }
    if (tampered) {
      // Unreachable unless the verifier is broken. Say so rather than
      // reporting a pass we did not earn.
      halt(i, { kind: "root", expected: entry.root, derived: verdict.derived.root }, entry.bytes);
      return false;
    }

    totals.segs += 1;
    totals.blocks += verdict.derived.blocks;
    totals.bytes += verdict.derived.bytes;
    paintCell(i, entry.root, false);
    paintStats();

    if (mseMode) await appendBuffer(bytes);
    return true;
  }

  // Nothing verified after MSE_WATCHDOG_MS means the decoder path is wedged on
  // an engine we could not test. Give up on it and restart without playback so
  // the verification — the actual point of the demo — still runs.
  function armWatchdog(myRun) {
    setTimeout(function () {
      if (myRun !== run || phase !== "running" || totals.segs > 0) return;
      forceNoPlayback = true;
      start();
    }, MSE_WATCHDOG_MS);
  }

  async function start(tamperAtIndex) {
    var myRun = ++run;
    releaseMedia();
    phase = "running";
    armAt = typeof tamperAtIndex === "number" ? tamperAtIndex : -1;
    nextIndex = 0;
    totals = { segs: 0, blocks: 0, bytes: 0 };
    paintStats();
    el.halt.classList.remove("is-shown");
    el.restart.hidden = false;
    el.tamper.disabled = true;
    el.stage.classList.remove("is-noplayback");
    sourceBuffer = null; ms = null;
    setTamperLabel();

    var raw;
    try {
      // The manifest is the one file whose URL cannot carry its own hash, so it
      // must be revalidated; everything else keys off what it says.
      raw = await (await fetch(BASE + "scrollcast.json", { cache: "no-cache" })).json();
      var loadedManifest = SC.normalizeManifest(raw);
    } catch (e) {
      if (myRun !== run) return;
      phase = "error";
      setBadge("demo unavailable", "halt");
      setNote("Could not load the signed manifest: " + e.message);
      return;
    }
    if (myRun !== run) return;
    manifest = loadedManifest;

    // 1. Trust gate. No media byte is fetched until the manifest's signature
    //    verifies against the publisher key compiled into the bundle.
    var sig = SC.verifyManifest(raw);
    if (!sig.valid) {
      setBadge("signature invalid", "halt");
      setNote("The manifest signature did not verify, so no media is fetched. " + (sig.reason || ""));
      return;
    }
    if (SC.pin && !sig.trusted) {
      setBadge("wrong publisher", "halt");
      setNote("Valid signature, but not from the pinned publisher key. Nothing is fetched.");
      return;
    }
    setBadge("publisher verified", "ok");
    el.tamper.disabled = false;

    rendition = manifest.renditions[0];
    segs = rendition.segments;
    buildStrip(segs.length);
    FALLBACK_PACE_MS = Math.max(150, Math.min(900, Math.round(FALLBACK_FILL_MS / Math.max(1, segs.length))));

    // 2. MSE is the real article: only verified bytes are ever appended, so a
    //    rejected segment simply never reaches the decoder. Where MSE is
    //    unavailable the verification still runs on the same real bytes.
    mseMode = canUseMse(rendition.mimeCodec);
    if (mseMode) {
      try { await openMediaSource(rendition.mimeCodec, myRun); }
      catch (e) { if (myRun !== run) return; mseMode = false; }
    }
    if (myRun !== run) return;
    if (mseMode) armWatchdog(myRun);
    if (!mseMode) {
      el.stage.classList.add("is-noplayback");
      setNote("This browser will not stream through MediaSource, so the picture is a still frame. The verification below is running for real on the same signed segments.");
      document.dispatchEvent(new CustomEvent("scrollcast:sample-state", { detail: { kind: "fallback" } }));
    }
    if (myRun !== run) return;

    try {
      if (mseMode) {
        var initBytes = await fetchBytes(rendition.init.uri, rendition.init.sha256);
        if (myRun !== run) return;
        if (!SC.verifySegment(initBytes, rendition.init).ok) {
          setBadge("init rejected", "halt");
          setNote("The initialization segment failed verification, so playback never starts.");
          return;
        }
        await appendBuffer(initBytes);
        if (myRun !== run) return;
        // Deliberately NOT awaited. WebKit leaves the play() promise pending
        // while the element has no playable data, and the only thing that can
        // supply that data is the loop below — so awaiting it here deadlocks
        // the demo at zero segments on Safari. Start playback and move on.
        el.video.play().catch(function () { /* autoplay refused; the pump copes */ });
      }

      for (var i = 0; i < segs.length; i++) {
        if (myRun !== run || phase === "halted") return;
        nextIndex = i;
        await holdForWindow(i, myRun);
        if (myRun !== run || phase === "halted") return;
        var ok = await verifyOne(segs[i], i, myRun);
        if (!ok) return;
      }

      if (myRun !== run) return;
      if (mseMode) {
        await waitForIdle();
        if (myRun !== run) return;
        try { if (ms && ms.readyState === "open") ms.endOfStream(); } catch (e) {}
      }
      phase = "complete";
      setTamperLabel();
      setBadge("every byte verified", "ok");
      setNote("Every segment was re-addressed from the bytes that arrived and matched the signed manifest. Change one byte and the run ends instead of continuing.");
    } catch (e) {
      if (myRun !== run) return;
      phase = "error";
      setBadge("demo error", "halt");
      setNote(String(e && e.message ? e.message : e));
    }
  }

  // ── controls ─────────────────────────────────────────────────────────────
  function releaseMedia() {
    el.video.pause();
    // Detach before revoking. Pending callbacks retain their own SourceBuffer
    // and run token, so closing/reopening cannot change another run's decoder.
    el.video.removeAttribute("src");
    el.video.load();
    if (mediaUrl) URL.revokeObjectURL(mediaUrl);
    mediaUrl = null;
    sourceBuffer = null; ms = null;
  }
  document.addEventListener("scrollcast:sample", function (event) {
    if (observer) observer.disconnect();
    if (event.detail.action === "start") {
      forceNoPlayback = false;
      setNote(DEFAULT_NOTE);
      start();
    } else if (event.detail.action === "stop") {
      ++run;
      if (phase === "running") setBadge("ready to screen", null);
      phase = "idle";
      releaseMedia();
    }
  });
  // The tamper button must always do something. Mid-run it corrupts the next
  // segment; once the stream has finished it restarts with a segment already
  // marked for corruption, so a visitor who arrives late still sees the halt.
  el.tamper.addEventListener("click", function () {
    if (phase === "running" && nextIndex < segs.length - 1) {
      armAt = nextIndex + 1;
      el.tamper.disabled = true;
      setNote("Armed. One byte of the next segment will be changed in transit.");
    } else {
      start(Math.min(2, Math.max(0, segs.length - 1)));
    }
  });

  // With nothing loaded there is nothing to resume, so Play begins the screening.
  var play = $("sc-play");
  if (play) play.addEventListener("click", function (event) {
    if (phase !== "idle" && phase !== "error" && phase !== "halted") return;
    event.stopImmediatePropagation();
    el.restart.click();
  }, true);

  el.restart.addEventListener("click", function () {
    setNote(DEFAULT_NOTE);
    forceNoPlayback = false;   // give the decoder another chance on an explicit retry
    start();
  });

  // Native controls provide keyboard, touch, volume, and fullscreen access.
  // Start when the screening room approaches the viewport, so the proof has
  // not already finished while the visitor is still reading the introduction.
  if (typeof IntersectionObserver !== "undefined") {
    var observer = new IntersectionObserver(function (entries) {
      if (entries.some(function (entry) { return entry.isIntersecting; })) {
        observer.disconnect();
        if (phase === "idle") start();
      }
    }, { rootMargin: "100px" });
    observer.observe(el.stage);
    el.tamper.disabled = true;
    setBadge("ready to screen", null);
  } else start();
})();
