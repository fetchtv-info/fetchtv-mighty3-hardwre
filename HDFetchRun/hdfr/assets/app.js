/* HDFetchRun phase 2 - on-box UI.
 *
 * Only this page can drive the tuner: the Ag_* bridge belongs to the webview.
 * The daemon (hdfrd) just serves these files and answers /api/*, so all UI and
 * tuning state lives here, and the page reports what it does to /api/log so it
 * can be inspected remotely.
 *
 * Rules this file follows:
 *   - nothing is drawn until a key is pressed (the page overlays live video);
 *   - every Ag_* call is wrapped, because they return -1 on failure and some
 *     throw when the tuner has not been initialised;
 *   - the scan is the SUI's own sequence, driven by polling rather than the
 *     SUI's event bus.
 */
(function () {
  "use strict";
  /* Report uncaught load/runtime errors to the daemon log; without this a
     page that fails before its first poll is completely silent remotely. */
  try {
    window.onerror = function (msg, src, line, col) {
      try {
        var ex = new XMLHttpRequest();
        ex.open("GET", "/api/log?msg=" + encodeURIComponent("page: js error " + msg + " @" + src + ":" + line + ":" + col), true);
        ex.send();
      } catch (e2) { }
    };
  } catch (e1) { }

  var K = {
    UP: 38, DOWN: 40, LEFT: 37, RIGHT: 39,
    OK: 1073741994, MENU: 1073742338, BACK: 213, EXIT: 203,
    CHUP: 1073741869, CHDOWN: 1073741867,
    GUIDE: 224, APPS: 1073741974, REC: 210, PLAY: 415, STOP: 413, INFO: 209,
    RED: 403, GREEN: 404, YELLOW: 405, BLUE: 406
  };

  /* VHF then UHF: start kHz, step kHz, channel count. Copied from the vendor's
   * own scan tables (Hybroad_Base), which is what this hardware uses. */
  var SCAN_STAGES = [[177500, 7000, 8], [522500, 7000, 43]];
  var STALL_MS = 20000;      // no progress for this long = treat the stage as done
  var STAGE_MAX_MS = 240000; // hard cap per stage
  var OSD_MS = 3000;

  var osdEl, osdCh, osdName, menuEl, menuBody, menuTabs, menuDev, menuLive, menuFoot, msgEl;
  var modalEl, modalTitle, modalList, modalHint;
  var p = null;
  var channels = [];
  var idx = 0;
  var mode = "boot";          // boot | live | menu | confirm | scan | error
  var menuSel = 0;
  var daemon = {};
  var sig = null, sigAt = 0;      /* last /api/signal document and when it landed */
  var osdTimer = null;
  var scanState = null;
  var lastKey = 0, lastKeyAt = 0, lastKeyTs = 0;

  /* direct channel entry */
  var digits = "", digitTimer = null;

  /* live pause buffer (Ag_timeShift_*). mode: off | live | behind | paused.
     The pause ring keeps recording while paused and evicts from the tail, so
     a paused point eventually falls off the buffer; the OSD shows how far
     behind live the current position is. */
  var tsEl = null, tsTitle = null, tsFill = null, tsCount = null, tsLive = null;
  var ts = {
    active: false, ready: false, mode: "off", gen: 0, len: 1800,
    seekTarget: null, seekTimer: null, tickTimer: null,
    snapPos: null, snapUntil: 0, pausedPos: null, pendingPause: false, lastTuneAt: 0
  };
  var cp = { items: [], idx: 0, viewLcn: 0, timer: null };
  var lastLcn = 0;   /* previous channel, for BACK swap */
  var gd = {
    rows: [], sel: 0, top: 0, start: 0, end: 0, focus: 0, base: 0,
    min: 0, max: 0, seq: 0, timer: null, act: 0, note: "", err: "", guideErr: "",
    popRow: null, popProg: null, viewLcn: 0, pickView: false, badLogo: {},
    kind: "dvb", playlist: "", backMode: "live", viewKey: "", acts: [], label: "",
    retry: 0, retryTimer: null
  };
  var recBodySig = "";
  var schedBodySig = "";
  var oldPvr = { count: 0, total: 0, index: -1, loaded: false };
  var recUi = {
    items: [], rows: [], sel: 0, top: 0, timer: null, freeGb: 0, count: 0, loaded: false,
    dir: "/mnt/usb1/HDFR/recordings",
    sort: "latest", group: "none", view: "list", filter: "all", focus: "list", opt: 0,
    viewMode: "browse", showKey: "", showName: "", showEps: [], showSel: 0, showTop: 0,
    showFocus: "episodes", showAct: 0,
    popRec: null, popFrom: "browse", popAct: 0, popActions: [],
    confirm: null, confirmPrev: null
  };
  var schedUi = {
    entries: [], rules: [], rows: [], next: [], sel: 0, top: 0, timer: null, loaded: false,
    sort: "next", view: "list", filter: "all", focus: "list", opt: 0,
    popItem: null, popKind: "", popFrom: "browse", popAct: 0, popActions: [],
    popRuleId: "", popUpcoming: 0
  };
  var toastTimer = null;
  var pb = {
    active: false, starting: false, restoring: false, gen: 0, id: "", title: "", channel: "",
    path: "", lcn: 0, total: 0, pos: 0, mode: "playing", pausedAt: 0,
    seekTarget: null, seekTimer: null, tickTimer: null, snapPos: null, snapUntil: 0, endHits: 0,
    lastReport: 0, seekMutePrev: null, seekPauseTimer: null
  };

  function playerMuteSave() {
    var prev = 0;
    try { prev = num(call("Ag_audio_getMute", [])); } catch (e) { prev = 0; }
    if (prev !== 0 && prev !== 1) { prev = 0; }
    try { call("Ag_audio_setMute", [1]); } catch (e) { }
    return prev;
  }

  function playerMuteRestore(prev) {
    var v = (prev === 1) ? 1 : 0;
    try { call("Ag_audio_setMute", [v]); } catch (e) { }
  }

  function pbSeekUnmute() {
    if (pb.seekPauseTimer) { clearTimeout(pb.seekPauseTimer); pb.seekPauseTimer = null; }
    if (pb.seekMutePrev !== null && pb.seekMutePrev !== undefined) {
      playerMuteRestore(pb.seekMutePrev);
      pb.seekMutePrev = null;
    }
  }
  var tuneSeq = 0;
  var liveRec = { at: 0, lcn: 0 }; /* double-tap REC while live -> series link */
  var infoUi = { open: false, view: 0, kind: "live", lcn: 0, seq: 0, data: null, timer: null,
    tick: null, pausedWas: false, loadedAt: 0, audioSel: -1, note: "",
    rec: null, streams: null, streamErr: "", playId: "",
    iptvCh: null, iptvPlaylist: "", iptvNow: null };
  var weakSig = { active: false, lcn: 0, name: "", strength: -1, quality: -1,
    threshold: 0 };
  var iptvUi = {
    open: false, view: "playlists", playlists: [], current: null,
    channels: [], rows: [], loaded: false, err: "",
    sel: 0, top: 0, focus: "list", opt: 0, sort: "default", filter: "all", layout: "list",
    pollTimer: null,
    gen: 0, ch: null, hls: null, playing: false,
    lcn: 0, nowTimer: null, retries: 0, scriptLoading: false, retryTimer: null, directFallback: false, paused: false, statusPoll: null, statusAlert: "", status404s: 0,
    lastCt: -1, lastCtAt: 0, recoverTimer: null, tsStatus: null, tsDenied: "",
    favs: {}, hidden: {}, pop: null,
    resTimer: null, resArmed: false, resDone: false, resLast: ""
  };
  var tunePending = false;

  /* ---------- helpers -------------------------------------------------- */

  function $(id) { return document.getElementById(id); }

  function log(msg) {
    try {
      var x = new XMLHttpRequest();
      x.open("GET", "/api/log?msg=" + encodeURIComponent(msg), true);
      x.send();
    } catch (e) { }
  }

  /* Host objects on the gen2 takin (libwebkit-takin 2.2.3008) do not inherit
   * Function.prototype: p[fn].apply is undefined there, while p[fn](...) works.
   * Call the method as a method in that case; gen3 keeps using apply. */
  function invoke(fn, args) {
    var f = p[fn];
    var a = args || [];
    if (typeof f.apply === "function") { return f.apply(p, a); }
    switch (a.length) {
      case 0: return p[fn]();
      case 1: return p[fn](a[0]);
      case 2: return p[fn](a[0], a[1]);
      case 3: return p[fn](a[0], a[1], a[2]);
      case 4: return p[fn](a[0], a[1], a[2], a[3]);
      case 5: return p[fn](a[0], a[1], a[2], a[3], a[4]);
      case 6: return p[fn](a[0], a[1], a[2], a[3], a[4], a[5]);
      case 7: return p[fn](a[0], a[1], a[2], a[3], a[4], a[5], a[6]);
      default: return p[fn](a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7]);
    }
  }

  var DESIGN_W = 1920, DESIGN_H = 1080, lastStage = "";
  function fitStage() {
    var el = $("stage");
    if (!el) { return; }
    var w = window.innerWidth || document.documentElement.clientWidth || DESIGN_W;
    var h = window.innerHeight || document.documentElement.clientHeight || DESIGN_H;
    var s = Math.min(w / DESIGN_W, h / DESIGN_H);
    if (!(s > 0)) { s = 1; }
    el.style.webkitTransform = "scale(" + s + ")";
    el.style.transform = "scale(" + s + ")";
    var key = w + "x" + h + " scale=" + s;
    if (key !== lastStage) {
      lastStage = key;
      var r = el.getBoundingClientRect();
      log("ui: stage " + key + " rect=" + Math.round(r.width) + "x" + Math.round(r.height));
    }
  }

  function call(fn, args) {
    try {
      if (!p || typeof p[fn] !== "function") {
        log("call " + fn + " missing");
        return "throw:missing";
      }
      return invoke(fn, args);
    } catch (e) {
      log("call " + fn + " threw: " + e);
      return "throw:" + e;
    }
  }

  function num(v) {
    var n = parseInt(v, 10);
    return isNaN(n) ? 0 : n;
  }

  function player() {
    try {
      if (typeof AVPlayer !== "undefined") { return AVPlayer; }
      if (window.AVPlayer) { return window.AVPlayer; }
    } catch (e) { }
    return null;
  }

  function channelName(raw) {
    var m = /"channelName0"\s*:\s*"([^"]*)"/.exec(String(raw));
    return m ? m[1] : String(raw).slice(0, 40);
  }

  /* ---------- display -------------------------------------------------- */

  function showOsd(text, name) {
    osdCh.textContent = text || "";
    osdName.textContent = name || "";
    osdEl.className = "";
    if (osdTimer) { clearTimeout(osdTimer); }
    osdTimer = setTimeout(hideOsd, OSD_MS);
  }

  function hideOsd() {
    osdEl.className = "hidden";
    osdTimer = null;
  }

  function showMsg(main, sub) {
    msgEl.innerHTML = "";
    var a = document.createElement("div");
    a.textContent = main;
    msgEl.appendChild(a);
    if (sub) {
      var b = document.createElement("div");
      b.className = "sub";
      b.textContent = sub;
      msgEl.appendChild(b);
    }
    msgEl.className = "";
  }

  function hideMsg() { msgEl.className = "hidden"; }

  /* ---------- channels and tuning -------------------------------------- */

  function readChannels() {
    channels = [];
    var n = num(call("Ag_dvb_Channel_GetCount", [0]));
    for (var i = 0; i < n; i++) {
      var lcn = num(call("Ag_dvb_GetLogicalChannelNumberByIndex", [0, i]));
      var name = channelName(call("Ag_dvb_GetChannelNameByIndex", [0, lcn]));
      // The multiplex frequency lets the daemon tell a stuck recording tuner
      // from a full pool (same call the vendor UI uses).
      var freq = num(call("Ag_dvb_GetFrequencyByLCN", [0, lcn]));
      if (lcn > 0) { channels.push({ lcn: lcn, name: name, freq: freq > 0 ? freq : 0 }); }
    }
    log("channels read: " + channels.length);
    postChannels();
    return channels.length;
  }

  /* The daemon serves /lineup.json but cannot read the tuner, so the page hands
     it the channel list. */
  function postChannels() {
    var x = new XMLHttpRequest();
    x.open("POST", "/api/channels", true);
    x.setRequestHeader("Content-Type", "application/json");
    x.onload = function () { log("channels posted: " + x.status); };
    x.send(JSON.stringify({ channels: channels }));
  }

  function weakReadSignal() {
    var out = { s: -1, q: -1 };
    try {
      if (p && p.Ag_dvb_getCurrentSignalStrength) {
        var v = p.Ag_dvb_getCurrentSignalStrength(0);
        if (v !== undefined && v !== null) { out.s = num(v); }
      }
    } catch (e) {}
    try {
      if (p && p.Ag_dvb_getCurrentSignalQuality) {
        var q = p.Ag_dvb_getCurrentSignalQuality(0);
        if (q !== undefined && q !== null) { out.q = num(q); }
      }
    } catch (e) {}
    return out;
  }

  function weakHide() {
    var w = document.getElementById("weak");
    if (w) { w.className = "hidden"; }
  }

  function weakShow() {
    var w = document.getElementById("weak");
    if (!w) { return; }
    document.getElementById("wk-ch").textContent =
      "CH " + weakSig.lcn + (weakSig.name ? " \u00b7 " + weakSig.name : "");
    var detail = "Strength " + (weakSig.strength >= 0
      ? weakSig.strength + " / 1000 (" + Math.round(weakSig.strength / 10) + "%)"
      : "unknown");
    if (weakSig.quality >= 0) { detail += "  \u00b7  quality " + weakSig.quality; }
    if (weakSig.threshold > 0) { detail += "  \u00b7  guard " + weakSig.threshold; }
    document.getElementById("wk-detail").textContent = detail;
    var hint = "OK: retry";
    if (lastLcn) { hint += "  \u00b7  BACK: previous channel"; }
    hint += "  \u00b7  CH+/\u2212: change channel";
    document.getElementById("wk-hint").textContent = hint;
    w.className = "";
  }

  function weakSuspend() {
    weakHide();
    if (mode === "weak") { mode = "live"; }
  }

  function weakRestore() {
    if (!weakSig.active) { return false; }
    weakHide();
    mode = "weak";
    weakShow();
    log("weak: restore lcn=" + weakSig.lcn);
    return true;
  }

  function tuneScheduleTs(seq, tunedAt) {
    var wait = Math.max(0, 3000 - (Date.now() - tunedAt));
    setTimeout(function () {
      if (seq === tuneSeq && !weakSig.active && (mode === "live" || mode === "menu")) {
        tsStart("tune");
      }
    }, wait);
  }

  function tuneGuard(seq, lcn, attempt, tunedAt) {
    if (seq !== tuneSeq || weakSig.active) { return; }
    var th = weakThreshold();
    if (!th) { tunePending = false; tuneScheduleTs(seq, tunedAt); return; }
    var rd = weakReadSignal();
    /* A fresh reading can take a moment on some muxes; retry a couple of times
       before letting an unknown reading through. */
    if (rd.s < 0 && rd.q < 0 && attempt < 2) {
      setTimeout(function () { tuneGuard(seq, lcn, attempt + 1, tunedAt); }, 700);
      return;
    }
    var bad = (rd.s >= 0 && rd.s < th) || (rd.q >= 0 && rd.q < th);
    if (!bad) { tunePending = false; tuneScheduleTs(seq, tunedAt); return; }
    if (mode === "info") { closeInfo(); }
    var c = channels[idx] || { lcn: lcn, name: "" };
    weakSig.active = true;
    weakSig.lcn = lcn;
    weakSig.name = c.name || "";
    weakSig.strength = rd.s;
    weakSig.quality = rd.q;
    weakSig.threshold = th;
    tunePending = false;
    tsStop("weak", true);
    /* The decoder can spin on an unusable stream and make the whole page feel
       sluggish; release it while the message is up. OK retries, BACK swaps. */
    call("Ag_dvb_stop", [0]);
    hideOsd(); hideMsg();
    weakShow();
    mode = "weak";
    log("tune: weak signal lcn=" + lcn + " strength=" + rd.s + " quality=" + rd.q + " threshold=" + th);
  }

  function tune(lcn, why) {
    var seq = ++tuneSeq;
    weakSig.active = false;
    tunePending = false;
    weakHide();
    if (mode === "weak") { mode = "live"; }
    hideMsg();
    liveRec.at = 0; liveRec.lcn = 0;
    ts.lastTuneAt = Date.now();
    /* A live buffer holds the decoder: stop it before any retune, then start a
       fresh one once the new channel is on the plane. */
    tsStop("tune", true);
    call("Ag_dvb_stop", [0]);
    var r = call("Ag_dvb_play", [0, lcn]);
    log("tune lcn=" + lcn + " why=" + why + " r=" + r);
    var prevLcn = channels[idx] ? channels[idx].lcn : 0;
    for (var i = 0; i < channels.length; i++) {
      if (channels[i].lcn === lcn) { idx = i; break; }
    }
    var c = channels[idx] || { lcn: lcn, name: "" };
    if (r === 0 || r === "0") {
      if (prevLcn && prevLcn !== lcn) { lastLcn = prevLcn; }
      showOsd("CH " + c.lcn, c.name);
      reportViewing(c);
      tunePending = true;
      var tunedAt = Date.now();
      setTimeout(function () { tuneGuard(seq, lcn, 0, tunedAt); }, 1200);
    }
    return r;
  }

  function step(delta) {
    if (!channels.length) { return; }
    idx = (idx + delta + channels.length) % channels.length;
    tune(channels[idx].lcn, "key");
  }

  /* ---------- direct channel entry -------------------------------------- */

  function clearDigits() {
    digits = "";
    if (digitTimer) { clearTimeout(digitTimer); digitTimer = null; }
  }

  function commitDigits() {
    if (!digits) { return false; }
    var n = Number(digits);
    clearDigits();
    var hit = null;
    for (var i = 0; i < channels.length; i++) {
      if (channels[i].lcn === n) { hit = channels[i]; break; }
    }
    if (hit) {
      log("digits: " + n);
      tune(hit.lcn, "digits");
    } else {
      showOsd("CH " + n, "no such channel");
      log("digits: no channel " + n);
    }
    return true;
  }

  function addDigit(d) {
    digits += String(d);
    showOsd("CH " + digits, "");
    if (digitTimer) { clearTimeout(digitTimer); }
    digitTimer = setTimeout(commitDigits, 2000);
    if (digits.length >= 3) { commitDigits(); }
  }

  /* ---------- live pause buffer (Ag_timeShift_* / PLTV) ------------------
   * Units (verified on hardware): setBufferSize and the time getters are
   * seconds; seek is SECONDS; getters return -1 while no buffer runs. Status:
   * 1 buffer running at live, 2 paused, 0 playing from the buffer.
   * Pausing straight from live fails: call play() first, then pause(). The
   * first pause reports position 0, so snapshot the head before pausing.
   */
  function tsLenSec() {
    var m = num(daemon.ts_buffer_min);
    if (!m) { m = 30; }
    return m * 60;
  }

  function tsRead() {
    var st = num(call("Ag_timeShift_getStatus", []));
    var rec = num(call("Ag_timeShift_getRecordTime", []));
    var play = num(call("Ag_timeShift_getPlayTime", []));
    var tot = num(call("Ag_timeShift_getTotalTime", []));
    var pos = 0;
    if (rec > 0) {
      if (st === 1) {
        /* Recording at live: the buffer is at its head (play reads 0). */
        pos = rec;
      } else {
        /* Playing from the buffer / paused. Reconstruct position once the ring
           has wrapped (getTotalTime is monotonic; getRecordTime is its length). */
        pos = (tot > rec) ? (rec - (tot - play)) : play;
      }
    }
    if (pos < 0) { pos = 0; }
    if (rec > 0 && pos > rec) { pos = rec; }
    var behind = rec - pos;
    if (behind < 0) { behind = 0; }
    return { st: st, rec: rec, play: play, tot: tot, pos: pos, behind: behind };
  }

  function tsPosition() {
    var r = tsRead();
    var pos = r.pos;
    if (ts.seekTarget !== null) {
      pos = ts.seekTarget;
    } else if (ts.mode === "paused" && ts.pausedPos !== null && ts.pausedPos !== undefined) {
      pos = ts.pausedPos;
    } else if (ts.snapPos !== null && Date.now() < ts.snapUntil && pos <= 1) {
      pos = Math.min(ts.snapPos, r.rec > 0 ? r.rec : ts.snapPos);
    }
    if (r.rec > 0 && pos > r.rec) { pos = r.rec; }
    var behind = r.rec - pos;
    if (behind < 0) { behind = 0; }
    return { rec: r.rec, pos: pos, behind: behind };
  }

  function tsFmt(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    var h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
    function two(n) { return n < 10 ? "0" + n : "" + n; }
    return (h ? h + ":" + two(m) : m) + ":" + two(s);
  }

  function tsChannelLabel() {
    var c = channels[idx] || {};
    if (!c.lcn) { return "live TV"; }
    return "CH " + c.lcn + (c.name ? " \u00b7 " + c.name : "");
  }

  function showTsOsd() {
    if (!tsEl) { return; }
    var q = tsPosition();
    /* While a scrub is pending the bar previews the target; only after it
       commits and playback is actually held does it read "Paused". */
    tsTitle.textContent = (ts.seekTarget !== null ? "Seek: " : "Paused: ") + tsChannelLabel();
    var pct = q.rec > 0 ? Math.max(0, Math.min(100, (q.pos / q.rec) * 100)) : 0;
    tsFill.style.width = pct.toFixed(1) + "%";
    tsCount.textContent = tsFmt(q.pos);
    tsLive.textContent = "LIVE -" + tsFmt(q.behind);
    tsEl.className = "";
  }

  function hideTsOsd() {
    if (tsEl) { tsEl.className = "hidden"; }
  }

  function stopTsTick() {
    if (ts.tickTimer) { clearInterval(ts.tickTimer); ts.tickTimer = null; }
  }

  function startTsTick() {
    stopTsTick();
    ts.tickTimer = setInterval(function () {
      if (mode !== "live") { return; }
      if (ts.mode === "paused" || ts.seekTarget !== null || Date.now() < ts.snapUntil) {
        showTsOsd();
      }
    }, 500);
  }

  function tsStart(why) {
    if (!p || ts.active) { return; }
    /* The timeshift engine deletes a PLTV entry through the media index before
       it starts; with the PVR database uninitialised that call crashed takin
       (watchdog reboot). Ag_record_init must have finished first. */
    if (!pvrReady) {
      ensurePvr(function (ok) {
        if (ok && !ts.active && (mode === "live" || mode === "menu")) { tsStart(why); }
      });
      log("ts: waiting for pvr init why=" + why);
      return;
    }
    var len = tsLenSec();
    var g = ++ts.gen;
    ts.len = len;
    call("Ag_timeShift_setBufferSize", [len]);
    /* startRecording is a void native call: the JS return value is junk (0 or
       -1 depending on the last register state), so success is judged only by
       getRecordTime filling within the watchdog window. */
    var r = call("Ag_timeShift_startRecording", []);
    log("ts: start len=" + len + " why=" + why + " r=" + r);
    ts.active = true; ts.ready = false; ts.mode = "live";
    var t0 = Date.now();
    (function watch() {
      if (!ts.active || ts.gen !== g) { return; }
      var rec = num(call("Ag_timeShift_getRecordTime", []));
      if (rec > 0) {
        ts.ready = true;
        log("ts: buffer filling rec=" + rec + " len=" + ts.len);
        if (ts.pendingPause && ts.mode === "live") {
          ts.pendingPause = false;
          tsTogglePause();
        }
        return;
      }
      if (Date.now() - t0 > 6000) {
        log("ts: watchdog - buffer not filling after 6s, stopping");
        call("Ag_timeShift_stop", [1]);
        ts.active = false; ts.ready = false; ts.mode = "off";
        return;
      }
      setTimeout(watch, 500);
    })();
  }

  function tsStop(why, force) {
    if (!ts.active && ts.mode === "off" && !force) { return; }
    ts.gen++;
    if (ts.seekTimer) { clearTimeout(ts.seekTimer); ts.seekTimer = null; }
    ts.seekTarget = null;
    ts.snapPos = null; ts.snapUntil = 0;
    ts.pausedPos = null;
    ts.pendingPause = false;
    stopTsTick();
    hideTsOsd();
    var r = call("Ag_timeShift_stop", [1]);
    ts.active = false; ts.ready = false; ts.mode = "off";
    log("ts: stop why=" + (why || "") + " r=" + r + (force ? " (forced)" : ""));
  }

  /* In-place timeshift Info updates: rebuild only the moving text/bar so the
     artwork <img> is never recreated (which flashed/reloaded it every second). */
  function liveInfoHeaderText() {
    var d = infoUi.data;
    var lcn = d ? d.lcn : infoUi.lcn;
    var name = d ? d.name : (infoChannelFor(lcn).name || "");
    var src = d ? d.source : "";
    var tsPaused = (ts.mode === "paused");
    var tsSeeking = (ts.seekTarget !== null);
    var tsBehind = (ts.mode === "behind");
    return "CH " + lcn + (src === "eit" ? " (EIT)" : "") + " \u00b7 " + name +
      (tsPaused ? "  \u00b7  PAUSED" : (tsSeeking ? "  \u00b7  SEEKING" : (tsBehind ? "  \u00b7  BEHIND LIVE" : "")));
  }

  function updateLiveTsInfo() {
    if (mode !== "info" || infoUi.kind !== "live" || infoUi.view) { return; }
    var posEl = $("ip-ts-pos"), fillEl = $("ip-ts-fill"), stEl = $("ip-ts-state");
    if (!posEl && !fillEl) { return; }
    var tq = tsPosition();
    var tsPaused = (ts.mode === "paused");
    var tsSeeking = (ts.seekTarget !== null);
    var tsBehind = (ts.mode === "behind");
    $("ip-ch").textContent = liveInfoHeaderText();
    if (stEl) {
      stEl.className = tsPaused ? "ip-paused" : "";
      stEl.textContent = tsPaused ? "Paused" : (tsSeeking ? "Seeking" : "Behind live");
    }
    if (posEl) {
      posEl.textContent = " " + tsFmt(tq.pos) + " / " + tsFmt(tq.rec) +
        "  \u00b7  " + tsFmt(tq.behind) + " behind live";
    }
    if (fillEl) {
      fillEl.style.width = (tq.rec > 0 ? Math.max(0, Math.min(100, (tq.pos / tq.rec) * 100)) : 0).toFixed(1) + "%";
    }
  }

  function livePauseInfoRefresh() {
    if (ts.mode !== "paused" && ts.seekTarget === null && ts.mode !== "behind") { return; }
    if (mode === "info" && infoUi.kind === "live") {
      if (!infoUi.view && ($("ip-ts-pos") || $("ip-ts-fill"))) { updateLiveTsInfo(); }
      else { renderInfo(); }
      infoArmTimer();
      return;
    }
    if (mode === "live") { openInfo(); }
  }

  function tsTogglePause() {
    /* Second press while a pause is still pending cancels it. */
    if (ts.pendingPause) {
      ts.pendingPause = false;
      log("ts: pause request cancelled");
      return;
    }
    if (!ts.active) {
      /* Buffer not started yet (within the 3 s after a tune): remember the
         pause and let the tune timer start the buffer; the watchdog then
         honours the pause as soon as it fills. */
      ts.pendingPause = true;
      log("ts: pause requested, buffer not started");
      if (Date.now() - (ts.lastTuneAt || 0) >= 3000) { tsStart("play-key"); }
      return;
    }
    if (!ts.ready) {
      /* Buffer was just (re)started by a tune: honour the key once it fills. */
      ts.pendingPause = true;
      log("ts: pause requested, waiting for buffer");
      return;
    }
    /* A pending scrub is settled first: PLAY then means "play from here". */
    if (ts.seekTarget !== null) {
      if (ts.seekTimer) { clearTimeout(ts.seekTimer); ts.seekTimer = null; }
      var stgt = ts.seekTarget;
      ts.seekTarget = null;
      if (ts.mode === "paused") {
        var sr = call("Ag_timeShift_seek", [Math.round(stgt)]);
        var rr0 = call("Ag_timeShift_resume", []);
        ts.mode = "behind"; ts.pausedPos = null;
        ts.snapPos = stgt; ts.snapUntil = Date.now() + 1500;
        hideTsOsd(); stopTsTick();
        log("ts: seek " + Math.round(stgt) + " + resume seek=" + sr + " resume=" + rr0);
        return;
      }
      ts.seekTarget = stgt;
      tsSeekCommit();
    }
    if (ts.mode === "paused") {
      var pausedPos = (ts.pausedPos !== null && ts.pausedPos !== undefined) ? ts.pausedPos : tsPosition().pos;
      var rr = call("Ag_timeShift_resume", []);
      ts.mode = "behind";
      ts.snapPos = null; ts.snapUntil = 0;
      ts.pausedPos = null;
      if (mode === "info" && infoUi.kind === "live") { closeInfo(); }
      hideTsOsd(); stopTsTick();
      log("ts: resume r=" + rr + " pos=" + pausedPos);
      return;
    }
    var q0 = tsPosition();
    var q0r = tsRead();
    if (ts.mode === "live") { call("Ag_timeShift_play", []); }
    var r = call("Ag_timeShift_pause", []);
    ts.mode = "paused";
    ts.pausedPos = q0.pos > 0 ? q0.pos : q0.rec;
    ts.snapPos = ts.pausedPos;
    ts.snapUntil = Date.now() + 2000;
    log("ts: pause r=" + r + " pos=" + q0.pos + " rec=" + q0.rec + " play=" + q0r.play +
        " tot=" + q0r.tot + " st=" + q0r.st);
    stopTsTick(); hideTsOsd();
    livePauseInfoRefresh();
    /* Guard: if pause did not take (status is not 2), try once more. */
    setTimeout(function () {
      if (ts.mode !== "paused" || !ts.active) { return; }
      var st = num(call("Ag_timeShift_getStatus", []));
      if (st !== 2) {
        var r2 = call("Ag_timeShift_pause", []);
        log("ts: pause retry status=" + st + " r=" + r2);
      }
    }, 300);
  }

  /* Scrubbing is preview-only: each LEFT/RIGHT press moves the OSD position and
     pushes the commit out; the native seek runs once the viewer stops, so
     stepping back a few minutes is one jump instead of a stutter per press. */
  function tsSeekBy(delta) {
    if (!ts.active || !ts.ready || ts.mode === "off") { return; }
    var q = tsPosition();
    var base = (ts.seekTarget !== null) ? ts.seekTarget : q.pos;
    var target = base + delta;
    if (target < 0) { target = 0; }
    if (q.rec > 0 && target > q.rec - 1) { target = q.rec > 1 ? q.rec - 1 : q.rec; }
    ts.seekTarget = target;
    livePauseInfoRefresh();
    if (ts.seekTimer) { clearTimeout(ts.seekTimer); }
    ts.seekTimer = setTimeout(tsSeekCommit, 1500);
    log("ts: seek pending " + Math.round(target) + " (delta " + delta + ", mode " + ts.mode + ")");
  }

  function tsSeekCommit() {
    ts.seekTimer = null;
    var target = ts.seekTarget;
    if (target === null) { return; }
    ts.seekTarget = null;
    var wasPaused = (ts.mode === "paused");
    if (ts.mode === "live") {
      /* Coming off live the buffer is not playing yet; move onto it now, at
         the final scrub position, rather than on the first key press. */
      call("Ag_timeShift_play", []);
      ts.mode = "behind";
    }
    var r = call("Ag_timeShift_seek", [Math.round(target)]);
    ts.snapPos = target;
    ts.snapUntil = Date.now() + 1500;
    if (wasPaused) {
      ts.mode = "paused";
      ts.pausedPos = target;
      /* A seek resumes playback by itself: re-issue pause once it lands. */
      setTimeout(function () {
        if (ts.mode === "paused" && ts.active) {
          call("Ag_timeShift_pause", []);
          livePauseInfoRefresh();
        }
      }, 400);
      livePauseInfoRefresh();
    } else {
      ts.mode = "behind";
      livePauseInfoRefresh();
      stopTsTick();
    }
    log("ts: seek " + Math.round(target) + " r=" + r + (wasPaused ? " re-pause" : ""));
  }

  function tsSync() {
    if (!ts.active) { return; }
    if (mode === "info" && infoUi.kind === "live") { closeInfo(); }
    var r = call("Ag_timeShift_sync", []);
    ts.mode = "live";
    ts.seekTarget = null;
    if (ts.seekTimer) { clearTimeout(ts.seekTimer); ts.seekTimer = null; }
    ts.snapPos = null; ts.snapUntil = 0; ts.pausedPos = null;
    hideTsOsd(); stopTsTick();
    log("ts: sync r=" + r);
  }

  /* ---------- channel picker (OK over live TV) --------------------------- */

  function p2(n) { return n < 10 ? "0" + n : "" + n; }

  /* Local wall-clock time. The webview reports the box's configured timezone
     (Date#getTimezoneOffset), so the same page works in any state without
     hard-coding Adelaide; times arrive as unix seconds (UTC). */
  function localClock(unix) {
    var d = new Date(unix * 1000);
    return p2(d.getHours()) + ":" + p2(d.getMinutes());
  }

  function localDateLabel(unix) {
    var d = new Date(unix * 1000);
    var days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    var mons = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return days[d.getDay()] + " " + d.getDate() + " " + mons[d.getMonth()];
  }

  function cpItemAt(off) {
    var n = cp.items.length;
    if (!n) { return null; }
    return cp.items[(cp.idx + off + n) % n];
  }

  /* The picker walks the advertised channels; if one of a service's other LCNs
     is what the box is actually showing (7 vs the advertised 70), show that
     number so the centre box always reads as the current LCN. */
  function cpDisplayLcn(it) {
    if (!it) { return 0; }
    var l = it.lcns || [];
    if (cp.viewLcn && (it.lcn === cp.viewLcn || l.indexOf(cp.viewLcn) >= 0)) { return cp.viewLcn; }
    return it.lcn;
  }

  function cpFill(prefix, it) {
    var lcnEl = $(prefix + "-lcn"), nameEl = $(prefix + "-name"), progEl = $(prefix + "-prog"),
        nextEl = $(prefix + "-next"), fillEl = $(prefix + "-fill");
    if (!lcnEl) { return; }
    if (!it) {
      lcnEl.textContent = ""; nameEl.textContent = ""; progEl.textContent = "";
      nextEl.textContent = ""; fillEl.style.width = "0%";
      return;
    }
    lcnEl.textContent = "CH " + cpDisplayLcn(it) + (it.source === "eit" ? " (EIT)" : "");
    nameEl.textContent = it.name || "";
    var has = it.title && it.stop > 0;
    progEl.textContent = has ? it.title : "No programme guide information";
    nextEl.innerHTML = "";
    if (it.next) {
      var when = "Next at " + (it.next_start ? localClock(it.next_start) : "--:--") + ":";
      // Put the programme name on its own line when the current title is
      // short enough to leave room; otherwise keep it inline and ellipsized.
      var progOne = progEl.offsetHeight > 0 && progEl.offsetHeight <= (prefix === "cp-cur" ? 58 : 50);
      if (progOne) {
        nextEl.appendChild(el("span", "cp-next-when", when));
        nextEl.appendChild(el("span", "cp-next-title", it.next));
      } else {
        nextEl.textContent = when + " " + it.next;
      }
    }
    var pct = 0;
    if (has && it.stop > it.start) {
      pct = Math.max(0, Math.min(100, (Date.now() / 1000 - it.start) / (it.stop - it.start) * 100));
    }
    fillEl.style.width = pct.toFixed(1) + "%";
  }

  function renderChPick() {
    cpFill("cp-prev", cpItemAt(-1));
    cpFill("cp-cur", cpItemAt(0));
    cpFill("cp-next", cpItemAt(1));
    var clk = document.getElementById("cp-clock");
    if (clk) { clk.textContent = localClock(Date.now() / 1000); }
  }

  function chpickEl() { return document.getElementById("chpick"); }

  function cpFetch(cb) {
    var x = new XMLHttpRequest();
    x.open("GET", "/api/now?t=" + new Date().getTime(), true);
    x.timeout = 4000;
    x.onload = function () {
      if (x.status !== 200) { cb(false); return; }
      var d = null;
      try { d = JSON.parse(x.responseText); } catch (e) { cb(false); return; }
      cp.items = (d.items || []).slice().sort(function (a, b) { return a.lcn - b.lcn; });
      cb(cp.items.length > 0);
    };
    x.onerror = x.ontimeout = function () { cb(false); };
    x.send();
  }

  /* If /api/now cannot be read the picker still changes channel: use the
     page's own channel list in LCN order, with no programme data. */
  function cpFallback() {
    var seen = {}, list = [];
    for (var i = 0; i < channels.length; i++) {
      var c = channels[i];
      if (!c.lcn || seen[c.lcn]) { continue; }
      seen[c.lcn] = true;
      list.push({ lcn: c.lcn, name: c.name || "", lcns: [c.lcn] });
    }
    list.sort(function (a, b) { return a.lcn - b.lcn; });
    cp.items = list;
  }

  function cpOpen() {
    if (mode !== "live") { return; }
    microClose();
    cp.viewLcn = channels[idx] ? channels[idx].lcn : 0;
    hideOsd();
    log("chpick: open view=" + cp.viewLcn);
    cpFetch(function (ok) {
      if (!ok) { cpFallback(); log("chpick: /api/now failed, using local channel list"); }
      var found = 0;
      for (var i = 0; i < cp.items.length; i++) {
        var l = cp.items[i].lcns || [];
        if (cp.items[i].lcn === cp.viewLcn || l.indexOf(cp.viewLcn) >= 0) { found = i; break; }
      }
      cp.idx = found;
      mode = "chpick";
      if (ts.mode === "paused") { hideTsOsd(); }
      chpickEl().className = "";
      var clk = document.getElementById("cp-clock");
      if (clk) { clk.className = ""; }
      renderChPick();
      if (cp.timer) { clearInterval(cp.timer); }
      cp.timer = setInterval(cpTick, 10000);
      log("chpick: shown idx=" + cp.idx + " lcn=" + cpDisplayLcn(cp.items[cp.idx]) + " n=" + cp.items.length);
    });
  }

  function cpTick() {
    if (mode !== "chpick") { return; }
    var cur = cpItemAt(0);
    var now = Date.now() / 1000;
    if (cur && cur.stop > 0 && cur.stop <= now) {
      var want = cpDisplayLcn(cur);
      cpFetch(function (ok) {
        if (!ok || mode !== "chpick") { renderChPick(); return; }
        for (var i = 0; i < cp.items.length; i++) {
          var l = cp.items[i].lcns || [];
          if (cp.items[i].lcn === want || cpDisplayLcn(cp.items[i]) === want || l.indexOf(want) >= 0) {
            cp.idx = i;
            break;
          }
        }
        renderChPick();
      });
      return;
    }
    renderChPick();
  }

  function cpMove(d) {
    if (!cp.items.length) { return; }
    cp.idx = (cp.idx + d + cp.items.length) % cp.items.length;
    renderChPick();
    log("chpick: sel idx=" + cp.idx + " lcn=" + cpDisplayLcn(cp.items[cp.idx]));
  }

  function cpClose(silent) {
    if (cp.timer) { clearInterval(cp.timer); cp.timer = null; }
    chpickEl().className = "hidden";
    var clk = document.getElementById("cp-clock");
    if (clk) { clk.className = "hidden"; }
    mode = "live";
    if (!silent && ts.mode === "paused") { livePauseInfoRefresh(); }
    log("chpick: close");
  }

  function cpTune() {
    var it = cpItemAt(0);
    if (!it) { cpClose(); return; }
    var target = cpDisplayLcn(it);
    var cur = channels[idx] ? channels[idx].lcn : 0;
    cpClose();
    if (target === cur) { log("chpick: same channel " + target); return; }
    log("chpick: tune lcn=" + target);
    tune(target, "chpick");
  }

  function openChPick() { cpOpen(); }

  /* ---------- recording playback (Ag_localPlayer_*) ---------------------- */

  function pbFmt(sec) { return tsFmt(sec); }

  /* When paused, the completion estimate is anchored to the wall-clock moment
     of the pause: pausedAt + time remaining at the paused/scrubbing position. */
  function pbEndsAt(pos) {
    if (!pb.total || pb.total <= 0) { return 0; }
    var rem = Math.max(0, pb.total - pos);
    var base = pb.mode === "paused" && pb.pausedAt ? pb.pausedAt : Math.floor(Date.now() / 1000);
    return base + rem;
  }

  function pbDisplayPos() {
    if (pb.seekTarget !== null) { return pb.seekTarget; }
    if (pb.snapPos !== null && Date.now() < pb.snapUntil && pb.pos <= 1) { return pb.snapPos; }
    return pb.pos;
  }

  function showPbOsd(titlePrefix) {
    if (!tsEl) { return; }
    var pos = pbDisplayPos();
    var total = pb.total > 0 ? pb.total : 0;
    var seeking = pb.seekTarget !== null;
    var prefix = titlePrefix || (seeking ? "Seek: " : (pb.mode === "paused" ? "Paused: " : "Playing: "));
    tsTitle.textContent = prefix + pb.title;
    var pct = total > 0 ? Math.max(0, Math.min(100, (pos / total) * 100)) : 0;
    tsFill.style.width = pct.toFixed(1) + "%";
    tsCount.textContent = pbFmt(pos) + (total > 0 ? " / " + pbFmt(total) : "");
    var ends = pbEndsAt(pos);
    tsLive.textContent = ends ? ("Ends " + localClock(ends)) : "";
    tsEl.className = "";
  }

  function pbUpdateWatched(id, watched) {
    for (var i = 0; i < recUi.items.length; i++) {
      if (recUi.items[i].id === id) {
        recUi.items[i].watched = !!watched;
        if (watched && !recUi.items[i].watched_at) { recUi.items[i].watched_at = Math.floor(Date.now() / 1000); }
        break;
      }
    }
  }

  /* Report position/duration so the daemon can persist progress and apply the
     watched rule (90% played or <3 min left). watchedNow forces watched (EOF). */
  function pbReport(watchedNow) {
    if (!pb.id || pb.total <= 0) { return; }
    var pos = Math.floor(pbDisplayPos());
    if (pos < 0) { pos = 0; }
    var rid = pb.id;
    var url = "/api/record/progress?id=" + encodeURIComponent(rid) +
      "&pos=" + pos + "&total=" + Math.floor(pb.total) + (watchedNow ? "&mark=watched" : "");
    var x = new XMLHttpRequest();
    x.open("POST", url, true);
    x.timeout = 4000;
    x.onload = function () {
      if (x.status === 200) {
        try {
          var d = JSON.parse(x.responseText);
          if (d.watched) { pbUpdateWatched(rid, true); }
          if (d.recording) {
            for (var i = 0; i < recUi.items.length; i++) {
              if (recUi.items[i].id === rid) {
                recUi.items[i].position = d.recording.position || pos;
                recUi.items[i].duration = d.recording.duration || Math.floor(pb.total);
                recUi.items[i].watched = !!d.recording.watched;
                recUi.items[i].watched_at = d.recording.watched_at || recUi.items[i].watched_at;
                break;
              }
            }
          }
          log("play: progress pos=" + pos + " total=" + Math.floor(pb.total) + " watched=" + (d.watched ? 1 : 0));
        } catch (e) {}
      }
    };
    x.send();
  }

  function stopPbTick() {
    if (pb.tickTimer) { clearInterval(pb.tickTimer); pb.tickTimer = null; }
  }

  function pbTick() {
    if ((mode !== "play" && mode !== "pinfo") || !pb.active) { return; }
    var cur = num(call("Ag_localPlayer_File_GetCurTime", []));
    var tot = num(call("Ag_localPlayer_File_GetTotalTime", []));
    if (tot > 0) { pb.total = tot; }
    if (pb.snapPos !== null && Date.now() < pb.snapUntil && cur <= 1) { cur = pb.snapPos; }
    pb.pos = cur;
    if (pb.mode === "playing" && pb.seekTarget === null) {
      var nowMs = Date.now();
      if (nowMs - (pb.lastReport || 0) >= 5000) {
        pb.lastReport = nowMs;
        pbReport(false);
      }
    }
    if (pb.mode === "paused" || pb.seekTarget !== null) {
      /* Pause uses the Info overlay, not the old ts OSD. If the overlay is
         hidden (BACK), stay paused without redisplaying anything. */
      pb.endHits = 0;
      return;
    }
    /* At end of file Ag_localPlayer_File_GetCurTime can report -1. */
    if (pb.total > 2 && (pb.pos < 0 || pb.pos >= pb.total - 1)) {
      pb.endHits++;
      if (pb.endHits >= 2) {
        pb.endHits = 0;
        log("play: reached end pos=" + pb.pos + " total=" + pb.total);
        finishPlayback("ended");
      }
    } else {
      pb.endHits = 0;
    }
  }

  function startPbTick() {
    stopPbTick();
    pb.tickTimer = setInterval(pbTick, 500);
  }

  function startPlayback(rec, startPos) {
    if ((mode !== "recs" && mode !== "rdetail") || !rec) { return; }
    var resumeSec = num(startPos || 0);
    if (resumeSec < 0) { resumeSec = 0; }
    if (rec.status === "recording") { toast("Recording still in progress"); log("play: refused, still recording " + rec.id); return; }
    if (!rec.size) { toast("Nothing to play"); return; }
    var dir = recUi.dir || "/mnt/usb1/HDFR/recordings";
    var path = dir + "/" + rec.file;
    if (!rec.file) { toast("Nothing to play"); return; }

    if (recUi.timer) { clearInterval(recUi.timer); recUi.timer = null; }
    $("recs").className = "hidden";
    $("rdetail").className = "hidden";
    hideOsd(); hideMsg(); clearDigits();
    if (ts.mode === "paused") { hideTsOsd(); }

    var gen = ++pb.gen;
    pb.active = false; pb.starting = true; pb.restoring = false;
    pb.id = rec.id; pb.title = rec.title || rec.channel || rec.file; pb.channel = rec.channel || "";
    pb.path = path; pb.lcn = guideViewingChannel();
    pb.total = 0; pb.pos = 0; pb.mode = "playing"; pb.pausedAt = 0;
    pb.seekTarget = null; pb.snapPos = null; pb.snapUntil = 0; pb.endHits = 0;
    pb.lastReport = 0;
    if (pb.seekTimer) { clearTimeout(pb.seekTimer); pb.seekTimer = null; }
    mode = "play";
    log("play: start id=" + rec.id + " title=" + JSON.stringify(pb.title) + " file=" + rec.file +
      (resumeSec > 0 ? " resume=" + resumeSec : ""));

    /* Release live TV and the timeshift buffer first, then enter the local
       media player: Ag_localPlayer needs DVB stopped ~2 s earlier. */
    tsStop("playback", true);
    call("Ag_dvb_stop", [0]);
    pb.starting = true;
    setTimeout(function () {
      if (pb.gen !== gen) { return; }
      var e = call("Ag_localPlayer_Control_Enter", []);
      var o = call("Ag_localPlayer_File_OpenDir", [dir, 1, 0, 0]);
      var r;
      if (resumeSec > 0) {
        r = call("Ag_localPlayer_File_Play_Pos", [path, Math.round(resumeSec * 1000)]);
      } else {
        r = call("Ag_localPlayer_File_Play", [path]);
      }
      log("play: enter=" + e + " opendir=" + o + " play=" + r + " path=" + path +
        (resumeSec > 0 ? " resume=" + resumeSec : ""));
      if (r !== 0 && r !== "0") {
        toast("Playback failed");
        pb.starting = false;
        pb.active = true; // let finishPlayback run the restore path
        finishPlayback("failed");
        return;
      }
      /* Wait for the player to report a duration before showing any OSD. */
      var tries = 0;
      (function waitTot() {
        if (pb.gen !== gen) { return; }
        var tot = num(call("Ag_localPlayer_File_GetTotalTime", []));
        var cur = num(call("Ag_localPlayer_File_GetCurTime", []));
        if (cur < 0) { cur = 0; }
        if (tot > 0 || tries++ >= 8) {
          pb.total = tot; pb.pos = cur;
          if (resumeSec > 0) {
            pb.snapPos = resumeSec;
            pb.snapUntil = Date.now() + 3000;
            if (pb.pos <= 1) { pb.pos = resumeSec; }
          }
          pb.starting = false;
          pb.active = true;
          pb.mode = "playing";
          startPbTick();
          log("play: ready total=" + tot + " cur=" + cur + (resumeSec > 0 ? " resume=" + resumeSec : ""));
          /* First "Play" from the recordings list opens the playback Info
             window (playback location bar) like pause/seek do (0.9.78). */
          openPlayInfo();
          return;
        }
        setTimeout(waitTot, 300);
      })();
    }, 2000);
  }

  /* Refresh the playback Info window in place when it is open, otherwise
     open it. Used by pause, seek preview and seek commit. */
  function pbShowInfo() {
    if (!pb.active || !pb.id) { return; }
    hideTsOsd();
    if (mode === "pinfo" && infoUi.open && infoUi.kind === "play") {
      if (!infoUi.view && $("ip-pb-fill")) { updatePlayInfo(); }
      else { renderPlayInfo(); }
      infoArmTimer();
      infoStartTick();
      return;
    }
    if (mode === "play") { openPlayInfo(); }
  }

  function pbShowPauseInfo() {
    pbShowInfo();
  }

  function pbTogglePause() {
    if (!pb.active || pb.restoring) { return; }
    pbSeekUnmute();
    /* A pending scrub is settled first: PLAY then means "play from here". */
    if (pb.seekTarget !== null) {
      if (pb.seekTimer) { clearTimeout(pb.seekTimer); pb.seekTimer = null; }
      var tgt = pb.seekTarget;
      pb.seekTarget = null;
      var wasPaused = (pb.mode === "paused");
      var sr = call("Ag_localPlayer_File_Seek", [Math.round(tgt * 1000)]);
      var rr = call("Ag_localPlayer_File_Resume", []);
      pb.mode = "playing"; pb.pausedAt = 0;
      pb.snapPos = tgt; pb.snapUntil = Date.now() + 1500;
      if (mode === "pinfo" && wasPaused) { closeInfo(); }
      else { pbShowInfo(); }
      log("play: seek " + Math.round(tgt) + " + resume seek=" + sr + " resume=" + rr + (wasPaused ? " (from paused)" : ""));
      return;
    }
    if (pb.mode === "paused") {
      var r = call("Ag_localPlayer_File_Resume", []);
      pb.mode = "playing"; pb.pausedAt = 0;
      pb.snapPos = null; pb.snapUntil = 0;
      pb.lastReport = Date.now();
      if (mode === "pinfo") { closeInfo(); } else { hideTsOsd(); }
      log("play: resume r=" + r + " pos=" + pb.pos);
      return;
    }
    var r2 = call("Ag_localPlayer_File_Pause", []);
    pb.mode = "paused";
    pb.pausedAt = Math.floor(Date.now() / 1000);
    pb.snapPos = pb.pos; pb.snapUntil = Date.now() + 1500;
    pbReport(false);
    log("play: pause r=" + r2 + " pos=" + pb.pos + " total=" + pb.total + " pausedAt=" + pb.pausedAt);
    pbShowPauseInfo();
  }

  function pbSeekBy(delta) {
    if (!pb.active || pb.restoring || pb.total <= 0) { return; }
    if (pb.mode === "playing") {
      var pr = call("Ag_localPlayer_File_Pause", []);
      pb.mode = "paused";
      pb.pausedAt = Math.floor(Date.now() / 1000);
      pb.snapPos = pb.pos; pb.snapUntil = Date.now() + 1500;
      log("play: seek pause r=" + pr + " pos=" + pb.pos + " total=" + pb.total);
    }
    var base = (pb.seekTarget !== null) ? pb.seekTarget : pb.pos;
    var target = base + delta;
    if (target < 0) { target = 0; }
    if (target > pb.total - 1) { target = pb.total > 1 ? pb.total - 1 : 0; }
    pb.seekTarget = target;
    pbShowInfo();
    if (pb.seekTimer) { clearTimeout(pb.seekTimer); }
    pb.seekTimer = setTimeout(pbSeekCommit, 500);
    log("play: seek pending " + Math.round(target) + " (delta " + delta + ", mode " + pb.mode + ")");
  }

  function pbSeekCommit() {
    pb.seekTimer = null;
    var target = pb.seekTarget;
    if (target === null) { return; }
    pb.seekTarget = null;
    pbSeekUnmute();
    var wasPaused = (pb.mode === "paused");
    var mutePrev = playerMuteSave();
    pb.seekMutePrev = mutePrev;
    var r = call("Ag_localPlayer_File_Seek", [Math.round(target * 1000)]);
    pb.pos = target;
    pb.snapPos = target; pb.snapUntil = Date.now() + 1500;
    pbReport(false);
    if (wasPaused) {
      pb.mode = "paused";
      /* A seek resumes playback by itself: re-issue pause once it lands,
         keeping audio muted for that brief play. */
      pb.seekPauseTimer = setTimeout(function () {
        if ((mode === "play" || mode === "pinfo") && pb.active && pb.mode === "paused") {
          call("Ag_localPlayer_File_Pause", []);
          pbShowInfo();
        }
        pb.seekPauseTimer = null;
        if (pb.seekMutePrev !== null && pb.seekMutePrev !== undefined) {
          playerMuteRestore(pb.seekMutePrev);
          pb.seekMutePrev = null;
        }
      }, 400);
      pbShowInfo();
    } else {
      pb.seekPauseTimer = setTimeout(function () {
        pb.seekPauseTimer = null;
        if (pb.seekMutePrev !== null && pb.seekMutePrev !== undefined) {
          playerMuteRestore(pb.seekMutePrev);
          pb.seekMutePrev = null;
        }
      }, 400);
      pbShowInfo();
    }
    log("play: seek " + Math.round(target) + " r=" + r + (wasPaused ? " re-pause" : ""));
  }

  function finishPlayback(why, dest) {
    if (pb.restoring) { return; }
    pbSeekUnmute();
    microClose();
    var menuDest = (dest === "menu" || dest === true);
    var goDest = function () {
      if (dest === "menu" || dest === true) { openMenu(); }
      else if (dest === "guide") { openGuide(); }
      else if (dest === "sched") { openRecs(); openScheduler(); }
      else if (dest === "iptv") { openIPTV(); }
      else { openRecs(); }
    };
    if (infoUi.open && infoUi.kind === "play" && (mode === "pinfo" || mode === "play")) {
      closeInfo();
    }
    if (!pb.active && !pb.starting) {
      goDest();
      return;
    }
    if (pb.id && pb.total > 0) { pbReport(why === "ended"); }
    var gen = ++pb.gen;
    pb.active = false; pb.starting = false; pb.restoring = true;
    if (pb.seekTimer) { clearTimeout(pb.seekTimer); pb.seekTimer = null; }
    stopPbTick();
    hideTsOsd();
    pb.seekTarget = null;
    var lcn = pb.lcn || guideViewingChannel();
    var s = call("Ag_localPlayer_File_Stop", []);
    var e = call("Ag_localPlayer_Control_Exit", []);
    log("play: stop why=" + (why || "") + " stop=" + s + " exit=" + e + " restore lcn=" + lcn);
    /* Waits matter (verified in the playback probe): ~2 s after Control_Exit
       before Ag_dvb_stop, ~1 s before Ag_dvb_play, or the plane stays black. */
    setTimeout(function () {
      if (pb.gen !== gen) { return; }
      call("Ag_dvb_stop", [0]);
      setTimeout(function () {
        if (pb.gen !== gen) { return; }
        var r = call("Ag_dvb_play", [0, lcn]);
        var c = channels[idx] || { lcn: lcn, name: "" };
        if (c.lcn) { reportViewing(c); }
        showOsd("CH " + c.lcn, c.name || "");
        log("play: restore live lcn=" + lcn + " r=" + r);
        setTimeout(function () {
          if (pb.gen !== gen) { return; }
          pb.restoring = false;
          pb.title = ""; pb.channel = ""; pb.path = ""; pb.id = "";
          pb.mode = "playing"; pb.pos = 0; pb.total = 0; pb.pausedAt = 0;
          pb.seekTimer = null; pb.seekTarget = null;
          mode = "live";
          log("play: live restored");
          if (menuDest || dest === "guide" || dest === "sched" || dest === "iptv") {
            goDest();
            if (!pb.active && (mode === "live" || mode === "menu")) { /* destinations handle timeshift */ }
          } else {
            openRecs();
            log("play: return recordings");
            if (ts.mode === "paused") { livePauseInfoRefresh(); }
            setTimeout(function () {
              if ((mode === "live" || mode === "recs") && !ts.active) { tsStart("playback"); }
            }, 3000);
          }
        }, 2000);
      }, 1000);
    }, 2000);
  }

  /* ---------- toast + recordings list (REC / APPS keys) ------------------ */

  function toast(msg) {
    var el = document.getElementById("toast");
    if (!el) { return; }
    el.textContent = msg;
    el.className = "";
    if (toastTimer) { clearTimeout(toastTimer); }
    toastTimer = setTimeout(function () { el.className = "hidden"; toastTimer = null; }, 2300);
    log("toast: " + msg);
  }

  function instantRecord() {
    var lcn = guideViewingChannel();
    if (!lcn) { return; }
    var x = new XMLHttpRequest();
    x.open("POST", "/api/record/instant?lcn=" + lcn, true);
    x.timeout = 15000;
    x.onload = function () {
      if (x.status === 200) {
        var d = null;
        try { d = JSON.parse(x.responseText); } catch (e) {}
        var id = (d && d.recording) ? d.recording.id : "?";
        toast("Recording");
        log("record: instant lcn=" + lcn + " ok id=" + id);
      } else if (x.status === 503) {
        toast("No Tuner Available");
        log("record: instant lcn=" + lcn + " no tuner");
      } else {
        var msg = "";
        try { msg = JSON.parse(x.responseText).error || ""; } catch (e) {}
        toast("Recording Failed");
        log("record: instant lcn=" + lcn + " failed " + x.status + " " + msg);
      }
    };
    x.onerror = x.ontimeout = function () {
      toast("Recording Failed");
      log("record: instant lcn=" + lcn + " request failed");
    };
    x.send();
    log("record: instant lcn=" + lcn + " requested");
  }

  /* Live REC: one press starts an instant recording; a second press within
     4 seconds on the same channel tries to set a series link for the show on
     air (the current airing is skipped because the instant recording already
     covers it; the rule schedules future guide episodes). */
  function liveRecKey() {
    var lcn = guideViewingChannel();
    if (!lcn) { return; }
    var now = Date.now();
    if (liveRec.at && liveRec.lcn === lcn && now - liveRec.at <= 4000) {
      liveRec.at = 0;
      liveRec.lcn = 0;
      scheduleSeriesFromLive(lcn);
      return;
    }
    liveRec.at = now;
    liveRec.lcn = lcn;
    instantRecord();
  }

  function scheduleSeriesFromLive(lcn) {
    var x = new XMLHttpRequest();
    x.open("GET", "/api/now?t=" + new Date().getTime(), true);
    x.timeout = 5000;
    x.onload = function () {
      if (x.status !== 200) {
        toast("Series Link Failed");
        log("record: live series /api/now status " + x.status);
        return;
      }
      var d = null;
      try { d = JSON.parse(x.responseText); } catch (e) { }
      var items = (d && d.items) || [];
      var it = null;
      for (var i = 0; i < items.length; i++) {
        var n = items[i];
        if (n.lcn === lcn || (n.lcns && n.lcns.indexOf(lcn) >= 0)) { it = n; break; }
      }
      if (!it || !it.title || !it.start || !it.stop) {
        toast("No Guide Data");
        log("record: live series lcn=" + lcn + " no guide item");
        return;
      }
      var payload = {
        kind: "series", lcn: it.lcn, channel: it.name || "",
        start: it.start, stop: it.stop, title: it.title, skip_current: true
      };
      var y = new XMLHttpRequest();
      y.open("POST", "/api/schedule", true);
      y.setRequestHeader("Content-Type", "application/json");
      y.timeout = 8000;
      y.onload = function () {
        var r = null;
        try { r = JSON.parse(y.responseText); } catch (e) { }
        if (y.status === 200 && r && r.ok) {
          toast(r.existing ? "Series Link Exists" : "Series Link Set");
          log("record: live series ok lcn=" + it.lcn + " title=" + JSON.stringify(it.title) +
            " scheduled=" + num(r.scheduled) + " existing=" + (r.existing ? 1 : 0));
        } else {
          var msg = (r && r.error) ? r.error : ("HTTP " + y.status);
          toast("Series Link Failed");
          log("record: live series failed lcn=" + it.lcn + " title=" + JSON.stringify(it.title) + " " + msg);
        }
      };
      y.onerror = y.ontimeout = function () {
        toast("Series Link Failed");
        log("record: live series request failed lcn=" + it.lcn);
      };
      y.send(JSON.stringify(payload));
      log("record: live series requested lcn=" + it.lcn + " channel=" + JSON.stringify(it.name) +
        " title=" + JSON.stringify(it.title) + " start=" + it.start + " skip_current=1");
    };
    x.onerror = x.ontimeout = function () {
      toast("Series Link Failed");
      log("record: live series /api/now request failed");
    };
    x.send();
  }

  function recSize(bytes) {
    if (!bytes) { return "0 MB"; }
    if (bytes >= 1073741824) { return (bytes / 1073741824).toFixed(1) + " GB"; }
    return Math.round(bytes / 1048576) + " MB";
  }

  function recStatusLabel(st) {
    switch (st) {
      case "recording": return "RECORDING";
      case "done": return "DONE";
      case "stopped": return "STOPPED";
      case "failed": return "FAILED";
      case "interrupted": return "INTERRUPTED";
    }
    return (st || "?").toUpperCase();
  }

  function recDuration(r) {
    if (!r) { return 0; }
    if (r.duration > 0) { return r.duration; }
    if (r.stopped_at > r.started_at && r.started_at > 0) { return r.stopped_at - r.started_at; }
    if (r.end > r.start && r.start > 0) { return r.end - r.start; }
    return 0;
  }

  function recShowName(r) {
    return String((r && (r.show || r.title || r.channel)) || "Recording").replace(/\s+/g, " ").trim();
  }

  function recGroupKey(name) {
    return String(name || "").toLowerCase().replace(/\s+/g, " ").trim();
  }

  function recInitials(r) {
    var s = (r && (r.show || r.title || r.channel)) || "?";
    s = String(s).replace(/[^A-Za-z0-9]/g, "");
    return s.slice(0, 2).toUpperCase() || "TV";
  }

  function recSortItems(list) {
    var out = list.slice();
    function dateOf(r) { return r.started_at || r.start || 0; }
    if (recUi.sort === "alpha") {
      out.sort(function (a, b) {
        var ta = recShowName(a).toLowerCase(), tb = recShowName(b).toLowerCase();
        if (ta !== tb) { return ta < tb ? -1 : 1; }
        var da = dateOf(a), db = dateOf(b);
        return db - da;
      });
    } else if (recUi.sort === "oldest") {
      out.sort(function (a, b) {
        var da = dateOf(a), db = dateOf(b);
        if (da !== db) { return da - db; }
        var ta = recShowName(a).toLowerCase(), tb = recShowName(b).toLowerCase();
        return ta < tb ? -1 : (ta > tb ? 1 : 0);
      });
    } else if (recUi.sort === "duration") {
      out.sort(function (a, b) {
        var da = recDuration(a), db = recDuration(b);
        if (da !== db) { return db - da; }
        var xa = dateOf(a), xb = dateOf(b);
        return xb - xa;
      });
    } else {
      out.sort(function (a, b) {
        var da = dateOf(a), db = dateOf(b);
        if (da !== db) { return db - da; }
        return a.id < b.id ? 1 : (a.id > b.id ? -1 : 0);
      });
    }
    return out;
  }

  function recBuildRows() {
    var filtered = [];
    for (var fi = 0; fi < recUi.items.length; fi++) {
      var fr = recUi.items[fi];
      if (recUi.filter === "unwatched" && fr.watched) { continue; }
      filtered.push(fr);
    }
    var items = recSortItems(filtered);
    if (recUi.group !== "show") {
      var rows = [];
      for (var i = 0; i < items.length; i++) {
        rows.push({ kind: "rec", key: "rec:" + items[i].id, rec: items[i] });
      }
      return rows;
    }
    var byKey = {}, order = [];
    for (var j = 0; j < items.length; j++) {
      var r = items[j];
      var name = recShowName(r);
      var k = recGroupKey(name);
      var g = byKey[k];
      if (!g) {
        g = { key: k, name: name, items: [], latest: 0, watchedCount: 0, allWatched: true, totalDuration: 0,
          desc: "", rating: "", image: "", artwork: "", channel: "", lcn: 0, subtitle: "", episode: "" };
        byKey[k] = g; order.push(g);
      }
      g.items.push(r);
      var st = r.started_at || r.start || 0;
      if (st > g.latest) {
        g.latest = st;
        g.channel = r.channel || g.channel;
        g.lcn = r.lcn || g.lcn;
      }
      if (!g.channel && r.channel) { g.channel = r.channel; }
      if (!g.lcn && r.lcn) { g.lcn = r.lcn; }
      if (!g.desc && r.desc) { g.desc = r.desc; }
      if (!g.rating && r.rating) { g.rating = r.rating; }
      if (!g.image && r.image) { g.image = r.image; }
      if (!g.artwork && r.artwork) { g.artwork = r.artwork; }
      if (!g.subtitle && r.subtitle) { g.subtitle = r.subtitle; }
      if (!g.episode && r.episode) { g.episode = r.episode; }
    }
    var groups = [];
    for (var m = 0; m < order.length; m++) {
      var gg = order[m];
      gg.items.sort(function (a, b) {
        var da = a.started_at || a.start || 0, db = b.started_at || b.start || 0;
        return db - da;
      });
      gg.watchedCount = 0;
      gg.totalDuration = 0;
      for (var q = 0; q < gg.items.length; q++) {
        if (gg.items[q].watched) { gg.watchedCount++; }
        gg.totalDuration += recDuration(gg.items[q]);
      }
      gg.allWatched = gg.watchedCount === gg.items.length && gg.items.length > 0;
      groups.push({ kind: "show", key: "show:" + gg.key, group: gg });
    }
    if (recUi.sort === "alpha") {
      groups.sort(function (a, b) {
        var na = a.group.name.toLowerCase(), nb = b.group.name.toLowerCase();
        return na < nb ? -1 : (na > nb ? 1 : 0);
      });
    } else if (recUi.sort === "oldest") {
      groups.sort(function (a, b) {
        if (a.group.latest !== b.group.latest) { return a.group.latest - b.group.latest; }
        var na = a.group.name.toLowerCase(), nb = b.group.name.toLowerCase();
        return na < nb ? -1 : (na > nb ? 1 : 0);
      });
    } else if (recUi.sort === "duration") {
      groups.sort(function (a, b) {
        if (a.group.totalDuration !== b.group.totalDuration) { return b.group.totalDuration - a.group.totalDuration; }
        if (a.group.latest !== b.group.latest) { return b.group.latest - a.group.latest; }
        var na = a.group.name.toLowerCase(), nb = b.group.name.toLowerCase();
        return na < nb ? -1 : (na > nb ? 1 : 0);
      });
    } else {
      groups.sort(function (a, b) {
        if (a.group.latest !== b.group.latest) { return b.group.latest - a.group.latest; }
        var na = a.group.name.toLowerCase(), nb = b.group.name.toLowerCase();
        return na < nb ? -1 : (na > nb ? 1 : 0);
      });
    }
    return groups;
  }

  /* Columns are whatever fits the actual grid (the page is 1920 wide, so the
     272 px cards + 12 px gaps give 6 across). Keep navigation and the visible
     window in step with the layout instead of assuming 4. */
  function gridColsFor(el, fallback) {
    var w = 0, cw = 0, gap = 12;
    if (el && el.clientWidth) { w = el.clientWidth; }
    var cell = null;
    if (el && el.querySelector) { cell = el.querySelector(".rgcell") || el.querySelector(".igcell"); }
    if (cell && cell.offsetWidth) { cw = cell.offsetWidth; }
    if (!cw) { cw = 272; }
    if (!w) { w = 1788; }
    var cols = Math.floor((w + gap) / (cw + gap));
    if (cols < 1) { cols = fallback || 4; }
    return cols;
  }

  function recsGridCols() {
    var el = document.querySelector("#r-body .rgrid") || document.querySelector("#r-body .schedmain") || $("r-body");
    return gridColsFor(el, 6);
  }

  function recsKeepVisible() {
    var n = recUi.rows.length;
    if (!n) { recUi.sel = 0; recUi.top = 0; return; }
    if (recUi.sel < 0) { recUi.sel = 0; }
    if (recUi.sel >= n) { recUi.sel = n - 1; }
    if (recUi.view === "grid") {
      var cols = recsGridCols();
      var row = Math.floor(recUi.sel / cols);
      var topRow = Math.floor(recUi.top / cols);
      if (row < topRow) { topRow = row; }
      if (row >= topRow + 2) { topRow = row - 1; }
      var maxTop = Math.max(0, Math.ceil(n / cols) - 2);
      if (topRow > maxTop) { topRow = maxTop; }
      if (topRow < 0) { topRow = 0; }
      recUi.top = topRow * cols;
    } else {
      if (recUi.sel < recUi.top) { recUi.top = recUi.sel; }
      if (recUi.sel >= recUi.top + 6) { recUi.top = recUi.sel - 5; }
      if (recUi.top > n - 6) { recUi.top = Math.max(0, n - 6); }
      if (recUi.top < 0) { recUi.top = 0; }
    }
  }

  function recRebuild(keepKey) {
    var prev = keepKey || "";
    if (!prev && recUi.rows.length && recUi.rows[recUi.sel]) { prev = recUi.rows[recUi.sel].key; }
    recUi.rows = recBuildRows();
    var sel = -1;
    if (prev) {
      for (var i = 0; i < recUi.rows.length; i++) {
        if (recUi.rows[i].key === prev) { sel = i; break; }
      }
    }
    if (sel >= 0) { recUi.sel = sel; }
    recsKeepVisible();
  }

  function recOptDefs() {
    return [
      { key: "sort", field: "rec_sort", label: "Sort", color: "blue", vals: [["latest", "Latest"], ["oldest", "Oldest"], ["alpha", "Alphabetical"], ["duration", "Duration"]] },
      { key: "group", field: "rec_group", label: "Group", color: "yellow", vals: [["none", "None"], ["show", "Show"]] },
      { key: "view", field: "rec_view", label: "View", color: "green", vals: [["list", "List"], ["grid", "Grid"]] },
      { key: "filter", field: "rec_filter", label: "Filter", color: "red", vals: [["all", "All"], ["unwatched", "Unwatched"]] }
    ];
  }

  function recSyncOpts() {
    recUi.sort = (daemon.rec_sort === "alpha" || daemon.rec_sort === "oldest" || daemon.rec_sort === "duration") ? daemon.rec_sort : "latest";
    recUi.group = (daemon.rec_group === "show") ? "show" : "none";
    recUi.view = (daemon.rec_view === "grid") ? "grid" : "list";
    recUi.filter = (daemon.rec_filter === "unwatched") ? "unwatched" : "all";
  }

  function optLabelWithDot(d) {
    var lab = el("span", "olabel");
    lab.appendChild(el("span", "odot " + (d.color || "blue"), "\u25cf"));
    lab.appendChild(document.createTextNode(d.label));
    return lab;
  }

  function renderRecOpts() {
    var box = $("r-opts");
    if (!box) { return; }
    box.innerHTML = "";
    var defs = recOptDefs();
    for (var i = 0; i < defs.length; i++) {
      var d = defs[i];
      var wrap = el("div", "ropt" + ((recUi.focus === "opts" && recUi.opt === i) ? " focus" : ""));
      wrap.appendChild(optLabelWithDot(d));
      for (var v = 0; v < d.vals.length; v++) {
        wrap.appendChild(el("span", "oval" + (recUi[d.key] === d.vals[v][0] ? " on" : ""), d.vals[v][1]));
      }
      box.appendChild(wrap);
    }
    var sch = el("div", "ropt ract" + ((recUi.focus === "opts" && recUi.opt === defs.length) ? " focus" : ""));
    sch.appendChild(el("span", "olabel", "Scheduler"));
    box.appendChild(sch);
  }

  function recOptSet(key, val) {
    recUi[key] = val;
    var defs = recOptDefs(), field = "";
    for (var i = 0; i < defs.length; i++) { if (defs[i].key === key) { field = defs[i].field; } }
    if (!field) { return; }
    daemon[field] = val;
    var x = new XMLHttpRequest();
    x.open("POST", "/api/config?" + field + "=" + encodeURIComponent(val), true);
    x.onload = function () { if (x.status !== 200) { log("recs: option save failed " + field + "=" + val + " status=" + x.status); } };
    x.send();
    log("recs: option " + key + "=" + val);
    if (key === "view") {
      recsKeepVisible();
    } else {
      recUi.viewMode = "browse";
      recRebuild();
    }
    renderRecs();
  }

  function recOptCycleKey(key) {
    var defs = recOptDefs(), d = null;
    for (var i = 0; i < defs.length; i++) { if (defs[i].key === key) { d = defs[i]; break; } }
    if (!d) { return; }
    var cur = recUi[d.key], next = d.vals[0][0];
    for (var v = 0; v < d.vals.length; v++) {
      if (d.vals[v][0] === cur) { next = d.vals[(v + 1) % d.vals.length][0]; break; }
    }
    recOptSet(d.key, next);
  }

  function recOptCycle() {
    var d = recOptDefs()[recUi.opt];
    if (d) { recOptCycleKey(d.key); }
  }

  function recLogoBox(lcn, name) {
    var box = el("div", "rlogo");
    var img = document.createElement("img");
    img.src = "/api/channel-icon?lcn=" + lcn;
    img.onerror = function () { img.style.display = "none"; box.className = "rlogo noimg"; };
    var fb = el("span", "rlogo-fb", String(name || ("CH " + lcn)).replace(/[^A-Za-z0-9]/g, "").slice(0, 3).toUpperCase() || "TV");
    box.appendChild(img);
    box.appendChild(fb);
    return box;
  }

  /* List column-1 thumbnail: artwork/guide image when available, else the
     channel logo. Falls back to the logo if the image fails to load. */
  function recListCover(r) {
    var artURL = r && (r.artwork || r.image);
    if (!artURL) { return recLogoBox(r ? r.lcn : 0, r ? r.channel : ""); }
    var box = el("div", "rlogo");
    var img = document.createElement("img");
    img.className = "art";
    img.src = artURL;
    img.onerror = function () {
      var fb = recLogoBox(r.lcn, r.channel);
      if (box.parentNode) { box.parentNode.replaceChild(fb, box); }
    };
    box.appendChild(img);
    return box;
  }

  function recCoverAddFallback(box, r) {
    box.innerHTML = "";
    if (r && r.lcn) {
      var im = document.createElement("img");
      im.className = "rglogo";
      im.src = "/api/channel-icon?lcn=" + r.lcn;
      im.onerror = function () { box.innerHTML = ""; box.appendChild(el("span", "rginit", recInitials(r))); };
      box.appendChild(im);
    } else {
      box.appendChild(el("span", "rginit", recInitials(r)));
    }
  }

  function recCoverBox(r, cls) {
    var box = el("div", cls);
    var artURL = r && (r.artwork || r.image);
    if (artURL) {
      var im = document.createElement("img");
      im.className = "art";
      im.src = artURL;
      im.onerror = function () { recCoverAddFallback(box, r); };
      box.appendChild(im);
    } else {
      recCoverAddFallback(box, r);
    }
    return box;
  }

  function recWhenLabel(r, withRange) {
    var st = r.started_at || r.start || 0;
    if (!st) { return ""; }
    var s = localDateLabel(st) + " \u00b7 " + localClock(st);
    if (withRange) {
      var en = r.stopped_at || r.end || 0;
      if (en > st) { s += "\u2013" + localClock(en); }
    }
    return s;
  }

  function renderRecListRow(row, sel) {
    var rowEl = el("div", "rrow" + (sel ? " sel" : ""));
    var left = el("div", "rleft");
    if (row.kind === "show") {
      var g = row.group;
      left.appendChild(recListCover(g.items && g.items.length ? g.items[0] : { lcn: g.lcn, channel: g.channel }));
      var c1g = el("div", "rcol1");
      c1g.appendChild(el("div", "rchan", "Latest: " + (g.latest ? localDateLabel(g.latest) : "\u2014")));
      c1g.appendChild(el("div", "rwhen", g.items.length + " episode" + (g.items.length === 1 ? "" : "s") +
        (g.latest ? " \u00b7 " + localClock(g.latest) : "")));
      if (g.allWatched) {
        c1g.appendChild(el("div", "rwatch", "\u2713 ALL WATCHED"));
      } else if (recUi.filter === "unwatched") {
        c1g.appendChild(el("div", "rwatch dim", g.items.length + " unwatched"));
      } else {
        c1g.appendChild(el("div", "rwatch dim", g.watchedCount + " of " + g.items.length + " watched"));
      }
      left.appendChild(c1g);
      rowEl.appendChild(left);
      var c2g = el("div", "rcol2");
      c2g.appendChild(el("div", "rttl", g.name));
      var subParts = [];
      if (g.rating) { subParts.push("Rated " + g.rating); }
      if (g.desc) { subParts.push(g.desc); }
      c2g.appendChild(el("div", "repi", subParts.join(" \u00b7 ") || (g.items.length + " recorded episodes")));
      rowEl.appendChild(c2g);
      return rowEl;
    }
    var r = row.rec;
    left.appendChild(recListCover(r));
    var c1 = el("div", "rcol1");
    c1.appendChild(el("div", "rchan", r.channel || ("CH " + r.lcn)));
    c1.appendChild(el("div", "rwhen", recWhenLabel(r, false)));
    if (r.watched) { c1.appendChild(el("div", "rwatch", "\u2713 WATCHED")); }
    left.appendChild(c1);
    rowEl.appendChild(left);
    var c2 = el("div", "rcol2");
    c2.appendChild(el("div", "rttl", r.title || r.channel || r.file || "Recording"));
    var line = el("div", "repi");
    if (r.status && r.status !== "done") {
      line.appendChild(el("span", "rstat " + (r.status || ""), recStatusLabel(r.status)));
    }
    var parts = [];
    var ep = [r.episode, r.subtitle].filter(Boolean).join(" \u00b7 ");
    if (ep) { parts.push(ep); }
    if (r.rating) { parts.push("Rated " + r.rating); }
    var dur = recDuration(r);
    if (dur > 0) { parts.push(tsFmt(dur)); }
    if (r.size) { parts.push(recSize(r.size)); }
    if (parts.length) { line.appendChild(document.createTextNode(parts.join(" \u00b7 "))); }
    c2.appendChild(line);
    rowEl.appendChild(c2);
    return rowEl;
  }

  function renderRecGridCell(row, sel) {
    var r = (row.kind === "show") ? row.group.items[0] : row.rec;
    var cell = el("div", "rgcell" + (sel ? " sel" : ""));
    var cover = recCoverBox(r, "rgcov");
    if (row.kind === "show") {
      if (row.group.allWatched) { cover.appendChild(el("span", "rgwatch", "\u2713")); }
      cell.appendChild(cover);
      cell.appendChild(el("div", "rgttl", row.group.name));
      cell.appendChild(el("div", "rgmeta", row.group.items.length + " episode" + (row.group.items.length === 1 ? "" : "s") +
        (row.group.latest ? " \u00b7 " + localDateLabel(row.group.latest) : "")));
      var sgTxt = row.group.allWatched ? "\u2713 ALL WATCHED" : (recUi.filter === "unwatched" ? (row.group.items.length + " unwatched") : (row.group.watchedCount + " of " + row.group.items.length + " watched"));
      var sg = el("div", "rgsub", sgTxt);
      if (!row.group.allWatched) { sg.style.color = "#73808d"; }
      cell.appendChild(sg);
    } else {
      if (r.watched) { cover.appendChild(el("span", "rgwatch", "\u2713")); }
      cell.appendChild(cover);
      cell.appendChild(el("div", "rgttl", r.title || r.channel || "Recording"));
      var meta = [];
      meta.push("CH " + r.lcn);
      if (r.started_at || r.start) { meta.push(localDateLabel(r.started_at || r.start)); }
      cell.appendChild(el("div", "rgmeta", meta.join(" \u00b7 ")));
      var sub = "";
      if (r.watched) { sub = "\u2713 WATCHED"; }
      else if (r.status && r.status !== "done") { sub = recStatusLabel(r.status); }
      else { sub = [r.episode, r.subtitle].filter(Boolean).join(" \u00b7 "); }
      var subEl = el("div", "rgsub", sub);
      if (!r.watched && r.status === "done") { subEl.style.color = "#73808d"; }
      cell.appendChild(subEl);
    }
    return cell;
  }

  function renderRecFoot() {
    var f = $("r-foot");
    if (!f) { return; }
    var hint = "";
    if (recUi.viewMode === "show") {
      hint = recUi.showFocus === "actions"
        ? "left/right: action \u00b7 OK: select \u00b7 down: episodes \u00b7 back: shows"
        : "up/down: episode \u00b7 OK: details \u00b7 up at top: actions \u00b7 back: shows";
    } else if (recUi.focus === "opts") {
      hint = "left/right: option \u00b7 OK: change \u00b7 down: back to list";
    } else if (recUi.view === "grid") {
      hint = "arrows: move \u00b7 OK: open \u00b7 up at top: options \u00b7 back: close";
    } else {
      hint = "up/down: move \u00b7 OK: open \u00b7 up at top: options \u00b7 back: close";
    }
    if (recUi.viewMode !== "show" && recUi.focus === "list") {
      f.innerHTML = "";
      f.appendChild(document.createTextNode(hint));
      f.appendChild(document.createTextNode(" \u00b7 " + recUi.count + " item" + (recUi.count === 1 ? "" : "s") +
        (recUi.freeGb > 0 ? " \u00b7 " + Math.round(recUi.freeGb) + " GB free" : "")));
    } else {
      f.textContent = hint;
    }
  }

  function recRefreshShowEps(group) {
    if (!group) { recUi.showEps = []; recUi.showSel = 0; recUi.showTop = 0; return; }
    var prevId = recUi.showEps[recUi.showSel] ? recUi.showEps[recUi.showSel].id : "";
    recUi.showEps = recSortItems(group.items);
    var sel = -1;
    if (prevId) {
      for (var i = 0; i < recUi.showEps.length; i++) {
        if (recUi.showEps[i].id === prevId) { sel = i; break; }
      }
    }
    if (sel >= 0) { recUi.showSel = sel; }
    if (recUi.showSel >= recUi.showEps.length) { recUi.showSel = Math.max(0, recUi.showEps.length - 1); }
    if (recUi.showSel < 0) { recUi.showSel = 0; }
    var n = recUi.showEps.length;
    if (recUi.showSel < recUi.showTop) { recUi.showTop = recUi.showSel; }
    if (recUi.showSel >= recUi.showTop + 5) { recUi.showTop = recUi.showSel - 4; }
    if (recUi.showTop > n - 5) { recUi.showTop = Math.max(0, n - 5); }
    if (recUi.showTop < 0) { recUi.showTop = 0; }
  }

  function recShowGroup() {
    for (var i = 0; i < recUi.rows.length; i++) {
      if (recUi.rows[i].kind === "show" && recUi.rows[i].group.key === recUi.showKey) {
        return recUi.rows[i].group;
      }
    }
    return null;
  }

  function renderShowPage() {
    var g = recShowGroup();
    if (!g) {
      recUi.viewMode = "browse";
      recUi.focus = "list";
      return;
    }
    recRefreshShowEps(g);
    $("r-brand").textContent = "Show";
    $("r-sub").textContent = g.name + " \u00b7 " + g.items.length + " episode" + (g.items.length === 1 ? "" : "s");
    $("r-clock").textContent = localClock(Math.floor(Date.now() / 1000));
    $("r-opts").style.display = "none";
    var body = $("r-body");
    body.innerHTML = "";
    var latest = g.items[0] || {};
    var head = el("div", "rshowhead");
    head.appendChild(recCoverBox(latest, "rshowcov"));
    var info = el("div", "rshowinfo");
    info.appendChild(el("div", "rshowttl", g.name));
    var watchTxt = g.allWatched ? "\u2713 ALL WATCHED" : (recUi.filter === "unwatched" ? (g.items.length + " unwatched") : (g.watchedCount + " of " + g.items.length + " watched"));
    info.appendChild(el("div", "rshowmeta", watchTxt + (g.latest ? " \u00b7 latest " + localDateLabel(g.latest) : "")));
    var detailParts = [];
    if (g.rating) { detailParts.push("Rated " + g.rating); }
    if (g.channel) { detailParts.push(g.channel); }
    if (latest && (latest.episode || latest.subtitle)) {
      detailParts.push([latest.episode, latest.subtitle].filter(Boolean).join(" \u00b7 "));
    }
    info.appendChild(el("div", "rshowdetail", detailParts.join(" \u00b7 ") || "Recorded episodes"));
    info.appendChild(el("div", "rshowdesc", g.desc || "No description saved for this show."));
    head.appendChild(info);
    body.appendChild(head);
    var showActs = el("div", "rshowacts" + (recUi.showFocus === "actions" ? " focus" : ""));
    showActs.appendChild(el("div", "rshowact" + (recUi.showFocus === "actions" && recUi.showAct === 0 ? " sel" : ""), "Mark all played"));
    showActs.appendChild(el("div", "rshowact del" + (recUi.showFocus === "actions" && recUi.showAct === 1 ? " sel" : ""), "Delete all"));
    body.appendChild(showActs);
    body.appendChild(el("div", "rshowsub", "Episodes recorded"));
    var end = Math.min(recUi.showEps.length, recUi.showTop + 5);
    if (!end) {
      body.appendChild(el("div", "repi", "No episodes."));
      return;
    }
    for (var i = recUi.showTop; i < end; i++) {
      var r = recUi.showEps[i];
      var row = el("div", "reprow" + ((recUi.showFocus === "episodes" && i === recUi.showSel) ? " sel" : ""));
      var ttl = [r.episode, r.subtitle].filter(Boolean).join(" \u00b7 ");
      if (!ttl) { ttl = r.title || r.channel || ("CH " + r.lcn); }
      row.appendChild(el("div", "repttl", ttl));
      var when = recWhenLabel(r, false);
      var dur = recDuration(r);
      var meta = when + (dur > 0 ? " \u00b7 " + tsFmt(dur) : "");
      if (r.status && r.status !== "done") {
        var st = el("span", "rstat " + (r.status || ""), recStatusLabel(r.status));
        row.appendChild(st);
      }
      row.appendChild(el("div", "repmeta", meta));
      row.appendChild(el("div", "repwatch" + (r.watched ? "" : " dim"), r.watched ? "\u2713" : ""));
      body.appendChild(row);
    }
  }

  function recBodySignature() {
    var a = [recUi.viewMode, recUi.focus, recUi.opt, recUi.sort, recUi.group, recUi.view, recUi.filter,
      recUi.sel, recUi.top, recUi.showKey, recUi.showSel, recUi.showTop, recUi.showFocus, recUi.showAct,
      recUi.loaded ? 1 : 0, recUi.rows.length];
    if (recUi.viewMode === "show") {
      for (var i = 0; i < recUi.showEps.length; i++) {
        var sr = recUi.showEps[i];
        a.push(sr.id, sr.title || "", sr.episode || "", sr.subtitle || "", sr.started_at || sr.start || 0,
          sr.stopped_at || 0, sr.channel || "", sr.lcn || 0, sr.status || "", sr.watched ? 1 : 0,
          recDuration(sr), sr.artwork || "", sr.image || "");
      }
      return a.join("\u001f");
    }
    for (var j = 0; j < recUi.rows.length; j++) {
      var row = recUi.rows[j];
      if (row.kind === "show") {
        var g = row.group;
        a.push("S", row.key, g.name, g.items.length, g.latest, g.watchedCount, g.allWatched ? 1 : 0,
          g.totalDuration || 0, g.artwork || "", g.image || "", g.lcn || 0, g.channel || "", g.desc || "", g.rating || "");
        for (var k = 0; k < g.items.length; k++) {
          var gi = g.items[k];
          a.push(gi.id, gi.watched ? 1 : 0, gi.status || "", gi.artwork || "", gi.image || "", gi.lcn || 0);
        }
      } else {
        var r = row.rec;
        var sz = (r.status === "recording") ? "" : (r.size || 0);
        a.push("R", row.key, r.title || "", r.channel || "", r.lcn || 0, r.started_at || r.start || 0,
          r.stopped_at || 0, r.status || "", sz, r.episode || "", r.subtitle || "", r.rating || "",
          recDuration(r), r.watched ? 1 : 0, r.artwork || "", r.image || "", r.desc || "");
      }
    }
    return a.join("\u001f");
  }

  function recHighlightOnly() {
    var sel = recUi.sel, top = recUi.top;
    var boxes = null;
    if (recUi.viewMode === "show") {
      boxes = document.querySelectorAll("#r-body .reprow");
      top = recUi.showTop; sel = recUi.showSel;
    } else if (recUi.view === "grid") {
      boxes = document.querySelectorAll("#r-body .rgcell");
    } else {
      boxes = document.querySelectorAll("#r-body .rrow");
    }
    for (var i = 0; i < boxes.length; i++) {
      var on = (i + top) === sel;
      if (recUi.viewMode === "show" && recUi.showFocus !== "episodes") { on = false; }
      var b = boxes[i];
      var has = (" " + b.className + " ").indexOf(" sel ") >= 0;
      if (on && !has) { b.className = b.className + " sel"; }
      else if (!on && has) { b.className = (" " + b.className + " ").replace(" sel ", " ").replace(/^\s+|\s+$/g, ""); }
    }
    recBodySig = recBodySignature();
  }

  function renderRecs() {
    if (mode !== "recs") { return; }
    if (recUi.viewMode === "show") {
      renderShowPage();
      renderRecFoot();
      recBodySig = recBodySignature();
      return;
    }
    $("r-brand").textContent = "Recordings";
    var nowSec = Math.floor(Date.now() / 1000);
    if (recUi.filter === "unwatched") {
      var shown = 0;
      for (var vi = 0; vi < recUi.rows.length; vi++) {
        shown += recUi.rows[vi].kind === "show" ? recUi.rows[vi].group.items.length : 1;
      }
      $("r-sub").textContent = shown + " of " + recUi.count + " recording" + (recUi.count === 1 ? "" : "s") + " \u00b7 unwatched";
    } else {
      $("r-sub").textContent = recUi.count + " recording" + (recUi.count === 1 ? "" : "s");
    }
    $("r-clock").textContent = localClock(nowSec);
    $("r-opts").style.display = "";
    renderRecOpts();
    var body = $("r-body");
    body.innerHTML = "";
    if (!recUi.loaded) { renderRecFoot(); recBodySig = recBodySignature(); return; }
    if (!recUi.rows.length) {
      body.appendChild(el("div", "rempty", "No recordings yet \u2014 press REC while watching live TV"));
      renderRecFoot();
      recBodySig = recBodySignature();
      return;
    }
    if (recUi.view === "grid") {
      var wrap = el("div", "rgrid");
      var end = Math.min(recUi.rows.length, recUi.top + 2 * recsGridCols());
      for (var i = recUi.top; i < end; i++) {
        wrap.appendChild(renderRecGridCell(recUi.rows[i], i === recUi.sel));
      }
      body.appendChild(wrap);
    } else {
      var end2 = Math.min(recUi.rows.length, recUi.top + 6);
      for (var j = recUi.top; j < end2; j++) {
        body.appendChild(renderRecListRow(recUi.rows[j], j === recUi.sel));
      }
    }
    renderRecFoot();
    recBodySig = recBodySignature();
  }

  function openRecs() {
    if (mode !== "live" && mode !== "menu") { return; }
    microClose();
    if (mode === "menu") { closeMenu(); }
    weakHide();
    hideOsd(); hideMsg(); clearDigits();
    if (ts.mode === "paused") { hideTsOsd(); }
    mode = "recs";
    recUi.viewMode = "browse";
    recUi.showKey = ""; recUi.showName = ""; recUi.showEps = []; recUi.showSel = 0; recUi.showTop = 0;
    recUi.focus = "list"; recUi.opt = 0;
    recSyncOpts();
    $("recs").className = "";
    $("rdetail").className = "hidden";
    $("r-brand").textContent = "Recordings";
    $("r-sub").textContent = "loading\u2026";
    $("r-body").innerHTML = "";
    recUi.loaded = false;
    if (recUi.timer) { clearInterval(recUi.timer); }
    recUi.timer = setInterval(function () {
      if (mode === "recs") { fetchRecs(); }
    }, 2000);
    log("recs: open sort=" + recUi.sort + " group=" + recUi.group + " view=" + recUi.view);
    renderRecs();
    fetchRecs();
  }

  function closeRecs(silent) {
    if (recUi.timer) { clearInterval(recUi.timer); recUi.timer = null; }
    if (schedUi.timer) { clearInterval(schedUi.timer); schedUi.timer = null; }
    $("recs").className = "hidden";
    $("rdetail").className = "hidden";
    mode = "live";
    if (!silent) {
      if (weakRestore()) { log("recs: close"); return; }
      if (ts.mode === "paused") { livePauseInfoRefresh(); }
    } else {
      weakHide();
    }
    log("recs: close");
  }

  function fetchRecs() {
    var x = new XMLHttpRequest();
    x.open("GET", "/api/recordings?t=" + new Date().getTime(), true);
    x.timeout = 5000;
    x.onload = function () {
      if (mode !== "recs" || x.status !== 200) { return; }
      var d = null;
      try { d = JSON.parse(x.responseText); } catch (e) { return; }
      var keep = (recUi.rows[recUi.sel]) ? recUi.rows[recUi.sel].key : "";
      recUi.items = d.recordings || [];
      if (d.dir) { recUi.dir = d.dir; }
      recUi.freeGb = num(d.disk_free_gb);
      recUi.count = recUi.items.length;
      recUi.loaded = true;
      if (d.pre_pad_min !== undefined) { recUi.prePad = num(d.pre_pad_min); }
      if (d.post_pad_min !== undefined) { recUi.postPad = num(d.post_pad_min); }
      recRebuild(keep);
      if (recUi.viewMode === "show") {
        var g = recShowGroup();
        if (!g) { recUi.viewMode = "browse"; recUi.focus = "list"; }
        else { recRefreshShowEps(g); }
      }
      /* Poll only redraws when visible data changed; rebuilding the grid every
         2 s recreated every <img> and made the page flash and feel sluggish. */
      if (recBodySignature() !== recBodySig) {
        renderRecs();
      } else {
        $("r-clock").textContent = localClock(Math.floor(Date.now() / 1000));
        renderRecFoot();
      }
    };
    x.send();
  }

  function recsMove(d) {
    var n = recUi.rows.length;
    if (!n) { return; }
    var oldTop = recUi.top;
    recUi.sel = (recUi.sel + d + n) % n;
    recsKeepVisible();
    if (recUi.top !== oldTop) { renderRecs(); } else { recHighlightOnly(); }
    log("recs: sel " + recUi.rows[recUi.sel].key);
  }

  function recsGridMove(dx, dy) {
    var n = recUi.rows.length;
    if (!n) { return; }
    var cols = recsGridCols();
    var idx = recUi.sel, col = idx % cols, row = Math.floor(idx / cols);
    var oldTop = recUi.top;
    if (dx) {
      col = (col + dx + cols) % cols;
      var nidx = row * cols + col;
      if (nidx >= n) { nidx = row * cols + ((n - 1) % cols); }
      recUi.sel = nidx;
    } else {
      var rows = Math.ceil(n / cols);
      row = (row + dy + rows) % rows;
      var nidx2 = row * cols + col;
      if (nidx2 >= n) { nidx2 = n - 1; }
      recUi.sel = nidx2;
    }
    recsKeepVisible();
    if (recUi.top !== oldTop) { renderRecs(); } else { recHighlightOnly(); }
    log("recs: sel " + recUi.rows[recUi.sel].key);
  }

  function openShowPage(row) {
    if (!row || row.kind !== "show") { return; }
    recUi.viewMode = "show";
    recUi.focus = "list";
    recUi.showKey = row.group.key;
    recUi.showName = row.group.name;
    recUi.showSel = 0; recUi.showTop = 0; recUi.showEps = [];
    recUi.showFocus = "episodes"; recUi.showAct = 0;
    recRefreshShowEps(row.group);
    log("recs: show page " + row.group.name + " (" + row.group.items.length + " eps)");
    renderRecs();
  }

  function showMove(d) {
    var n = recUi.showEps.length;
    if (!n) { return; }
    var oldTop = recUi.showTop;
    recUi.showSel = (recUi.showSel + d + n) % n;
    if (recUi.showSel < recUi.showTop) { recUi.showTop = recUi.showSel; }
    if (recUi.showSel >= recUi.showTop + 5) { recUi.showTop = recUi.showSel - 4; }
    if (recUi.showTop > n - 5) { recUi.showTop = Math.max(0, n - 5); }
    if (recUi.showTop !== oldTop) { renderRecs(); } else { recHighlightOnly(); }
    var r = recUi.showEps[recUi.showSel];
    log("recs: show sel " + (r ? r.id : "?"));
  }

  function showPage(dir) {
    var n = recUi.showEps.length;
    if (!n) { return; }
    var page = 5;
    var maxTop = Math.max(0, n - page);
    var offset = recUi.showSel - recUi.showTop;
    if (offset < 0) { offset = 0; }
    if (offset >= page) { offset = page - 1; }
    var ntop = Math.max(0, Math.min(maxTop, recUi.showTop + dir * page));
    recUi.showTop = ntop;
    recUi.showSel = Math.min(n - 1, ntop + offset);
    renderRecs();
  }

  function recsPage(dir) {
    var n = recUi.rows.length;
    if (!n) { return; }
    if (recUi.viewMode === "show") { showPage(dir); return; }
    if (recUi.view === "grid") {
      var cols = recsGridCols();
      var visRows = 2;
      var maxTopRow = Math.max(0, Math.ceil(n / cols) - visRows);
      var topRow = Math.floor(recUi.top / cols);
      var row = Math.floor(recUi.sel / cols);
      var col = recUi.sel % cols;
      var offRow = row - topRow;
      var ntr = Math.max(0, Math.min(maxTopRow, topRow + dir * visRows));
      recUi.top = ntr * cols;
      recUi.sel = Math.min(n - 1, (ntr + offRow) * cols + col);
      if (recUi.sel < recUi.top) { recUi.sel = recUi.top; }
    } else {
      var vis = 6;
      var maxTop = Math.max(0, n - vis);
      var off = recUi.sel - recUi.top;
      if (off < 0) { off = 0; }
      if (off >= vis) { off = vis - 1; }
      var ntop = Math.max(0, Math.min(maxTop, recUi.top + dir * vis));
      recUi.top = ntop;
      recUi.sel = Math.min(n - 1, ntop + off);
    }
    recsKeepVisible();
    renderRecs();
  }

  function closeShowPage() {
    recUi.viewMode = "browse";
    recUi.focus = "list";
    recUi.showFocus = "episodes"; recUi.showAct = 0;
    $("r-opts").style.display = "";
    log("recs: back to recordings");
    renderRecs();
  }

  /* ---------- recording detail popup ------------------------------------ */

  function recResumePos(rec) {
    if (!rec) { return 0; }
    var pos = num(rec.position);
    var total = recDuration(rec);
    if (pos < 5) { return 0; }
    if (total > 0 && pos >= total - 2) { return 0; }
    return pos;
  }

  function recDetailActions(rec) {
    var acts = [];
    if (rec.status === "recording") {
      acts.push({ act: "stoprec", label: "Stop Recording" });
      acts.push({ act: rec.watched ? "unwatched" : "watched", label: rec.watched ? "Mark Unwatched" : "Mark Watched" });
      return acts;
    }
    var rp = recResumePos(rec);
    if (rp > 0) { acts.push({ act: "resume", label: "Resume from " + tsFmt(rp), pos: rp }); }
    acts.push({ act: "play", label: "Play" });
    acts.push({ act: rec.watched ? "unwatched" : "watched", label: rec.watched ? "Mark Unwatched" : "Mark Watched" });
    acts.push({ act: "delete", label: "Delete" });
    return acts;
  }

  function openRecDetail(rec, from) {
    if (!rec) { return; }
    recUi.popRec = rec;
    recUi.popFrom = from || "browse";
    recUi.popAct = 0;
    recUi.popActions = recDetailActions(rec);
    mode = "rdetail";
    $("rdetail").className = "";
    renderRecDetail();
    log("recs: detail id=" + rec.id + " title=" + JSON.stringify(rec.title || "") + " watched=" + (rec.watched ? 1 : 0));
  }

  function renderDetailArt(x) {
    var box = $("rd-art");
    if (!box) { return; }
    box.innerHTML = "";
    var artURL = x && (x.artwork || x.image);
    if (!artURL) { box.className = "rdart hidden"; return; }
    box.className = "rdart";
    var im = document.createElement("img");
    im.src = artURL;
    im.onerror = function () { box.className = "rdart hidden"; };
    box.appendChild(im);
  }

  function renderRecDetail() {
    var r = recUi.popRec;
    if (!r) { return; }
    renderDetailArt(r);
    var nowSec = Math.floor(Date.now() / 1000);
    $("rd-meta").textContent = "CH " + r.lcn + (r.channel ? " \u00b7 " + r.channel : "") +
      (r.started_at || r.start ? " \u00b7 " + localDateLabel(r.started_at || r.start) : "") +
      (r.watched ? " \u00b7 \u2713 WATCHED" : "");
    $("rd-title").textContent = r.title || r.channel || r.file || "Recording";
    var det = $("rd-detail");
    det.innerHTML = "";
    var ep = [r.episode, r.subtitle].filter(Boolean).join(" \u00b7 ");
    if (ep) { det.appendChild(el("span", "rd-ep", ep)); }
    if (r.rating) { det.appendChild(el("span", "rd-rating", r.rating)); }
    var dur = recDuration(r);
    var txt = [];
    if (dur > 0) {
      txt.push("Duration " + tsFmt(dur));
      txt.push("if played now, ends " + localClock(nowSec + dur));
    } else {
      txt.push("Duration unknown");
    }
    det.appendChild(document.createTextNode(txt.join(" \u00b7 ")));
    $("rd-desc").textContent = r.desc || "No description saved for this recording.";
    var acts = $("rd-actions");
    acts.innerHTML = "";
    for (var i = 0; i < recUi.popActions.length; i++) {
      acts.appendChild(el("div", "rdact" + (i === recUi.popAct ? " sel" : ""), recUi.popActions[i].label));
    }
  }

  function markWatched(rec, watched) {
    if (!rec) { return; }
    var x = new XMLHttpRequest();
    x.open("POST", "/api/record/progress?id=" + encodeURIComponent(rec.id) + "&mark=" + (watched ? "watched" : "unwatched"), true);
    x.onload = function () {
      if (x.status !== 200) { log("recs: mark failed " + x.status); return; }
      try {
        var d = JSON.parse(x.responseText);
        rec.watched = !!d.watched;
        rec.watched_at = d.recording && d.recording.watched_at ? d.recording.watched_at : (watched ? Math.floor(Date.now() / 1000) : 0);
        pbUpdateWatched(rec.id, rec.watched);
        log("recs: mark " + (rec.watched ? "watched" : "unwatched") + " " + rec.id);
      } catch (e) {}
      var keep = recUi.rows[recUi.sel] ? recUi.rows[recUi.sel].key : "";
      recRebuild(keep);
      if (recUi.viewMode === "show") {
        var g = recShowGroup(); if (g) { recRefreshShowEps(g); }
      }
      if (mode === "rdetail") {
        recUi.popActions = recDetailActions(rec);
        if (recUi.popAct >= recUi.popActions.length) { recUi.popAct = recUi.popActions.length - 1; }
        renderRecDetail();
      } else if (mode === "recs") {
        renderRecs();
      }
    };
    x.send();
  }

  function closeRecDetail() {
    $("rdetail").className = "hidden";
    recUi.popRec = null;
    mode = "recs";
    if (recUi.viewMode === "show") {
      var g = recShowGroup(); if (g) { recRefreshShowEps(g); }
    }
    renderRecs();
    log("recs: detail close");
  }

  function recPost(url, cb) {
    var x = new XMLHttpRequest();
    x.open("POST", url, true);
    x.timeout = 8000;
    x.onload = function () { cb(x.status === 200, x.responseText); };
    x.onerror = x.ontimeout = function () { cb(false, ""); };
    x.send();
  }

  function renderConfirm() {
    var c = recUi.confirm;
    if (!c) { return; }
    $("cf-msg").textContent = c.msg;
    var acts = $("cf-acts");
    acts.innerHTML = "";
    acts.appendChild(el("div", "cfact" + (c.sel === 0 ? " sel" : ""), "Yes"));
    acts.appendChild(el("div", "cfact" + (c.sel === 1 ? " sel" : ""), "No"));
  }

  function openConfirm(msg, yesFn) {
    recUi.confirm = { msg: msg, yes: yesFn, sel: 1 };
    recUi.confirmPrev = mode;
    mode = "rconfirm";
    renderConfirm();
    $("rconfirm").className = "";
    log("confirm: open " + msg);
  }

  function closeConfirm(runYes) {
    var c = recUi.confirm;
    $("rconfirm").className = "hidden";
    recUi.confirm = null;
    var prev = recUi.confirmPrev || "recs";
    recUi.confirmPrev = null;
    mode = prev;
    if (runYes && c && c.yes) {
      log("confirm: yes " + c.msg);
      c.yes();
      return;
    }
    log("confirm: cancel " + (c ? c.msg : ""));
    if (mode === "recs") { renderRecs(); }
    else if (mode === "rdetail") { renderRecDetail(); }
    else if (mode === "sdetail") { renderSchedDetail(); }
    else if (mode === "menu") { buildMenu(); }
  }

  function recAllShowItems(g) {
    var out = [];
    if (!g) { return out; }
    for (var i = 0; i < recUi.items.length; i++) {
      var r = recUi.items[i];
      if (recGroupKey(recShowName(r)) === g.key) { out.push(r); }
    }
    return out;
  }

  function showMarkAllPlayed(g) {
    openConfirm("Mark all played. Are you sure?", function () {
      var items = recAllShowItems(g);
      if (!items.length) { renderRecs(); return; }
      var pending = items.length;
      for (var i = 0; i < items.length; i++) {
        (function (rec) {
          recPost("/api/record/progress?id=" + encodeURIComponent(rec.id) + "&mark=watched", function (ok) {
            if (ok) { pbUpdateWatched(rec.id, true); }
            pending--;
            if (pending > 0) { return; }
            log("recs: mark all played show=" + JSON.stringify(g.name) + " n=" + items.length);
            var keep = "show:" + g.key;
            recRebuild(keep);
            if (recUi.viewMode === "show") {
              var ng = recShowGroup();
              if (!ng) { closeShowPage(); return; }
              recRefreshShowEps(ng);
            }
            renderRecs();
          });
        })(items[i]);
      }
    });
  }

  function showDeleteAll(g) {
    openConfirm("Delete all. Are you sure?", function () {
      var items = recAllShowItems(g);
      if (!items.length) { renderRecs(); return; }
      var pending = items.length, failed = 0;
      for (var i = 0; i < items.length; i++) {
        (function (rec) {
          recPost("/api/record/delete?id=" + encodeURIComponent(rec.id), function (ok) {
            if (!ok) { failed++; }
            pending--;
            if (pending > 0) { return; }
            var ids = {};
            for (var k = 0; k < items.length; k++) { ids[items[k].id] = true; }
            var left = [];
            for (var j = 0; j < recUi.items.length; j++) {
              if (!ids[recUi.items[j].id] || failed > 0) { left.push(recUi.items[j]); }
            }
            if (failed === 0) { recUi.items = left; }
            recUi.showFocus = "episodes"; recUi.showAct = 0;
            recRebuild("show:" + g.key);
            if (failed > 0) { toast("Delete failed"); }
            log("recs: delete all show=" + JSON.stringify(g.name) + " n=" + items.length + " failed=" + failed);
            if (recUi.viewMode === "show" && !recShowGroup()) {
              recUi.viewMode = "browse"; recUi.focus = "list"; recUi.showKey = ""; recUi.showEps = []; recUi.showSel = 0; recUi.showTop = 0;
            } else if (recUi.viewMode === "show") {
              recRefreshShowEps(recShowGroup());
            }
            renderRecs();
            fetchRecs();
          });
        })(items[i]);
      }
    });
  }

  function recDeleteOne(rec, from) {
    if (!rec) { return; }
    recPost("/api/record/delete?id=" + encodeURIComponent(rec.id), function (ok) {
      if (!ok) { toast("Delete failed"); log("recs: delete failed " + rec.id); if (mode === "recs") { renderRecs(); } return; }
      var left = [];
      for (var i = 0; i < recUi.items.length; i++) {
        if (recUi.items[i].id !== rec.id) { left.push(recUi.items[i]); }
      }
      recUi.items = left;
      recUi.showFocus = "episodes"; recUi.showAct = 0;
      recRebuild(recUi.viewMode === "show" ? ("show:" + recUi.showKey) : "");
      if (recUi.viewMode === "show" && !recShowGroup()) {
        recUi.viewMode = "browse"; recUi.focus = "list"; recUi.showKey = ""; recUi.showEps = []; recUi.showSel = 0; recUi.showTop = 0;
        log("recs: show empty -> recordings");
      } else if (recUi.viewMode === "show") {
        recRefreshShowEps(recShowGroup());
      }
      renderRecs();
      fetchRecs();
      log("recs: deleted id=" + rec.id);
    });
  }

  function recDetailAction() {
    var rec = recUi.popRec;
    if (!rec) { return; }
    var a = recUi.popActions[recUi.popAct];
    if (!a) { return; }
    if (a.act === "play" || a.act === "resume") {
      var startPos = (a.act === "resume") ? num(a.pos) : 0;
      $("rdetail").className = "hidden";
      recUi.popRec = null;
      mode = "recs";
      startPlayback(rec, startPos);
      return;
    }
    if (a.act === "stoprec") {
      var rid = rec.id || "";
      if (!rid) { return; }
      schedPost("/api/record/stop?id=" + encodeURIComponent(rid), function (ok, txt) {
        if (ok) {
          toast("Recording stopped");
          log("recs: stopped recording " + rid);
        } else {
          toast("Stop failed");
          log("recs: stop failed " + rid + " " + (txt || ""));
        }
        if (mode === "rdetail") {
          $("rdetail").className = "hidden";
          recUi.popRec = null;
          mode = "recs";
        }
        fetchRecs();
        renderRecs();
      });
      return;
    }
    if (a.act === "delete") {
      var from = recUi.popFrom;
      openConfirm("Delete recording. Are you sure?", function () {
        $("rdetail").className = "hidden";
        recUi.popRec = null;
        mode = "recs";
        recDeleteOne(rec, from);
      });
      return;
    }
    markWatched(rec, a.act === "watched");
  }

  function recsOpenSelected() {
    var row = recUi.rows[recUi.sel];
    if (!row) { return; }
    if (row.kind === "show") { openShowPage(row); }
    else { openRecDetail(row.rec, "browse"); }
  }

  /* ---------- scheduler (guides schedules + series links) --------------- */

  function schedOptDefs() {
    return [
      { key: "sort", field: "sched_sort", label: "Sort", color: "blue", vals: [["next", "Next"], ["alpha", "Alphabetical"]] },
      { key: "view", field: "sched_view", label: "View", color: "green", vals: [["list", "List"], ["grid", "Grid"]] },
      { key: "filter", field: "sched_filter", label: "Filter", color: "red", vals: [["all", "All"], ["unscheduled", "Unscheduled"]] }
    ];
  }

  function schedSyncOpts() {
    schedUi.sort = (daemon.sched_sort === "alpha") ? "alpha" : "next";
    schedUi.view = (daemon.sched_view === "grid") ? "grid" : "list";
    schedUi.filter = (daemon.sched_filter === "unscheduled") ? "unscheduled" : "all";
  }

  function renderSchedOpts() {
    var box = $("r-opts");
    if (!box) { return; }
    box.innerHTML = "";
    var defs = schedOptDefs();
    for (var i = 0; i < defs.length; i++) {
      var d = defs[i];
      var wrap = el("div", "ropt" + ((schedUi.focus === "opts" && schedUi.opt === i) ? " focus" : ""));
      wrap.appendChild(optLabelWithDot(d));
      for (var v = 0; v < d.vals.length; v++) {
        wrap.appendChild(el("span", "oval" + (schedUi[d.key] === d.vals[v][0] ? " on" : ""), d.vals[v][1]));
      }
      box.appendChild(wrap);
    }
    var back = el("div", "ropt ract" + ((schedUi.focus === "opts" && schedUi.opt === defs.length) ? " focus" : ""));
    back.appendChild(el("span", "olabel", "Recordings"));
    box.appendChild(back);
  }

  function schedSeriesEntry(e) {
    return !!(e && (e.kind === "series" || e.series));
  }

  function schedRowTitle(row) {
    if (!row) { return "Scheduled"; }
    if (row.kind === "series") {
      var r = row.rule || {}, e = row.entry || {};
      return String(r.show || e.show || e.title || r.channel || "Scheduled").trim();
    }
    var x = row.entry || row.rule || {};
    return String(x.show || x.title || x.channel || "Scheduled").trim();
  }

  function schedRowStart(row) {
    if (!row || row.kind === "rule") { return 0; }
    var list = row.entries || [], e = row.entry || {};
    var best = num(e.start);
    for (var i = 0; i < list.length; i++) {
      var s = num(list[i].start);
      if (s && (!best || s < best)) { best = s; }
    }
    return best;
  }

  function schedRowRuleId(row) {
    if (!row) { return ""; }
    if (row.kind === "rule") { return (row.rule || {}).id || ""; }
    if (row.kind === "series") { return row.ruleId || ((row.entry || {}).rule_id || ""); }
    return (row.entry || {}).rule_id || "";
  }

  function schedBuildRows() {
    var entries = schedUi.entries || [];
    var rules = schedUi.rules || [];
    var items = [], groups = {}, groupOrder = [];
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (schedSeriesEntry(e)) {
        var rid = e.rule_id || ("grp:" + (e.show || e.title || "") + ":" + num(e.lcn));
        if (!groups[rid]) { groups[rid] = []; groupOrder.push(rid); }
        groups[rid].push(e);
      } else {
        items.push({ kind: "entry", key: "se:" + e.id, entry: e, ruleId: e.rule_id || "" });
      }
    }
    for (var g = 0; g < groupOrder.length; g++) {
      var gid = groupOrder[g];
      var list = groups[gid].slice();
      list.sort(function (a, b) {
        var as = num(a.start), bs = num(b.start);
        if (as !== bs) { return as - bs; }
        return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
      });
      var rule = null;
      for (var r = 0; r < rules.length; r++) { if (rules[r].id === gid) { rule = rules[r]; break; } }
      items.push({ kind: "series", key: "grp:" + gid, rule: rule, ruleId: gid, entries: list, entry: list[0] });
    }
    for (var j = 0; j < rules.length; j++) {
      var ru = rules[j];
      if (num(ru.upcoming) === 0) {
        items.push({ kind: "rule", key: "rule:" + ru.id, rule: ru });
      }
    }
    if (schedUi.filter === "unscheduled") {
      var only = [];
      for (var f = 0; f < items.length; f++) { if (items[f].kind === "rule") { only.push(items[f]); } }
      items = only;
    }
    function tkey(it) { return schedRowTitle(it).toLowerCase(); }
    function st(it) { return schedRowStart(it); }
    items.sort(function (a, b) {
      var ar = a.kind === "rule", br = b.kind === "rule";
      if (schedUi.sort === "alpha") {
        var ta = tkey(a), tb = tkey(b);
        if (ta !== tb) { return ta < tb ? -1 : 1; }
        if (st(a) !== st(b)) { return st(a) - st(b); }
        return a.key < b.key ? -1 : (a.key > b.key ? 1 : 0);
      }
      if (ar !== br) { return ar ? 1 : -1; }
      if (!ar && st(a) !== st(b)) { return st(a) - st(b); }
      var ta2 = tkey(a), tb2 = tkey(b);
      if (ta2 !== tb2) { return ta2 < tb2 ? -1 : 1; }
      return a.key < b.key ? -1 : (a.key > b.key ? 1 : 0);
    });
    return items;
  }

  function schedBuildNext() {
    var list = (schedUi.entries || []).slice();
    list.sort(function (a, b) {
      var as = num(a.start), bs = num(b.start);
      if (as !== bs) { return as - bs; }
      return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
    });
    return list;
  }

  function schedListVisible() { return 4; }

  function schedGridCols() {
    var el = document.querySelector("#r-body .schedmain .rgrid") || document.querySelector("#r-body .schedmain") || $("r-body");
    return gridColsFor(el, 4);
  }

  function schedKeepVisible() {
    var n = schedUi.rows.length;
    if (!n) { schedUi.sel = 0; schedUi.top = 0; return; }
    if (schedUi.sel < 0) { schedUi.sel = 0; }
    if (schedUi.sel >= n) { schedUi.sel = n - 1; }
    if (schedUi.view === "grid") {
      var cols = schedGridCols();
      var row = Math.floor(schedUi.sel / cols);
      var topRow = Math.floor(schedUi.top / cols);
      if (row < topRow) { topRow = row; }
      if (row >= topRow + 2) { topRow = row - 1; }
      var maxTop = Math.max(0, Math.ceil(n / cols) - 2);
      if (topRow > maxTop) { topRow = maxTop; }
      if (topRow < 0) { topRow = 0; }
      schedUi.top = topRow * cols;
    } else {
      var vis = schedListVisible();
      if (schedUi.sel < schedUi.top) { schedUi.top = schedUi.sel; }
      if (schedUi.sel >= schedUi.top + vis) { schedUi.top = schedUi.sel - vis + 1; }
      if (schedUi.top > n - vis) { schedUi.top = Math.max(0, n - vis); }
      if (schedUi.top < 0) { schedUi.top = 0; }
    }
  }

  function schedRebuild(keepKey) {
    var prev = keepKey || "";
    if (!prev && schedUi.rows.length && schedUi.rows[schedUi.sel]) { prev = schedUi.rows[schedUi.sel].key; }
    schedUi.rows = schedBuildRows();
    schedUi.next = schedBuildNext();
    var sel = -1;
    if (prev) {
      for (var i = 0; i < schedUi.rows.length; i++) {
        if (schedUi.rows[i].key === prev) { sel = i; break; }
      }
    }
    if (sel >= 0) { schedUi.sel = sel; }
    schedKeepVisible();
  }

  function schedStatus(row) {
    if (!row) { return ""; }
    if (row.kind === "rule") { return "UNSCHEDULED"; }
    if (row.kind === "series") {
      var list = row.entries || [];
      for (var i = 0; i < list.length; i++) {
        if (list[i].status === "recording") { return "RECORDING"; }
      }
      return "SERIES";
    }
    var e = row.entry || {};
    if (e.status === "recording") { return "RECORDING"; }
    if (schedSeriesEntry(e)) { return "SERIES"; }
    return "SCHEDULED";
  }

  function schedWhen(x, isRule) {
    if (isRule || !x || !x.start) { return "No upcoming episodes"; }
    return localDateLabel(x.start) + " \u00b7 " + localClock(x.start) + "\u2013" + localClock(x.stop);
  }

  function schedRowWhen(row) {
    if (!row || row.kind === "rule") { return "No upcoming episodes"; }
    if (row.kind === "series") {
      var list = row.entries || [], rec = null;
      for (var i = 0; i < list.length; i++) {
        if (list[i].status === "recording") { rec = list[i]; break; }
      }
      var e = rec || list[0];
      if (!e) { return "No upcoming episodes"; }
      return (rec ? "Now: " : "Next: ") + localDateLabel(e.start) + " \u00b7 " +
        localClock(e.start) + "\u2013" + localClock(e.stop);
    }
    return schedWhen(row.entry || {}, false);
  }

  function schedEntryParts(e) {
    var parts = [];
    var ep = [e.episode, e.subtitle].filter(Boolean).join(" \u00b7 ");
    if (ep) { parts.push(ep); }
    if (e.rating) { parts.push("Rated " + e.rating); }
    var dur = num(e.stop) - num(e.start);
    if (dur > 0) { parts.push(tsFmt(dur)); }
    return parts;
  }

  function renderSchedListRow(row, sel) {
    var x = row.entry || row.rule || {};
    var rowEl = el("div", "rrow" + (sel ? " sel" : ""));
    var left = el("div", "rleft");
    left.appendChild(recListCover(x));
    var c1 = el("div", "rcol1");
    c1.appendChild(el("div", "rchan", x.channel || ("CH " + num(x.lcn))));
    c1.appendChild(el("div", "rwhen", schedRowWhen(row)));
    var st = schedStatus(row);
    c1.appendChild(el("div", "rwatch" + (row.kind === "rule" ? " dim" : ""), st));
    left.appendChild(c1);
    rowEl.appendChild(left);
    var c2 = el("div", "rcol2");
    c2.appendChild(el("div", "rttl", schedRowTitle(row)));
    var line = el("div", "repi");
    if (row.kind === "rule") {
      line.appendChild(document.createTextNode("Series link \u00b7 no future airings in guide"));
    } else if (row.kind === "series") {
      var list = row.entries || [], n = list.length, next = row.entry || {};
      var bits = [n + " upcoming"];
      var ep = [next.episode, next.subtitle].filter(Boolean).join(" \u00b7 ");
      if (ep) { bits.push("next " + ep); }
      if (next.rating) { bits.push("Rated " + next.rating); }
      bits.push("Series link");
      line.appendChild(document.createTextNode(bits.join(" \u00b7 ")));
    } else {
      var parts = schedEntryParts(x);
      if (schedSeriesEntry(x)) { parts.push("Series link"); }
      line.appendChild(document.createTextNode(parts.join(" \u00b7 ") || schedStatus(row)));
    }
    c2.appendChild(line);
    rowEl.appendChild(c2);
    return rowEl;
  }

  function renderSchedGridCell(row, sel) {
    var x = row.entry || row.rule || {};
    var cell = el("div", "rgcell" + (sel ? " sel" : ""));
    cell.appendChild(recCoverBox(x, "rgcov"));
    cell.appendChild(el("div", "rgttl", schedRowTitle(row)));
    var meta = [];
    meta.push("CH " + num(x.lcn));
    if (row.kind === "rule" || !schedRowStart(row)) { meta.push("No upcoming episodes"); }
    else { meta.push(localDateLabel(x.start) + " \u00b7 " + localClock(x.start)); }
    cell.appendChild(el("div", "rgmeta", meta.join(" \u00b7 ")));
    var sub = schedStatus(row);
    if (row.kind === "series") {
      sub += " \u00b7 " + (row.entries || []).length + " upcoming";
    } else if (row.kind === "entry") {
      var ep = [x.episode, x.subtitle].filter(Boolean).join(" \u00b7 ");
      if (ep) { sub += " \u00b7 " + ep; }
    }
    var subEl = el("div", "rgsub", sub);
    if (row.kind === "rule") { subEl.style.color = "#73808d"; }
    cell.appendChild(subEl);
    return cell;
  }

  function renderNextCell(e) {
    var cell = el("div", "snextcell");
    cell.appendChild(recCoverBox(e, "snextcov"));
    cell.appendChild(el("div", "snextttl", e.show || e.title || "Scheduled"));
    var bits = [];
    if (e.status === "recording") { bits.push("REC"); }
    bits.push("CH " + num(e.lcn));
    bits.push(localDateLabel(e.start));
    bits.push(localClock(e.start));
    cell.appendChild(el("div", "snextmeta", bits.join(" \u00b7 ")));
    return cell;
  }

  function renderSchedFoot() {
    var f = $("r-foot");
    if (!f) { return; }
    var hint;
    if (schedUi.focus === "opts") {
      hint = "left/right: option \u00b7 OK: change \u00b7 down: list";
    } else if (schedUi.view === "grid") {
      hint = "arrows: move \u00b7 OK: details \u00b7 up at top: options \u00b7 back: recordings";
    } else {
      hint = "up/down: move \u00b7 OK: details \u00b7 up at top: options \u00b7 back: recordings";
    }
    var schedN = 0, ruleN = 0;
    for (var i = 0; i < schedUi.rows.length; i++) {
      if (schedUi.rows[i].kind === "rule") { ruleN++; } else { schedN++; }
    }
    if (schedUi.focus === "list") {
      f.innerHTML = "";
      f.appendChild(document.createTextNode(hint));
      f.appendChild(document.createTextNode(" \u00b7 " + schedN + " scheduled" + (ruleN ? " \u00b7 " + ruleN + " unscheduled" : "")));
    } else {
      f.textContent = hint;
    }
  }

  function schedBodySignature() {
    var a = [schedUi.focus, schedUi.opt, schedUi.sort, schedUi.view, schedUi.filter,
      schedUi.sel, schedUi.top, schedUi.loaded ? 1 : 0, schedUi.rows.length, schedUi.next.length,
      $("r-body").clientWidth];
    for (var i = 0; i < schedUi.rows.length; i++) {
      var row = schedUi.rows[i];
      var x = row.entry || row.rule || {};
      a.push(row.kind, row.key, x.title || "", x.show || "", x.channel || "", num(x.lcn),
        num(x.start), num(x.stop), x.status || "", x.artwork || "", x.image || "", x.desc || "",
        x.episode || "", x.subtitle || "", x.rating || "", x.rule_id || "", num(x.upcoming),
        row.entries ? row.entries.length : 0);
    }
    for (var j = 0; j < schedUi.next.length; j++) {
      var ne = schedUi.next[j];
      a.push(ne.id, num(ne.start), ne.status || "", ne.title || "", ne.show || "", ne.artwork || "", ne.image || "");
    }
    return a.join("\u001f");
  }

  function renderScheduler() {
    if (mode !== "sched") { return; }
    $("r-brand").textContent = "Scheduler";
    var nowSec = Math.floor(Date.now() / 1000);
    var schedN = 0, ruleN = 0;
    for (var c = 0; c < schedUi.rows.length; c++) {
      if (schedUi.rows[c].kind === "rule") { ruleN++; } else { schedN++; }
    }
    var sub = schedN + " scheduled" + (ruleN ? " \u00b7 " + ruleN + " unscheduled" : "");
    if (schedUi.filter === "unscheduled") { sub = ruleN + " unscheduled"; }
    if (!schedUi.loaded) { sub = "loading\u2026"; }
    $("r-sub").textContent = sub;
    $("r-clock").textContent = localClock(nowSec);
    $("r-opts").style.display = "";
    renderSchedOpts();
    var body = $("r-body");
    body.innerHTML = "";
    if (!schedUi.loaded) { renderSchedFoot(); schedBodySig = schedBodySignature(); return; }
    var split = el("div", "schedsplit");
    var main = el("div", "schedmain");
    var showNext = (schedUi.filter !== "unscheduled") && (schedUi.next || []).length > 0;
    if (!schedUi.rows.length) {
      var msg = schedUi.filter === "unscheduled"
        ? "No unscheduled series links"
        : "No scheduled recordings \u2014 press Record or Record Series in the guide";
      main.appendChild(el("div", "schedempty", msg));
    } else if (schedUi.view === "grid") {
      var wrap = el("div", "rgrid");
      var end = Math.min(schedUi.rows.length, schedUi.top + 2 * schedGridCols());
      for (var i = schedUi.top; i < end; i++) {
        wrap.appendChild(renderSchedGridCell(schedUi.rows[i], i === schedUi.sel));
      }
      main.appendChild(wrap);
    } else {
      var end2 = Math.min(schedUi.rows.length, schedUi.top + schedListVisible());
      for (var j2 = schedUi.top; j2 < end2; j2++) {
        main.appendChild(renderSchedListRow(schedUi.rows[j2], j2 === schedUi.sel));
      }
    }
    if (!showNext) { main.className = "schedmain only"; }
    split.appendChild(main);
    if (showNext) {
      var nxWrap = el("div", "schednext");
      nxWrap.appendChild(el("div", "schednexthead", "What's next"));
      var nxRow = el("div", "schednextrow");
      var avail = body.clientWidth || 1148;
      var fit = Math.max(1, Math.floor((avail + 12) / (180 + 12)));
      var nShow = Math.min(schedUi.next.length, fit);
      for (var k = 0; k < nShow; k++) {
        nxRow.appendChild(renderNextCell(schedUi.next[k]));
      }
      nxWrap.appendChild(nxRow);
      split.appendChild(nxWrap);
    }
    body.appendChild(split);
    renderSchedFoot();
    schedBodySig = schedBodySignature();
  }

  function schedHighlightOnly() {
    var root = document.querySelector("#r-body .schedmain") || document;
    var boxes = null;
    if (schedUi.view === "grid") { boxes = root.querySelectorAll(".rgcell"); }
    else { boxes = root.querySelectorAll(".rrow"); }
    for (var i = 0; i < boxes.length; i++) {
      var on = (i + schedUi.top) === schedUi.sel;
      var b = boxes[i];
      var has = (" " + b.className + " ").indexOf(" sel ") >= 0;
      if (on && !has) { b.className = b.className + " sel"; }
      else if (!on && has) { b.className = (" " + b.className + " ").replace(" sel ", " ").replace(/^\s+|\s+$/g, ""); }
    }
    schedBodySig = schedBodySignature();
  }

  function openScheduler() {
    if (mode !== "recs") { return; }
    $("rdetail").className = "hidden";
    mode = "sched";
    schedUi.focus = "list"; schedUi.opt = 0; schedUi.sel = 0; schedUi.top = 0;
    schedUi.popItem = null; schedUi.next = []; schedUi.popRuleId = ""; schedUi.popUpcoming = 0;
    schedSyncOpts();
    $("r-brand").textContent = "Scheduler";
    $("r-sub").textContent = "loading\u2026";
    $("r-clock").textContent = localClock(Math.floor(Date.now() / 1000));
    $("r-body").innerHTML = "";
    schedUi.loaded = false;
    if (schedUi.timer) { clearInterval(schedUi.timer); }
    schedUi.timer = setInterval(function () { if (mode === "sched") { fetchScheduler(); } }, 2000);
    log("sched: open sort=" + schedUi.sort + " view=" + schedUi.view + " filter=" + schedUi.filter);
    renderScheduler();
    fetchScheduler();
  }

  function closeScheduler() {
    if (schedUi.timer) { clearInterval(schedUi.timer); schedUi.timer = null; }
    $("rdetail").className = "hidden";
    schedUi.popItem = null;
    mode = "recs";
    recUi.viewMode = "browse";
    recUi.focus = "list";
    $("r-opts").style.display = "";
    log("sched: back to recordings");
    renderRecs();
    fetchRecs();
  }

  function fetchScheduler() {
    var x = new XMLHttpRequest();
    x.open("GET", "/api/scheduler?t=" + new Date().getTime(), true);
    x.timeout = 5000;
    x.onload = function () {
      if (mode !== "sched" || x.status !== 200) { return; }
      var d = null;
      try { d = JSON.parse(x.responseText); } catch (e) { return; }
      var keep = (schedUi.rows[schedUi.sel]) ? schedUi.rows[schedUi.sel].key : "";
      schedUi.entries = d.entries || [];
      schedUi.rules = d.rules || [];
      schedUi.loaded = true;
      schedRebuild(keep);
      if (schedBodySignature() !== schedBodySig) {
        renderScheduler();
      } else {
        $("r-clock").textContent = localClock(Math.floor(Date.now() / 1000));
        renderSchedFoot();
      }
    };
    x.send();
  }

  function schedMove(d) {
    var n = schedUi.rows.length;
    if (!n) { return; }
    var oldTop = schedUi.top;
    schedUi.sel = (schedUi.sel + d + n) % n;
    schedKeepVisible();
    if (schedUi.top !== oldTop) { renderScheduler(); } else { schedHighlightOnly(); }
    log("sched: sel " + schedUi.rows[schedUi.sel].key);
  }

  function schedGridMove(dx, dy) {
    var n = schedUi.rows.length;
    if (!n) { return; }
    var cols = schedGridCols();
    var idx = schedUi.sel, col = idx % cols, row = Math.floor(idx / cols);
    var oldTop = schedUi.top;
    if (dx) {
      col = (col + dx + cols) % cols;
      var nidx = row * cols + col;
      if (nidx >= n) { nidx = row * cols + ((n - 1) % cols); }
      schedUi.sel = nidx;
    } else {
      var rows = Math.ceil(n / cols);
      row = (row + dy + rows) % rows;
      var nidx2 = row * cols + col;
      if (nidx2 >= n) { nidx2 = n - 1; }
      schedUi.sel = nidx2;
    }
    schedKeepVisible();
    if (schedUi.top !== oldTop) { renderScheduler(); } else { schedHighlightOnly(); }
    log("sched: sel " + schedUi.rows[schedUi.sel].key);
  }

  function schedOptSet(key, val) {
    schedUi[key] = val;
    var defs = schedOptDefs(), field = "";
    for (var i = 0; i < defs.length; i++) { if (defs[i].key === key) { field = defs[i].field; } }
    if (!field) { return; }
    daemon[field] = val;
    var x = new XMLHttpRequest();
    x.open("POST", "/api/config?" + field + "=" + encodeURIComponent(val), true);
    x.onload = function () { if (x.status !== 200) { log("sched: option save failed " + field + "=" + val + " status=" + x.status); } };
    x.send();
    log("sched: option " + key + "=" + val);
    schedRebuild();
    renderScheduler();
  }

  function schedOptCycleKey(key) {
    var defs = schedOptDefs(), d = null;
    for (var i = 0; i < defs.length; i++) { if (defs[i].key === key) { d = defs[i]; break; } }
    if (!d) { return; }
    var cur = schedUi[d.key], next = d.vals[0][0];
    for (var v = 0; v < d.vals.length; v++) {
      if (d.vals[v][0] === cur) { next = d.vals[(v + 1) % d.vals.length][0]; break; }
    }
    schedOptSet(d.key, next);
  }

  function schedOptCycle() {
    var d = schedOptDefs()[schedUi.opt];
    if (d) { schedOptCycleKey(d.key); }
  }

  function schedPost(url, cb) {
    var x = new XMLHttpRequest();
    x.open("POST", url, true);
    x.timeout = 8000;
    x.onload = function () { cb(x.status === 200, x.responseText); };
    x.onerror = x.ontimeout = function () { cb(false, ""); };
    x.send();
  }

  function schedRecordingEntry(row) {
    if (!row) { return null; }
    if (row.kind === "series" && row.entries) {
      for (var i = 0; i < row.entries.length; i++) {
        if (row.entries[i].status === "recording" && row.entries[i].rec_id) { return row.entries[i]; }
      }
      return null;
    }
    var e = row.entry || {};
    return (e.status === "recording" && e.rec_id) ? e : null;
  }

  function schedDetailActions(row) {
    var recEntry = schedRecordingEntry(row);
    var stop = recEntry ? [{ act: "stoprec", label: "Stop Recording" }] : [];
    if (row.kind === "rule") {
      return [{ act: "cancelseries", label: "Cancel series" }, { act: "close", label: "Close" }];
    }
    if (row.kind === "series") {
      return stop.concat([{ act: "cancel", label: "Cancel next recording" },
        { act: "cancelseries", label: "Cancel series" }, { act: "close", label: "Close" }]);
    }
    var e = row.entry || {};
    if (e.kind === "series" || e.series) {
      return stop.concat([{ act: "cancel", label: "Cancel this recording" },
        { act: "cancelseries", label: "Cancel series" }, { act: "close", label: "Close" }]);
    }
    return stop.concat([{ act: "cancel", label: "Cancel recording" }, { act: "close", label: "Close" }]);
  }

  function schedPage(dir) {
    var n = schedUi.rows.length;
    if (!n) { return; }
    if (schedUi.view === "grid") {
      var cols = schedGridCols();
      var visRows = 2;
      var maxTopRow = Math.max(0, Math.ceil(n / cols) - visRows);
      var topRow = Math.floor(schedUi.top / cols);
      var row = Math.floor(schedUi.sel / cols);
      var col = schedUi.sel % cols;
      var offRow = row - topRow;
      var ntr = Math.max(0, Math.min(maxTopRow, topRow + dir * visRows));
      schedUi.top = ntr * cols;
      schedUi.sel = Math.min(n - 1, (ntr + offRow) * cols + col);
      if (schedUi.sel < schedUi.top) { schedUi.sel = schedUi.top; }
    } else {
      var vis = schedListVisible();
      var maxTop = Math.max(0, n - vis);
      var off = schedUi.sel - schedUi.top;
      if (off < 0) { off = 0; }
      if (off >= vis) { off = vis - 1; }
      var ntop = Math.max(0, Math.min(maxTop, schedUi.top + dir * vis));
      schedUi.top = ntop;
      schedUi.sel = Math.min(n - 1, ntop + off);
    }
    schedKeepVisible();
    renderScheduler();
  }

  function openSchedDetail(row, from) {
    if (!row) { return; }
    schedUi.popKind = row.kind;
    schedUi.popItem = row.entry || row.rule;
    schedUi.popRow = row;
    schedUi.popRuleId = schedRowRuleId(row);
    schedUi.popUpcoming = (row.kind === "series" && row.entries) ? row.entries.length : 0;
    schedUi.popFrom = from || "browse";
    schedUi.popActions = schedDetailActions(row);
    schedUi.popAct = schedUi.popActions.length - 1; /* safe default: Close */
    mode = "sdetail";
    $("rdetail").className = "";
    renderSchedDetail();
    log("sched: detail " + row.key + " title=" + JSON.stringify(schedRowTitle(row)));
  }

  function renderSchedDetail() {
    var x = schedUi.popItem;
    if (!x) { return; }
    renderDetailArt(x);
    var isRule = schedUi.popKind === "rule";
    var isSeries = schedUi.popKind === "series";
    var meta = "CH " + num(x.lcn) + (x.channel ? " \u00b7 " + x.channel : "");
    if (isRule) { meta += " \u00b7 no upcoming episodes"; }
    else { meta += " \u00b7 " + localDateLabel(x.start) + " \u00b7 " + localClock(x.start) + " \u2013 " + localClock(x.stop); }
    if (!isRule && x.status === "recording") { meta += " \u00b7 RECORDING"; }
    if (isSeries) { meta += " \u00b7 Series link"; }
    $("rd-meta").textContent = meta;
    $("rd-title").textContent = x.title || x.show || x.channel || "Scheduled";
    var det = $("rd-detail");
    det.innerHTML = "";
    var ep = [x.episode, x.subtitle].filter(Boolean).join(" \u00b7 ");
    if (ep) { det.appendChild(el("span", "rd-ep", ep)); }
    if (x.rating) { det.appendChild(el("span", "rd-rating", x.rating)); }
    var txt = [];
    if (isRule) {
      txt.push("Series link");
      if (x.show) { txt.push("Show: " + x.show); }
    } else if (isSeries) {
      txt.push("Series link");
      var n = schedUi.popUpcoming || 0;
      if (n > 0) { txt.push(n + " scheduled recording" + (n === 1 ? "" : "s")); }
      txt.push("next recording");
      var dur = num(x.stop) - num(x.start);
      if (dur > 0) { txt.push("Duration " + tsFmt(dur)); }
      if (x.status === "recording") { txt.push("Recording now"); }
    } else {
      txt.push("One-off recording");
      var dur2 = num(x.stop) - num(x.start);
      if (dur2 > 0) { txt.push("Duration " + tsFmt(dur2)); }
      if (x.status === "recording") { txt.push("Recording now"); }
    }
    det.appendChild(document.createTextNode(txt.join(" \u00b7 ")));
    $("rd-desc").textContent = x.desc || (isRule ? "No future airings found in the current guide." : "No description saved for this schedule.");
    var acts = $("rd-actions");
    acts.innerHTML = "";
    for (var i = 0; i < schedUi.popActions.length; i++) {
      acts.appendChild(el("div", "rdact" + (i === schedUi.popAct ? " sel" : ""), schedUi.popActions[i].label));
    }
  }

  function closeSchedDetail() {
    $("rdetail").className = "hidden";
    schedUi.popItem = null;
    mode = "sched";
    renderScheduler();
    log("sched: detail close");
  }

  function schedDetailAction() {
    var x = schedUi.popItem;
    var a = schedUi.popActions[schedUi.popAct];
    if (!x || !a) { return; }
    if (a.act === "close") { closeSchedDetail(); return; }
    if (a.act === "stoprec") {
      var re = schedRecordingEntry(schedUi.popRow);
      var rid = re ? re.rec_id : "";
      if (!rid) { toast("Stop failed"); log("sched: stop recording - no rec_id"); return; }
      schedPost("/api/record/stop?id=" + encodeURIComponent(rid), function (ok, txt) {
        if (ok) {
          toast("Recording stopped");
          log("sched: stopped recording " + rid);
        } else {
          toast("Stop failed");
          log("sched: stop failed " + rid + " " + (txt || ""));
        }
        if (mode === "sdetail") { closeSchedDetail(); }
        fetchScheduler();
      });
      return;
    }
    if (a.act === "cancel") {
      openConfirm("Cancel this recording. Are you sure?", function () {
        var id = x.id;
        $("rdetail").className = "hidden"; schedUi.popItem = null; mode = "sched";
        schedPost("/api/schedule/cancel?id=" + encodeURIComponent(id), function (ok) {
          if (!ok) { toast("Cancel failed"); log("sched: cancel failed " + id); }
          else { toast("Recording cancelled"); log("sched: cancelled " + id); }
          if (mode === "sched") { fetchScheduler(); renderScheduler(); }
        });
      });
      return;
    }
    if (a.act === "cancelseries") {
      var ruleID = schedUi.popRuleId || (schedUi.popKind === "rule" ? x.id : (x.rule_id || ""));
      if (!ruleID) { toast("Cancel failed"); return; }
      openConfirm("Cancel series. Are you sure?", function () {
        $("rdetail").className = "hidden"; schedUi.popItem = null; mode = "sched";
        schedPost("/api/schedule/cancel-series?rule=" + encodeURIComponent(ruleID), function (ok) {
          if (!ok) { toast("Cancel failed"); log("sched: cancel series failed " + ruleID); }
          else { toast("Series cancelled"); log("sched: cancelled series " + ruleID); }
          if (mode === "sched") { fetchScheduler(); renderScheduler(); }
        });
      });
    }
  }

  function schedFromGuide(kind) {
    var row = gd.popRow, p = gd.popProg;
    if (!row || !p) { return; }
    var payload = {
      kind: kind, lcn: row.lcn, channel: row.name || "", start: p.start, stop: p.stop,
      title: p.title || "", desc: p.desc || "", subtitle: p.subtitle || "",
      episode: p.episode || "", rating: p.rating || "", image: p.image || ""
    };
    var x = new XMLHttpRequest();
    x.open("POST", "/api/schedule", true);
    x.setRequestHeader("Content-Type", "application/json");
    x.timeout = 8000;
    x.onload = function () {
      var d = null;
      try { d = JSON.parse(x.responseText); } catch (e) { }
      if (x.status !== 200 || !d || !d.ok) {
        var msg = (d && d.error) ? d.error : ("HTTP " + x.status);
        gd.note = "Couldn't schedule: " + msg;
        log("guide: schedule failed kind=" + kind + " " + msg);
      } else if (kind === "series") {
        gd.note = (d.existing ? "Series link already set \u00b7 " : "Series link set \u00b7 ") + num(d.scheduled) + " scheduled";
        log("guide: schedule series lcn=" + row.lcn + " title=" + JSON.stringify(p.title) + " scheduled=" + num(d.scheduled) + " existing=" + (d.existing ? 1 : 0));
        toast("Record Series set");
      } else {
        gd.note = d.existing ? "Already scheduled" : ("Scheduled \u00b7 " + localDateLabel(p.start) + " " + localClock(p.start));
        log("guide: schedule once lcn=" + row.lcn + " title=" + JSON.stringify(p.title) + " start=" + p.start + " existing=" + (d.existing ? 1 : 0));
        toast("Scheduled");
      }
      if (mode === "gpop") { renderProgPop(); }
    };
    x.onerror = x.ontimeout = function () {
      gd.note = "Couldn't schedule \u2013 no response";
      if (mode === "gpop") { renderProgPop(); }
    };
    x.send(JSON.stringify(payload));
    log("guide: schedule " + kind + " requested lcn=" + row.lcn + " title=" + JSON.stringify(p.title));
  }

  /* ---------- on-box guide (GUIDE key) ---------------------------------- */

  /* 1920 stage - 2*24 padding - 460 channel column - 8 gap = 1404 lane.
     On the gen2 box (1280x720) the guide is drawn as a native unscaled
     overlay instead of inside the scaled #stage, so its pixels are 2/3 size
     and arrow repaints don't rasterise the whole transformed stage. */
  var G_NATIVE = ((window.innerWidth || 1920) < 1600 && (window.innerHeight || 1080) < 900);
  var G_CHW = G_NATIVE ? 310 : 460, G_GAP = G_NATIVE ? 5 : 8, G_VIS = 6;
  var G_LANEW = G_NATIVE ? 933 : 1404, G_SPAN = 10800, G_STEP = 1800;

  function guideViewingChannel() { return channels[idx] ? channels[idx].lcn : 0; }

  function guideGX(t) { return Math.round((t - gd.start) / G_SPAN * G_LANEW); }

  function guideProgAt(row, t) {
    if (!row || !row.programmes || !row.programmes.length) { return null; }
    var next = null, prev = null;
    for (var i = 0; i < row.programmes.length; i++) {
      var p = row.programmes[i];
      if (p.start <= t && t < p.stop) { return p; }
      if (p.start > t && (!next || p.start < next.start)) { next = p; }
      if (p.stop <= t && (!prev || p.stop > prev.stop)) { prev = p; }
    }
    return next || prev;
  }

  function guideSelProg() { return guideProgAt(gd.rows[gd.sel], gd.focus); }
  function guideSelRow() { return gd.rows[gd.sel] || null; }

  function guideKeepVisible() {
    var n = gd.rows.length;
    if (!n) { gd.top = 0; return; }
    if (gd.sel < gd.top) { gd.top = gd.sel; }
    if (gd.sel >= gd.top + G_VIS) { gd.top = gd.sel - G_VIS + 1; }
    if (gd.top > n - G_VIS) { gd.top = Math.max(0, n - G_VIS); }
  }

  function guideLoadFailed(msg) {
    gd.err = msg;
    gd.rows = [];
    if (mode === "guide") { renderGuide(); }
  }

  function guideFetch() {
    var seq = ++gd.seq;
    var isIptv = gd.kind === "iptv";
    var x = new XMLHttpRequest();
    var url = "/api/guide/grid?start=" + gd.start + "&end=" + gd.end;
    if (isIptv) { url += "&source=iptv&playlist=" + encodeURIComponent(gd.playlist); }
    x.open("GET", url, true);
    x.timeout = 8000;
    x.onload = function () {
      if (seq !== gd.seq || mode !== "guide") { return; }
      if (x.status !== 200) { guideLoadFailed(isIptv ? "Guide unavailable" : "Guide unavailable"); return; }
      var d;
      try { d = JSON.parse(x.responseText); } catch (e) { guideLoadFailed("Guide unavailable"); return; }
      gd.rows = d.channels || [];
      gd.min = d.min || 0;
      gd.max = d.max || 0;
      gd.err = "";
      gd.guideErr = isIptv ? (d.guide_error || "") : "";
      if (!gd.rows.length) {
        guideLoadFailed(isIptv ? (d.guide_error ? ("No guide: " + d.guide_error) : "No channels in playlist") : "No guide data cached yet");
        return;
      }
      if (isIptv && (d.loading || (d.epg_loading && !gd.guideErr)) && (gd.retry || 0) < 8) {
        gd.retry = (gd.retry || 0) + 1;
        if (gd.retryTimer) { clearTimeout(gd.retryTimer); }
        gd.retryTimer = setTimeout(function () {
          gd.retryTimer = null;
          if (mode === "guide" && gd.kind === "iptv") { guideFetch(); }
        }, 1500);
      }
      if (gd.pickView) {
        gd.pickView = false;
        var hit = -1;
        for (var i = 0; i < gd.rows.length; i++) {
          var r = gd.rows[i];
          if (isIptv) {
            if (gd.viewKey && (r.key === gd.viewKey || r.channel_id === gd.viewKey)) { hit = i; break; }
          } else if (r.lcn === gd.viewLcn || (r.lcns && r.lcns.indexOf(gd.viewLcn) >= 0)) { hit = i; break; }
        }
        if (hit >= 0) { gd.sel = hit; guideKeepVisible(); }
      }
      if (gd.sel >= gd.rows.length) { gd.sel = gd.rows.length - 1; }
      if (gd.sel < 0) { gd.sel = 0; }
      renderGuide();
    };
    x.onerror = x.ontimeout = function () {
      if (seq === gd.seq && mode === "guide") { guideLoadFailed("Guide unavailable"); }
    };
    x.send();
  }

  function addGapCell(lane, a, b) {
    var x = guideGX(a), r = guideGX(b);
    var w = r - x - 3;
    if (w < 6) { return; }
    var c = el("div", "gcell gap");
    c.style.left = x + "px";
    c.style.width = w + "px";
    if (w > 86) { c.appendChild(el("div", "gct", "no guide data")); }
    lane.appendChild(c);
  }

  function addProgCell(cells, lane, p, x, w, isOn, isSel, nowSec) {
    var base = "gcell" + (isOn ? " on" : "");
    var c = el("div", base + (isSel ? " sel" : ""));
    c.style.left = x + "px";
    c.style.width = w + "px";
    c.appendChild(el("div", "gct", p.title || ""));
    if (w > 74) {
      c.appendChild(el("div", "gcs", localClock(p.start) + " \u2013 " + localClock(p.stop)));
    }
    if (isOn && p.stop > p.start) {
      var pct = Math.max(0, Math.min(100, (nowSec - p.start) / (p.stop - p.start) * 100));
      var pr = el("i", "gcprog");
      pr.style.width = pct.toFixed(1) + "%";
      c.appendChild(pr);
    }
    if (cells) { cells.push({ node: c, base: base, prog: p, cur: c.className }); }
    lane.appendChild(c);
  }

  function guideBuildRow(ri, chosen, nowSec) {
    var row = gd.rows[ri];
    var isIptv = row.kind === "iptv";
    var grow = el("div", "grow" + (ri === gd.sel ? " sel" : ""));
    var ch = el("div", "gchan");
    var ci = el("div", "gchinfo");
    ci.appendChild(el("div", "gch-num", isIptv ? "IPTV" : ("CH " + row.lcn + (row.source === "eit" ? " (EIT)" : ""))));
    ci.appendChild(el("div", "gch-name", row.name || ""));
    ch.appendChild(ci);
    var logoKey = isIptv ? ("k:" + (row.key || row.channel_id || row.name)) : row.lcn;
    var logoURL = isIptv ? (row.logo || "") : (row.source !== "eit" ? ("/api/channel-icon?lcn=" + encodeURIComponent(row.lcn)) : "");
    if (logoURL && !gd.badLogo[logoKey]) {
      var logo = document.createElement("img");
      logo.className = "gch-logo";
      logo.alt = "";
      logo.onerror = function () { gd.badLogo[logoKey] = 1; this.style.display = "none"; };
      logo.src = logoURL;
      ch.appendChild(logo);
    }
    grow.appendChild(ch);

    var cells = [];
    var lane = el("div", "glane");
    var progs = row.programmes || [];
    var coveredEnd = gd.start;
    for (var pi = 0; pi < progs.length; pi++) {
      var p = progs[pi];
      var ps = Math.max(p.start, gd.start), pe = Math.min(p.stop, gd.end);
      if (pe <= gd.start || ps >= gd.end) { continue; }
      if (ps > coveredEnd) { addGapCell(lane, coveredEnd, ps); }
      addProgCell(cells, lane, p, guideGX(ps), Math.max(6, guideGX(pe) - guideGX(ps) - 3),
        p.start <= nowSec && nowSec < p.stop, p === chosen, nowSec);
      if (pe > coveredEnd) { coveredEnd = pe; }
    }
    if (coveredEnd < gd.end) { addGapCell(lane, coveredEnd, gd.end); }
    grow.appendChild(lane);
    return { el: grow, cells: cells };
  }

  /* Reuse row elements across arrow moves: arrow up/down only toggles the
     selection classes, and scrolling recycles just the row that leaves the
     window. Rebuilding the whole guide per key press took ~2 s on gen2 WebKit. */
  function guideStyleRows(chosen) {
    if (!gd.rowEls) { return; }
    var oldSel = gd.lastSel, oldChosen = gd.lastChosen;
    if (oldSel === gd.sel && oldChosen === chosen) { return; }
    /* Touch only the rows whose state actually changed. Writing className on
       every cell made gen2 WebKit repaint the whole guide (~1.7 s). */
    var rows = [];
    if (oldSel !== null && oldSel !== undefined && gd.rowEls[oldSel]) { rows.push(oldSel); }
    if (gd.sel !== oldSel && gd.rowEls[gd.sel]) { rows.push(gd.sel); }
    for (var r = 0; r < rows.length; r++) {
      var ri = rows[r];
      var re = gd.rowEls[ri];
      var wantRow = "grow" + (ri === gd.sel ? " sel" : "");
      if (re.el.className !== wantRow) { re.el.className = wantRow; }
      for (var i = 0; i < re.cells.length; i++) {
        var ce = re.cells[i];
        var on = (ri === gd.sel && ce.prog === chosen);
        var wantCell = ce.base + (on ? " sel" : "");
        if (ce.cur !== wantCell) { ce.node.className = wantCell; ce.cur = wantCell; }
      }
    }
    gd.lastSel = gd.sel;
    gd.lastChosen = chosen;
  }

  function guideSyncRows(nowSec) {
    var body = $("g-body");
    var chosen = guideSelProg();
    var rowEls = gd.rowEls || {};
    var endRow = Math.min(gd.rows.length, gd.top + G_VIS);
    var k;
    for (k in rowEls) {
      if (+k < gd.top || +k >= endRow) {
        if (rowEls[k].el.parentNode) { rowEls[k].el.parentNode.removeChild(rowEls[k].el); }
        delete rowEls[k];
      }
    }
    for (var ri = gd.top; ri < endRow; ri++) {
      if (rowEls[ri]) { continue; }
      var built = guideBuildRow(ri, chosen, nowSec);
      rowEls[ri] = built;
      var anchor = null;
      for (var j = ri + 1; j < endRow; j++) {
        if (rowEls[j]) { anchor = rowEls[j].el; break; }
      }
      if (anchor) { body.insertBefore(built.el, anchor); } else { body.appendChild(built.el); }
    }
    gd.rowEls = rowEls;
    guideStyleRows(chosen);
  }

  function guideRefresh() {
    if (mode !== "guide" || !gd.rows.length) { return; }
    guideSyncRows(Math.floor(Date.now() / 1000));
  }

  /* The 10-second tick only advances the clock and the now line; a full
     renderGuide() here caused a ~2 s stall whenever it coincided with a key. */
  function guideTick() {
    if (mode !== "guide" || !gd.rows.length) { return; }
    var nowSec = Math.floor(Date.now() / 1000);
    var ck = localClock(nowSec);
    if ($("g-clock").textContent !== ck) { $("g-clock").textContent = ck; }
    if (gd.nowEl) {
      gd.nowEl.style.left = (G_CHW + G_GAP + guideGX(nowSec)) + "px";
      gd.nowEl.style.display = (nowSec >= gd.start && nowSec < gd.end) ? "" : "none";
    }
  }

  function renderGuide() {
    if (mode !== "guide") { return; }
    var nowSec = Math.floor(Date.now() / 1000);
    var rangeLabel = localDateLabel(gd.start) + " \u00b7 " + localClock(gd.start) + " \u2013 " + localClock(gd.end);
    if (gd.kind === "iptv" && gd.label) { rangeLabel += "  \u00b7  " + gd.label; }
    if (gd.kind === "iptv" && gd.guideErr) { rangeLabel += "  \u00b7  guide unavailable"; }
    $("g-range").textContent = rangeLabel;
    $("g-clock").textContent = localClock(nowSec);

    var ticks = $("g-ticks");
    ticks.innerHTML = "";
    for (var t = gd.start; t < gd.end; t += G_STEP) {
      var td = new Date(t * 1000);
      var tk = el("div", "gtick" + (td.getMinutes() === 0 ? " hour" : ""), localClock(t));
      tk.style.left = guideGX(t) + "px";
      ticks.appendChild(tk);
    }

    var body = $("g-body");
    body.innerHTML = "";
    gd.rowEls = {};
    gd.rowsHost = null;
    gd.lastSel = null; gd.lastChosen = null;
    if (!gd.rows.length) {
      body.appendChild(el("div", "gempty", gd.err || "Loading guide\u2026"));
      return;
    }
    gd.nowEl = null;
    if (nowSec >= gd.start && nowSec < gd.end) {
      var nl = el("div", "gnow");
      nl.style.left = (G_CHW + G_GAP + guideGX(nowSec)) + "px";
      body.appendChild(nl);
      gd.nowEl = nl;
    }
    guideSyncRows(nowSec);
  }

  function openGuide() {
    if (mode !== "live" && mode !== "menu") { return; }
    microClose();
    if (mode === "menu") { closeMenu(); }
    weakHide();
    hideOsd(); hideMsg(); clearDigits();
    if (ts.mode === "paused") { hideTsOsd(); }
    gd.kind = "dvb"; gd.playlist = ""; gd.backMode = "live"; gd.viewKey = ""; gd.label = "";
    gd.guideErr = ""; gd.retry = 0; gd.acts = [];
    if (gd.retryTimer) { clearTimeout(gd.retryTimer); gd.retryTimer = null; }
    gd.base = Math.floor(Date.now() / 1000 / G_STEP) * G_STEP - G_STEP;
    gd.start = gd.base;
    gd.end = gd.start + G_SPAN;
    /* Start on what is actually on air now, not the half-hour boundary: a
       25-minute programme that straddles a boundary (e.g. SpongeBob at
       14:05-14:30) has no half-hour point inside it. */
    gd.focus = Math.floor(Date.now() / 1000);
    gd.rows = []; gd.sel = 0; gd.top = 0; gd.min = 0; gd.max = 0;
    gd.rowEls = {}; gd.lastSel = null; gd.lastChosen = null;
    gd.err = ""; gd.act = 0; gd.note = "";
    gd.popRow = null; gd.popProg = null;
    gd.viewLcn = guideViewingChannel(); gd.pickView = true;
    if (!gd.badLogo) { gd.badLogo = {}; }
    mode = "guide";
    $("guide").className = "";
    $("gpop").className = "hidden";
    $("g-range").textContent = "loading\u2026";
    $("g-clock").textContent = localClock(Math.floor(Date.now() / 1000));
    $("g-ticks").innerHTML = "";
    $("g-body").innerHTML = "";
    if (gd.timer) { clearInterval(gd.timer); }
    gd.timer = setInterval(function () { if (mode === "guide") { guideTick(); } }, 10000);
    log("guide: open view=" + gd.viewLcn + " start=" + gd.start);
    guideFetch();
  }

  function iptvGuideAvailable() {
    var cur = iptvUi.current;
    return !!(cur && cur.guide_url && iptvUi.channels && iptvUi.channels.length);
  }

  function iptvGuidePlaylistName(id) {
    for (var i = 0; i < iptvUi.playlists.length; i++) {
      if (iptvUi.playlists[i].id === id) { return iptvUi.playlists[i].name || ""; }
    }
    return "";
  }

  function openIptvGuide(playlistID, backMode) {
    if (!playlistID) { return false; }
    microClose();
    hideOsd(); hideMsg(); clearDigits();
    if (gd.retryTimer) { clearTimeout(gd.retryTimer); gd.retryTimer = null; }
    gd.kind = "iptv"; gd.playlist = playlistID; gd.backMode = backMode || "iptv";
    gd.label = iptvGuidePlaylistName(playlistID);
    gd.base = Math.floor(Date.now() / 1000 / G_STEP) * G_STEP - G_STEP;
    gd.start = gd.base;
    gd.end = gd.start + G_SPAN;
    gd.focus = Math.floor(Date.now() / 1000);
    gd.rows = []; gd.sel = 0; gd.top = 0; gd.min = 0; gd.max = 0;
    gd.rowEls = {}; gd.lastSel = null; gd.lastChosen = null;
    gd.err = ""; gd.guideErr = ""; gd.retry = 0; gd.act = 0; gd.note = ""; gd.acts = [];
    gd.popRow = null; gd.popProg = null;
    gd.viewLcn = 0;
    gd.viewKey = (mode === "iptvplay" && iptvUi.ch) ? (iptvUi.ch.key || iptvUi.ch.id) : "";
    gd.pickView = !!gd.viewKey;
    if (!gd.badLogo) { gd.badLogo = {}; }
    mode = "guide";
    $("guide").className = "";
    $("gpop").className = "hidden";
    $("g-range").textContent = "loading\u2026";
    $("g-clock").textContent = localClock(Math.floor(Date.now() / 1000));
    $("g-ticks").innerHTML = "";
    $("g-body").innerHTML = "";
    if (gd.timer) { clearInterval(gd.timer); }
    gd.timer = setInterval(function () { if (mode === "guide") { guideTick(); } }, 10000);
    log("guide: open iptv playlist=" + playlistID + " start=" + gd.start);
    guideFetch();
    return true;
  }

  function iptvOpenGuideIfAvailable(backMode) {
    if (!iptvGuideAvailable()) { return false; }
    return openIptvGuide(iptvUi.current.id, backMode || "iptv");
  }

  function closeGuide(silent) {
    if (gd.timer) { clearInterval(gd.timer); gd.timer = null; }
    if (gd.retryTimer) { clearTimeout(gd.retryTimer); gd.retryTimer = null; }
    $("guide").className = "hidden";
    $("gpop").className = "hidden";
    gd.popRow = null; gd.popProg = null;
    var back = gd.backMode || "live";
    gd.backMode = "live";
    gd.kind = "dvb"; gd.playlist = ""; gd.viewKey = ""; gd.label = ""; gd.guideErr = "";
    if (back === "iptv" || back === "iptvplay") {
      mode = back;
      log("guide: close");
      return;
    }
    mode = "live";
    if (!silent) {
      if (weakRestore()) { log("guide: close"); return; }
      if (ts.mode === "paused") { livePauseInfoRefresh(); }
    } else {
      weakHide();
    }
    log("guide: close");
  }

  function guideMoveRow(d) {
    if (!gd.rows.length || mode !== "guide") { return; }
    gd.sel = (gd.sel + d + gd.rows.length) % gd.rows.length;
    guideKeepVisible();
    guideRefresh();
    log("guide: row lcn=" + gd.rows[gd.sel].lcn);
  }

  function guideScroll(d) {
    if (mode !== "guide" || !gd.rows.length) { return; }
    var row = gd.rows[gd.sel];
    var progs = (row && row.programmes) ? row.programmes : [];
    if (!progs.length) { return; }
    var cur = guideProgAt(row, gd.focus);
    var idx = -1;
    for (var i = 0; i < progs.length; i++) {
      if (cur && progs[i].start === cur.start && progs[i].stop === cur.stop) { idx = i; break; }
    }
    var target = 0;
    if (d > 0) {
      if (idx >= 0 && idx + 1 < progs.length) {
        target = progs[idx + 1].start + 1;
      } else {
        if (!cur) { return; }
        target = cur.stop + 1;
        if (gd.max && target >= gd.max) { return; }
      }
    } else {
      if (idx > 0) {
        target = progs[idx - 1].start + 1;
      } else {
        if (!cur) { return; }
        target = cur.start - 1;
        if (gd.min && target < gd.min) { return; }
      }
    }
    /* Walk programme by programme so every slot (including 25-minute ones
       that straddle a half-hour boundary) is selectable; scroll the 3-hour
       window in its usual 30-minute steps whenever the selection nears an
       edge. */
    var margin = 900;
    var ns = gd.start;
    var guard = 0;
    while (target >= ns + G_SPAN - margin && guard++ < 48) { ns += G_STEP; }
    guard = 0;
    while (target < ns + margin && guard++ < 48) { ns -= G_STEP; }
    if (gd.min) {
      var minStart = Math.floor(gd.min / G_STEP) * G_STEP;
      if (ns < minStart) { ns = minStart; }
    }
    if (gd.max) {
      var maxStart = Math.max(gd.base, Math.floor((gd.max - G_STEP) / G_STEP) * G_STEP);
      if (ns > maxStart) { ns = maxStart; }
    }
    var changed = ns !== gd.start;
    gd.start = ns;
    gd.end = ns + G_SPAN;
    gd.focus = target;
    log("guide: select " + (cur ? cur.title : "?") + " focus=" + gd.focus + " start=" + gd.start + (d > 0 ? " next" : " prev"));
    if (changed) { guideFetch(); } else { guideRefresh(); }
  }

  function artURLFor(title) {
    title = String(title || "").replace(/^\s+|\s+$/g, "");
    if (!title) { return ""; }
    /* r=2 busts browsers that cached the 0.9.24-0.9.30 generated SVG under the
       unversioned URL with a 24h max-age before the real lookup finished. */
    return "/api/artwork?show=" + encodeURIComponent(title) + "&r=2";
  }

  function renderProgPop() {
    var row = gd.popRow, p = gd.popProg;
    if (!row || !p) { return; }
    var aw = $("gp-art-wrap"), ai = $("gp-art");
    var aurl = artURLFor(p.title);
    if (aurl) {
      if (ai.getAttribute("data-src") !== aurl) {
        aw.className = "gpart";
        ai.onload = function () { aw.className = "gpart"; };
        ai.onerror = function () { aw.className = "gpart hidden"; };
        ai.setAttribute("data-src", aurl);
        ai.src = aurl;
      }
    } else {
      aw.className = "gpart hidden";
      ai.removeAttribute("data-src");
    }
    if (row.kind === "iptv") {
      $("gp-meta").textContent = "IPTV \u00b7 " + (row.name || "") +
        "  \u00b7  " + localDateLabel(p.start) + "  \u00b7  " +
        localClock(p.start) + " \u2013 " + localClock(p.stop);
    } else {
      $("gp-meta").textContent = "CH " + row.lcn + (row.source === "eit" ? " (EIT)" : "") + " \u00b7 " + (row.name || "") +
        "  \u00b7  " + localDateLabel(p.start) + "  \u00b7  " +
        localClock(p.start) + " \u2013 " + localClock(p.stop);
    }
    $("gp-title").textContent = p.title || "";
    var det = $("gp-detail");
    det.innerHTML = "";
    var ep = p.episode || "";
    if (p.subtitle) { ep = ep ? (ep + " \u00b7 " + p.subtitle) : p.subtitle; }
    if (ep) { det.appendChild(el("span", "gp-ep", ep)); }
    if (p.rating) { det.appendChild(el("span", "gp-rating", p.rating)); }
    if (p.in_library) { det.appendChild(el("span", "gp-lib", p.in_library)); }
    det.className = det.childNodes.length ? "gpdetail" : "gpdetail hidden";
    $("gp-desc").textContent = p.desc ? p.desc : "No description available.";
    if (row.kind === "iptv") {
      gd.acts = ["Watch channel"];
    } else {
      gd.acts = gd.recMatch ? ["View", "Stop Recording", "Record Series"] : ["View", "Record", "Record Series"];
    }
    if (gd.act >= gd.acts.length) { gd.act = 0; }
    var acts = gd.acts;
    var box = $("gp-actions");
    box.innerHTML = "";
    for (var i = 0; i < acts.length; i++) {
      var r = el("div", "gpact" + (i === gd.act ? " sel" : ""), acts[i]);
      box.appendChild(r);
    }
    $("gp-note").textContent = gd.note || "";
  }

  function progRecordingMatch(row, p) {
    var list = gd.recs || [];
    var nowSec = Math.floor(Date.now() / 1000);
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      if (r.status !== "recording") { continue; }
      if (num(r.lcn) !== num(row.lcn)) { continue; }
      if (r.title && p.title && r.title === p.title) { return r; }
      if (num(r.start) <= num(p.stop) && num(r.end) >= num(p.start) && num(p.start) <= nowSec && nowSec < num(p.stop)) { return r; }
    }
    return null;
  }

  function fetchProgRecs(row, p) {
    gd.recs = [];
    var x = new XMLHttpRequest();
    x.open("GET", "/api/recordings?t=" + new Date().getTime(), true);
    x.timeout = 5000;
    x.onload = function () {
      if (x.status !== 200) { return; }
      try { gd.recs = (JSON.parse(x.responseText) || {}).recordings || []; } catch (e) { return; }
      if (mode !== "gpop" || gd.popRow !== row || gd.popProg !== p) { return; }
      gd.recMatch = progRecordingMatch(row, p);
      renderProgPop();
    };
    x.send();
  }

  function openProgPop() {
    var row = guideSelRow(), p = guideSelProg();
    if (!row || !p) { log("guide: no programme selected"); return; }
    gd.popRow = row; gd.popProg = p;
    gd.recs = []; gd.recMatch = null; gd.acts = [];
    /* Re-request the art every time the popup opens. The server answers with a
       generated placeholder until the background lookup finishes (no-store),
       so a popup opened during that gap used to keep the placeholder until
       the page was reloaded because renderProgPop guards on data-src. */
    var gai = $("gp-art");
    if (gai) { gai.removeAttribute("data-src"); }
    gd.act = 0; gd.note = "";
    mode = "gpop";
    $("gpop").className = "";
    renderProgPop();
    if (row.kind === "iptv") {
      gd.recs = []; gd.recMatch = null;
      renderProgPop();
    } else {
      fetchProgRecs(row, p);
    }
    log("guide: popup " + (row.kind === "iptv" ? ("iptv key=" + row.key) : ("lcn=" + row.lcn)) + " title=" + p.title);
  }

  function closeProgPop() {
    $("gpop").className = "hidden";
    mode = "guide";
    gd.note = "";
    renderGuide();
    log("guide: popup close");
  }

  function activateProgPop() {
    var row0 = gd.popRow;
    if (row0 && row0.kind === "iptv") {
      if (gd.act !== 0) { return; }
      var ch = null;
      for (var ci = 0; ci < iptvUi.channels.length; ci++) {
        var c = iptvUi.channels[ci];
        if ((row0.channel_id && c.id === row0.channel_id) || (row0.key && c.key === row0.key)) { ch = c; break; }
      }
      closeGuide(true);
      if (!ch) { toast("Channel no longer in playlist"); log("guide: iptv channel missing " + (row0.key || "")); return; }
      if (mode === "iptvplay" && iptvUi.ch && (iptvUi.ch.id === ch.id || iptvUi.ch.key === ch.key)) {
        log("guide: iptv view same channel " + ch.name);
        return;
      }
      log("guide: watch iptv " + JSON.stringify(ch.name || "") + " id=" + ch.id);
      iptvStart(ch);
      return;
    }
    if (gd.act === 0) {
      var row = gd.popRow;
      if (!row) { return; }
      var viewLcn = guideViewingChannel();
      var target = row.lcn;
      if (row.lcn === viewLcn || (row.lcns && row.lcns.indexOf(viewLcn) >= 0)) { target = viewLcn; }
      var same = target === viewLcn;
      closeGuide(true);
      if (same) {
        log("guide: view same channel " + target);
        weakRestore();
        return;
      }
      log("guide: view lcn=" + target);
      tune(target, "guide");
      return;
    }
    if (gd.act === 1) {
      if (gd.recMatch) {
        var rid = gd.recMatch.id || "";
        schedPost("/api/record/stop?id=" + encodeURIComponent(rid), function (ok, txt) {
          if (ok) {
            gd.recMatch = null;
            gd.note = "Recording stopped";
            toast("Recording stopped");
            log("guide: stopped recording " + rid);
          } else {
            gd.note = "Couldn't stop recording";
            log("guide: stop failed " + rid + " " + (txt || ""));
          }
          if (mode === "gpop") { renderProgPop(); }
        });
        return;
      }
      schedFromGuide("once");
      return;
    }
    if (gd.act === 2) { schedFromGuide("series"); return; }
    gd.note = "";
    renderProgPop();
  }

  /* ---------- scan (mirrors Hybroad_Base.dvbAutoScan) ------------------- */

  function startScan() {
    mode = "scan";
    hideOsd();
    tsStop("scan");
    call("Ag_dvb_stop", [0]);
    showMsg("Scanning for channels", "clearing the old channel list");
    log("scan: deleteChannelList -> " + call("Ag_dvb_deleteChannelList"));
    scanState = { stage: 0, startedAt: Date.now(), lastProg: -1, lastChange: Date.now() };
    setTimeout(nextStage, 1200);
  }

  function nextStage() {
    if (scanState.stage >= SCAN_STAGES.length) { finishScan(); return; }
    var s = SCAN_STAGES[scanState.stage];
    var r = call("Ag_dvb_startScan", [0, s[0], s[1], s[2], 7]);
    log("scan: stage " + scanState.stage + " startScan(" + s.join(",") + ") -> " + r);
    scanState.startedAt = Date.now();
    scanState.lastProg = -1;
    scanState.lastChange = Date.now();
    setTimeout(pollScan, 1500);
  }

  function pollScan() {
    if (!scanState) { return; }
    var prog = num(call("Ag_dvb_getAutoScanProgress"));
    var count = num(call("Ag_dvb_Channel_GetCount", [0]));
    var stageNo = scanState.stage + 1;
    showMsg("Scanning for channels",
            "stage " + stageNo + "/" + SCAN_STAGES.length + "   " + prog + "%   found " + count);
    if (prog !== scanState.lastProg) {
      scanState.lastProg = prog;
      scanState.lastChange = Date.now();
    }
    var stalled = Date.now() - scanState.lastChange > STALL_MS;
    var overrun = Date.now() - scanState.startedAt > STAGE_MAX_MS;
    if (prog >= 100 || stalled || overrun) {
      log("scan: stage " + scanState.stage + " done prog=" + prog +
          (stalled ? " (stalled)" : overrun ? " (timeout)" : ""));
      scanState.stage++;
      setTimeout(nextStage, 800);
    } else {
      setTimeout(pollScan, 1000);
    }
  }

  function finishScan() {
    scanState = null;
    var n = readChannels();
    log("scan: finished, " + n + " channels");
    if (n) {
      hideMsg();
      mode = "live";
      tune(channels[0].lcn, "after-scan");
    } else {
      mode = "error";
      showMsg("No channels found", "check the aerial, then use Menu > Scan for channels");
    }
  }

  /* ---------- menu ----------------------------------------------------- */

  /* Pages are data, not markup: a new page is a name in TABS and a branch in
     buildMenu. LEFT/RIGHT changes page, UP/DOWN moves inside it, OK activates,
     Back closes - the same remote grammar the single-column menu used. */
  var TABS = ["Status", "Signal", "Setup"];
  var tabIdx = 0;

  /* The vendor's name is not ours to advertise: drop the brand if a config still
     carries it, and fall back to the product's own name. */
  function deviceName(s) {
    var n = String(s || "").replace(/^\s*FetchTV\s*/i, "").trim();
    return n || "HDFetchRun";
  }

  function daemonUrl() {
    if (!daemon.ip || daemon.ip === "no address yet") { return ""; }
    return "http://" + daemon.ip + ":" + daemon.http_port + "/";
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) { e.className = cls; }
    if (text !== undefined && text !== null) { e.textContent = text; }
    return e;
  }

  function hms(sec) {
    sec = Math.floor(sec || 0);
    var h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), x = sec % 60;
    function two(n) { return n < 10 ? "0" + n : "" + n; }
    return two(h) + ":" + two(m) + ":" + two(x);
  }

  function lblRow(left, right) {
    var r = el("div", "lblrow");
    r.appendChild(el("div", "lbl", left));
    if (right) { r.appendChild(el("div", "lbl", right)); }
    return r;
  }

  function infoRow(k, v, mono) {
    var r = el("div", "row");
    r.appendChild(el("div", "k", k));
    r.appendChild(el("div", mono ? "v mono" : "v", v));
    return r;
  }

  function actionRow(k, v, act) {
    var r = el("div", "row act");
    r.appendChild(el("div", "k", k));
    r.appendChild(el("div", "v", v));
    r.appendChild(el("div", "chev", "\u203A"));
    r.act = act;
    return r;
  }

  /* The live pump serves several services per tuned multiplex, so the card is
     one block per tuner - the tuner count bounds blocks, not channels. */
  var NAMES_PER_BLOCK = 4;

  /* One box per tuner, idle ones included, mirroring the admin page: the box
     always shows its capacity, not just what happens to be busy. The live pump
     serves several services per mux, so a busy box lists them (folded when two
     viewers pull the same service). */
  function tunedBlocks() {
    var wrap = el("div", "slots");
    var pump = daemon.pump || [];
    var n = daemon.tuner_count || 3;
    var byNum = {}, i, j;
    for (i = 0; i < pump.length; i++) { byNum[pump[i].tuner] = pump[i]; }

    /* Recorder engine: the daemon only has sentences ("tuner3: 177.500 MHz, lcn 74
       7mate Adelaide (1 viewer)"), so read those back into the same card shape. */
    if (!pump.length && daemon.slots && daemon.slots.length) {
      for (i = 0; i < daemon.slots.length; i++) {
        var m = /tuner(\d+): ([\d.]+) MHz, (.*) \((\d+) viewer/.exec(String(daemon.slots[i]));
        if (m) {
          byNum[parseInt(m[1], 10)] = {
            tuner: parseInt(m[1], 10), freq: parseFloat(m[2]) * 1000,
            viewers: parseInt(m[4], 10), text: m[3]
          };
        }
      }
    }

    for (i = 0; i < n; i++) {
      var num = i + 2;                     /* the box's tuners are 2, 3, 4 */
      var t = byNum[num];
      var card = el("div", t ? "slot" : "slot idle");

      var top = el("div", "stop");
      top.appendChild(el("span", "", "tuner " + num));
      top.appendChild(el("span", "", t ? (t.freq / 1000).toFixed(3) + " MHz" : "idle"));
      card.appendChild(top);

      var count = el("div", "snum", String(t ? t.viewers : 0));
      count.appendChild(el("em", "", t && t.viewers === 1 ? "viewer" : "viewers"));
      card.appendChild(count);

      var subs = [];
      if (t && t.text) {
        subs = [String(t.text).length > 52 ? String(t.text).slice(0, 52) + "\u2026" : String(t.text)];
      } else if (t) {
        var raw = t.channels || [], seen = {}, list = [];
        for (j = 0; j < raw.length; j++) {
          var key = raw[j].sid !== undefined ? raw[j].sid : raw[j].lcn;
          if (seen[key] !== undefined) { list[seen[key]].n++; continue; }
          seen[key] = list.length;
          list.push({ lcn: raw[j].lcn, name: raw[j].name, n: 1 });
        }
        for (j = 0; j < list.length; j++) {
          var lbl = list[j].lcn > 0
            ? ("lcn " + list[j].lcn + " " + (list[j].name || ""))
            : (list[j].name || "whole mux");
          subs.push(lbl + (list[j].n > 1 ? " \u00d7" + list[j].n : ""));
        }
        if (!subs.length && t.warm) { subs.push("warm, no viewer"); }
        if (subs.length > 2) {
          subs = subs.slice(0, 2);
          subs.push("+" + (list.length - 2) + " more");
        }
      }
      card.appendChild(el("div", "ssub", t ? subs.join("  \u00b7  ") : "no stream"));
      wrap.appendChild(card);
    }
    return wrap;
  }

  /* ---------- signal (reception) --------------------------------------- */

  /* The canary samples every multiplex through the pump on the last tuner slot,
     so these numbers exist whether or not anything is being watched. Strength is
     0-1000 (not percent) and quality saturates at 1000 while a mux is locked -
     the bar is strength, the number beside it is quality, and a tuned mux shows
     the live stream's own reading instead, marked by its border. */

  function sigStrength(v) {
    if (v === undefined || v === null || v < 0) { return null; }
    return Math.max(0, Math.min(1000, v));
  }

  function sigBar(v) {
    var bar = el("div", "sbar");
    var fill = el("div", "sfill");
    var s = sigStrength(v);
    fill.style.width = s === null ? "0" : (s / 10).toFixed(1) + "%";
    if (s === null) { fill.className = "sfill none"; }
    else if (s < 400) { fill.className = "sfill low"; }
    bar.appendChild(fill);
    return bar;
  }

  function sigAge(t) {
    if (!t) { return "no sample yet"; }
    var d = Math.floor(new Date().getTime() / 1000) - t;
    if (d < 90) { return "just now"; }
    if (d < 5400) { return Math.round(d / 60) + " min ago"; }
    return Math.round(d / 3600) + " h ago";
  }

  /* A live stream's own pump reading is fresher than the last sweep, so the row
     for a tuned multiplex shows that instead. */
  function sigLive(freq) {
    var pump = daemon.pump || [];
    for (var i = 0; i < pump.length; i++) {
      if (pump[i].freq === freq && pump[i].lock === 1) { return pump[i]; }
    }
    return null;
  }

  var weakThresholds = [0, 250, 300, 350, 400, 450, 500, 550, 600, 700, 800];
  var weakSel = 0;

  function weakThreshold() {
    var v = daemon ? num(daemon.weak_signal_threshold) : 500;
    if (isNaN(v)) { return 500; }
    return Math.max(0, Math.min(1000, v));
  }

  function weakThresholdLabel(v) { return v === 0 ? "off" : v + " / 1000"; }

  function openWeakThresholdPicker() {
    mode = "weaksig";
    hideOsd();
    var cur = weakThreshold();
    weakSel = 0;
    for (var i = 0; i < weakThresholds.length; i++) {
      if (weakThresholds[i] === cur) { weakSel = i; }
    }
    showModal("Weak signal threshold", "channels below this strength show a message instead of a black screen");
    renderWeakThreshold();
    menuEl.className = "";
    log("weak signal threshold picker");
  }

  function renderWeakThreshold() {
    modalList.innerHTML = "";
    var cur = weakThreshold();
    for (var i = 0; i < weakThresholds.length; i++) {
      var v = weakThresholds[i];
      modalList.appendChild(pickRow(v === 0 ? "Off (disabled)" : v + " / 1000",
        v === cur, i === weakSel));
    }
  }

  function pickWeakThreshold() {
    var v = weakThresholds[weakSel];
    var x = new XMLHttpRequest();
    x.open("POST", "/api/config?weak_signal_threshold=" + v, true);
    x.onload = function () {
      if (x.status === 200) {
        daemon.weak_signal_threshold = v;
        log("weak signal threshold -> " + v);
        hideModal();
        mode = "menu";
        buildMenu();
      } else {
        log("weak signal threshold change failed: " + x.status);
      }
    };
    x.send();
  }

  /* ---------- display / TV output mode ----------------------------------- */
  /* Ag_video_setTVSystem(index) switches the video/HDMI output mode at once
     and saves it in /root/yx_config_out.ini (video_hd_tvsystem).  Indices
     follow the vendor TvSystem table: 5=720P50, 13=1080P50, 17=2160P50. */
  var displaySel = 0;
  var dispConfirm = null;

  function displayIsGen3() {
    return /M616T/i.test(String((daemon && daemon.platform) || "")) ||
      /M616T/i.test(String(navigator.userAgent || "")) ||
      ((daemon && daemon.target) === "m616t");
  }

  var DISPLAY_MODE_LIST = [
    { idx: 5, label: "720P50" }, { idx: 6, label: "720P60" },
    { idx: 7, label: "1080I50" }, { idx: 8, label: "1080I60" },
    { idx: 10, label: "1080P24" }, { idx: 11, label: "1080P25" },
    { idx: 12, label: "1080P30" }, { idx: 13, label: "1080P50" },
    { idx: 9, label: "1080P60" },
    { idx: 14, label: "2160P24" }, { idx: 15, label: "2160P25" },
    { idx: 16, label: "2160P30" }, { idx: 17, label: "2160P50" },
    { idx: 18, label: "2160P60" }
  ];

  function displayModes() {
    var max = displayIsGen3() ? 18 : 13;
    var out = [];
    for (var i = 0; i < DISPLAY_MODE_LIST.length; i++) {
      if (DISPLAY_MODE_LIST[i].idx <= max) { out.push(DISPLAY_MODE_LIST[i]); }
    }
    return out;
  }

  /* Ag_video_getTVSystem returns the saved/requested value; the kernel's actual
     mode comes from Ag_system_getActualUseHDTVSystem and can differ when the
     sink (EDID) rejects a mode. */
  function displayRequested() {
    try {
      if (p && typeof p.Ag_video_getTVSystem === "function") {
        var v = num(call("Ag_video_getTVSystem", []));
        if (!isNaN(v)) { return v; }
      }
    } catch (e) { }
    return -1;
  }

  function displayActual() {
    try {
      if (p && typeof p.Ag_system_getActualUseHDTVSystem === "function") {
        var v = num(call("Ag_system_getActualUseHDTVSystem", []));
        if (!isNaN(v) && v >= 0) { return v; }
      }
    } catch (e) { }
    return displayRequested();
  }

  function displaySupported() {
    try {
      if (p && typeof p.Ag_system_getsupportTVSystem === "function") {
        var r = call("Ag_system_getsupportTVSystem", []);
        if (typeof r === "string") {
          var a = JSON.parse(r);
          if (a && a.length) {
            var out = [];
            for (var i = 0; i < a.length; i++) { out.push(num(a[i])); }
            return out;
          }
        }
      }
    } catch (e) { }
    return [];
  }

  function displaySystem() { return displayRequested(); }

  function displayLabelOf(idx) {
    var modes = displayModes();
    for (var i = 0; i < modes.length; i++) {
      if (modes[i].idx === idx) { return modes[i].label; }
    }
    return idx < 0 ? "\u2014" : ("mode " + idx);
  }

  function displayLabel() {
    var req = displayRequested();
    var act = displayActual();
    var s = displayLabelOf(req);
    if (req >= 0 && act >= 0 && act !== req) { s += " \u00b7 actual " + displayLabelOf(act); }
    return s;
  }

  function openDisplayPicker() {
    mode = "display";
    hideOsd();
    var cur = displayRequested();
    var modes = displayModes();
    displaySel = 0;
    for (var i = 0; i < modes.length; i++) {
      if (modes[i].idx === cur) { displaySel = i; }
    }
    showModal("Display", "TV output mode \u00b7 50 Hz");
    renderDisplay();
    menuEl.className = "";
    log("display picker cur=" + cur);
  }

  function renderDisplay() {
    modalList.className = "mlist dlist";
    modalList.innerHTML = "";
    var modes = displayModes();
    var cur = displayRequested();
    var sup = displaySupported();
    for (var i = 0; i < modes.length; i++) {
      var row = el("div", "mrow" + (i === displaySel ? " sel" : ""));
      row.appendChild(el("div", "", modes[i].label));
      var tags = [];
      if (sup.length && sup.indexOf(modes[i].idx) >= 0) { tags.push("preferred"); }
      if (modes[i].idx === cur) { tags.push("current"); }
      if (tags.length) { row.appendChild(el("div", "cur", tags.join(" \u00b7 "))); }
      modalList.appendChild(row);
    }
  }

  function pickDisplay() {
    var modes = displayModes();
    var m = modes[displaySel];
    var prevReq = displayRequested();
    var prevAct = displayActual();
    if (m.idx === prevAct) {
      /* Already on the wire; just bring the saved request in line if needed. */
      if (prevReq !== m.idx) {
        try { call("Ag_video_setTVSystem", [m.idx]); } catch (e) { }
      }
      hideModal();
      mode = "menu";
      buildMenu();
      return;
    }
    /* ecmax_vout_setTVSystem returns early when the requested index equals
       the cached YX_ANT value, even if the hardware is on a different mode
       after a reboot. Prime the cache with the actual mode first. */
    if (prevReq === m.idx && prevAct >= 0) {
      try { call("Ag_video_setTVSystem", [prevAct]); } catch (eP) { }
    }
    var r = 1;
    try { r = call("Ag_video_setTVSystem", [m.idx]); } catch (e) { r = "throw"; }
    var req = displayRequested();
    var act = displayActual();
    log("display: pick " + m.label + " idx=" + m.idx + " prevReq=" + prevReq + " prevAct=" + prevAct + " req=" + req + " actual=" + act + " r=" + r);
    if (req !== m.idx) {
      toast("Display change failed");
      hideModal();
      mode = "menu";
      buildMenu();
      return;
    }
    if (act === m.idx) {
      openDisplayConfirm(prevAct, m.idx);
    } else {
      /* The kernel accepted the saved request but kept the old mode on the
         wire. Leave the request saved; rebooting/reloading can re-apply it. */
      log("display: saved " + m.idx + " but actual is still " + act);
      toast("Display saved; rebooting will apply it");
      hideModal();
      mode = "menu";
      buildMenu();
    }
  }

  function openDisplayConfirm(prev, next) {
    dispConfirm = { prev: prev, next: next, sel: 1, timer: null };
    mode = "dispconfirm";
    showModal("Display Changed", "Reverts in 10 seconds unless kept");
    renderDisplayConfirm();
    dispConfirm.timer = setTimeout(function () { revertDisplay("timeout"); }, 10000);
    log("display: confirm prev=" + prev + " next=" + next);
  }

  function renderDisplayConfirm() {
    modalList.innerHTML = "";
    if (!dispConfirm) { return; }
    modalList.appendChild(pickRow("Keep Settings", false, dispConfirm.sel === 0));
    modalList.appendChild(pickRow("Revert", false, dispConfirm.sel === 1));
  }

  function closeDisplayConfirm(keep, why) {
    if (!dispConfirm) { mode = "menu"; hideModal(); return; }
    if (dispConfirm.timer) { clearTimeout(dispConfirm.timer); dispConfirm.timer = null; }
    var d = dispConfirm;
    dispConfirm = null;
    hideModal();
    mode = "menu";
    tabIdx = TABS.length - 1;
    if (keep) {
      log("display: kept idx=" + d.next);
      toast("Display set to " + displayLabelOf(d.next));
    } else {
      var r = 1;
      try { r = call("Ag_video_setTVSystem", [d.prev]); } catch (e) { r = "throw"; }
      log("display: reverted to idx=" + d.prev + " r=" + r + " actual=" + displayActual() + " (" + (why || "user") + ")");
      toast("Display reverted to " + displayLabelOf(d.prev));
    }
    buildMenu();
  }

  function revertDisplay(why) {
    if (!dispConfirm || mode !== "dispconfirm") { return; }
    closeDisplayConfirm(false, why);
  }

  /* Gen3 boots the hardware at 720p50 even when out.ini already holds the
     saved mode (e.g. 1080p60); re-apply the saved request once the bridge is
     up so the setting actually survives a restart. */
  var dispBootTries = 0;
  function bootApplyDisplay() {
    var req = displayRequested();
    var act = displayActual();
    if (req < 0 || req === act) { return; }
    var modes = displayModes(), known = false;
    for (var i = 0; i < modes.length; i++) { if (modes[i].idx === req) { known = true; break; } }
    if (!known) { return; }
    if (act >= 0) {
      try { call("Ag_video_setTVSystem", [act]); } catch (eP) { }
    }
    var r = 1;
    try { r = call("Ag_video_setTVSystem", [req]); } catch (e) { r = "throw"; }
    var after = displayActual();
    log("display: boot apply req=" + req + " r=" + r + " actual=" + act + "->" + after);
    if (after !== req && dispBootTries < 3) {
      dispBootTries++;
      setTimeout(bootApplyDisplay, 2000);
    }
  }

  function fetchSignal() {
    var x = new XMLHttpRequest();
    x.open("GET", "/api/signal", true);
    x.timeout = 6000;
    x.onreadystatechange = function () {
      if (x.readyState !== 4 || x.status !== 200) { return; }
      try { sig = JSON.parse(x.responseText); } catch (e) { return; }
      sigAt = new Date().getTime();
      if (mode === "menu" && tabIdx === 1) { buildMenu(); }
    };
    x.send();
  }

  function sweepNow() {
    hideMsg();
    var x = new XMLHttpRequest();
    x.open("GET", "/api/signal?sweep=1", true);
    x.timeout = 6000;
    x.onreadystatechange = function () {
      if (x.readyState !== 4) { return; }
      /* One sweep is about a second per multiplex; poll once after that rather
         than pretending the sample is immediate. */
      setTimeout(fetchSignal, 9000);
    };
    x.send();
    log("signal: sample now");
  }

  function renderSignal(body) {
    var acts = [];
    /* The page is the only thing that asks for the sample, so a stale or empty
       cache is refreshed on entry: nothing is fetched while nobody is looking. */
    if (!sig || new Date().getTime() - sigAt > 20000) { fetchSignal(); }

    var muxes = (sig && sig.muxes) || [];
    var withData = 0, worst = null, last = 0, k;
    for (k = 0; k < muxes.length; k++) {
      var v = sigLive(muxes[k].freq) || muxes[k];
      if (v.strength !== undefined && v.strength >= 0) {
        withData++;
        if (!worst || v.strength < worst.s) { worst = { s: v.strength, name: muxes[k].name }; }
      }
      if (muxes[k].at > last) { last = muxes[k].at; }
    }

    body.appendChild(lblRow("Multiplexes", "Sampler"));

    var wrap = el("div", "rows");
    for (k = 0; k < muxes.length; k++) {
      var m = muxes[k], live = sigLive(m.freq);
      var r = el("div", "sigrow");
      var left = el("div", "sigk");
      left.appendChild(el("div", "mono", (m.freq / 1000).toFixed(1) + " MHz"));
      left.appendChild(el("div", "sub", m.name || ""));
      r.appendChild(left);

      var v = live || m;
      var has = v && v.strength !== undefined && v.strength >= 0;
      r.appendChild(sigBar(has ? v.strength : -1));
      var val = el("div", "sigv");
      val.appendChild(el("div", "mono", has ? (v.strength / 10).toFixed(0) + "%" : "\u2014"));
      val.appendChild(el("div", "sub", has && v.quality >= 0 ? "q " + v.quality : ""));
      r.appendChild(val);
      if (live) { r.className = "sigrow islive"; }
      wrap.appendChild(r);
    }
    body.appendChild(wrap);

    body.appendChild(lblRow("Operate", "Sampled"));
    var ops = el("div", "cols");
    var actcol = el("div", "actcol sigacts");
    var aScan = actionRow("Channel scan", "tune every mux", askScan);
    actcol.appendChild(aScan);
    acts.push(aScan);
    var a = actionRow("Sample now", "one sweep, ~1 s per mux", sweepNow);
    actcol.appendChild(a);
    acts.push(a);
    var wt = actionRow("Weak signal threshold", weakThresholdLabel(weakThreshold()), openWeakThresholdPicker);
    actcol.appendChild(wt);
    acts.push(wt);
    var gsrcS = (guide && guide.mode) || "xml";
    var gs = actionRow("Guide source", gsrcS === "eit" ? "EIT (broadcast)" : "XMLTV (xmltv.net)", openGuideSourcePicker);
    actcol.appendChild(gs);
    acts.push(gs);
    var gc = actionRow("Guide city", (guide && guide.city) || "?", openCityPicker);
    actcol.appendChild(gc);
    acts.push(gc);
    ops.appendChild(actcol);

    var card = el("div", "card");
    card.appendChild(infoRow("Coverage", withData + " of " + muxes.length + " muxes"));
    card.appendChild(infoRow("Weakest", worst ? (worst.s / 10).toFixed(0) + "% \u00b7 " + worst.name : "none yet"));
    card.appendChild(infoRow("Last sweep", sigAge(last)));
    card.appendChild(infoRow("Every", sig && sig.interval ? (sig.interval + " min \u00b7 on tuner " + ((sig && sig.tuner) || 4)) : "off"));
    if (sig && sig.error) { card.appendChild(el("div", "dbgwarn", sig.error)); }
    ops.appendChild(card);
    body.appendChild(ops);
    return acts;
  }

  /* ---------- old vendor PVR library (Setup -> Delete old recordings) --- */

  function oldPvrHasItems() { return oldPvr.index > 0 || oldPvr.count > 0; }

  function oldPvrSummary() {
    if (oldPvr.count > 0) { return oldPvr.count + " recordings \u00b7 " + recSize(oldPvr.total); }
    if (oldPvr.index > 0) { return oldPvr.index + " PVR index entries"; }
    return "";
  }

  function fetchOldPvr() {
    var x = new XMLHttpRequest();
    x.open("GET", "/api/pvr?t=" + new Date().getTime(), true);
    x.timeout = 5000;
    x.onload = function () {
      if (x.status !== 200) { return; }
      var d = null;
      try { d = JSON.parse(x.responseText); } catch (e) { return; }
      var count = 0, total = 0;
      var files = d.files || [];
      for (var i = 0; i < files.length; i++) {
        // record0 is the live/time-shift writer, not part of the old library.
        if (files[i].name === "record0.mpg") { continue; }
        count++;
        total += files[i].size || 0;
      }
      var idx = -1;
      try { idx = num(call("Ag_playBack_rangeFile", [0, 0])); } catch (e) { idx = -1; }
      oldPvr.count = count;
      oldPvr.total = total;
      oldPvr.index = idx;
      oldPvr.loaded = true;
      if (mode === "menu" && tabIdx === TABS.length - 1) { buildMenu(); }
    };
    x.send();
  }

  function askDeleteOldPvr() {
    if (!oldPvrHasItems()) { return; }
    var what = oldPvr.count > 0
      ? (oldPvr.count + " old recordings (" + recSize(oldPvr.total) + ")")
      : (oldPvr.index + " PVR index entries");
    openConfirm("Delete " + what + ". Are you sure?", function () {
      startOldPvrDelete();
    });
  }

  /* Deletes every entry in the vendor PVR index via Ag_playBack_deleteFile
     (never unlink: the vendor index owns those names) in short time-sliced
     batches so the page stays responsive and the on-screen count advances. */
  function startOldPvrDelete() {
    if (mode === "pvrwipe") { return; }
    var n = 0;
    try { n = num(call("Ag_playBack_rangeFile", [0, 0])); } catch (e) { n = 0; }
    if (n <= 0) { log("pvr wipe: index already empty"); finishOldPvrDelete(0, 0, 0); return; }
    var ids = [];
    for (var i = 0; i < n; i++) {
      var info = "";
      try { info = String(call("Ag_playBack_getFileInfo", [i])); } catch (e) { continue; }
      var id = info.split("@")[0];
      if (id && id !== "0" && ids.indexOf(id) < 0) { ids.push(id); }
    }
    if (!ids.length) { log("pvr wipe: no index ids"); finishOldPvrDelete(0, 0, 0); return; }
    mode = "pvrwipe";
    menuEl.className = "hidden";
    var total = ids.length, at = 0, removed = 0, failed = 0;
    showMsg("Deleting old recordings", "0 / " + total);
    log("pvr wipe: start index=" + n + " ids=" + total);
    function batch() {
      var t0 = Date.now();
      while (at < total && Date.now() - t0 < 180) {
        var id = ids[at++];
        var idx = -1;
        try { idx = num(call("Ag_playBack_getIndexByID", [num(id)])); } catch (e) { idx = -1; }
        if (idx < 0) { continue; }
        var r = 1;
        try { r = call("Ag_playBack_deleteFile", [idx]); } catch (e) { r = "throw"; }
        if (num(r) === 0) { removed++; } else { failed++; }
      }
      showMsg("Deleting old recordings", at + " / " + total);
      if (at < total) { setTimeout(batch, 30); return; }
      finishOldPvrDelete(removed, failed, total);
    }
    setTimeout(batch, 60);
  }

  function finishOldPvrDelete(removed, failed, total) {
    var remain = 0;
    try { remain = num(call("Ag_playBack_rangeFile", [0, 0])); } catch (e) { remain = 0; }
    log("pvr wipe: done removed=" + removed + " failed=" + failed + " total=" + total + " indexRemain=" + remain);
    hideMsg();
    oldPvr.loaded = false;
    fetchOldPvr();
    mode = "menu";
    tabIdx = TABS.length - 1;
    if (menuSel >= 8) { menuSel = 0; }
    menuEl.className = "";
    buildMenu();
    if (remain > 0) { toast("Old recordings: " + remain + " remain"); }
    else { toast("Old recordings deleted"); }
  }

  function buildMenu() {
    if (!menuBody) { return []; }
    var body = menuBody;
    body.innerHTML = "";
    var acts = [];
    var i;

    menuTabs.innerHTML = "";
    for (i = 0; i < TABS.length; i++) {
      menuTabs.appendChild(el("div", i === tabIdx ? "tab on" : "tab", TABS[i]));
    }

    var eng = daemon.engine === "recpump" ? "recpump" : "recorder";
    var src = (guide && guide.mode) || "xml";
    var streams = (daemon.streams && daemon.streams.length) || 0;
    var devName = deviceName(daemon.friendly_name);
    var devBits = [];
    if (devName !== "HDFetchRun") { devBits.push(devName); }   /* no "HDFetchRun · HDFetchRun" */
    if (daemon.ip && daemon.ip !== "no address yet") { devBits.push(daemon.ip); }
    menuDev.textContent = devBits.join(" \u00b7 ");
    menuLive.textContent = eng + (streams ? " \u00b7 " + streams + " stream" + (streams === 1 ? "" : "s") : "");

    if (tabIdx === 0) {
      /* Two boxes across the top (what the box is showing, how fresh the guide
         is), then the tuned multiplexes, the feeds as three boxes, and the
         actions as boxes - the same grouping as the mock, not one long list. */
      var cols = el("div", "cols");

      var live = el("div", "card");
      live.appendChild(el("div", "lbl", "Viewing live"));
      var v = daemon.viewing_lcn;
      var lrow = el("div", "liverow");
      var ltxt = el("div", "livetxt");
      ltxt.appendChild(el("div", "hero", v && v.lcn ? ("lcn " + v.lcn + " \u00b7 " + (v.name || "")) : "nothing tuned"));
      var lsub = el("div", "sub");
      lsub.appendChild(el("small", "", "on the box's own tuner"));
      ltxt.appendChild(lsub);
      lrow.appendChild(ltxt);
      if (v && v.lcn) {
        var logo = document.createElement("img");
        logo.className = "chlogo";
        logo.alt = "";
        logo.onerror = function () { this.style.display = "none"; };
        logo.src = "/api/channel-icon?lcn=" + encodeURIComponent(v.lcn);
        lrow.appendChild(logo);
      }
      live.appendChild(lrow);
      cols.appendChild(live);

      var gcard = el("div", "card");
      gcard.appendChild(el("div", "lbl", "Guide"));
      var g1 = el("div", "row");
      g1.appendChild(el("div", "k", "Refreshed"));
      g1.appendChild(el("div", "v", guideSummary()));
      gcard.appendChild(g1);
      if (guide && ((guide.mode || "xml") === "eit" ? (guide.eit && guide.eit.last_error) : guide.last_error)) {
        var err = String((guide.mode || "xml") === "eit" ? guide.eit.last_error : guide.last_error);
        if (err.length > 70) { err = err.slice(0, 70) + "\u2026"; }
        var g2 = el("div", "row");
        g2.appendChild(el("div", "k", "Last error"));
        g2.appendChild(el("div", "v mono", err));
        gcard.appendChild(g2);
      } else {
        var g3 = el("div", "row");
        g3.appendChild(el("div", "k", "Source"));
        g3.appendChild(el("div", "v", (guide && guide.mode) === "eit" ? "EIT (broadcast)" : ((guide && guide.source) || "xmltv.net")));
        gcard.appendChild(g3);
      }
      cols.appendChild(gcard);
      body.appendChild(cols);

      body.appendChild(el("div", "lbl", "Tuned"));
      body.appendChild(tunedBlocks());

      body.appendChild(el("div", "lbl", "Feeds"));
      var feeds = el("div", "feeds");
      var feed3 = [
        ["HDHomeRun tuner", "add to Jellyfin", daemonUrl() || "unknown"],
        ["XMLTV guide", "EPG for Jellyfin / TVH", daemonUrl() ? daemonUrl() + "guide.xml" : "unknown"],
        ["Playlist", "m3u for Kodi / VLC", daemonUrl() ? daemonUrl() + "playlist.m3u" : "unknown"]
      ];
      for (i = 0; i < feed3.length; i++) {
        var f = el("div", "feed");
        f.appendChild(el("div", "n", feed3[i][0]));
        f.appendChild(el("div", "d", feed3[i][1]));
        f.appendChild(el("code", "", feed3[i][2]));
        feeds.appendChild(f);
      }
      body.appendChild(feeds);

      /* Actions on the left half; the right half answers "how is the box doing"
         rather than leaving a hole. */
      body.appendChild(lblRow("Operate", "Box"));
      var ops = el("div", "cols");
      var actcol = el("div", "actcol");
      var gsrc = (guide && guide.mode) || "xml";
      var a2 = actionRow(gsrc === "eit" ? "Scan EIT now" : "Refresh guide",
        gsrc === "eit" ? eitShort() : (guide && guide.size ? Math.round(guide.size / 1048576) + " MB download" : "download the EPG"),
        gsrc === "eit" ? scanEITNow : refreshGuide);
      actcol.appendChild(a2);
      ops.appendChild(actcol);
      acts.push(a2);

      /* A warm tuner is held for nobody, so it does not count as busy here. */
      var busy = daemon.pump ? daemon.pump.filter(function (p) { return p.viewers > 0; }).length : 0;
      busy = busy || (daemon.slots ? daemon.slots.length : 0);
      var bcard = el("div", "card boxcard");
      bcard.appendChild(infoRow("PVR disk", daemon.pvr_free_gb ? (Math.round(daemon.pvr_free_gb) + " GB free" + (daemon.pvr_low ? " \u00b7 low" : "")) : "unknown"));
      bcard.appendChild(infoRow("Channels", (daemon.channels_enabled || 0) + " advertised \u00b7 " + (daemon.channels_total || 0) + " stored"));
      bcard.appendChild(infoRow("Tuners", busy + " of " + (daemon.tuner_count || 3) + " busy"));
      bcard.appendChild(infoRow("Live buffer", tsLenLabel(num(daemon.ts_buffer_min) || 30) +
        (ts.active ? (ts.mode === "paused" ? " \u00b7 paused" : ts.mode === "behind" ? " \u00b7 behind" : " \u00b7 running") : " \u00b7 off")));
      var lr = daemon.last_report;
      bcard.appendChild(infoRow("Last report", lr ? (lr.cmd + " " + (lr.ok ? "ok" : "failed")) : "none yet"));
      if (daemon.debug) {
        bcard.appendChild(el("div", "dbgwarn", "Remote debug enabled \u00b7 telnet on 2323"));
      }
      ops.appendChild(bcard);
      body.appendChild(ops);

    } else if (tabIdx === TABS.length - 1) {
      body.appendChild(lblRow("Controls", "Device & Guide"));
      var ctl = el("div", "cols");
      var ccol = el("div", "actcol");
      var cD = actionRow("Display", displayLabel(), openDisplayPicker);
      var c2 = actionRow("Stream limit", limitLabel(daemon.max_stream_h || 0), openLimitPicker);
      var c3 = actionRow("Debug harness", daemon.debug ? "on \u00b7 applies at next boot" : "off", toggleDebug);
      var cC = actionRow("HDMI-CEC", daemon.cec ? "on \u00b7 HDFR remote" : "off", toggleCEC);
      var c4 = actionRow("Live buffer", tsLenLabel(num(daemon.ts_buffer_min) || 30), openTsLenPicker);
      var c5 = actionRow("Record pre-pad", padLabel(num(daemon.rec_pre_pad_min)), function () { openPadPicker("pre"); });
      var c6 = actionRow("Record post-pad", padLabel(num(daemon.rec_post_pad_min)), function () { openPadPicker("post"); });
      var cN = actionRow("Network", netSummary(), openNetwork);
      ccol.appendChild(cD);
      acts.push(cD);
      var cW = actionRow("Weather location", weatherLocationLabel(), openWeatherLocationPicker);
      ccol.appendChild(cW);
      acts.push(cW);
      if (src === "eit") {
        var e5 = (guide && guide.eit) || {};
        var cE = actionRow("Scan EIT now", e5.scanning ? "scanning..." : ((e5.programmes || 0) ? (e5.programmes + " programmes") : "not scanned yet"), scanEITNow);
        ccol.appendChild(cE);
        acts.push(cE);
      }
      ccol.appendChild(c2);
      ccol.appendChild(c3);
      ccol.appendChild(cC);
      ccol.appendChild(c4);
      ccol.appendChild(c5);
      ccol.appendChild(c6);
      acts.push(c2, c3, cC, c4, c5, c6);
      if (oldPvrHasItems()) {
        var cOld = actionRow("Delete old recordings", oldPvrSummary(), askDeleteOldPvr);
        ccol.appendChild(cOld);
        acts.push(cOld);
      }
      ccol.appendChild(cN);
      acts.push(cN);
      ctl.appendChild(ccol);

      var d1 = el("div", "card");
      d1.appendChild(infoRow("Device ID", daemon.device_id || "?"));
      d1.appendChild(infoRow("Firmware", daemon.version || "?"));
      var d2 = el("div", "card");
      d2.appendChild(infoRow("Live path", eng));
      d2.appendChild(infoRow("Boots", String(daemon.boot_count || 0)));

      var gcard2 = el("div", "card gcard");
      gcard2.appendChild(el("div", "lbl", "Guide"));
      if (src === "eit") {
        var e6 = (guide && guide.eit) || {};
        gcard2.appendChild(infoRow("Source", "EIT (broadcast)"));
        gcard2.appendChild(infoRow("Channels", String(e6.channels || 0)));
        gcard2.appendChild(infoRow("Programmes", String(e6.programmes || 0)));
        gcard2.appendChild(infoRow("Scanned", eitShort()));
        if (e6.last_error) { gcard2.appendChild(infoRow("Error", String(e6.last_error).slice(0, 48))); }
      } else {
        gcard2.appendChild(infoRow("City", (guide && guide.city) || "?"));
        gcard2.appendChild(infoRow("Source", (guide && guide.source) || "xmltv.net"));
        gcard2.appendChild(infoRow("Size", guide && guide.size ? Math.round(guide.size / 1048576) + " MB" : "not downloaded"));
        gcard2.appendChild(infoRow("Refreshed", guideSummary()));
      }
      var rcol = el("div", "rcardscol");
      rcol.appendChild(d1);
      rcol.appendChild(d2);
      rcol.appendChild(gcard2);
      ctl.appendChild(rcol);
      body.appendChild(ctl);
    }

    if (tabIdx === 1) { acts = renderSignal(body); }

    if (menuSel >= acts.length) { menuSel = acts.length - 1; }
    if (menuSel < 0) { menuSel = 0; }
    for (i = 0; i < acts.length; i++) {
      if (i === menuSel) { acts[i].className = "row act sel"; }
    }

    menuFoot.textContent = "uptime " + hms(daemon.uptime_s) +
      "  \u00b7  v" + (daemon.version || "?");
    return acts;
  }

  function openMenu() {
    microClose();
    weakHide();
    mode = "menu";
    tabIdx = 0;
    menuSel = 0;
    hideOsd();
    hideMsg();
    buildMenu();
    menuEl.className = "";
    try {
      var mr = menuEl.getBoundingClientRect(), sr = $("stage").getBoundingClientRect();
      log("menu rect=" + Math.round(mr.left) + "," + Math.round(mr.top) + " " +
          Math.round(mr.width) + "x" + Math.round(mr.height) +
          " stage=" + Math.round(sr.width) + "x" + Math.round(sr.height));
      var q = function (sel) {
        var e = menuEl.querySelector(sel), r = e ? e.getBoundingClientRect() : null;
        return r ? (Math.round(r.left) + "," + Math.round(r.top) + " " +
                    Math.round(r.width) + "x" + Math.round(r.height)) : "-";
      };
      log("menu parts mh=" + q(".mh") + " body=" + q(".mbody") + " mf=" + q(".mf"));
    } catch (e) { }
    fetchState();          /* the menu should never show a stale page */
    fetchOldPvr();
    log("menu open");
  }

  function closeMenu() {
    menuEl.className = "hidden";
    mode = "live";
    weakRestore();
    log("menu close");
  }

  function askScan() {
    mode = "confirm";
    menuEl.className = "hidden";
    showMsg("Scan for channels?", "this clears the stored list - OK to start, Back to cancel");
    log("scan: confirm shown");
  }

  /* ---------- stream limit picker --------------------------------------- */

  /* A fixed list rather than a text field: this is a remote, and the useful
     values are few. 0 keeps the old behaviour (no limit); anything else ends a
     stream that has been open that many hours. */
  var streamLimits = [0, 1, 2, 4, 6, 8, 12, 24, 48];
  var limitSel = 0;

  function limitLabel(v) { return v === 0 ? "no limit" : v + " h"; }

  function openLimitPicker() {
    mode = "limit";
    hideOsd();
    var cur = daemon.max_stream_h || 0;
    limitSel = 0;
    for (var i = 0; i < streamLimits.length; i++) {
      if (streamLimits[i] === cur) { limitSel = i; }
    }
    showModal("Stream limit", "");
    renderLimit();
    menuEl.className = "";
    log("stream limit picker");
  }

  /* A picker is a popup over the menu: a short list with two independent marks -
     the value that is stored now ("current") and the row the remote is on (sel). */
  var DEFAULT_HINT = "up/down: move \u00b7 OK: choose \u00b7 back: cancel";
  function showModal(title, hint) {
    modalTitle.textContent = title;
    modalHint.textContent = hint || DEFAULT_HINT;
    modalList.className = "mlist";
    modalEl.className = "";
  }
  function hideModal() { modalEl.className = "hidden"; }

  function pickRow(label, isCurrent, isSel) {
    var r = el("div", "mrow" + (isSel ? " sel" : ""));
    r.appendChild(el("div", "", label));
    if (isCurrent) { r.appendChild(el("div", "cur", "current")); }
    return r;
  }

  /* Network: one line of what the box is using, and a popup for the mode. The
     values come from the daemon (interface, route table, resolv.conf); nothing
     here changes the kernel - a wrong static address locks the box off the LAN. */
  function netSummary() {
    var n = daemon.network || {};
    var bits = [];
    if (n.ip) { bits.push(n.ip + (n.mask ? " \u00b7 " + n.mask : "")); }
    if (n.gateway) { bits.push("gw " + n.gateway); }
    if (n.dns && n.dns.length) { bits.push("dns " + n.dns.join(" ")); }
    return bits.join(" \u00b7 ") || "no address";
  }

  var NET_MODES = [
    { id: "dhcp", label: "Automatic (DHCP)" },
    { id: "manual", label: "Manual (static)" }
  ];
  var netSel = 0;

  /* Read /api/network directly instead of trusting the polled snapshot: the page
     polls, so a value changed a moment ago can still be the old one in memory. */
  function refreshNet(cb) {
    var x = new XMLHttpRequest();
    x.open("GET", "/api/network?t=" + new Date().getTime(), true);
    x.timeout = 4000;
    x.onload = function () {
      try {
        var n = JSON.parse(x.responseText);
        if (n && typeof n === "object") { daemon.network = n; }
      } catch (e) { log("network: unreadable reply"); }
      cb();
    };
    x.onerror = x.ontimeout = function () { cb(); };
    x.send();
  }

  function openNetwork() {
    microClose();
    mode = "net";
    hideOsd();
    showModal("Network", "");
    modalList.appendChild(el("div", "mnote", "reading settings\u2026"));
    menuEl.className = "";
    log("network popup");
    refreshNet(function () {
      if (mode !== "net") { return; }
      var cur = (daemon.network && daemon.network.mode) || "dhcp";
      netSel = (cur === "manual") ? 1 : 0;
      renderNetwork();
    });
  }

  /* Manual entry without a keyboard, in two levels: the field list (up/down, OK to
     open) and the octets inside a field (left/right picks one, up/down changes it,
     ch+/ch- by ten, OK returns). Every key used is one this remote already sends. */
  var NET_EDIT = null;
  var NET_FIELD_ORDER = ["ip", "mask", "gateway", "dns", "save"];
  var NET_FIELD_LABEL = { ip: "Address", mask: "Subnet mask", gateway: "Gateway", dns: "DNS", save: "Save" };

  function netOctets(str) {
    var parts = String(str || "").split(".");
    var out = [];
    for (var i = 0; i < 4; i++) {
      var n = parseInt(parts[i], 10);
      out.push(isNaN(n) || n < 0 || n > 255 ? 0 : n);
    }
    return out;
  }

  function netJoin(arr) { return arr.join("."); }

  /* What is in the config file, nothing else: not the detected address, not what
     DHCP handed out. If the file holds no static settings yet, the current values
     are offered as a starting point and labelled as such. */
  function openNetEditor() {
    mode = "netedit";
    NET_EDIT = null;
    showModal("Network \u00b7 manual");
    modalList.appendChild(el("div", "mnote", "reading the config file\u2026"));
    refreshNet(function () {
      if (mode !== "netedit") { return; }
      var n = daemon.network || {};
      var src = n.file || n.pending || {};
      var seedDNS = (Object.prototype.toString.call(src.dns) === "[object Array]")
        ? (src.dns[0] || "") : (src.dns || "");
      NET_EDIT = {
        field: 0,
        octet: 0,
        editing: false,
        err: "",
        fromFile: !!(n.file || n.pending),
        vals: {
          ip: netOctets(src.ip || n.ip || "192.168.1.100"),
          mask: netOctets(src.mask || n.mask || "255.255.255.0"),
          gateway: netOctets(src.gateway || "192.168.1.1"),
          dns: netOctets(seedDNS || "1.1.1.1")
        }
      };
      renderNetEditor();
    });
  }

  function netHint() {
    modalHint.textContent = NET_EDIT.editing
      ? "left/right octet \u00b7 up/down \u00b1 1 \u00b7 ch+/ch- \u00b1 10 \u00b7 OK done \u00b7 back up"
      : "up/down field \u00b7 OK open or save \u00b7 back cancel";
  }

  function renderNetEditor() {
    if (!NET_EDIT) { return; }
    modalList.innerHTML = "";
    modalList.appendChild(el("div", "mnote", NET_EDIT.fromFile
      ? "from the config file" : "no static settings stored yet \u00b7 showing current values"));
    var e = NET_EDIT;
    for (var f = 0; f < NET_FIELD_ORDER.length; f++) {
      var key = NET_FIELD_ORDER[f];
      var here = (f === e.field);
      var row = el("div", "erow" + (here ? (e.editing ? " editing" : " on") : ""));

      if (key === "save") {
        /* Show the exact strings that will be written: a value that looks right on
           screen but is saved differently is the bug this line exists to expose. */
        var what = netJoin(e.vals.ip) + " \u00b7 " + netJoin(e.vals.mask) + " \u00b7 gw " +
          netJoin(e.vals.gateway) + " \u00b7 dns " + netJoin(e.vals.dns);
        row.className += " esave";
        row.appendChild(el("div", "elabel", "Save"));
        row.appendChild(el("div", "esavebody", e.err ? e.err : what));
        if (e.err) { row.lastChild.className = "esavebody err"; }
        modalList.appendChild(row);
        continue;
      }

      row.appendChild(el("div", "elabel", NET_FIELD_LABEL[key]));
      var oct = el("div", "eocts");
      for (var o = 0; o < 4; o++) {
        var sel = here && e.editing && o === e.octet;
        oct.appendChild(el("span", "eoct" + (sel ? " sel" : ""), String(e.vals[key][o])));
        if (o < 3) { oct.appendChild(el("span", "edot", ".")); }
      }
      row.appendChild(oct);
      modalList.appendChild(row);
    }
    netHint();
  }

  function netStepOctet(dir) {
    var e = NET_EDIT;
    e.octet = (e.octet + dir + 4) % 4;
    e.err = "";
    renderNetEditor();
  }

  function netAdjust(delta) {
    var e = NET_EDIT;
    if (!e.editing) { return; }
    var key = NET_FIELD_ORDER[e.field];
    if (key === "save") { return; }
    var v = e.vals[key][e.octet] + delta;
    if (v < 0) { v = 0; }
    if (v > 255) { v = 255; }
    e.vals[key][e.octet] = v;
    e.err = "";
    renderNetEditor();
  }

  function netMoveField(delta) {
    var e = NET_EDIT;
    e.field = (e.field + delta + NET_FIELD_ORDER.length) % NET_FIELD_ORDER.length;
    e.octet = 0;
    e.err = "";
    renderNetEditor();
  }

  /* The same rules the daemon enforces; this copy exists so a mistake is visible
     on the screen that made it, before anything is written. */
  function netCheck() {
    var e = NET_EDIT;
    var ip = e.vals.ip, mask = e.vals.mask, gw = e.vals.gateway;
    var toInt = function (a) { return ((a[0] << 24) >>> 0) + (a[1] << 16) + (a[2] << 8) + a[3]; };
    var m = toInt(mask);
    var inv = (~m) >>> 0;
    if (((inv + 1) & inv) !== 0) { return "subnet mask is not contiguous"; }
    var net = (toInt(ip) & m) >>> 0, bc = (net | inv) >>> 0;
    var ipn = toInt(ip), gwn = toInt(gw);
    if (ipn === net || ipn === bc) { return "address is the network or broadcast address"; }
    if (gwn === ipn) { return "gateway cannot be the box's address"; }
    if (((gwn & m) >>> 0) !== net) { return "gateway is outside this subnet"; }
    if (gwn === net || gwn === bc) { return "gateway is the network or broadcast address"; }
    return "";
  }

  function netSave() {
    var e = NET_EDIT;
    var bad = netCheck();
    if (bad) { e.err = bad; renderNetEditor(); return; }
    var body = JSON.stringify({
      mode: "manual",
      ip: netJoin(e.vals.ip),
      mask: netJoin(e.vals.mask),
      gateway: netJoin(e.vals.gateway),
      dns: netJoin(e.vals.dns)
    });
    var x = new XMLHttpRequest();
    x.open("POST", "/api/network", true);
    x.setRequestHeader("Content-Type", "application/json");
    x.onload = function () {
      if (x.status === 200) {
        log("network: manual " + body + " saved (applies at next boot)");
        hideModal();
        mode = "menu";
        refreshNet(function () { buildMenu(); });
        toast("Saved \u00b7 applies at next reboot");
      } else {
        NET_EDIT.err = String(x.responseText || "save failed").slice(0, 90);
        renderNetEditor();
      }
    };
    x.send(body);
  }

  function renderNetwork() {
    modalList.innerHTML = "";
    var n = daemon.network || {};
    var cur = n.mode || "dhcp";
    for (var i = 0; i < NET_MODES.length; i++) {
      modalList.appendChild(pickRow(NET_MODES[i].label, NET_MODES[i].id === cur, i === netSel));
    }
    modalList.appendChild(el("div", "mnote", "Wi-Fi is not supported on this box \u00b7 Ethernet required for streaming"));
    if (n.ip) {
      modalList.appendChild(el("div", "mnote", "in use: " + netSummary()));
    }
    if (n.pending) {
      var p = n.pending;
      modalList.appendChild(el("div", "mnext", "Next boot: " + p.ip + " \u00b7 " + p.mask +
        " \u00b7 gw " + p.gateway + (p.dns ? " \u00b7 dns " + p.dns : "")));
    }
  }

  function pickNetwork() {
    var want = NET_MODES[netSel].id;
    var cur = (daemon.network && daemon.network.mode) || "dhcp";
    if (want === "manual") { openNetEditor(); return; }   /* even when it is current */
    if (want === cur) { hideModal(); mode = "menu"; buildMenu(); return; }   /* values first */
    /* Back to DHCP is always safe: the box gets an address whoever is serving. */
    var x = new XMLHttpRequest();
    x.open("POST", "/api/network", true);
    x.setRequestHeader("Content-Type", "application/json");
    x.onload = function () {
      hideModal();
      mode = "menu";
      buildMenu();
      toast(x.status === 200 ? "DHCP saved \u00b7 applies at next reboot" : "Could not save");
    };
    x.send(JSON.stringify({ mode: "dhcp" }));
  }

  function renderLimit() {
    modalList.innerHTML = "";
    for (var i = 0; i < streamLimits.length; i++) {
      modalList.appendChild(pickRow(limitLabel(streamLimits[i]),
        streamLimits[i] === (daemon.max_stream_h || 0), i === limitSel));
    }
  }

  function pickLimit() {
    var v = streamLimits[limitSel];
    var x = new XMLHttpRequest();
    x.open("POST", "/api/config?max_stream_hours=" + v, true);
    x.onload = function () {
      if (x.status === 200) {
        daemon.max_stream_h = v;
        log("stream limit -> " + limitLabel(v));
        hideModal();
        mode = "menu";
        buildMenu();
      } else {
        log("stream limit change failed: " + x.status);
      }
    };
    x.send();
  }

  /* ---------- live buffer length picker ---------------------------------- */

  var tsLens = [30, 60, 90, 120];
  var tsLenSel = 0;

  function tsLenLabel(v) { return v + " min"; }

  function openTsLenPicker() {
    mode = "tslen";
    hideOsd();
    var cur = num(daemon.ts_buffer_min) || 30;
    tsLenSel = 0;
    for (var i = 0; i < tsLens.length; i++) {
      if (tsLens[i] === cur) { tsLenSel = i; }
    }
    showModal("Live buffer", "changing the length restarts the buffer");
    renderTsLen();
    menuEl.className = "";
    log("live buffer picker");
  }

  function renderTsLen() {
    modalList.innerHTML = "";
    var cur = num(daemon.ts_buffer_min) || 30;
    for (var i = 0; i < tsLens.length; i++) {
      modalList.appendChild(pickRow(tsLens[i] + " minutes", tsLens[i] === cur, i === tsLenSel));
    }
  }

  function pickTsLen() {
    var v = tsLens[tsLenSel];
    var x = new XMLHttpRequest();
    x.open("POST", "/api/config?ts_buffer_min=" + v, true);
    x.onload = function () {
      if (x.status === 200) {
        daemon.ts_buffer_min = v;
        log("live buffer -> " + v + " min");
        var wasActive = ts.active;
        if (wasActive) { tsStop("resize"); }
        hideModal();
        mode = "menu";
        buildMenu();
        if (wasActive) {
          setTimeout(function () {
            if (mode === "menu" || mode === "live") { tsStart("resize"); }
          }, 400);
        }
      } else {
        log("live buffer change failed: " + x.status);
      }
    };
    x.send();
  }

  /* ---------- recording padding pickers ---------------------------------- */

  var recPads = [0, 1, 2, 3, 5, 10, 15, 20, 30];
  var padWhich = "pre";
  var padSel = 0;

  function padLabel(v) { return (isNaN(v) ? 0 : v) + " min"; }
  function padField(which) { return which === "pre" ? "rec_pre_pad_min" : "rec_post_pad_min"; }

  function openPadPicker(which) {
    mode = which === "pre" ? "recpre" : "recpost";
    padWhich = which;
    hideOsd();
    var cur = num(daemon[padField(which)]);
    padSel = 0;
    for (var i = 0; i < recPads.length; i++) {
      if (recPads[i] === cur) { padSel = i; }
    }
    showModal(which === "pre" ? "Record pre-pad" : "Record post-pad",
      which === "pre" ? "minutes added before a scheduled recording" : "minutes added after a recording ends");
    renderPad();
    menuEl.className = "";
    log("record " + which + "-pad picker");
  }

  function renderPad() {
    modalList.innerHTML = "";
    var cur = num(daemon[padField(padWhich)]);
    for (var i = 0; i < recPads.length; i++) {
      modalList.appendChild(pickRow(recPads[i] + " minutes", recPads[i] === cur, i === padSel));
    }
  }

  function pickPad() {
    var v = recPads[padSel];
    var field = padField(padWhich);
    var x = new XMLHttpRequest();
    x.open("POST", "/api/config?" + field + "=" + v, true);
    x.onload = function () {
      if (x.status === 200) {
        daemon[field] = v;
        log("record " + padWhich + "-pad -> " + v + " min");
        hideModal();
        mode = "menu";
        buildMenu();
      } else {
        log("record pad change failed: " + x.status);
      }
    };
    x.send();
  }

  /* ---------- guide source picker ---------------------------------------- */

  var guideSources = [
    { id: "xml", label: "XMLTV (xmltv.net)" },
    { id: "eit", label: "EIT (broadcast)" }
  ];
  var guideSrcSel = 0;

  function openGuideSourcePicker() {
    mode = "guidesrc";
    hideOsd();
    var cur = (guide && guide.mode) || "xml";
    guideSrcSel = cur === "eit" ? 1 : 0;
    showModal("Guide source", "XMLTV downloads the feed; EIT reads each multiplex");
    renderGuideSource();
    menuEl.className = "";
    log("guide source picker");
  }

  function renderGuideSource() {
    modalList.innerHTML = "";
    var cur = (guide && guide.mode) || "xml";
    for (var i = 0; i < guideSources.length; i++) {
      modalList.appendChild(pickRow(guideSources[i].label, guideSources[i].id === cur, i === guideSrcSel));
    }
  }

  function pickGuideSource() {
    var v = guideSources[guideSrcSel].id;
    var x = new XMLHttpRequest();
    x.open("POST", "/api/guide/source?name=" + v, true);
    x.onload = function () {
      if (x.status === 200) {
        log("guide source -> " + v);
        if (guide) { guide.mode = v; }
        hideModal();
        mode = "menu";
        buildMenu();
        pollGuide();
        setTimeout(pollGuide, 3000);
      } else {
        log("guide source change failed: " + x.status);
      }
    };
    x.send();
  }

  function scanEITNow() {
    var x = new XMLHttpRequest();
    x.open("POST", "/api/eit", true);
    x.onload = function () {
      log(x.status === 200 ? "eit: scan requested" : "eit scan failed: " + x.status);
      pollGuide();
      setTimeout(pollGuide, 3000);
    };
    x.send();
  }

  /* ---------- guide (EPG) ------------------------------------------------ */

  var guide = null;

  function viewingSummary() {
    var v = daemon.viewing_lcn;
    if (!v || !v.lcn) { return "none"; }
    return v.lcn + (v.name ? " " + v.name : "");
  }

  /* Only the page can see what the vendor player is tuned to, so it reports the
     channel after every tune; the menu shows it next to the streamed channels. */
  function reportViewing(c) {
    var x = new XMLHttpRequest();
    x.open("POST", "/api/device?lcn=" + c.lcn + "&name=" + encodeURIComponent(c.name || ""), true);
    x.send();
  }

  function eitShort() {
    var e = (guide && guide.eit) || {};
    if (e.scanning) { return "scanning muxes..."; }
    if (e.last_ok) {
      var age = "";
      try {
        var h = Math.max(0, Math.floor((Date.now() - Date.parse(e.last_ok)) / 3600000));
        age = " \u00b7 " + h + "h ago";
      } catch (ex) {}
      return (e.programmes || 0) + " programmes" + age;
    }
    return "not scanned yet" + (e.last_error ? ": " + e.last_error : "");
  }

  function guideSummary() {
    if (!guide) return "unknown";
    if ((guide.mode || "xml") === "eit") return eitShort();
    if (guide.refreshing) return "refreshing...";
    if (guide.size) return "updated " + (guide.age_hours || 0) + "h ago, " + Math.round(guide.size / 1048576) + " MB";
    return "not downloaded" + (guide.last_error ? ": " + guide.last_error : "");
  }

  function pollGuide() {
    var x = new XMLHttpRequest();
    x.open("GET", "/api/guide", true);
    x.onload = function () {
      if (x.status !== 200) return;
      try { guide = JSON.parse(x.responseText); } catch (e) { return; }
      /* Keep an open city popup truthful: the current value may only arrive now. */
      if (guide && cities.length) {
        for (var i = 0; i < cities.length; i++) {
          if (cities[i] === guide.city && mode === "picker") { citySel = i; }
        }
      }
      if (mode === "picker") { renderPicker(); }
      buildMenu();
    };
    x.send();
  }

  function refreshGuide() {
    var x = new XMLHttpRequest();
    x.open("POST", "/api/guide", true);
    x.onload = function () {
      log(x.status === 200 ? "guide: refresh requested" : "guide refresh failed: " + x.status);
      pollGuide();
    };
    x.send();
  }

  /* ---------- guide city picker ----------------------------------------- */

  var cities = [];
  var citySel = 0;
  var PICKER_ROWS = 7;

  function loadCities() {
    var x = new XMLHttpRequest();
    x.open("GET", "/api/cities", true);
    x.onload = function () {
      if (x.status !== 200) { return; }
      try { cities = JSON.parse(x.responseText).cities || []; } catch (e) { return; }
      for (var i = 0; i < cities.length; i++) {
        if (guide && cities[i] === guide.city) { citySel = i; }
      }
      /* The list can arrive after the popup opened; fill it in then. */
      if (mode === "picker") { renderPicker(); }
    };
    x.send();
  }

  function openCityPicker() {
    mode = "picker";
    hideOsd();
    if (!cities.length) { loadCities(); }
    showModal("Guide city", "");
    renderPicker();
    menuEl.className = "";
    log("guide city picker");
  }

  function renderPicker() {
    modalList.innerHTML = "";
    if (!cities.length) {
      modalList.appendChild(el("div", "mrow", "loading city list..."));
      return;
    }
    /* Scroll a window of rows: 51 cities is far too many to fit on a TV. */
    var first = citySel - Math.floor(PICKER_ROWS / 2);
    if (first < 0) { first = 0; }
    if (first > cities.length - PICKER_ROWS) { first = Math.max(0, cities.length - PICKER_ROWS); }
    for (var i = first; i < Math.min(cities.length, first + PICKER_ROWS); i++) {
      modalList.appendChild(pickRow(cities[i], !!(guide && cities[i] === guide.city), i === citySel));
    }
  }

  function pickCity() {
    if (!cities.length) { return; }
    var name = cities[citySel];
    var x = new XMLHttpRequest();
    x.open("POST", "/api/guide/city?name=" + encodeURIComponent(name), true);
    x.onload = function () {
      if (x.status === 200) {
        log("guide city -> " + name + " (downloading)");
        hideModal();
        closeMenu();
        pollGuide();
        setTimeout(pollGuide, 4000);
      } else {
        log("guide city change failed: " + x.status);
      }
    };
    x.send();
  }

  function toggleDebug() {
    var want = !daemon.debug;
    var x = new XMLHttpRequest();
    x.open("GET", "/api/debug?enabled=" + (want ? 1 : 0), true);
    x.onload = function () {
      if (x.status === 200) {
        daemon.debug = want;
        log("debug harness -> " + (want ? "on" : "off") + " (applies to the debug shell at next boot)");
        buildMenu();
      } else {
        log("debug toggle failed: " + x.status);
      }
    };
    x.send();
  }

  function toggleCEC() {
    var want = !daemon.cec;
    var x = new XMLHttpRequest();
    x.open("GET", "/api/cec?enabled=" + (want ? 1 : 0), true);
    x.timeout = 5000;
    x.onload = function () {
      if (x.status === 200) {
        var d = null;
        try { d = JSON.parse(x.responseText); } catch (e) { }
        daemon.cec = d && typeof d.cec === "boolean" ? d.cec : want;
        log("cec setting -> " + (daemon.cec ? "on" : "off"));
        if (daemon.cec) { setTimeout(cecEnsure, 100); } else { cecStop(); }
        buildMenu();
      } else {
        log("cec toggle failed: " + x.status);
      }
    };
    x.onerror = x.ontimeout = function () { log("cec toggle request failed"); };
    x.send();
  }

  /* ---------- remote commands (support + phase 3 spike) ---------------- */

  var cmdBusy = false;
  var rec = { handle: null, id: null, timer: null, file: null };

  function pvrNames(cb) {
    var x = new XMLHttpRequest();
    x.open("GET", "/api/pvr?t=" + new Date().getTime(), true);
    x.timeout = 5000;
    x.onreadystatechange = function () {
      if (x.readyState !== 4) { return; }
      if (x.status !== 200) { cb(null); return; }
      var d;
      try { d = JSON.parse(x.responseText); } catch (e) { cb(null); return; }
      var names = {};
      for (var i = 0; i < d.files.length; i++) { names[d.files[i].name] = d.files[i].size; }
      cb(names);
    };
    x.send();
  }

  /* ---------- on-demand screenshot of the TV page ------------------------ */

  /* Images cannot be drawn inside the SVG-as-image (Chromium blocks nested
     resources and shows the broken-image glyph), so collect the visible
     images from the live page and paint them straight onto the canvas after
     the SVG text/panels. */
  function shotRoundRect(ctx, x, y, w, h, r) {
    if (r > Math.min(w, h) / 2) { r = Math.min(w, h) / 2; }
    ctx.beginPath();
    if (r < 0.5) { ctx.rect(x, y, w, h); return; }
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  function shotCollectImages(W, H) {
    var out = [], ims = document.querySelectorAll("img");
    for (var i = 0; i < ims.length; i++) {
      var im = ims[i];
      if (!im.complete || !im.naturalWidth || !im.naturalHeight) { continue; }
      var r = im.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) { continue; }
      if (r.right <= 0 || r.bottom <= 0 || r.left >= W || r.top >= H) { continue; }
      var cs = window.getComputedStyle(im);
      if (cs.visibility === "hidden" || cs.display === "none") { continue; }
      var op = parseFloat(cs.opacity);
      if (isNaN(op)) { op = 1; }
      if (op <= 0.01) { continue; }
      /* object-fit lays the image out inside the content box, not the
         padding box; scale the CSS padding by the element's live transform
         (the #stage scale) to get the same box the browser uses. */
      var boxR = { l: r.left, t: r.top, w: r.width, h: r.height };
      var pl = parseFloat(cs.paddingLeft) || 0, pr2 = parseFloat(cs.paddingRight) || 0;
      var pt = parseFloat(cs.paddingTop) || 0, pb = parseFloat(cs.paddingBottom) || 0;
      if ((pl || pr2 || pt || pb) && im.offsetWidth > 0 && im.offsetHeight > 0) {
        var sx = r.width / im.offsetWidth, sy = r.height / im.offsetHeight;
        boxR = { l: r.left + pl * sx, t: r.top + pt * sy,
          w: r.width - (pl + pr2) * sx, h: r.height - (pt + pb) * sy };
      }
      /* Skip images hidden under another page/modal: the hit test at the
         image's centre must land on the image or one of its ancestors. */
      var px = r.left + r.width / 2, py = r.top + r.height / 2;
      if (px < 0 || py < 0 || px >= W || py >= H) {
        px = Math.max(0, Math.min(W - 1, px));
        py = Math.max(0, Math.min(H - 1, py));
      }
      var top = document.elementFromPoint ? document.elementFromPoint(px, py) : null;
      if (top && top !== im && !im.contains(top) && !top.contains(im)) { continue; }
      /* Intersect with clipping ancestors and use their rounded corners. */
      var clip = { l: 0, t: 0, r: W, b: H };
      var rad = parseFloat(cs.borderTopLeftRadius) || 0;
      var n = im.parentNode;
      while (n && n.nodeType === 1 && n !== document.documentElement) {
        var nc = window.getComputedStyle(n);
        if (nc.overflowX !== "visible" || nc.overflowY !== "visible") {
          var nr = n.getBoundingClientRect();
          clip.l = Math.max(clip.l, nr.left);
          clip.t = Math.max(clip.t, nr.top);
          clip.r = Math.min(clip.r, nr.right);
          clip.b = Math.min(clip.b, nr.bottom);
          var nrad = parseFloat(nc.borderTopLeftRadius) || 0;
          if (nrad > rad) { rad = nrad; }
        }
        n = n.parentNode;
      }
      var l = Math.max(r.left, clip.l), t = Math.max(r.top, clip.t);
      var rr = Math.min(r.right, clip.r), bb = Math.min(r.bottom, clip.b);
      if (rr - l < 1 || bb - t < 1) { continue; }
      out.push({ img: im, rect: boxR,
        clip: { l: l, t: t, w: rr - l, h: bb - t }, fit: cs.objectFit || "fill", opacity: op, radius: rad });
    }
    return out;
  }

  /* The old Takin WebKit mis-scales SVG images when drawImage is given a
     source rectangle on a visible HTMLImageElement (generated /api/artwork
     placeholders are SVG and came out tiny). Rasterise SVG images through a
     temporary canvas at their natural size first, then crop/scale that. */
  function shotImageSource(im, iw, ih) {
    var s = String(im.src || "");
    var svg = /^data:image\/svg/i.test(s) || /\.svg(?:[?#]|$)/i.test(s) || /[?&]gen=1(?:&|#|$)/.test(s);
    if (!svg) { return im; }
    try {
      var c = document.createElement("canvas");
      c.width = iw; c.height = ih;
      c.getContext("2d").drawImage(im, 0, 0, iw, ih);
      return c;
    } catch (e) { return im; }
  }

  function shotDrawImages(ctx, infos) {
    for (var i = 0; i < infos.length; i++) {
      var o = infos[i], im = o.img, iw = im.naturalWidth, ih = im.naturalHeight;
      var r = o.rect, fit = o.fit;
      var src = shotImageSource(im, iw, ih);
      ctx.save();
      shotRoundRect(ctx, o.clip.l, o.clip.t, o.clip.w, o.clip.h, o.radius);
      ctx.clip();
      ctx.globalAlpha = o.opacity;
      if (fit === "cover") {
        var sc = Math.max(r.w / iw, r.h / ih), sw = r.w / sc, sh = r.h / sc;
        ctx.drawImage(src, (iw - sw) / 2, (ih - sh) / 2, sw, sh, r.l, r.t, r.w, r.h);
      } else if (fit === "contain" || fit === "scale-down") {
        var sc2 = Math.min(r.w / iw, r.h / ih);
        if (fit === "scale-down" && sc2 > 1) { sc2 = 1; }
        var dw = iw * sc2, dh = ih * sc2;
        ctx.drawImage(src, 0, 0, iw, ih, r.l + (r.w - dw) / 2, r.t + (r.h - dh) / 2, dw, dh);
      } else if (fit === "none") {
        ctx.drawImage(src, r.l + (r.w - iw) / 2, r.t + (r.h - ih) / 2);
      } else {
        ctx.drawImage(src, r.l, r.t, r.w, r.h);
      }
      ctx.restore();
    }
  }

  /* Soft, out-of-focus colour blobs to stand in for the live video plane under
     the HDFR UI when a screenshot is generated for documentation. Drawn with
     radial gradients (no canvas filter dependency), dark enough that the UI
     stays legible. */
  function shotBlobBackground(ctx, W, H) {
    var g = ctx.createLinearGradient(0, 0, W, H);
    g.addColorStop(0, "#0a121c");
    g.addColorStop(0.5, "#111c2a");
    g.addColorStop(1, "#080d14");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
    var cols = ["#1d6f66", "#2b4f9e", "#6a3a8a", "#a1502e", "#2f7b52", "#1c6f8a", "#8a6a2f", "#7a2f4f"];
    var seed = (Date.now() % 100000) + 7;
    function rnd() { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }
    for (var i = 0; i < 12; i++) {
      var cx = rnd() * W, cy = rnd() * H;
      var rx = W * (0.18 + rnd() * 0.28), ry = H * (0.22 + rnd() * 0.35);
      var col = cols[Math.floor(rnd() * cols.length)];
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(1, ry / rx);
      var rg = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
      rg.addColorStop(0, col);
      rg.addColorStop(0.55, col);
      rg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.globalAlpha = 0.30 + rnd() * 0.22;
      ctx.fillStyle = rg;
      ctx.beginPath();
      ctx.arc(0, 0, rx, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
    /* darken the edges a little so overlaid panels and text stay readable */
    var v = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.30, W / 2, H / 2, Math.max(W, H) * 0.75);
    v.addColorStop(0, "rgba(0,0,0,0)");
    v.addColorStop(1, "rgba(0,0,0,0.55)");
    ctx.fillStyle = v;
    ctx.fillRect(0, 0, W, H);
  }

  /* Rasterise the page as it stands now: clone the DOM, inline the stylesheet
     (images are stripped and composited separately), wrap it in an SVG
     foreignObject, draw to a canvas and POST the PNG to hdfrd. bg: "blob"
     (blurry generated backdrop), "black" or "transparent" (PNG alpha kept).
     The hardware video plane underneath is separate and never part of the
     browser layer. */
  function shotCloneSvg(css, W, H, overlayOnly) {
    var doc = document.documentElement.cloneNode(true);
    var drop = doc.querySelectorAll("script,link[rel=stylesheet]");
    for (var i = 0; i < drop.length; i++) { drop[i].parentNode.removeChild(drop[i]); }
    var head = doc.querySelector("head");
    var st = document.createElement("style");
    st.textContent = css;
    if (head) { head.appendChild(st); }
    if (overlayOnly) {
      var so = document.createElement("style");
      so.textContent = "*{visibility:hidden !important;}" +
        ".igbadge,.igfav{visibility:visible !important;}";
      if (head) { head.appendChild(so); }
    }
    doc.setAttribute("style", "width:" + W + "px;height:" + H + "px;background:transparent;");
    var body = doc.querySelector("body");
    if (body) { body.setAttribute("style", "width:" + W + "px;height:" + H + "px;margin:0;background:transparent;overflow:hidden;"); }
    var imgs = doc.querySelectorAll("img");
    for (var n = imgs.length - 1; n >= 0; n--) {
      if (imgs[n].parentNode) { imgs[n].parentNode.removeChild(imgs[n]); }
    }
    var xml = new XMLSerializer().serializeToString(doc);
    return '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H +
      '" viewBox="0 0 ' + W + ' ' + H + '"><foreignObject x="0" y="0" width="' + W + '" height="' + H + '">' +
      xml + "</foreignObject></svg>";
  }

  function shotSvgURL(svg) {
    return "data:image/svg+xml;base64," + btoa(unescape(encodeURIComponent(svg)));
  }

  function shotHasOverlays() {
    var els = document.querySelectorAll(".igbadge,.igfav");
    for (var i = 0; i < els.length; i++) {
      var r = els[i].getBoundingClientRect();
      if (r.width > 2 && r.height > 2) {
        var c = window.getComputedStyle(els[i]);
        if (c.display !== "none" && c.visibility !== "hidden") { return true; }
      }
    }
    return false;
  }

  function captureScreenUi(bg, cb) {
    bg = (bg === "transparent" || bg === "black" || bg === "blob") ? bg : "blob";
    var W = window.innerWidth || 1280, H = window.innerHeight || 720;
    try {
      var shotImgs = shotCollectImages(W, H);
      var overlays = shotHasOverlays();
      var x = new XMLHttpRequest();
      x.open("GET", "/ui.css?t=" + new Date().getTime(), false);
      x.send();
      if (x.status !== 200) { cb(false, "stylesheet unavailable"); return; }
      var css = x.responseText;
      var svg = shotCloneSvg(css, W, H, false);
      var img = new Image();
      img.onload = function () {
        try {
          var c = document.createElement("canvas");
          c.width = W; c.height = H;
          var ctx = c.getContext("2d");
          if (bg === "black") {
            ctx.fillStyle = "#000";
            ctx.fillRect(0, 0, W, H);
          } else if (bg === "blob") {
            shotBlobBackground(ctx, W, H);
          }
          ctx.drawImage(img, 0, 0);
          shotDrawImages(ctx, shotImgs);
          function upload() {
            try {
              var dataUrl = c.toDataURL("image/png");
              var z = new XMLHttpRequest();
              z.open("POST", "/api/screenshot", true);
              z.setRequestHeader("Content-Type", "text/plain");
              z.timeout = 20000;
              z.onload = function () {
                var j = null;
                try { j = JSON.parse(z.responseText); } catch (e2) { }
                if (z.status === 200 && j && j.ok) { cb(true, j.file); }
                else { cb(false, "upload failed: HTTP " + z.status + " " + String(z.responseText).slice(0, 120)); }
              };
              z.onerror = z.ontimeout = function () { cb(false, "upload failed"); };
              z.send(dataUrl);
            } catch (e3) { cb(false, "encode failed: " + e3.message); }
          }
          if (!overlays) { upload(); return; }
          /* Badges/hearts sit above artwork on screen; since the images are
             painted after the base SVG, redraw just those overlays on top. */
          var ov = new Image();
          ov.onload = function () {
            try { ctx.drawImage(ov, 0, 0); } catch (e4) { }
            upload();
          };
          ov.onerror = function () { upload(); };
          ov.src = shotSvgURL(shotCloneSvg(css, W, H, true));
        } catch (e3) { cb(false, "encode failed: " + e3.message); }
      };
      img.onerror = function () { cb(false, "render failed"); };
      img.src = shotSvgURL(svg);
    } catch (e) { cb(false, String(e)); }
  }

  /* ---------- Internet TV (IPTV / HLS via bundled hls.js) ---------------- */

  /* The Takin webview has no native HLS and an old JS engine, so the daemon
     parses the M3U playlists and proxies playlists/segments/keys (applying any
     #EXTVLCOPT user-agent/referer per channel), and the page plays them with
     the bundled hls.js 1.2.0. Live DVB must be stopped first or its native
     plane freezes over the HTML video. The page follows the Recordings panel
     layout: playlist picker when several playlists exist (or straight into the
     only one), channel list with Sort/Filter options, then the video overlay. */
  var IPTV_VIS = 6;

  function iptvInitials(name) {
    var words = String(name || "TV").replace(/[^A-Za-z0-9 ]/g, " ").split(/\s+/);
    var s = "";
    for (var i = 0; i < words.length && s.length < 3; i++) {
      if (words[i]) { s += words[i].charAt(0); }
    }
    return (s || "TV").toUpperCase().slice(0, 3);
  }

  function iptvLogoBox(ch) {
    var box = el("div", "ilogo");
    var init = el("span", "iinit", iptvInitials(ch ? ch.name : ""));
    var logoURL = ch && (ch.logo_cache || ch.logo);
    if (logoURL) {
      init.style.display = "none";
      var im = document.createElement("img");
      im.alt = "";
      im.onerror = function () { im.style.display = "none"; init.style.display = ""; };
      im.src = logoURL;
      box.appendChild(im);
    }
    box.appendChild(init);
    return box;
  }

  function iptvOptDefs() {
    return [
      { key: "sort", field: "iptv_sort", label: "Sort", color: "blue", vals: [["default", "Default"], ["alpha", "A-Z"]] },
      { key: "layout", field: "iptv_view", label: "View", color: "green", vals: [["list", "List"], ["grid", "Grid"], ["guide", "Guide"]] },
      { key: "filter", field: "iptv_filter", label: "Filter", color: "red", vals: [["all", "All"], ["720p", "720p"], ["1080p", "1080p"], ["favourites", "Favourites"], ["hidden", "Hidden"]] }
    ];
  }

  function iptvSyncOpts() {
    iptvUi.sort = (daemon.iptv_sort === "alpha") ? "alpha" : "default";
    iptvUi.layout = (daemon.iptv_view === "grid") ? "grid" : "list";
    var f = daemon.iptv_filter;
    iptvUi.filter = (f === "720p" || f === "1080p" || f === "favourites" || f === "hidden") ? f : "all";
  }

  function iptvSyncMarks() {
    iptvUi.favs = {}; iptvUi.hidden = {};
    var f = daemon.iptv_favourites || [], h = daemon.iptv_hidden || [], i;
    for (i = 0; i < f.length; i++) { iptvUi.favs[f[i]] = true; }
    for (i = 0; i < h.length; i++) { iptvUi.hidden[h[i]] = true; }
  }

  function iptvFav(ch) { return !!(ch && ch.key && iptvUi.favs[ch.key]); }
  function iptvHidden(ch) { return !!(ch && ch.key && iptvUi.hidden[ch.key]); }

  function renderIptvOpts() {
    var box = $("iptv-opts");
    if (!box) { return; }
    if (iptvUi.view !== "channels") {
      box.style.display = "none";
      box.innerHTML = "";
      return;
    }
    box.style.display = "";
    box.innerHTML = "";
    var defs = iptvOptDefs();
    for (var i = 0; i < defs.length; i++) {
      var d = defs[i];
      var wrap = el("div", "ropt" + ((iptvUi.focus === "opts" && iptvUi.opt === i) ? " focus" : ""));
      wrap.appendChild(optLabelWithDot(d));
      for (var v = 0; v < d.vals.length; v++) {
        wrap.appendChild(el("span", "oval" + (iptvUi[d.key] === d.vals[v][0] ? " on" : ""), d.vals[v][1]));
      }
      box.appendChild(wrap);
    }
  }

  function iptvNameKey(ch) { return String(ch && ch.name || "").toLowerCase(); }
  function iptvGroupKey(ch) { return String(ch && ch.group || "").toLowerCase(); }

  function iptvVisibleChannels() {
    var out = [], f = iptvUi.filter;
    for (var i = 0; i < iptvUi.channels.length; i++) {
      var ch = iptvUi.channels[i];
      var hid = iptvHidden(ch), fav = iptvFav(ch);
      if (f === "hidden") {
        if (!hid) { continue; }
      } else {
        if (hid) { continue; }
        if (f === "favourites" && !fav) { continue; }
        if (f === "720p" && ch.quality !== "720p") { continue; }
        if (f === "1080p" && ch.quality !== "1080p") { continue; }
      }
      out.push(ch);
    }
    if (iptvUi.sort === "alpha") {
      out.sort(function (a, b) {
        var na = iptvNameKey(a), nb = iptvNameKey(b);
        return na < nb ? -1 : (na > nb ? 1 : 0);
      });
    } else {
      /* Default: favourites first alphabetically, then everything else
         alphabetically. */
      out.sort(function (a, b) {
        var fa = iptvFav(a) ? 0 : 1, fb = iptvFav(b) ? 0 : 1;
        if (fa !== fb) { return fa - fb; }
        var na = iptvNameKey(a), nb = iptvNameKey(b);
        return na < nb ? -1 : (na > nb ? 1 : 0);
      });
    }
    return out;
  }

  function iptvBuildRows() {
    var rows = [];
    if (iptvUi.view === "playlists") {
      for (var i = 0; i < iptvUi.playlists.length; i++) {
        var p = iptvUi.playlists[i];
        rows.push({ kind: "playlist", key: "pl:" + p.id, playlist: p });
      }
      return rows;
    }
    var chs = iptvVisibleChannels();
    for (var j = 0; j < chs.length; j++) {
      rows.push({ kind: "channel", key: "ch:" + chs[j].id, ch: chs[j] });
    }
    return rows;
  }

  function iptvGridCols() {
    var el = document.querySelector("#iptv-body .igrid") || $("iptv-body");
    return gridColsFor(el, 6);
  }

  function iptvGridRows() {
    var body = $("iptv-body"), h = 0, ch = 0;
    if (body && body.clientHeight) { h = body.clientHeight; }
    var cell = document.querySelector("#iptv-body .igcell");
    if (cell && cell.offsetHeight) { ch = cell.offsetHeight; }
    if (!ch) { ch = 240; }
    if (!h) { h = 792; }
    var gap = 12;
    var rows = Math.floor((h + gap) / (ch + gap));
    if (rows < 1) { rows = 1; }
    return rows;
  }

  function iptvKeepVisible() {
    var n = iptvUi.rows.length;
    if (!n) { iptvUi.sel = 0; iptvUi.top = 0; return; }
    if (iptvUi.sel < 0) { iptvUi.sel = 0; }
    if (iptvUi.sel >= n) { iptvUi.sel = n - 1; }
    if (iptvUi.view === "channels" && iptvUi.layout === "grid") {
      var cols = iptvGridCols();
      var visRows = iptvGridRows();
      var row = Math.floor(iptvUi.sel / cols);
      var topRow = Math.floor(iptvUi.top / cols);
      if (row < topRow) { topRow = row; }
      if (row >= topRow + visRows) { topRow = row - visRows + 1; }
      var maxTop = Math.max(0, Math.ceil(n / cols) - visRows);
      if (topRow > maxTop) { topRow = maxTop; }
      if (topRow < 0) { topRow = 0; }
      iptvUi.top = topRow * cols;
      return;
    }
    if (iptvUi.sel < iptvUi.top) { iptvUi.top = iptvUi.sel; }
    if (iptvUi.sel >= iptvUi.top + IPTV_VIS) { iptvUi.top = iptvUi.sel - IPTV_VIS + 1; }
    if (iptvUi.top > n - IPTV_VIS) { iptvUi.top = Math.max(0, n - IPTV_VIS); }
    if (iptvUi.top < 0) { iptvUi.top = 0; }
  }

  function iptvRebuild(keepKey) {
    var prev = keepKey || "";
    if (!prev && iptvUi.rows.length && iptvUi.rows[iptvUi.sel]) { prev = iptvUi.rows[iptvUi.sel].key; }
    iptvUi.rows = iptvBuildRows();
    var sel = -1;
    if (prev) {
      for (var i = 0; i < iptvUi.rows.length; i++) {
        if (iptvUi.rows[i].key === prev) { sel = i; break; }
      }
    }
    if (sel >= 0) { iptvUi.sel = sel; }
    else if (iptvUi.sel >= iptvUi.rows.length) { iptvUi.sel = Math.max(0, iptvUi.rows.length - 1); }
    iptvKeepVisible();
  }

  function iptvPlaylistRow(row, sel) {
    var p = row.playlist;
    var rowEl = el("div", "irow" + (sel ? " sel" : ""));
    var left = el("div", "ileft");
    var box = el("div", "ilogo");
    box.appendChild(el("span", "iinit", iptvInitials(p.name)));
    left.appendChild(box);
    var c1 = el("div", "icol1");
    c1.appendChild(el("div", "ichan", "Playlist"));
    if (p.loading) {
      c1.appendChild(el("div", "iwhen", "loading\u2026"));
    } else if (p.error) {
      c1.appendChild(el("div", "iwatch dim", "LOAD FAILED"));
    } else {
      var cnt = num(p.count);
      c1.appendChild(el("div", "iwhen", cnt + " channel" + (cnt === 1 ? "" : "s")));
    }
    left.appendChild(c1);
    rowEl.appendChild(left);
    var c2 = el("div", "icol2");
    c2.appendChild(el("div", "ittl", p.name || "Playlist"));
    var meta = el("div", "imeta");
    if (p.error) {
      meta.appendChild(el("span", "istat geo", "ERROR"));
      meta.appendChild(document.createTextNode(p.error));
    } else {
      meta.appendChild(document.createTextNode(p.url || ""));
    }
    c2.appendChild(meta);
    rowEl.appendChild(c2);
    return rowEl;
  }

  function iptvChannelRow(row, sel) {
    var ch = row.ch;
    var rowEl = el("div", "irow" + (sel ? " sel" : ""));
    var left = el("div", "ileft");
    left.appendChild(iptvLogoBox(ch));
    var c1 = el("div", "icol1");
    var kind = iptvStreamKind(ch);
    c1.appendChild(el("div", "ichan", ch.group || ch.quality || "Stream"));
    var subLeft = [];
    if (ch.group && ch.quality) { subLeft.push(ch.quality); }
    subLeft.push(kind + " stream");
    c1.appendChild(el("div", "iwhen", subLeft.join(" \u00b7 ")));
    if (ch.user_agent) { c1.appendChild(el("div", "iwatch", "CUSTOM USER-AGENT")); }
    left.appendChild(c1);
    rowEl.appendChild(left);
    var c2 = el("div", "icol2");
    var ttl = el("div", "ittl");
    if (iptvFav(ch)) { ttl.appendChild(el("span", "ifav", "\u2665")); }
    ttl.appendChild(document.createTextNode(ch.name || "Channel"));
    c2.appendChild(ttl);
    var meta = el("div", "imeta");
    if (ch.geo_blocked) { meta.appendChild(el("span", "istat geo", "GEO-BLOCKED")); }
    if (ch.not_247) { meta.appendChild(el("span", "istat n247", "NOT 24/7")); }
    if (!meta.childNodes.length) { meta.appendChild(el("span", "istat hls", kind)); }
    c2.appendChild(meta);
    rowEl.appendChild(c2);
    return rowEl;
  }

  function iptvGridCell(row, sel) {
    var ch = row.ch;
    var cell = el("div", "igcell" + (sel ? " sel" : ""));
    var cov = el("div", "igcov");
    var init = el("span", "iginit", iptvInitials(ch.name));
    init.style.display = "none";
    var genURL = "/api/artwork?show=" + encodeURIComponent(ch.name || "Internet TV") + "&gen=1";
    var im = document.createElement("img");
    im.alt = "";
    var logoURL = ch.logo_cache || ch.logo;
    if (logoURL) {
      im.className = "art chlogo";
      im.onerror = function () {
        if (im.className.indexOf("chlogo") >= 0) {
          im.className = "art";
          im.src = genURL;
        } else {
          im.style.display = "none";
          init.style.display = "";
        }
      };
      im.src = logoURL;
    } else {
      im.className = "art";
      im.onerror = function () { im.style.display = "none"; init.style.display = ""; };
      im.src = genURL;
    }
    cov.appendChild(im);
    cov.appendChild(init);
    if (ch.quality) { cov.appendChild(el("span", "igbadge", ch.quality)); }
    if (iptvFav(ch)) { cov.appendChild(el("span", "igfav", "\u2665")); }
    cell.appendChild(cov);
    cell.appendChild(el("div", "igttl", ch.name || "Channel"));
    var meta = [];
    if (ch.group) { meta.push(ch.group); }
    meta.push(iptvStreamKind(ch));
    if (ch.user_agent) { meta.push("Custom UA"); }
    cell.appendChild(el("div", "igmeta", meta.join(" \u00b7 ")));
    var sub = "";
    if (ch.geo_blocked) { sub = "GEO-BLOCKED"; }
    if (ch.not_247) { sub = sub ? (sub + " \u00b7 NOT 24/7") : "NOT 24/7"; }
    var subEl = el("div", "igsub" + (ch.geo_blocked ? " flag" : ""), sub);
    cell.appendChild(subEl);
    return cell;
  }

  function renderIptvHead() {
    var sub = $("iptv-sub"), clk = $("iptv-clock");
    if (clk) { clk.textContent = localClock(Math.floor(Date.now() / 1000)); }
    if (!sub) { return; }
    if (iptvUi.view === "channels" && iptvUi.current) {
      var cur = iptvUi.current;
      var bits = cur.name || "Playlist";
      if (!cur.detailLoaded || (cur.loading && !iptvUi.channels.length)) {
        bits += " \u00b7 loading\u2026";
      } else if (cur.error && !iptvUi.channels.length) {
        bits += " \u00b7 load failed";
      } else {
        var n = iptvUi.rows.length, total = iptvUi.channels.length;
        bits += " \u00b7 " + (n !== total ? (n + " of " + total + " channels") : (total + " channel" + (total === 1 ? "" : "s")));
      }
      sub.textContent = bits;
    } else if (!iptvUi.loaded) {
      sub.textContent = "loading\u2026";
    } else {
      var np = iptvUi.playlists.length;
      sub.textContent = np ? (np + " playlist" + (np === 1 ? "" : "s")) : "no playlists";
    }
  }

  function renderIptvFoot() {
    var f = $("iptv-foot");
    if (!f) { return; }
    var hint = "", extra = "";
    if (iptvUi.view === "playlists") {
      hint = "up/down: playlist \u00b7 OK: open \u00b7 back: close";
      extra = " \u00b7 " + iptvUi.rows.length + " playlist" + (iptvUi.rows.length === 1 ? "" : "s");
    } else if (iptvUi.focus === "opts") {
      hint = "left/right: option \u00b7 OK: change \u00b7 down: back to list";
    } else if (iptvUi.current && iptvUi.current.error && !iptvUi.channels.length) {
      hint = "OK: retry \u00b7 back: " + (iptvUi.playlists.length > 1 ? "playlists" : "close");
    } else if (!iptvUi.rows.length) {
      hint = (iptvUi.current && iptvUi.current.loading) ? "loading playlist\u2026" : ("back: " + (iptvUi.playlists.length > 1 ? "playlists" : "close"));
    } else if (iptvUi.layout === "grid") {
      hint = "arrows: move \u00b7 OK: options \u00b7 up at top: options bar \u00b7 back: " + (iptvUi.playlists.length > 1 ? "playlists" : "close");
      extra = " \u00b7 " + iptvUi.rows.length + " channel" + (iptvUi.rows.length === 1 ? "" : "s");
      if (iptvUi.filter !== "all") { extra += " of " + iptvUi.channels.length; }
    } else {
      hint = "up/down: move \u00b7 OK: options \u00b7 up at top: options bar \u00b7 back: " + (iptvUi.playlists.length > 1 ? "playlists" : "close");
      extra = " \u00b7 " + iptvUi.rows.length + " channel" + (iptvUi.rows.length === 1 ? "" : "s");
      if (iptvUi.filter !== "all") { extra += " of " + iptvUi.channels.length; }
    }
    f.textContent = hint + extra;
  }

  function renderIptv() {
    if (mode !== "iptv" && mode !== "iptvrestore" && mode !== "ipop") { return; }
    renderIptvHead();
    renderIptvOpts();
    var body = $("iptv-body");
    if (body) {
      body.innerHTML = "";
      if (iptvUi.view === "playlists") {
        if (!iptvUi.loaded) {
          body.appendChild(el("div", "iempty", iptvUi.err || "Loading playlists\u2026"));
        } else if (!iptvUi.playlists.length) {
          body.appendChild(el("div", "iempty", iptvUi.err || "No playlists configured \u2014 add one in the web interface (Playlists tab)"));
        } else {
          var pe = Math.min(iptvUi.rows.length, iptvUi.top + IPTV_VIS);
          for (var i = iptvUi.top; i < pe; i++) {
            body.appendChild(iptvPlaylistRow(iptvUi.rows[i], i === iptvUi.sel));
          }
        }
      } else {
        var cur = iptvUi.current;
        if (!cur || !cur.detailLoaded || (cur.loading && !iptvUi.channels.length)) {
          body.appendChild(el("div", "iempty", "Loading playlist\u2026"));
        } else if (cur.error && !iptvUi.channels.length) {
          body.appendChild(el("div", "iempty", "Could not load playlist: " + cur.error + " \u2014 press OK to retry"));
        } else if (!iptvUi.rows.length) {
          body.appendChild(el("div", "iempty", "No channels match this filter."));
        } else if (iptvUi.layout === "grid") {
          var gw = el("div", "igrid");
          var ge = Math.min(iptvUi.rows.length, iptvUi.top + iptvGridRows() * iptvGridCols());
          for (var gi = iptvUi.top; gi < ge; gi++) {
            gw.appendChild(iptvGridCell(iptvUi.rows[gi], gi === iptvUi.sel));
          }
          body.appendChild(gw);
        } else {
          var ce = Math.min(iptvUi.rows.length, iptvUi.top + IPTV_VIS);
          for (var j = iptvUi.top; j < ce; j++) {
            body.appendChild(iptvChannelRow(iptvUi.rows[j], j === iptvUi.sel));
          }
        }
      }
    }
    renderIptvFoot();
  }

  function iptvHighlightOnly() {
    var boxes = document.querySelectorAll("#iptv-body .irow, #iptv-body .igcell");
    for (var i = 0; i < boxes.length; i++) {
      var on = (i + iptvUi.top) === iptvUi.sel;
      var has = (" " + boxes[i].className + " ").indexOf(" sel ") >= 0;
      if (on && !has) { boxes[i].className += " sel"; }
      else if (!on && has) { boxes[i].className = (" " + boxes[i].className + " ").replace(" sel ", " ").replace(/^\s+|\s+$/g, ""); }
    }
  }

  function iptvClearPoll() {
    if (iptvUi.pollTimer) { clearTimeout(iptvUi.pollTimer); iptvUi.pollTimer = null; }
  }

  function iptvFetchSummaries(after) {
    var x = new XMLHttpRequest();
    x.open("GET", "/api/iptv?t=" + new Date().getTime(), true);
    x.timeout = 12000;
    x.onload = function () {
      if (x.status !== 200) {
        iptvUi.loaded = true; iptvUi.err = "playlist list HTTP " + x.status;
        if (after) { after(false); }
        return;
      }
      var d = null;
      try { d = JSON.parse(x.responseText); } catch (e) { d = null; }
      if (!d) {
        iptvUi.loaded = true; iptvUi.err = "bad playlist list";
        if (after) { after(false); }
        return;
      }
      iptvUi.playlists = d.playlists || [];
      iptvUi.loaded = true;
      iptvUi.err = "";
      if (after) { after(true); }
    };
    x.onerror = x.ontimeout = function () {
      iptvUi.loaded = true; iptvUi.err = "cannot reach hdfrd";
      if (after) { after(false); }
    };
    x.send();
  }

  function iptvPollPlaylists() {
    iptvClearPoll();
    if (mode !== "iptv" || iptvUi.view !== "playlists") { return; }
    var any = false;
    for (var i = 0; i < iptvUi.playlists.length; i++) {
      if (iptvUi.playlists[i].loading) { any = true; break; }
    }
    if (!any) { return; }
    iptvUi.pollTimer = setTimeout(function () {
      iptvUi.pollTimer = null;
      if (mode !== "iptv" || iptvUi.view !== "playlists") { return; }
      iptvFetchSummaries(function () {
        if (mode !== "iptv" || iptvUi.view !== "playlists") { return; }
        iptvRebuild();
        renderIptv();
        iptvPollPlaylists();
      });
    }, 1500);
  }

  function iptvFetchPlaylist(id, retry) {
    var x = new XMLHttpRequest();
    x.open("GET", "/api/iptv/p/" + encodeURIComponent(id) + "?" + (retry ? "retry=1&" : "") + "t=" + new Date().getTime(), true);
    x.timeout = 15000;
    x.onload = function () {
      if (mode !== "iptv" || iptvUi.view !== "channels" || !iptvUi.current || iptvUi.current.id !== id) { return; }
      var cur = iptvUi.current;
      cur.detailLoaded = true;
      if (x.status !== 200) {
        cur.loading = false;
        cur.error = x.status === 404 ? "playlist not found" : ("HTTP " + x.status);
        iptvRebuild("");
        renderIptv();
        return;
      }
      var d = null;
      try { d = JSON.parse(x.responseText); } catch (e) { d = null; }
      if (!d) {
        cur.loading = false; cur.error = "bad playlist response";
        iptvRebuild("");
        renderIptv();
        return;
      }
      cur.name = d.name || cur.name;
      cur.url = d.url || cur.url;
      cur.guide_url = d.guide_url || "";
      cur.loading = !!d.loading;
      cur.error = d.error || "";
      iptvUi.channels = d.channels || [];
      iptvRebuild();
      renderIptv();
      if (cur.loading) {
        iptvUi.pollTimer = setTimeout(function () {
          iptvUi.pollTimer = null;
          if (mode === "iptv" && iptvUi.view === "channels" && iptvUi.current && iptvUi.current.id === id && iptvUi.current.loading) {
            iptvFetchPlaylist(id, false);
          }
        }, 1000);
      }
    };
    x.onerror = x.ontimeout = function () {
      if (mode !== "iptv" || iptvUi.view !== "channels" || !iptvUi.current || iptvUi.current.id !== id) { return; }
      iptvUi.current.detailLoaded = true;
      iptvUi.current.loading = false;
      iptvUi.current.error = "request failed";
      renderIptv();
    };
    x.send();
  }

  function iptvEnterPlaylist(id) {
    var p = null;
    for (var i = 0; i < iptvUi.playlists.length; i++) {
      if (iptvUi.playlists[i].id === id) { p = iptvUi.playlists[i]; break; }
    }
    if (!p) { return; }
    iptvClearPoll();
    iptvUi.view = "channels";
    iptvUi.current = {
      id: p.id, name: p.name, url: p.url, guide_url: p.guide_url || "",
      loading: !!p.loading, error: p.error || "",
      detailLoaded: false
    };
    iptvUi.channels = [];
    iptvUi.sel = 0; iptvUi.top = 0; iptvUi.focus = "list"; iptvUi.opt = 0;
    iptvRebuild("");
    log("iptv: playlist " + JSON.stringify(p.name) + " id=" + p.id);
    renderIptv();
    iptvFetchPlaylist(p.id, false);
  }

  function iptvRetryCurrent() {
    if (!iptvUi.current) { return; }
    iptvUi.current.error = "";
    iptvUi.current.loading = true;
    iptvUi.current.detailLoaded = false;
    renderIptv();
    iptvFetchPlaylist(iptvUi.current.id, true);
  }

  function openIPTV() {
    microClose();
    weakHide(); hideOsd(); hideMsg(); clearDigits();
    if (ts.mode === "paused") { hideTsOsd(); }
    if (menuEl) { menuEl.className = "hidden"; }
    mode = "iptv";
    iptvUi.open = true;
    iptvUi.view = "playlists";
    iptvUi.playlists = []; iptvUi.current = null; iptvUi.channels = []; iptvUi.rows = [];
    iptvUi.loaded = false; iptvUi.err = ""; iptvUi.pop = null;
    iptvUi.sel = 0; iptvUi.top = 0; iptvUi.focus = "list"; iptvUi.opt = 0;
    iptvClearPoll();
    iptvSyncOpts();
    iptvSyncMarks();
    if ($("iptv")) { $("iptv").className = ""; }
    iptvRebuild("");
    renderIptv();
    log("iptv: open");
    iptvFetchSummaries(function (ok) {
      if (mode !== "iptv" || iptvUi.view !== "playlists") { return; }
      if (!ok) { renderIptv(); return; }
      if (iptvUi.playlists.length === 1) {
        iptvEnterPlaylist(iptvUi.playlists[0].id);
        return;
      }
      iptvRebuild("");
      renderIptv();
      iptvPollPlaylists();
    });
  }

  function iptvBack() {
    if (iptvUi.view === "channels" && iptvUi.playlists.length > 1) {
      var curId = iptvUi.current ? iptvUi.current.id : "";
      iptvClearPoll();
      iptvUi.view = "playlists";
      iptvUi.current = null; iptvUi.channels = []; iptvUi.focus = "list"; iptvUi.opt = 0;
      iptvUi.sel = 0; iptvUi.top = 0;
      iptvRebuild("");
      for (var i = 0; i < iptvUi.playlists.length; i++) {
        if (iptvUi.playlists[i].id === curId) { iptvUi.sel = i; break; }
      }
      iptvKeepVisible();
      log("iptv: back to playlists");
      renderIptv();
      iptvPollPlaylists();
      return;
    }
    closeIPTV();
  }

  function closeIPTV() {
    iptvClearPoll();
    if (iptvUi.pop) { iptvUi.pop = null; if ($("gpop")) { $("gpop").className = "hidden"; } }
    iptvUi.open = false;
    iptvUi.view = "playlists";
    iptvUi.current = null;
    if ($("iptv")) { $("iptv").className = "hidden"; }
    mode = "live";
    log("iptv: close");
    if (weakRestore()) { return; }
    if (ts.mode === "paused") { livePauseInfoRefresh(); }
  }

  function iptvMove(d) {
    var n = iptvUi.rows.length;
    if (!n) { return; }
    var oldTop = iptvUi.top;
    iptvUi.sel = (iptvUi.sel + d + n) % n;
    iptvKeepVisible();
    if (iptvUi.top !== oldTop) { renderIptv(); } else { iptvHighlightOnly(); }
    if (iptvUi.rows[iptvUi.sel]) { log("iptv: sel " + iptvUi.rows[iptvUi.sel].key); }
  }

  function iptvGridMove(dx, dy) {
    var n = iptvUi.rows.length;
    if (!n) { return; }
    var cols = iptvGridCols();
    var idx = iptvUi.sel, col = idx % cols, row = Math.floor(idx / cols);
    var oldTop = iptvUi.top;
    if (dx) {
      col = (col + dx + cols) % cols;
      var nidx = row * cols + col;
      if (nidx >= n) { nidx = row * cols + ((n - 1) % cols); }
      iptvUi.sel = nidx;
    } else {
      var rows = Math.ceil(n / cols);
      row = (row + dy + rows) % rows;
      var nidx2 = row * cols + col;
      if (nidx2 >= n) { nidx2 = n - 1; }
      iptvUi.sel = nidx2;
    }
    iptvKeepVisible();
    if (iptvUi.top !== oldTop) { renderIptv(); } else { iptvHighlightOnly(); }
    if (iptvUi.rows[iptvUi.sel]) { log("iptv: sel " + iptvUi.rows[iptvUi.sel].key); }
  }

  function iptvOpenSelected() {
    var row = iptvUi.rows[iptvUi.sel];
    if (!row) { return; }
    if (row.kind === "playlist") { iptvEnterPlaylist(row.playlist.id); return; }
    openIptvPop(row.ch);
  }

  function iptvFetchNow(ch, cb) {
    if (!ch || !ch.id || !cb) { return; }
    var x = new XMLHttpRequest();
    x.open("GET", "/api/iptv/now?id=" + encodeURIComponent(ch.id) + "&t=" + new Date().getTime(), true);
    x.timeout = 4000;
    x.onload = function () {
      var p = null;
      if (x.status === 200) {
        try { var d = JSON.parse(x.responseText); p = (d && d.programme) || null; } catch (e) { p = null; }
      }
      cb(p);
    };
    x.onerror = x.ontimeout = function () { cb(null); };
    x.send();
  }

  /* Compact programme label used by the IPTV channel popup, Info window,
     channel picker and engineering panel: title plus episode code and
     episode subtitle when the playlist EPG supplies them. */
  function iptvProgFull(p) {
    if (!p) { return ""; }
    var t = p.title || "";
    var bits = [];
    if (p.episode) { bits.push(p.episode); }
    if (p.subtitle) { bits.push(p.subtitle); }
    if (!bits.length) { return t; }
    return t ? (t + "  \u00b7  " + bits.join("  \u00b7  ")) : bits.join("  \u00b7  ");
  }

  /* ---------- channel popup (reuses the guide's #gpop design) ------------ */

  function iptvPopActions(ch) {
    return ["Play", iptvFav(ch) ? "Unfavourite" : "Add Favourite", iptvHidden(ch) ? "Unhide" : "Hide"];
  }

  function renderIptvPop() {
    var pop = iptvUi.pop;
    if (!pop || !pop.ch) { return; }
    var ch = pop.ch;
    var aw = $("gp-art-wrap"), ai = $("gp-art");
    if (aw && ai) {
      var logo = ch.logo_cache || ch.logo || "";
      var gen = "/api/artwork?show=" + encodeURIComponent(ch.name || "Internet TV") + "&gen=1";
      var triedGen = false;
      aw.className = "gpart" + (logo ? " chlogo" : "");
      ai.onerror = function () {
        if (!triedGen) {
          triedGen = true;
          aw.className = "gpart";
          ai.src = gen;
          return;
        }
        aw.className = "gpart hidden";
      };
      ai.src = logo || gen;
    }
    var meta = [];
    if (iptvUi.current && iptvUi.current.name) { meta.push(iptvUi.current.name); }
    if (ch.group) { meta.push(ch.group); }
    meta.push(iptvStreamKind(ch) === "HLS" ? "HLS stream" : "Direct stream");
    $("gp-meta").textContent = meta.join("  \u00b7  ");
    $("gp-title").textContent = ch.name || "Channel";
    var det = $("gp-detail");
    det.innerHTML = "";
    if (pop.now && pop.now.title) {
      det.appendChild(el("span", "gp-ep", "NOW  " + iptvProgFull(pop.now)));
      det.appendChild(el("span", "gp-rating", localClock(pop.now.start) + " \u2013 " + localClock(pop.now.stop)));
    }
    if (ch.quality) { det.appendChild(el("span", "gp-ep", ch.quality)); }
    if (ch.measured) { det.appendChild(el("span", "gp-rating", ch.measured.replace("x", "\u00d7"))); }
    if (ch.geo_blocked) { det.appendChild(el("span", "gp-rating", "GEO-BLOCKED")); }
    if (ch.not_247) { det.appendChild(el("span", "gp-rating", "NOT 24/7")); }
    if (iptvFav(ch)) { det.appendChild(el("span", "gp-lib", "FAVOURITE")); }
    if (iptvHidden(ch)) { det.appendChild(el("span", "gp-lib", "HIDDEN")); }
    det.className = det.childNodes.length ? "gpdetail" : "gpdetail hidden";
    var desc = [];
    if (ch.source) { desc.push("Source  " + ch.source); }
    if (ch.user_agent) { desc.push("Custom user-agent"); }
    $("gp-desc").textContent = desc.join("   \u00b7   ") || "Internet TV stream.";
    var acts = iptvPopActions(ch);
    var box = $("gp-actions");
    box.innerHTML = "";
    for (var i = 0; i < acts.length; i++) {
      box.appendChild(el("div", "gpact" + (i === pop.act ? " sel" : ""), acts[i]));
    }
    $("gp-note").textContent = pop.note || "";
  }

  function openIptvPop(ch) {
    if (!ch) { return; }
    if (!ch.key) { iptvStart(ch); return; }
    iptvUi.pop = { ch: ch, act: 0, note: "", now: null };
    mode = "ipop";
    if ($("gpop")) { $("gpop").className = ""; }
    renderIptvPop();
    var pop = iptvUi.pop;
    iptvFetchNow(ch, function (prog) {
      if (iptvUi.pop !== pop || mode !== "ipop") { return; }
      pop.now = prog;
      renderIptvPop();
    });
    log("iptv: popup id=" + ch.id + " name=" + JSON.stringify(ch.name || ""));
  }

  function closeIptvPop(silent) {
    if ($("gpop")) { $("gpop").className = "hidden"; }
    iptvUi.pop = null;
    if (mode === "ipop") { mode = "iptv"; }
    if (!silent) {
      iptvRebuild("");
      renderIptv();
      log("iptv: popup close");
    }
  }

  function iptvPopMove(d) {
    var pop = iptvUi.pop;
    if (!pop) { return; }
    pop.act = (pop.act + d + 3) % 3;
    pop.note = "";
    renderIptvPop();
  }

  function iptvMarkRequest(ch, field, value, done) {
    var x = new XMLHttpRequest();
    x.open("POST", "/api/iptv/mark", true);
    x.setRequestHeader("Content-Type", "application/json");
    x.timeout = 8000;
    x.onload = function () {
      var d = null;
      try { d = JSON.parse(x.responseText); } catch (e) { d = null; }
      if (x.status === 200 && d && d.ok) {
        daemon.iptv_favourites = d.favourites || [];
        daemon.iptv_hidden = d.hidden || [];
        iptvSyncMarks();
        done(true);
      } else {
        log("iptv: mark failed status=" + x.status);
        done(false);
      }
    };
    x.onerror = x.ontimeout = function () { log("iptv: mark failed"); done(false); };
    var body = { key: ch.key };
    body[field] = value;
    x.send(JSON.stringify(body));
  }

  function iptvPopToggle(field) {
    var pop = iptvUi.pop;
    if (!pop || !pop.ch) { return; }
    var ch = pop.ch;
    var want = field === "favourite" ? !iptvFav(ch) : !iptvHidden(ch);
    iptvMarkRequest(ch, field, want, function (ok) {
      if (iptvUi.pop !== pop) { return; }
      if (!ok) {
        pop.note = "Update failed";
        renderIptvPop();
        return;
      }
      if (field === "favourite") {
        pop.note = iptvFav(ch) ? "Added to favourites" : "Removed from favourites";
      } else {
        pop.note = iptvHidden(ch) ? "Hidden \u2014 only shown under Hidden filter" : "Unhidden";
      }
      iptvRebuild("ch:" + ch.id);
      renderIptv();
      if (mode === "ipop") { renderIptvPop(); }
      log("iptv: mark " + field + "=" + (want ? "1" : "0") + " key=" + ch.key);
    });
  }

  function activateIptvPop() {
    var pop = iptvUi.pop;
    if (!pop || !pop.ch) { return; }
    if (pop.act === 0) {
      var ch = pop.ch;
      closeIptvPop(true);
      iptvStart(ch);
      return;
    }
    if (pop.act === 1) { iptvPopToggle("favourite"); return; }
    if (pop.act === 2) { iptvPopToggle("hidden"); return; }
  }

  function iptvOptSet(key, val) {
    iptvUi[key] = val;
    var defs = iptvOptDefs(), field = "";
    for (var i = 0; i < defs.length; i++) { if (defs[i].key === key) { field = defs[i].field; } }
    if (!field) { return; }
    daemon[field] = val;
    var x = new XMLHttpRequest();
    x.open("POST", "/api/config?" + field + "=" + encodeURIComponent(val), true);
    x.onload = function () { if (x.status !== 200) { log("iptv: option save failed " + field + "=" + val + " status=" + x.status); } };
    x.send();
    log("iptv: option " + key + "=" + val);
    iptvUi.sel = 0; iptvUi.top = 0;
    iptvRebuild("");
    renderIptv();
  }

  function iptvOptCycleKey(key) {
    var defs = iptvOptDefs(), d = null;
    for (var i = 0; i < defs.length; i++) { if (defs[i].key === key) { d = defs[i]; break; } }
    if (!d) { return; }
    var cur = iptvUi[d.key], next = d.vals[0][0];
    for (var v = 0; v < d.vals.length; v++) {
      if (d.vals[v][0] === cur) { next = d.vals[(v + 1) % d.vals.length][0]; break; }
    }
    if (d.key === "layout" && next === "guide") {
      if (iptvGuideAvailable()) {
        /* Guide is a view you open rather than a stored list/grid layout:
           falling back to List on return keeps the View cycle reachable. */
        iptvOptSet("layout", "list");
        iptvOpenGuideIfAvailable("iptv");
        log("iptv: option view=guide");
        return;
      }
      next = "list";
    }
    iptvOptSet(d.key, next);
  }

  function iptvOptCycle() {
    var d = iptvOptDefs()[iptvUi.opt];
    if (d) { iptvOptCycleKey(d.key); }
  }

  /* ---------- playback (video overlay) ----------------------------------- */

  function iptvDisableSubs(v) {
    try {
      if (v && v.textTracks) {
        for (var i = 0; i < v.textTracks.length; i++) { v.textTracks[i].mode = "disabled"; }
      }
    } catch (e) { }
  }

  function iptvPauseAvailable(ch) {
    if (!ch) { return false; }
    if (iptvUi.directFallback) { return false; }
    if (iptvUi.tsDenied === ch.id) { return false; }
    return !!(iptvUi.hls || ch.hls || ch.hls_probe);
  }

  function iptvMarkTsUnavailable(id) {
    if (!id) { return; }
    if (iptvUi.tsDenied === id) { return; }
    iptvUi.tsDenied = id;
    log("iptv: timeshift not available for " + id + "; pause/seek disabled");
    var wasPaused = iptvUi.paused && iptvUi.ch && iptvUi.ch.id === id;
    if (wasPaused) {
      iptvUi.paused = false;
      iptvUi.tsStatus = null;
      iptvPauseBadge(false);
      var v = $("iptvvideo");
      if (v) { try { v.play(); } catch (e) { } }
      if (mode === "iptvinfo") { closeInfo(); }
      toast("Pause not available for this stream");
    }
    iptvStopStatusPoll();
  }

  function iptvTsControl(id, action, paused) {
    if (!id) { return; }
    function send(tries) {
      var x = new XMLHttpRequest();
      x.open("POST", "/api/iptv/ts/" + action, true);
      x.setRequestHeader("Content-Type", "application/json");
      x.timeout = 4000;
      x.onreadystatechange = function () {
        if (x.readyState !== 4) { return; }
        if (x.status === 200) { return; }
        if (x.status === 404 && iptvUi.ch && iptvUi.ch.id === id) {
          if (action !== "stop") { iptvMarkTsUnavailable(id); }
          return;
        }
        if (action !== "stop") {
          log("iptv: timeshift " + action + " failed status=" + x.status);
        }
      };
      x.onerror = function () { };
      x.send(JSON.stringify({ id: id, paused: !!paused }));
    }
    send(action === "pause" ? 8 : 0);
  }

  function iptvPauseBadge(on) {
    var b = $("iptv-pause");
    if (b) { b.className = on ? "" : "hidden"; }
  }

  var retryWin = { shown: false, timer: null, dueAt: 0, total: 0, lastSec: 0, msg: "" };

  function iptvRetryTick() {
    if (!retryWin.shown) { return; }
    var countEl = $("iptv-retry-count"), fillEl = $("iptv-retry-fill");
    if (retryWin.dueAt > 0) {
      var rem = Math.max(0, retryWin.dueAt - Date.now());
      if (countEl) { countEl.textContent = rem > 0 ? ("next retry in " + Math.ceil(rem / 1000) + "s") : "retrying\u2026"; }
      if (fillEl) {
        var pct = retryWin.total > 0 ? rem / (retryWin.total * 1000) : 0;
        if (pct < 0) { pct = 0; }
        if (pct > 1) { pct = 1; }
        fillEl.style.width = (pct * 100).toFixed(1) + "%";
      }
    } else {
      if (countEl) { countEl.textContent = "retrying\u2026"; }
      if (fillEl) { fillEl.style.width = "100%"; }
    }
  }

  function iptvRetryShow(msg, retryIn) {
    var el = $("iptv-retry");
    if (!el) { return; }
    msg = msg || "Stream problem";
    var msgEl = $("iptv-retry-msg");
    if (msgEl) { msgEl.textContent = msg; }
    var sec = Math.round(Number(retryIn) || 0);
    if (sec > 0) {
      if (!retryWin.shown || msg !== retryWin.msg || sec > retryWin.lastSec + 1 || !retryWin.dueAt) {
        retryWin.total = sec;
      }
      retryWin.lastSec = sec;
      retryWin.dueAt = Date.now() + sec * 1000;
    } else {
      retryWin.lastSec = 0;
      retryWin.dueAt = 0;
      retryWin.total = 0;
    }
    retryWin.msg = msg;
    retryWin.shown = true;
    el.className = "";
    if (!retryWin.timer) { retryWin.timer = setInterval(iptvRetryTick, 250); }
    iptvRetryTick();
  }

  function iptvRetryHide() {
    var el = $("iptv-retry");
    if (el) { el.className = "hidden"; }
    retryWin.shown = false;
    retryWin.dueAt = 0;
    retryWin.total = 0;
    retryWin.lastSec = 0;
    retryWin.msg = "";
    if (retryWin.timer) { clearInterval(retryWin.timer); retryWin.timer = null; }
  }

  function iptvRetryBaseMsg(st) {
    if (!st) { return ""; }
    var state = st.upstream ? String(st.upstream) : "ok";
    if (state === "ok") { return st.stalled ? "Stream stalled" : ""; }
    if (state === "rate_limited") { return "Stream rate limited"; }
    if (st.upstream_http) { return "Stream problem (HTTP " + st.upstream_http + ")"; }
    return "Stream connection problem";
  }

  function iptvStopStatusPoll() {
    if (iptvUi.statusPoll) { clearTimeout(iptvUi.statusPoll); iptvUi.statusPoll = null; }
    iptvUi.statusAlert = "";
    iptvRetryHide();
  }

  function iptvAutoResumed(ch) {
    if (!iptvUi.paused || iptvUi.ch !== ch) { return; }
    iptvUi.paused = false;
    iptvUi.seekPending = null;
    iptvPauseBadge(false);
    if (mode === "iptvinfo") { closeInfo(); }
    iptvUi.lastCt = -1; iptvUi.lastCtAt = 0;
    toast("Resuming Play: pause buffer full");
    log("iptv: auto-resume buffer full id=" + ch.id);
    iptvReloadHls(ch);
  }

  function iptvStatusMsg(st) {
    if (!st) { return ""; }
    var state = st.upstream ? String(st.upstream) : "ok";
    if (state === "ok") {
      if (st.stalled) { return "Stream stalled - retrying"; }
      return "";
    }
    var http = st.upstream_http || 0;
    var tail = st.rebuilding ? " - reconnecting" : " - retrying";
    if (state === "rate_limited") {
      if (http === 429) { return "Stream rate limited (HTTP 429)" + tail; }
      return "Stream rate limited" + tail;
    }
    if (http) { return "Stream problem (HTTP " + http + ")" + tail; }
    return "Stream connection problem" + tail;
  }

  /* Detect a stalled <video> while the upstream is healthy and reload hls.js.
     A long 429 backoff (e.g. Retry-After: 60) can leave hls.js with a playhead
     outside its buffered range after the playlist jumps forward; without this
     the picture stays frozen even though the poller has recovered. */
  function iptvNotePlayback(ch, st) {
    var v = $("iptvvideo");
    if (!v || !iptvUi.playing || iptvUi.paused) {
      iptvUi.lastCt = -1; iptvUi.lastCtAt = 0;
      return;
    }
    var now = Date.now();
    var ct = +v.currentTime || 0;
    if (iptvUi.lastCt < 0 || Math.abs(ct - iptvUi.lastCt) >= 0.05) {
      iptvUi.lastCt = ct;
      iptvUi.lastCtAt = now;
    }
    if (iptvUi.recoverTimer) { return; }
    var upOk = !st.upstream || st.upstream === "ok";
    if (!upOk || st.stalled || st.rebuilding) { return; }
    var oor = false;
    try {
      if (v.readyState >= 2 && v.buffered && v.buffered.length) {
        var bs = v.buffered.start(0), be = v.buffered.end(v.buffered.length - 1);
        if (ct < bs - 1 || ct > be + 1) { oor = true; }
      }
    } catch (e) { }
    var stuck = iptvUi.lastCtAt && (now - iptvUi.lastCtAt) >= 12000;
    if (!oor && !stuck) { return; }
    log("iptv: playback stalled ct=" + ct.toFixed(1) + " oor=" + (oor ? 1 : 0) +
      " stuck=" + Math.round((now - (iptvUi.lastCtAt || now)) / 1000) + "s; reloading");
    iptvUi.recoverTimer = setTimeout(function () {
      iptvUi.recoverTimer = null;
      if (iptvUi.ch !== ch) { return; }
      iptvUi.lastCt = -1;
      iptvUi.lastCtAt = 0;
      iptvReloadHls(ch);
    }, 1500);
  }

  /* While paused, LEFT/RIGHT only preview a position; the actual hls.js
     rebuild happens once on resume so rapid presses do not churn players and
     a fresh player starts playing (not preloading while paused, which could
     land on a stalled fragment). */
  function iptvPausedPos(v) {
    if (iptvUi.paused && typeof iptvUi.seekPending === "number") { return iptvUi.seekPending; }
    return v ? v.currentTime : 0;
  }

  /* Seconds between the newest ring segment and the current playhead. */
  function iptvPlayheadOffset() {
    var h = iptvUi.hls, v = $("iptvvideo");
    if (!h || !v) { return 0; }
    var lv = h.levelLastLoaded;
    var l = (lv !== null && lv !== undefined && h.levels[lv]) ? h.levels[lv] : h.levels[h.currentLevel];
    var d = l && l.details;
    if (d && typeof d.edge === "number") {
      var off = d.edge - iptvPausedPos(v);
      if (off > 0) { return off; }
      return 0;
    }
    return 0;
  }

  /* Keep a small safety gap (about two segments) between the paused playhead
     and the oldest retained segment so auto-resume happens before the segment
     it is parked on is evicted from the ring. */
  function iptvPauseSafety() {
    var h = iptvUi.hls, d = null;
    if (h) {
      var lv = h.levelLastLoaded;
      var l = (lv !== null && lv !== undefined && h.levels[lv]) ? h.levels[lv] : h.levels[h.currentLevel];
      d = l && l.details;
    }
    var td = d && typeof d.targetduration === "number" ? d.targetduration : 6;
    var s = td * 2;
    return s < 12 ? 12 : s;
  }

  function iptvRingFill() {
    var st = iptvUi.tsStatus;
    var ring = st && typeof st.buffer_sec === "number" ? st.buffer_sec : 0;
    var max = st && typeof st.ring_max_sec === "number" ? st.ring_max_sec : 600;
    if (!(ring > 0)) { ring = 0; }
    if (ring > max) { ring = max; }
    return { sec: ring, max: max };
  }

  function iptvUpdatePauseBar() {
    var ringEl = $("ip-ring-pos"), ringFillEl = $("ip-ring-fill"), markEl = $("ip-ring-mark");
    var ring = iptvRingFill();
    if (ringEl) { ringEl.textContent = iptvTimeFmt(ring.sec) + " / " + iptvTimeFmt(ring.max); }
    if (ringFillEl) { ringFillEl.style.width = (ring.sec / ring.max * 100).toFixed(1) + "%"; }
    if (markEl) {
      var h = iptvUi.hls, v = $("iptvvideo"), d = null;
      if (h) {
        var lv = h.levelLastLoaded;
        var l = (lv !== null && lv !== undefined && h.levels[lv]) ? h.levels[lv] : h.levels[h.currentLevel];
        d = l && l.details;
      }
      if (v && d && d.fragments && d.fragments.length) {
        var pos = (iptvPausedPos(v) - d.fragments[0].start) / ring.max;
        if (pos < 0) { pos = 0; }
        if (pos > 1) { pos = 1; }
        markEl.style.left = (pos * 100).toFixed(1) + "%";
        markEl.style.display = "block";
      } else {
        markEl.style.display = "none";
      }
    }
  }

  /* Poll the timeshift session status while an HLS stream is active: drives
     the paused auto-resume and surfaces upstream problems (429/5xx/stall) as
     a toast, because a frozen ring buffer produces no hls.js error. */
  function iptvStartStatusPoll() {
    iptvStopStatusPoll();
    function tick() {
      iptvUi.statusPoll = null;
      var ch = iptvUi.ch;
      if (!ch || !iptvPauseAvailable(ch)) { return; }
      var x = new XMLHttpRequest();
      x.open("GET", "/api/iptv/ts/status?id=" + encodeURIComponent(ch.id), true);
      x.timeout = 3000;
      x.onreadystatechange = function () {
        if (x.readyState !== 4) { return; }
        if (iptvUi.ch !== ch) { return; }
        var st = null;
        if (x.status === 200) { try { st = JSON.parse(x.responseText); } catch (e) { } }
        if (st && st.ok) {
          iptvUi.tsDenied = "";
          iptvUi.status404s = 0;
          iptvUi.tsStatus = st;
          var ringNow = iptvRingFill();
          if (iptvUi.paused && ringNow.max > 0 && iptvPlayheadOffset() >= ringNow.max - iptvPauseSafety()) {
            iptvAutoResumed(ch);
          }
          var msg = iptvStatusMsg(st);
          var key = (st.upstream || "ok") + "|" + (st.upstream_http || 0) +
            "|" + (st.rebuilding ? 1 : 0) + "|" + (st.stalled ? 1 : 0);
          if (msg) {
            if (iptvUi.statusAlert !== key) {
              iptvUi.statusAlert = key;
              log("iptv: status alert " + msg);
            }
            iptvRetryShow(iptvRetryBaseMsg(st), st.upstream_retry_in || 0);
          } else {
            if (iptvUi.statusAlert) {
              log("iptv: stream status normal");
              iptvUi.statusAlert = "";
            }
            if (retryWin.shown) { iptvRetryHide(); }
          }
          iptvNotePlayback(ch, st);
          if (iptvUi.paused) { iptvUpdatePauseBar(); }
        } else if (x.status === 404) {
          /* The timeshift session is created asynchronously after the first
             manifest request, so an immediate poll can briefly see 404.
             Don't disable pause/seek and stop this poll for a one-off 404:
             that used to silence 429 toasts and stall recovery for the whole
             stream. Give it ~12 s before declaring timeshift unavailable. */
          iptvUi.status404s = (iptvUi.status404s || 0) + 1;
          if (iptvUi.status404s === 1) {
            log("iptv: timeshift status 404 (session not ready); retrying");
          }
          if (iptvUi.status404s >= 10) {
            iptvMarkTsUnavailable(ch.id);
            return;
          }
          iptvUi.statusPoll = setTimeout(tick, 1200);
          return;
        } else { iptvUi.status404s = 0; }
        iptvUi.statusPoll = setTimeout(tick, iptvUi.paused ? 1200 : 2000);
      };
      x.onerror = function () {
        if (iptvUi.ch === ch) { iptvUi.statusPoll = setTimeout(tick, 2000); }
      };
      x.send();
    }
    iptvUi.statusPoll = setTimeout(tick, iptvUi.paused ? 400 : 2000);
  }

  function iptvReloadHls(ch, startPos) {
    if (!ch) { return; }
    if (iptvUi.retryTimer) { clearTimeout(iptvUi.retryTimer); iptvUi.retryTimer = null; }
    if (iptvUi.recoverTimer) { clearTimeout(iptvUi.recoverTimer); iptvUi.recoverTimer = null; }
    if (iptvUi.hls) { try { iptvUi.hls.destroy(); } catch (e) { } iptvUi.hls = null; }
    var v = $("iptvvideo");
    if (v) { v.onerror = null; }
    iptvResetResTimer();
    iptvUi.retries = 0;
    iptvUi.lastCt = -1; iptvUi.lastCtAt = 0;
    iptvStartHls(ch, iptvUi.gen, startPos);
  }

  /* Align a seek target to the start of the hls.js fragment containing it.
     A fresh hls.js started at an arbitrary point inside a fragment on these
     variable-duration NickToons TS segments sometimes parks on a keyframe and
     emits bufferStalledError/bufferNudgeOnStall (0.9.76); starting exactly on
     a fragment boundary is reliable. */
  function iptvSnapFragmentStart(ch, target) {
    var h = iptvUi.hls;
    if (!h) { return target; }
    var lv = h.levelLastLoaded;
    var l = (lv !== null && lv !== undefined && h.levels[lv]) ? h.levels[lv] : h.levels[h.currentLevel];
    var d = l && l.details;
    if (!d || !d.fragments || !d.fragments.length) { return target; }
    var fr = d.fragments;
    if (target <= fr[0].start) { return fr[0].start; }
    for (var i = 0; i < fr.length; i++) {
      var f = fr[i];
      if (target < f.start + f.duration - 0.001) { return f.start; }
    }
    var lf = fr[fr.length - 1];
    return lf.start;
  }

  /* Convert an absolute timeline position in the current hls instance into a
     startPosition for a fresh hls instance (whose first listed segment starts
     at 0 regardless of MEDIA-SEQUENCE). Returns -1 if details are unavailable. */
  function iptvSeekRel(ch, target) {
    var h = iptvUi.hls;
    if (!h) { return -1; }
    var lv = h.levelLastLoaded;
    var l = (lv !== null && lv !== undefined && h.levels[lv]) ? h.levels[lv] : h.levels[h.currentLevel];
    var d = l && l.details;
    if (!d || !d.fragments || !d.fragments.length) { return -1; }
    target = iptvSnapFragmentStart(ch, target);
    var base = d.fragments[0].start;
    var st = iptvUi.tsStatus;
    if (st && typeof st.first_seq === "number") {
      for (var i = 0; i < d.fragments.length; i++) {
        if (d.fragments[i].sn === st.first_seq) { base = d.fragments[i].start; break; }
      }
    }
    var rel = target - base;
    if (!(rel > 0)) { rel = 0; }
    return rel;
  }

  function iptvSeekBy(delta) {
    var ch = iptvUi.ch, v = $("iptvvideo"), h = iptvUi.hls;
    if (!ch || !v) { return; }
    if (!iptvPauseAvailable(ch) || !h) {
      toast("Seek not available for this stream");
      log("iptv: seek unavailable id=" + ch.id);
      return;
    }
    var lv = h.levelLastLoaded;
    var l = (lv !== null && lv !== undefined && h.levels[lv]) ? h.levels[lv] : h.levels[h.currentLevel];
    var d = l && l.details;
    if (!d || !d.fragments || !d.fragments.length) {
      log("iptv: seek no playlist details");
      return;
    }
    var first = d.fragments[0].start;
    var lastFrag = d.fragments[d.fragments.length - 1];
    var edge = typeof d.edge === "number" ? d.edge : (lastFrag.start + lastFrag.duration);
    var maxPos = (typeof h.liveSyncPosition === "number" && h.liveSyncPosition > first) ? h.liveSyncPosition : edge - 0.25;
    var cur = iptvPausedPos(v);
    var target = cur + delta;
    if (target < first + 0.05) { target = first + 0.05; }
    if (target > maxPos) { target = maxPos; }
    target = iptvSnapFragmentStart(ch, target);
    if (Math.abs(target - cur) < 0.05) { return; }
    if (iptvUi.paused) {
      iptvUi.seekPending = target;
      log("iptv: seek preview " + (delta > 0 ? "+" : "") + delta + "s target=" + target.toFixed(1) + " (applied on resume)");
      iptvUpdatePauseBar();
      return;
    }
    /* Native seeking inside the existing buffer stalls on variable-duration
       TS playlists (hls.js 1.2 sits on a frame with bufferStalledError /
       bufferNudgeOnStall), so playing seeks rebuild hls.js at the target. */
    var rel = iptvSeekRel(ch, target);
    if (rel < 0) { log("iptv: seek no playlist details"); return; }
    log("iptv: seek " + (delta > 0 ? "+" : "") + delta + "s target=" + target.toFixed(1) +
      " rel=" + rel.toFixed(1) + " paused=false (reload)");
    iptvUpdatePauseBar();
    iptvReloadHls(ch, rel);
  }

  /* Resume after pause. A long pause can leave the paused MSE position
     outside hls.js's current live window; v.play() then rejects (or hls
     seeks and the play promise is aborted) and the video stays frozen even
     though the session is resumed. Fall back to reloading hls.js at the
     published edge if playback does not actually start. */
  function iptvResumeVideo(ch, gen) {
    var v = $("iptvvideo");
    if (!v) { return; }
    var tried = false;
    function reload(reason) {
      if (tried || iptvUi.ch !== ch || iptvUi.paused || gen !== iptvUi.gen) { return; }
      var vv = $("iptvvideo");
      if (vv && !vv.paused && vv.readyState >= 2) { return; }
      tried = true;
      log("iptv: resume " + reason + "; reloading hls");
      iptvReloadHls(ch);
    }
    try {
      var pr = v.play();
      if (pr && pr.then) {
        pr.then(function () { }, function (e) {
          reload("play rejected " + ((e && e.name) || e));
        });
      }
    } catch (e) {
      reload("play threw " + ((e && e.name) || e));
    }
    setTimeout(function () {
      var vv = $("iptvvideo");
      if (iptvUi.ch === ch && !iptvUi.paused && gen === iptvUi.gen && vv && vv.paused) {
        reload("video still paused");
      }
    }, 700);
  }

  function iptvTogglePause() {
    var ch = iptvUi.ch, v = $("iptvvideo");
    if (!ch || !v) { return; }
    if (!iptvPauseAvailable(ch)) {
      toast("Pause not available for this stream");
      log("iptv: pause unavailable id=" + ch.id);
      return;
    }
    if (iptvUi.paused) {
      var pending = iptvUi.seekPending;
      iptvUi.paused = false;
      iptvUi.seekPending = null;
      iptvPauseBadge(false);
      iptvUi.lastCt = -1; iptvUi.lastCtAt = 0;
      if (!iptvUi.statusPoll) { iptvStartStatusPoll(); }
      if (typeof pending === "number") {
        var prel = iptvSeekRel(ch, pending);
        log("iptv: resume with seek target=" + pending.toFixed(1) + " rel=" + prel.toFixed(1));
        if (prel >= 0) { iptvReloadHls(ch, prel); }
        else { iptvResumeVideo(ch, iptvUi.gen); }
      } else {
        iptvResumeVideo(ch, iptvUi.gen);
      }
      log("iptv: resume id=" + ch.id);
    } else {
      iptvUi.paused = true;
      iptvUi.seekPending = null;
      try { v.pause(); } catch (e) { }
      iptvPauseBadge(true);
      iptvUi.lastCt = -1; iptvUi.lastCtAt = 0;
      if (!iptvUi.statusPoll) { iptvStartStatusPoll(); }
      log("iptv: pause id=" + ch.id);
      if (mode === "iptvplay") { openIptvInfo(); }
    }
  }

  function iptvShowNow(ch, stay) {
    var n = $("iptv-now");
    if (!n || !ch) { return; }
    $("iptv-now-name").textContent = ch.name || "Internet TV";
    var sub = ch.group ? ch.group : "";
    sub += (sub ? " \u00b7 " : "") + "BACK: stop";
    $("iptv-now-sub").textContent = sub;
    n.className = "";
    if (iptvUi.nowTimer) { clearTimeout(iptvUi.nowTimer); }
    iptvUi.nowTimer = setTimeout(function () {
      var nn = $("iptv-now"); if (nn) { nn.className = "hidden"; }
      iptvUi.nowTimer = null;
    }, stay ? 7000 : 3500);
  }

  function iptvResetResTimer() {
    if (iptvUi.resTimer) { clearTimeout(iptvUi.resTimer); iptvUi.resTimer = null; }
    iptvUi.resArmed = false;
    iptvUi.resDone = false;
    iptvUi.resLast = "";
  }

  var iptvCp = { items: [], idx: 0, timer: null, info: {} };

  function iptvCpFetchInfo(ch) {
    if (!ch || !ch.id) { return; }
    var c = iptvCp.info[ch.id];
    if (c && (c.pending || (Date.now() - c.at) < 30000)) { return; }
    iptvCp.info[ch.id] = { at: Date.now(), pending: true, now: null, next: null };
    var id = ch.id;
    var x = new XMLHttpRequest();
    x.open("GET", "/api/iptv/now?id=" + encodeURIComponent(id) + "&t=" + new Date().getTime(), true);
    x.timeout = 4000;
    x.onload = function () {
      var nowP = null, nextP = null;
      if (x.status === 200) {
        try { var d = JSON.parse(x.responseText); nowP = (d && d.programme) || null; nextP = (d && d.next) || null; } catch (e) { nowP = null; nextP = null; }
      }
      iptvCp.info[id] = { at: Date.now(), now: nowP, next: nextP };
      if (mode === "iptvchpick") { iptvCpRender(); }
    };
    x.onerror = x.ontimeout = function () {
      iptvCp.info[id] = { at: Date.now(), now: null, next: null };
    };
    x.send();
  }

  function iptvCpFill(prefix, ch) {
    var lcnEl = $(prefix + "-lcn"), nameEl = $(prefix + "-name"), progEl = $(prefix + "-prog"),
        nextEl = $(prefix + "-next"), fillEl = $(prefix + "-fill"), metaEl = $(prefix + "-meta");
    if (!lcnEl) { return; }
    lcnEl.textContent = "";
    nameEl.textContent = ch ? (ch.name || "") : "";
    progEl.textContent = "";
    nextEl.innerHTML = "";
    fillEl.style.width = "0%";
    if (metaEl) {
      metaEl.textContent = "";
      if (ch) {
        if (iptvFav(ch)) { metaEl.appendChild(el("span", "cp-heart", "\u2665")); }
        if (ch.quality) { metaEl.appendChild(el("span", "cp-qual", ch.quality)); }
      }
    }
    if (!ch || !ch.id) { return; }
    iptvCpFetchInfo(ch);
    var info = iptvCp.info[ch.id];
    if (!info || !info.now || !info.now.title) { return; }
    var np = info.now, nx = info.next;
    progEl.textContent = iptvProgFull(np);
    if (nx && nx.title) {
      var when = "Next at " + (nx.start ? localClock(nx.start) : "--:--") + ":";
      var progOne = progEl.offsetHeight > 0 && progEl.offsetHeight <= (prefix === "cp-cur" ? 58 : 50);
      if (progOne) {
        nextEl.appendChild(el("span", "cp-next-when", when));
        nextEl.appendChild(el("span", "cp-next-title", iptvProgFull(nx)));
      } else {
        nextEl.textContent = when + " " + iptvProgFull(nx);
      }
    }
    if (np.stop > np.start) {
      var pct = Math.max(0, Math.min(100, (Date.now() / 1000 - np.start) / (np.stop - np.start) * 100));
      fillEl.style.width = pct.toFixed(1) + "%";
    }
  }

  function iptvCpItem(off) {
    var n = iptvCp.items.length;
    if (!n) { return null; }
    return iptvCp.items[(iptvCp.idx + off + n) % n];
  }

  function iptvCpRender() {
    if (mode !== "iptvchpick") { return; }
    iptvCpFill("cp-prev", iptvCpItem(-1));
    iptvCpFill("cp-cur", iptvCpItem(0));
    iptvCpFill("cp-next", iptvCpItem(1));
    var clk = document.getElementById("cp-clock");
    if (clk) { clk.textContent = localClock(Date.now() / 1000); }
  }

  function iptvCpOpen() {
    if (!iptvUi.ch || mode !== "iptvplay") { return; }
    /* All non-hidden channels for the playlist chooser, using the current
       sort order (Default = favourites first then alpha). Hidden channels are
       always excluded regardless of the active grid filter. */
    var chans = [];
    for (var ci = 0; ci < iptvUi.channels.length; ci++) {
      var cch = iptvUi.channels[ci];
      if (!iptvHidden(cch)) { chans.push(cch); }
    }
    if (iptvUi.sort === "alpha") {
      chans.sort(function (a, b) {
        var na = iptvNameKey(a), nb = iptvNameKey(b);
        return na < nb ? -1 : (na > nb ? 1 : 0);
      });
    } else {
      chans.sort(function (a, b) {
        var fa = iptvFav(a) ? 0 : 1, fb = iptvFav(b) ? 0 : 1;
        if (fa !== fb) { return fa - fb; }
        var na = iptvNameKey(a), nb = iptvNameKey(b);
        return na < nb ? -1 : (na > nb ? 1 : 0);
      });
    }
    if (!chans.length) { return; }
    var cur = -1;
    for (var i = 0; i < chans.length; i++) {
      if (chans[i].id === iptvUi.ch.id) { cur = i; break; }
    }
    if (cur < 0) { cur = 0; }
    iptvCp.items = chans;
    iptvCp.idx = cur;
    microClose();
    if ($("iptv-now")) { $("iptv-now").className = "hidden"; }
    mode = "iptvchpick";
    var elp = chpickEl();
    elp.className = "iptv-pick";
    var clk = document.getElementById("cp-clock");
    if (clk) { clk.className = ""; }
    iptvCpRender();
    if (iptvCp.timer) { clearInterval(iptvCp.timer); }
    iptvCp.timer = setInterval(iptvCpRender, 10000);
    log("iptv picker: open idx=" + cur + " name=" + JSON.stringify(chans[cur].name || "") + " n=" + chans.length);
  }

  function iptvCpMove(d) {
    if (!iptvCp.items.length) { return; }
    iptvCp.idx = (iptvCp.idx + d + iptvCp.items.length) % iptvCp.items.length;
    iptvCpRender();
    log("iptv picker: sel idx=" + iptvCp.idx + " name=" + JSON.stringify((iptvCp.items[iptvCp.idx] || {}).name || ""));
  }

  function iptvCpClose() {
    if (iptvCp.timer) { clearInterval(iptvCp.timer); iptvCp.timer = null; }
    var elp = chpickEl();
    if (elp) { elp.className = "hidden"; }
    var clk = document.getElementById("cp-clock");
    if (clk) { clk.className = "hidden"; }
    if (mode === "iptvchpick") { mode = "iptvplay"; }
    log("iptv picker: close");
  }

  function iptvCpSelect() {
    var ch = iptvCp.items[iptvCp.idx], target = iptvCp.idx;
    var same = !!(ch && iptvUi.ch && ch.id === iptvUi.ch.id);
    iptvCpClose();
    if (!ch || same) { return; }
    iptvUi.sel = target;
    iptvStart(ch);
  }

  function iptvMicroActivate() {
    var list = microItems();
    var sel = microUi.sel;
    var it = list[sel] || list[list.length - 1];
    if (it && it.id === "weather") { microClose(); openWeatherDetails(); return; }
    var dests = { guide: "guide", recs: "recs", sched: "sched", iptv: "page", settings: "menu" };
    var dest = (it && dests[it.id]) || "menu";
    microClose();
    if (dest === "guide" && iptvOpenGuideIfAvailable("iptvplay")) {
      log("iptv micro: activate guide (playlist guide)");
      return;
    }
    log("iptv micro: activate " + (it ? it.label : dest));
    iptvStop(true, dest);
  }

  function iptvReportResolution(ch, gen) {
    if (gen !== iptvUi.gen || !ch || !ch.key) { return; }
    var v = $("iptvvideo");
    if (!v || !v.videoWidth || !v.videoHeight) { return; }
    var w = v.videoWidth, h = v.videoHeight, res = w + "x" + h;
    if (iptvUi.resLast === res) { return; }
    iptvUi.resLast = res;
    log("iptv: resolution " + JSON.stringify(ch.name || "") + " " + res);
    var x = new XMLHttpRequest();
    x.open("POST", "/api/iptv/resolution", true);
    x.setRequestHeader("Content-Type", "application/json");
    x.timeout = 8000;
    x.onload = function () {
      var d = null;
      try { d = JSON.parse(x.responseText); } catch (e) { d = null; }
      if (x.status !== 200 || !d || !d.ok) {
        log("iptv: resolution save failed status=" + x.status);
        return;
      }
      ch.measured = d.measured || res;
      ch.quality = d.quality || "";
      log("iptv: tagged " + JSON.stringify(ch.name || "") + " " + (ch.quality || "untagged") + " (" + ch.measured + ")");
    };
    x.onerror = x.ontimeout = function () { log("iptv: resolution save failed"); };
    x.send(JSON.stringify({ key: ch.key, width: w, height: h }));
  }

  function iptvVideoErrMsg(code) {
    switch (code) {
      case 1: return "Playback aborted";
      case 2: return "Network error";
      case 3: return "Decode error";
      case 4: return "Source not supported (error 4)";
    }
    return code ? ("Playback error " + code) : "Playback failed";
  }

  function iptvStreamKind(ch) {
    if (ch && (ch.hls || (ch.hls_probe && !iptvUi.directFallback))) { return "HLS"; }
    return "Direct";
  }

  function iptvHlsErrMsg(data) {
    var code = 0;
    if (data && data.response && typeof data.response.code === "number") { code = data.response.code; }
    var det = data && data.details ? String(data.details) : "";
    if (code === 429) { return "Stream rate limited (HTTP 429)"; }
    if (code === 401 || code === 403) { return "Stream access denied (HTTP " + code + ")"; }
    if (code === 404) { return "Stream not found (HTTP 404)"; }
    if (code >= 500) { return "Stream server error (HTTP " + code + ")"; }
    if (code >= 400) { return "Stream request failed (HTTP " + code + ")"; }
    if (det === "manifestParsingError") { return "Stream is not a valid HLS playlist"; }
    if (det === "manifestIncompatibleCodecsError") { return "Stream codec is not supported"; }
    if (det === "levelEmptyError") { return "Stream playlist is empty"; }
    if (det === "manifestLoadError" || det === "manifestLoadTimeOut" ||
        det === "levelLoadError" || det === "levelLoadTimeOut" ||
        det === "fragLoadError" || det === "fragLoadTimeOut") { return "Stream could not be loaded"; }
    if (det === "fragParsingError" || det === "fragDecryptError") { return "Stream data error"; }
    return "Playback failed (" + (det || "HLS error") + ")";
  }

  function iptvFail(msg) {
    log("iptv: fail " + msg);
    iptvStop(true, "page");
    toast("IPTV: " + msg);
  }

  function iptvStartDirect(ch, gen) {
    var v = $("iptvvideo");
    if (!v || gen !== iptvUi.gen) { return; }
    v.src = "/api/iptv/f/" + encodeURIComponent(ch.id);
    iptvUi.playing = true;
    v.muted = true;
    try { v.play(); } catch (e) { }
    iptvUnmuteSoon(v, gen);
  }

  function iptvHlsScheduleRetry(ch, gen, hls, data, msg) {
    if (iptvUi.retryTimer) { return; }
    var code = 0;
    if (data && data.response && typeof data.response.code === "number") { code = data.response.code; }
    iptvUi.retries++;
    var maxRetries = (code === 429 || code >= 500) ? 5 : 2;
    log("iptv: hls " + (data && data.fatal ? "fatal " : "error ") +
      (data && data.type ? data.type : "") + "/" + (data && data.details ? data.details : "") +
      " code=" + code + " retries=" + iptvUi.retries);
    if (iptvUi.retryTimer) { clearTimeout(iptvUi.retryTimer); iptvUi.retryTimer = null; }
    if (iptvUi.retries > maxRetries) {
      iptvFail(msg);
      return;
    }
    var delay = (code === 429 || code >= 500) ? Math.min(6000, 1500 * iptvUi.retries) : 1200;
    if (iptvUi.retries === 1 && (code === 429 || code >= 500)) {
      log("iptv: retry window " + msg);
      iptvRetryShow(msg, Math.ceil(delay / 1000));
    }
    iptvUi.retryTimer = setTimeout(function () {
      iptvUi.retryTimer = null;
      if (gen !== iptvUi.gen) { return; }
      var v = $("iptvvideo");
      if (v) { v.onerror = null; }
      iptvResetResTimer();
      try { hls.destroy(); } catch (e) { }
      if (iptvUi.hls === hls) { iptvUi.hls = null; }
      iptvStartHls(ch, gen);
    }, delay);
  }

  function iptvUnmuteSoon(v, gen) {
    setTimeout(function () {
      if (gen !== iptvUi.gen) { return; }
      v.muted = false;
      setTimeout(function () {
        if (gen !== iptvUi.gen) { return; }
        /* Only retry autoplay if the user has not paused. A seek rebuilds
           hls.js (and starts this timer again), so pausing shortly after a
           rewind used to be undone by this retry playing again (0.9.72). */
        if (v.paused && !iptvUi.paused) { v.muted = true; try { v.play(); } catch (e) { } }
      }, 600);
    }, 2000);
  }

  function iptvStartHls(ch, gen, startPos) {
    var v = $("iptvvideo");
    if (!v || gen !== iptvUi.gen) { return; }
    /* A failed stream often surfaces only as a video MediaError (code 4 =
       source not supported for a non-video body or unsupported codec), not as
       an hls.js fatal event. Toast the failure and go back to the list. */
    v.onerror = function () {
      if (gen !== iptvUi.gen) { return; }
      var e = v.error;
      var code = e ? e.code : 0;
      log("iptv: video error code=" + code + " msg=" + JSON.stringify(e && e.message ? e.message : ""));
      iptvFail(iptvVideoErrMsg(code));
    };
    /* After 30 seconds of actual playback record the decoded frame size; a
       native resize (adaptive HLS level change) later updates it too. */
    v.onplaying = function () {
      if (gen !== iptvUi.gen) { return; }
      if (iptvUi.resArmed) { return; }
      iptvUi.resArmed = true;
      iptvUi.resTimer = setTimeout(function () {
        iptvUi.resTimer = null;
        if (gen !== iptvUi.gen) { return; }
        iptvUi.resDone = true;
        iptvReportResolution(ch, gen);
      }, 30000);
    };
    v.onresize = function () {
      if (gen !== iptvUi.gen || !iptvUi.resDone) { return; }
      iptvReportResolution(ch, gen);
    };
    if (!window.Hls) {
      if (iptvUi.scriptLoading) { return; }
      iptvUi.scriptLoading = true;
      var s = document.createElement("script");
      s.src = "/hls-1.2.0.min.js";
      s.onload = function () {
        iptvUi.scriptLoading = false;
        if (gen === iptvUi.gen) { iptvStartHls(ch, gen); }
      };
      s.onerror = function () {
        iptvUi.scriptLoading = false;
        if (gen === iptvUi.gen) { iptvFail("hls.js failed to load"); }
      };
      document.head.appendChild(s);
      return;
    }
    if (!ch.hls && !ch.hls_probe) {
      iptvStartDirect(ch, gen);
      return;
    }
    if (!Hls.isSupported()) { iptvFail("HLS not supported"); return; }
    var hcfg = { debug: false, enableWorker: false, subtitleDisplay: false, renderTextTracksNatively: false,
      manifestLoadingMaxRetry: 2, manifestLoadingRetryDelay: 1000,
      manifestLoadingMaxRetryTimeout: 16000 };
    if (typeof startPos === "number" && startPos >= 0) { hcfg.startPosition = startPos; }
    var hls = new Hls(hcfg);
    iptvUi.hls = hls;
    hls.on(Hls.Events.ERROR, function (ev, data) {
      if (gen !== iptvUi.gen || !data) { return; }
      var code = 0;
      if (data.response && typeof data.response.code === "number") { code = data.response.code; }
      var det = data.details ? String(data.details) : "";
      if (!data.fatal) {
        /* hls.js 1.2.0 reports a failed live playlist refresh as a non-fatal
           levelLoadError. Restart with backoff on 429/5xx instead of letting
           the picture stall until the upstream recovers. */
        if ((det === "levelLoadError" || det === "levelLoadTimeOut") && (code === 429 || code >= 500)) {
          iptvHlsScheduleRetry(ch, gen, hls, data, iptvHlsErrMsg(data));
        }
        return;
      }
      if (!ch.hls && ch.hls_probe && !iptvUi.directFallback && det === "manifestParsingError") {
        log("iptv: upstream is not HLS; falling back to direct video");
        iptvUi.directFallback = true;
        if (iptvUi.retryTimer) { clearTimeout(iptvUi.retryTimer); iptvUi.retryTimer = null; }
        iptvResetResTimer();
        try { hls.destroy(); } catch (e) { }
        if (iptvUi.hls === hls) { iptvUi.hls = null; }
        iptvStartDirect(ch, gen);
        return;
      }
      iptvHlsScheduleRetry(ch, gen, hls, data, iptvHlsErrMsg(data));
    });
    hls.on(Hls.Events.LEVEL_LOADED, function () {
      if (gen !== iptvUi.gen) { return; }
      if (iptvUi.retryTimer) { clearTimeout(iptvUi.retryTimer); iptvUi.retryTimer = null; }
      if (iptvUi.retries) { iptvUi.retries = 0; }
      if (!iptvUi.statusAlert && retryWin.shown) { iptvRetryHide(); }
      if (iptvUi.paused) { iptvUpdatePauseBar(); }
    });
    hls.on(Hls.Events.MANIFEST_PARSED, function () {
      if (gen !== iptvUi.gen) { return; }
      try { hls.subtitleTrack = -1; } catch (e) { }
      iptvDisableSubs(v);
      iptvUi.playing = true;
      if (iptvUi.paused) {
        try { v.pause(); } catch (e) { }
        iptvPauseBadge(true);
      } else {
        v.muted = true;
        try { v.play(); } catch (e) { }
        iptvUnmuteSoon(v, gen);
      }
    });
    hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, function () {
      try { hls.subtitleTrack = -1; } catch (e) { }
      iptvDisableSubs(v);
    });
    hls.loadSource("/api/iptv/f/" + encodeURIComponent(ch.id));
    hls.attachMedia(v);
  }

  function iptvStart(ch) {
    if (!ch) { return; }
    if (mode === "iptvchpick") { iptvCpClose(); }
    microClose();
    if (infoUi.open && infoUi.kind === "iptv") { closeInfo(); }
    if (iptvUi.pop) { iptvUi.pop = null; if ($("gpop")) { $("gpop").className = "hidden"; } }
    if (iptvUi.nowTimer) { clearTimeout(iptvUi.nowTimer); iptvUi.nowTimer = null; }
    if (iptvUi.retryTimer) { clearTimeout(iptvUi.retryTimer); iptvUi.retryTimer = null; }
    if (iptvUi.recoverTimer) { clearTimeout(iptvUi.recoverTimer); iptvUi.recoverTimer = null; }
    iptvStopStatusPoll();
    if (iptvUi.ch && iptvUi.ch.id !== ch.id) { iptvTsControl(iptvUi.ch.id, "stop", false); }
    if (iptvUi.hls) { try { iptvUi.hls.destroy(); } catch (e) { } iptvUi.hls = null; }
    if ($("iptvvideo")) { $("iptvvideo").onerror = null; }
    if ($("iptv")) { $("iptv").className = "hidden"; }
    hideOsd(); hideMsg(); weakHide();
    iptvUi.gen++;
    var gen = iptvUi.gen;
    iptvUi.ch = ch; iptvUi.playing = false; iptvUi.retries = 0; iptvUi.directFallback = false; iptvUi.paused = false;
    iptvUi.seekPending = null;
    iptvUi.tsStatus = null;
    iptvUi.tsDenied = "";
    iptvUi.status404s = 0;
    iptvUi.lastCt = -1; iptvUi.lastCtAt = 0;
    iptvPauseBadge(false);
    iptvResetResTimer();
    var vl = guideViewingChannel() || ((daemon && daemon.viewing_lcn) ? daemon.viewing_lcn.lcn : 0) || lastLcn || 0;
    iptvUi.lcn = vl;
    mode = "iptvwait";
    log("iptv: start id=" + ch.id + " name=" + JSON.stringify(ch.name || "") +
      " ua=" + (ch.user_agent ? "custom" : "default") + " lcn=" + vl);
    tsStop("iptv", true);
    call("Ag_dvb_stop", [0]);
    setTimeout(function () {
      if (gen !== iptvUi.gen) { return; }
      var wrap = $("iptvvideo-wrap"), v = $("iptvvideo");
      if (!wrap || !v) { iptvFail("video element missing"); return; }
      try { v.pause(); v.removeAttribute("src"); v.load(); } catch (e) { }
      v.muted = true;
      v.volume = 0.35;
      wrap.className = "";
      iptvVideoBodyClass(true);
      mode = "iptvplay";
      iptvShowNow(ch, false);
      iptvStartHls(ch, gen);
      iptvStartStatusPoll();
      setTimeout(function () {
        if (gen !== iptvUi.gen) { return; }
        if (mode !== "iptvplay" && mode !== "iptvinfo") { return; }
        var vv = $("iptvvideo");
        if (vv && vv.readyState === 0 && !(vv.currentTime > 0) && !iptvUi.retryTimer && iptvUi.retries === 0) {
          iptvFail("Stream did not start");
        }
      }, 25000);
    }, 2200);
  }

  function iptvSwitch(d) {
    if (!iptvUi.ch) { return; }
    var chans = iptvVisibleChannels();
    if (chans.length < 2) { return; }
    var cur = -1;
    for (var i = 0; i < chans.length; i++) {
      if (chans[i].id === iptvUi.ch.id) { cur = i; break; }
    }
    if (cur < 0) { cur = 0; }
    var n = (cur + d + chans.length) % chans.length;
    iptvUi.sel = n;
    iptvStart(chans[n]);
  }

  function iptvStop(restore, menuDest) {
    if (mode === "iptvchpick") { iptvCpClose(); }
    microClose();
    if (infoUi.open && infoUi.kind === "iptv") { closeInfo(); }
    iptvUi.seekPending = null;
    var gen = ++iptvUi.gen;
    iptvResetResTimer();
    if (iptvUi.nowTimer) { clearTimeout(iptvUi.nowTimer); iptvUi.nowTimer = null; }
    if (iptvUi.retryTimer) { clearTimeout(iptvUi.retryTimer); iptvUi.retryTimer = null; }
    if (iptvUi.recoverTimer) { clearTimeout(iptvUi.recoverTimer); iptvUi.recoverTimer = null; }
    iptvStopStatusPoll();
    if (iptvUi.ch && (iptvUi.ch.hls || iptvUi.ch.hls_probe)) { iptvTsControl(iptvUi.ch.id, "stop", false); }
    iptvUi.paused = false;
    iptvPauseBadge(false);
    var v = $("iptvvideo");
    if (iptvUi.hls) { try { iptvUi.hls.destroy(); } catch (e) { } iptvUi.hls = null; }
    if (v) { v.onerror = null; try { v.pause(); v.removeAttribute("src"); v.load(); } catch (e) { } }
    if ($("iptvvideo-wrap")) { $("iptvvideo-wrap").className = "hidden"; }
    iptvVideoBodyClass(false);
    if ($("iptv-now")) { $("iptv-now").className = "hidden"; }
    iptvUi.playing = false;
    iptvUi.ch = null;
    iptvUi.tsStatus = null;
    iptvUi.tsDenied = "";
    iptvUi.directFallback = false;
    if (!restore) { mode = "live"; return; }
    if (menuDest !== "menu" && menuDest !== "guide" && menuDest !== "recs" && menuDest !== "sched") { menuDest = "page"; }
    mode = "iptvrestore";
    /* Stopping a stream returns to the Internet TV page that launched it; show
       that page straight away while live TV is restored underneath. */
    if (menuDest === "page" && iptvUi.open && iptvUi.view === "channels" && iptvUi.current) {
      hideOsd(); hideMsg();
      if ($("iptv")) { $("iptv").className = ""; }
      iptvUi.focus = "list";
      iptvRebuild("");
      renderIptv();
      log("iptv: show playlist page while restoring live");
    }
    var lcn = iptvUi.lcn || guideViewingChannel() || 0;
    log("iptv: stop restoring live lcn=" + lcn + " dest=" + menuDest);
    setTimeout(function () {
      if (gen !== iptvUi.gen) { return; }
      call("Ag_dvb_stop", [0]);
      setTimeout(function () {
        if (gen !== iptvUi.gen) { return; }
        var r = call("Ag_dvb_play", [0, lcn]);
        log("iptv: restore Ag_dvb_play lcn=" + lcn + " r=" + r);
        setTimeout(function () {
          if (gen !== iptvUi.gen) { return; }
          var c = null;
          for (var i = 0; i < channels.length; i++) {
            if (channels[i].lcn === lcn) { c = channels[i]; idx = i; break; }
          }
          if (c) { reportViewing(c); }
          if (menuDest === "menu") {
            mode = "live";
            log("iptv: live restored");
            if (c) { showOsd("CH " + c.lcn, c.name || ""); }
            openMenu();
          } else if (menuDest === "guide") {
            mode = "live";
            log("iptv: live restored -> guide");
            if (c) { showOsd("CH " + c.lcn, c.name || ""); }
            openGuide();
          } else if (menuDest === "recs") {
            mode = "live";
            log("iptv: live restored -> recordings");
            if (c) { showOsd("CH " + c.lcn, c.name || ""); }
            openRecs();
          } else if (menuDest === "sched") {
            mode = "live";
            log("iptv: live restored -> scheduler");
            if (c) { showOsd("CH " + c.lcn, c.name || ""); }
            openRecs();
            openScheduler();
          } else if (menuDest === "page" && iptvUi.open && iptvUi.view === "channels" && iptvUi.current) {
            mode = "iptv";
            iptvUi.focus = "list";
            log("iptv: live restored; back to playlist page");
            if ($("iptv")) { $("iptv").className = ""; }
            renderIptv();
          } else {
            mode = "live";
            log("iptv: live restored");
            if (c) { showOsd("CH " + c.lcn, c.name || ""); }
          }
          setTimeout(function () {
            if ((mode === "live" || mode === "menu" || mode === "iptv") && !ts.active) { tsStart("iptv"); }
          }, 3000);
        }, 2000);
      }, 1000);
    }, 1200);
  }

  function pollCommands() {
    if (cmdBusy) { return; }
    var x = new XMLHttpRequest();
    x.open("GET", "/api/next?t=" + new Date().getTime(), true);
    x.timeout = 4000;
    x.onreadystatechange = function () {
      if (x.readyState !== 4 || x.status !== 200) { return; }
      var c;
      try { c = JSON.parse(x.responseText); } catch (e) { return; }
      if (!c || !c.id) { return; }
      log("cmd " + c.id + ": " + c.cmd + " " + (c.arg || ""));
      if (c.cmd === "rec_test") { cmdBusy = true; recTest(c); return; }
      if (c.cmd === "rec_stop") { cmdBusy = true; recStop(c); return; }
      if (c.cmd === "stream_start") { cmdBusy = true; streamStart(c); return; }
      if (c.cmd === "stream_stop") { cmdBusy = true; streamStop(c); return; }
      if (c.cmd === "stream_stopid") { streamStopID(c); return; }
      if (c.cmd === "setfile") { cmdBusy = true; setFile(c); return; }
      if (c.cmd === "pvrscan") {
        // Inventory only: entries whose id looks like one of ours (created today,
        // ids around 7.7e8). The owner's library ids are around 3.4e8.
        var out = [];
        var n = num(call("Ag_playBack_rangeFile", [0, 0]));
        out.push("count=" + n);
        for (var i = 0; i < n; i++) {
          var info = String(call("Ag_playBack_getFileInfo", [i]));
          var f = info.split("@");
          var id = num(f[0]);
          if (id > 700000000) { out.push(i + ":" + id + ":" + f[4]); }
        }
        report(c, true, out.join(" | "));
        return;
      }
      if (c.cmd === "pvrtop") {
        var out = [];
        var n = num(call("Ag_playBack_rangeFile", [0, 0]));
        out.push("count=" + n);
        for (var i = 0; i < 4 && i < n; i++) {
          out.push(i + ":" + String(call("Ag_playBack_getFileInfo", [i])).slice(0, 90));
        }
        report(c, true, out.join(" | "));
        return;
      }
      if (c.cmd === "recdir") {
        // Point the recorder's output at a directory. Used only to test whether
        // the vendor setting is honoured per start; the value is restored
        // immediately afterwards.
        var f = p.Ag_record_NFSDirectorySet;
        if (typeof f !== "function") { report(c, false, "NFSDirectorySet missing"); cmdBusy = false; return; }
        var r = call("Ag_record_NFSDirectorySet", [String(c.arg)]);
        report(c, true, "arity=" + f.length + " set(" + c.arg + ")=" + r);
        cmdBusy = false;
        return;
      }
      if (c.cmd === "recbyid") {
        // Resolve a recording id through the vendor PVR index. This is the only
        // authoritative link between the id Ag_record_create() returned and the
        // file the box is writing: the index entry carries that recording's size.
        var id = num(c.arg);
        var idx = call("Ag_playBack_getIndexByID", [id]);
        if (num(idx) < 0) { report(c, false, "id " + id + " not in index"); cmdBusy = false; return; }
        var info = String(call("Ag_playBack_getFileInfo", [num(idx)]));
        report(c, true, "index=" + idx + " info=" + info.replace(/ /g, "_"));
        cmdBusy = false;
        return;
      }
      if (c.cmd === "pvrfind") {
        // Find the index entry for a file name, so a leftover can be removed
        // through the vendor index instead of being unlinked.
        var want = String(c.arg);
        var n = num(call("Ag_playBack_rangeFile", [0, 0]));
        var hit = null;
        for (var i = 0; i < n; i++) {
          var f = String(call("Ag_playBack_getFileInfo", [i])).split("@");
          if (f[4] === want) { hit = { i: i, id: f[0], kb: f[6] }; break; }
        }
        if (!hit) { report(c, true, "missing count=" + n); cmdBusy = false; return; }
        report(c, true, "id=" + hit.id + " kb=" + hit.kb + " idx=" + hit.i);
        cmdBusy = false;
        return;
      }
      if (c.cmd === "pvrfindid") {
        var wid = String(c.arg);
        var n2 = num(call("Ag_playBack_rangeFile", [0, 0]));
        var hit2 = null;
        for (var i2 = 0; i2 < n2; i2++) {
          var f2 = String(call("Ag_playBack_getFileInfo", [i2])).split("@");
          if (f2[0] === wid) { hit2 = { i: i2, name: f2[4], kb: f2[6] }; break; }
        }
        if (!hit2) { report(c, false, "id " + wid + " not in index"); cmdBusy = false; return; }
        report(c, true, "name=" + hit2.name + " kb=" + hit2.kb + " idx=" + hit2.i);
        cmdBusy = false;
        return;
      }
      if (c.cmd === "pvrdeleteid") {
        // Delete through the vendor index, never by unlink: an unlinked file
        // leaves a stale index entry and the box then reuses the name for the
        // next recording, truncating whatever was there.
        var want = String(c.arg);
        var n = num(call("Ag_playBack_rangeFile", [0, 0]));
        var found = -1;
        for (var i = 0; i < n; i++) {
          var info = String(call("Ag_playBack_getFileInfo", [i]));
          if (info.split("@")[0] === want) { found = i; break; }
        }
        if (found < 0) { report(c, false, "id " + want + " not in PVR index"); cmdBusy = false; return; }
        var del = call("Ag_playBack_deleteFile", [found]);
        report(c, true, "deleted index=" + found + " id=" + want + " r=" + del);
        cmdBusy = false;
        return;
      }
      if (c.cmd === "pvrlist") {
        var out = [];
        var n = call("Ag_playBack_rangeFile", [0, 0]);
        out.push("count=" + n);
        var c0 = num(n);
        for (var i = Math.max(0, c0 - 6); i < c0; i++) {
          out.push(i + ":" + String(call("Ag_playBack_getFileInfo", [i])).slice(0, 90));
        }
        report(c, true, out.join(" | "));
        return;
      }
      if (c.cmd === "pvrdelete") {
        var idx = num(c.arg);
        var r = call("Ag_playBack_deleteFile", [idx]);
        report(c, true, "delete(" + idx + ")=" + r);
        return;
      }
      if (c.cmd === "timerprobe") {
        var out = [];
        var n = -1;
        try { n = p.Ag_record_getNoOfTimer(); } catch (e) { out.push("noOfTimer:throw"); }
        out.push("noOfTimer=" + n);
        for (var i = 0; i < (n > 0 ? n : 0); i++) {
          try { out.push("t" + i + "=" + JSON.stringify(p.Ag_record_getTimerInfoByIndex(i)).slice(0, 140)); } catch (e) { out.push("t" + i + ":throw"); }
        }
        try { out.push("recErr=" + JSON.stringify(p.Ag_record_getTimerRecError())); } catch (e) { out.push("recErr:throw"); }
        try { out.push("tuners=" + JSON.stringify(p.Ag_record_getTunerIndexByLCN(15))); } catch (e) { out.push("tuners:throw"); }
        report(c, true, out.join(" | "));
        return;
      }
      if (c.cmd === "recprobe2") {
        var out = [];
        try { out.push("recStatus()=" + JSON.stringify(p.Ag_record_getRecordStatus())); } catch (e) { out.push("recStatus():throw"); }
        for (var h = 0; h < 4; h++) {
          try { out.push("status(" + h + ")=" + JSON.stringify(p.Ag_record_getStatus(h))); } catch (e) { out.push("status(" + h + "):throw"); }
        }
        for (var i = 0; i < 4; i++) {
          try { out.push("info(" + i + ")=" + JSON.stringify(p.Ag_record_getInfo(i)).slice(0, 80)); } catch (e) { out.push("info(" + i + "):throw"); }
        }
        report(c, true, out.join(" | "));
        return;
      }
      if (c.cmd === "recprobe") {
        var out = [];
        var fns = ["Ag_record_stop", "Ag_record_stopIPAndID", "Ag_record_getRecordStatus",
                   "Ag_record_getStatus", "Ag_record_getInfo", "Ag_record_getNoOfFile",
                   "Ag_record_getTunerIndexByLCN"];
        for (var i = 0; i < fns.length; i++) {
          var f = p[fns[i]];
          out.push(fns[i].replace("Ag_record_", "") + "=" + (typeof f) + "/" + (f ? f.length : "-"));
        }
        try { out.push("noOfFile=" + JSON.stringify(p.Ag_record_getNoOfFile())); } catch (e) { out.push("noOfFile:throw"); }
        try { out.push("noOfFile0=" + JSON.stringify(p.Ag_record_getNoOfFile(0))); } catch (e) { out.push("noOfFile0:throw"); }
        for (var h = 0; h < 2; h++) {
          try { out.push("status(" + h + ")=" + JSON.stringify(p.Ag_record_getRecordStatus(h))); } catch (e) { out.push("status(" + h + "):throw"); }
        }
        report(c, true, out.join(" | "));
        return;
      }
      if (c.cmd === "bridge") {
        /* Debug: list bridge members whose name matches the regex in arg, with
           their declared arity. Read-only - nothing is called. */
        var re = new RegExp(c.arg || ".", "i"), hits = [];
        for (var bk in p) { if (re.test(bk)) { hits.push(bk + "/" + (typeof p[bk] === "function" ? p[bk].length : typeof p[bk])); } }
        report(c, true, hits.length + ": " + hits.join(","));
        return;
      }
      if (c.cmd === "bridgecall") {
        /* Debug: call one read-only getter, arg "Name|a1|a2"; numeric args are
           passed as numbers. Only names starting Ag_dvb_Get/Ag_dvb_get. */
        var parts = String(c.arg).split("|"), fn = parts.shift();
        if (!/^Ag_dvb_[Gg]et/.test(fn)) { report(c, false, "only Ag_dvb_get* getters"); return; }
        var args = parts.map(function (x) { return /^-?\d+$/.test(x) ? Number(x) : x; });
        var r = call(fn, args);
        report(c, true, fn + "(" + args.join(",") + ") = " + JSON.stringify(r));
        return;
      }
      if (c.cmd === "reclist") {
        var names = [];
        for (var k in p) { if (/record/i.test(k)) { names.push(k); } }
        report(c, true, names.join(","));
        return;
      }
      if (c.cmd === "ua") { report(c, true, navigator.userAgent + " | appVersion=" + navigator.appVersion); return; }
      if (c.cmd === "reload") {
        /* Deploying app.js does not reload this webview, so a reboot used to be
           the only way to pick up a UI change. Report first, then reload. */
        report(c, true, "reloading");
        setTimeout(function () { location.reload(); }, 300);
        return;
      }
      if (c.cmd === "screenshot") {
        /* Capture the current TV page and hand the PNG to hdfrd; the admin
           page waits on this report. */
        captureScreenUi(c.arg || "blob", function (ok, detail) { report(c, ok, detail); });
        return;
      }
      if (c.cmd === "js") {
        /* Debug: evaluate one expression in the page. */
        var out;
        try { out = eval(String(c.arg)); } catch (e) { report(c, false, "js error: " + e.message); return; }
        report(c, true, String(out).slice(0, 500));
        return;
      }
      report(c, false, "unknown command");
    };
    x.send();
  }

  function report(c, ok, detail) {
    log("report " + c.id + " ok=" + ok + " " + detail);
    var x = new XMLHttpRequest();
    x.open("POST", "/api/report", true);
    x.setRequestHeader("Content-Type", "application/json");
    x.send(JSON.stringify({ id: c.id, cmd: c.cmd, ok: ok, detail: detail }));
  }

  /* The recorder is the one thing on this box that has wedged the whole system:
     Ag_record_create() before Ag_record_init() finished put it in a watchdog
     reboot loop. Nothing here touches create() until the PVR reports ready. */
  var pvrReady = false;
  var pvrWaiters = [];

  function ensurePvr(cb) {
    if (pvrReady) {
      cb(true, num(call("Ag_playBack_rangeFile", [0, 0])), num(call("Ag_record_getDiskTotalSize")));
      return;
    }
    var count = num(call("Ag_playBack_rangeFile", [0, 0]));
    if (count >= 0) {
      pvrReady = true;
      cb(true, count, num(call("Ag_record_getDiskTotalSize")));
      return;
    }
    pvrWaiters.push(cb);
    if (pvrWaiters.length > 1) { return; }   /* one init/poll serves every caller */
    if (typeof p.Ag_record_init === "function") {
      log("rec: not initialised, calling Ag_record_init");
      call("Ag_record_init", []);
    } else {
      log("rec: Ag_record_init missing on this firmware; polling the PVR");
    }
    var t0 = Date.now();
    (function poll() {
      var c = num(call("Ag_playBack_rangeFile", [0, 0]));
      var disk = num(call("Ag_record_getDiskTotalSize"));
      if (c >= 0 && disk > 0) {
        pvrReady = true;
        log("rec: pvr ready count=" + c);
        var ws = pvrWaiters; pvrWaiters = [];
        for (var i = 0; i < ws.length; i++) { ws[i](true, c, disk); }
        if (!ts.active && (mode === "live" || mode === "menu")) { tsStart("pvr-ready"); }
        return;
      }
      if (Date.now() - t0 > 180000) {
        var timedOut = pvrWaiters; pvrWaiters = [];
        for (var j = 0; j < timedOut.length; j++) { timedOut[j](false, c, disk); }
        return;
      }
      setTimeout(poll, 1000);
    })();
  }

  function recTest(c) {
    var lcn = num(c.arg) || (channels[idx] && channels[idx].lcn) || 0;
    var before = null;
    log("rec: test start lcn=" + lcn);
    pvrNames(function (names) {
      before = names || {};
      log("rec: pvr baseline " + Object.keys(before).length + " files");
      ensurePvr(startIt);
    });

    function startIt(ready, count, disk) {
      log("rec: ready=" + ready + " count=" + count + " diskTotal=" + disk);
      if (!ready) {
        report(c, false, "pvr not ready count=" + count + " disk=" + disk);
        cmdBusy = false;
        return;
      }
      var id = call("Ag_record_create", []);
      log("rec: create -> id=" + id);
      if (num(id) <= 0) {
        report(c, false, "create failed id=" + id);
        cmdBusy = false;
        return;
      }
      var h = call("Ag_record_startByLCNAndID", [lcn, id]);
      log("rec: startByLCNAndID(" + lcn + "," + id + ") -> " + h);
      /* The vendor API returns 0 on success here, so 0 is a valid handle. Only
         a thrown call or -1 means failure. */
      if (h === -1 || String(h).indexOf("throw:") === 0) {
        report(c, false, "start failed handle=" + h + " id=" + id);
        cmdBusy = false;
        return;
      }
      rec = { handle: h, id: id, timer: null, file: null };
      log("rec: getInfo=" + call("Ag_record_getInfo", [h]) +
          " getRecInfo=" + call("Ag_record_getRecInfo", [h]));

      /* The file name is NOT the id create() returns, so discover it: the new
         .mpg in the PVR directory that was not there before the start. */
      var probes = 0;
      var finder = setInterval(function () {
        pvrNames(function (now) {
          if (!now) { return; }
          for (var n in now) {
            if (!before.hasOwnProperty(n)) {
              rec.file = n;
              clearInterval(finder);
              log("rec: file=" + n + " size=" + now[n]);
              return;
            }
          }
          if (++probes > 20) {
            clearInterval(finder);
            log("rec: no new .mpg appeared within 10s");
          }
        });
      }, 500);

      var ticks = 0, lastStatus = "?";
      rec.timer = setInterval(function () {
        lastStatus = call("Ag_record_getStatus", [h]);
        log("rec: status=" + lastStatus + " t=" + ticks + "s file=" + rec.file);
        if (++ticks >= 12) {
          clearInterval(rec.timer);
          rec.timer = null;
          var stopped = call("Ag_record_stop", [h]);
          log("rec: stop(" + h + ") -> " + stopped);
          report(c, true, "id=" + id + " handle=" + h + " lcn=" + lcn +
                 " file=" + rec.file + " lastStatus=" + lastStatus + " stop=" + stopped);
          rec = { handle: null, id: null, timer: null, file: null };
          cmdBusy = false;
        }
      }, 1000);
    }
  }

  function recStop(c) {
    /* Always stop handle 0 as well: a recording started by an older build may
       not have a handle recorded in this page's memory. */
    var stopped = call("Ag_record_stop", [rec.handle === null ? 0 : rec.handle]);
    if (rec.timer) { clearInterval(rec.timer); rec.timer = null; }
    log("rec: stop(" + (rec.handle === null ? 0 : rec.handle) + ") -> " + stopped +
        " (id was " + rec.id + ")");
    report(c, true, "stop=" + stopped);
    rec = { handle: null, id: null, timer: null, file: null };
    cmdBusy = false;
  }

  /* ---------- streaming (phase 3) --------------------------------------
   * One recording per requested LCN. The daemon cannot start it, so it asks
   * here; the file name is discovered from /api/pvr because the recorder's
   * create() id is not the file number.
   */
  var recs = {};    // lcn -> { handle, id, file }

  function streamStart(c) {
    var lcn = num(c.arg);
    log("stream: start lcn=" + lcn);
    ensurePvr(function (ready) {
      if (!ready) { report(c, false, "pvr not ready"); cmdBusy = false; return; }
      var id = call("Ag_record_create", []);
      if (num(id) <= 0) { report(c, false, "create failed id=" + id); cmdBusy = false; return; }
      var h = call("Ag_record_startByLCNAndID", [lcn, id]);
      if (h === -1 || String(h).indexOf("throw:") === 0) {
        report(c, false, "start failed h=" + h + " id=" + id);
        cmdBusy = false;
        return;
      }
      // Answer as soon as the recorder is running. The daemon runs on this box
      // and watches /mnt/usb1/PVR itself, so waiting here for the file to appear
      // only delays the first byte -- and IPTV scanners give up after 5 seconds.
      recs[lcn] = { handle: h, id: id, file: "" };
      report(c, true, "id=" + id + " handle=" + h + " lcn=" + lcn);
      cmdBusy = false;
    });
  }

  /* The daemon resolves the filename itself (it can see the PVR directory) and
     sends it here, so stopping can still delete the file. */
  /* Stop by the id returned by Ag_record_create, which is the record object
     nexus itself stops (NEXUS_Record_Stop), rather than the value returned by
     startByLCNAndID. */
  function streamStopID(c) {
    var parts = String(c.arg).split("|");
    var lcn = num(parts[0]);
    var id = num(parts[1]);
    var r = recs[lcn];
    if (!id && r) { id = r.id; }
    var stopped = call("Ag_record_stop", [id]);
    delete recs[lcn];
    log("stream: stopid lcn=" + lcn + " id=" + id + " -> " + stopped);
    report(c, true, "stopid=" + stopped);
    cmdBusy = false;
  }

  function setFile(c) {
    var parts = String(c.arg).split("|");
    var lcn = num(parts[0]);
    if (recs[lcn]) { recs[lcn].file = parts[1] || ""; }
    log("stream: lcn=" + lcn + " file=" + (parts[1] || "?"));
    report(c, true, "set file " + (parts[1] || "?"));
    cmdBusy = false;
  }

  function streamStop(c) {
    // The daemon sends "lcn|handle": the handle lets us stop the recorder even
    // if this page's map was cleared by a reload, which used to leave the
    // recorder running until the box ran out of slots.
    var parts = String(c.arg).split("|");
    var lcn = num(parts[0]);
    var r = recs[lcn];
    var handle = parts.length > 1 && parts[1] !== "" ? num(parts[1]) : (r ? r.handle : null);
    if (handle === null || handle === undefined) {
      report(c, true, "no handle for lcn=" + lcn);
      cmdBusy = false;
      return;
    }
    var stopped = call("Ag_record_stop", [handle]);
    delete recs[lcn];
    var file = r ? r.file : "";
    log("stream: stop lcn=" + lcn + " handle=" + handle + " -> " + stopped +
        " (file " + (file || "unknown") + " left for the daemon to delete by index)");
    if (!file) {
      // The daemon deletes the file itself once the stop is acknowledged.
      report(c, true, "stop=" + stopped + " deleted=(daemon)");
      cmdBusy = false;
      return;
    }
    // The daemon removes the file through the vendor PVR index
    // (Ag_playBack_deleteFile). It must not be unlinked here: an unlinked file
    // leaves a stale index entry and the box then reuses the name for the next
    // recording, truncating whatever was there.
    report(c, true, "stop=" + stopped + " file=" + file);
    cmdBusy = false;
  }

  /* ---------- INFO / engineering panel (live TV) ------------------------ */

  function infoCall(fn, args) {
    try {
      if (!p || typeof p[fn] !== "function") { return null; }
      return invoke(fn, args);
    } catch (e) { return null; }
  }

  function infoNowLcn() {
    if (channels[idx] && channels[idx].lcn) { return channels[idx].lcn; }
    if (daemon && daemon.viewing_lcn && daemon.viewing_lcn.lcn) { return daemon.viewing_lcn.lcn; }
    return 0;
  }

  function infoChannelFor(lcn) {
    if (channels[idx] && channels[idx].lcn === lcn) { return channels[idx]; }
    for (var i = 0; i < channels.length; i++) {
      if (channels[i].lcn === lcn) { return channels[i]; }
    }
    if (daemon && daemon.viewing_lcn && daemon.viewing_lcn.lcn === lcn) {
      return { lcn: lcn, name: daemon.viewing_lcn.name || "", freq: 0 };
    }
    if (channels[idx]) { return channels[idx]; }
    return { lcn: lcn, name: "", freq: 0 };
  }

  function infoGetJSON(url, cb) {
    var x = new XMLHttpRequest();
    x.open("GET", url + (url.indexOf("?") < 0 ? "?" : "&") + "t=" + new Date().getTime(), true);
    x.timeout = 4000;
    x.onload = function () {
      if (x.status !== 200) { cb(null); return; }
      var d = null;
      try { d = JSON.parse(x.responseText); } catch (e) { d = null; }
      cb(d);
    };
    x.onerror = x.ontimeout = function () { cb(null); };
    x.send();
  }

  function infoBridge() {
    var b = { video: "", audioN: -1, audioCur: -1, tracks: [], subN: -1,
      sigS: -1, sigQ: -1, adMode: -1, adCheck: -1, stereo: -1, atype: -1 };
    var res = infoCall("Ag_video_getResolution", []);
    if (res !== null) {
      var raw = String(res);
      var m = /(\d+)\s*x\s*(\d+)/i.exec(raw);
      b.video = m ? (m[1] + "\u00d7" + m[2]) : raw;
    }
    var n = infoCall("Ag_audio_getNoOfTrack", []);
    if (n !== null) { b.audioN = num(n); }
    var cur = infoCall("Ag_audio_getTrack", []);
    if (cur !== null) { b.audioCur = num(cur); }
    if (b.audioN > 0) {
      for (var i = 0; i < b.audioN && i < 8; i++) {
        var pid = infoCall("Ag_audio_getPIDByIndex", [i]);
        var lang = infoCall("Ag_audio_getLanguageByIndex", [i]);
        lang = lang === null ? "" : String(lang);
        if (lang === "-1" || lang === "undefined") { lang = ""; }
        b.tracks.push({ pid: pid === null ? -1 : num(pid), lang: lang });
      }
    }
    var st = infoCall("Ag_audio_getStereo", []); if (st !== null) { b.stereo = num(st); }
    var ty = infoCall("Ag_audio_getType", []); if (ty !== null) { b.atype = num(ty); }
    var adm = infoCall("Ag_audio_getAudioDescriptionMode", []); if (adm !== null) { b.adMode = num(adm); }
    var adc = infoCall("Ag_audio_checkAudioDescription", []); if (adc !== null) { b.adCheck = num(adc); }
    var sn = infoCall("Ag_subtitle_getTotalNumber", []); if (sn !== null) { b.subN = num(sn); }
    var ss = infoCall("Ag_dvb_getCurrentSignalStrength", [0]); if (ss !== null) { b.sigS = num(ss); }
    var sq = infoCall("Ag_dvb_getCurrentSignalQuality", [0]); if (sq !== null) { b.sigQ = num(sq); }
    return b;
  }

  function infoFreqMHz(freq) {
    if (!freq) { return "\u2014"; }
    return (freq / 1000).toFixed(3) + " MHz";
  }

  function infoTZ() {
    var off = -new Date().getTimezoneOffset();
    var sign = off >= 0 ? "+" : "-";
    off = Math.abs(off);
    return "UTC" + sign + Math.floor(off / 60) + ":" + p2(off % 60);
  }

  function infoRemain(sec) {
    if (sec <= 0) { return "finishing"; }
    if (sec >= 3600) { return Math.floor(sec / 3600) + "h " + p2(Math.floor((sec % 3600) / 60)) + "m left"; }
    return Math.max(0, Math.ceil(sec / 60)) + " min left";
  }

  function infoAge(at) {
    if (!at) { return ""; }
    var sec = Math.max(0, Math.floor(Date.now() / 1000) - at);
    if (sec < 60) { return sec + "s ago"; }
    if (sec < 3600) { return Math.floor(sec / 60) + "m ago"; }
    return Math.floor(sec / 3600) + "h " + Math.floor((sec % 3600) / 60) + "m ago";
  }

  function infoFind(items, lcn) {
    if (!items) { return null; }
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (it.lcn === lcn || (it.lcns && it.lcns.indexOf(lcn) >= 0)) { return it; }
    }
    return null;
  }

  function infoLoad() {
    var seq = ++infoUi.seq;
    var lcn = infoUi.lcn;
    var ch = infoChannelFor(lcn);
    var freq = ch.freq || 0;
    var bridge = infoBridge();
    var nowSec = Math.floor(Date.now() / 1000);
    var st = { lcn: lcn, name: ch.name || "", freq: freq,
      bridge: bridge, nowDoc: null, gridDoc: null, sigDoc: null };
    var pending = 3;
    function step() {
      pending--;
      if (seq !== infoUi.seq || !infoUi.open) { return; }
      if (pending > 0) { return; }
      var item = infoFind(st.nowDoc && st.nowDoc.items, lcn);
      var row = null, prog = null;
      if (st.gridDoc && st.gridDoc.channels) {
        row = infoFind(st.gridDoc.channels, lcn);
        if (row && row.programmes) {
          for (var i = 0; i < row.programmes.length; i++) {
            var q = row.programmes[i];
            if (q.start <= nowSec && nowSec < q.stop) { prog = q; break; }
          }
          if (!prog && row.programmes.length) {
            prog = row.programmes[0];
            for (var j = 0; j < row.programmes.length; j++) {
              if (row.programmes[j].start <= nowSec) { prog = row.programmes[j]; }
            }
          }
        }
      }
      var mux = null, hist = st.sigDoc && st.sigDoc.history ? st.sigDoc.history : [];
      var range = null, histN = 0;
      if (st.sigDoc && st.sigDoc.muxes) {
        for (var k = 0; k < st.sigDoc.muxes.length; k++) {
          var mm = st.sigDoc.muxes[k];
          if ((freq && mm.freq === freq) || (!freq && mm.lcns && mm.lcns.indexOf(lcn) >= 0)) {
            mux = mm;
            if (!freq) { freq = mm.freq; }
            break;
          }
        }
      }
      if (freq) {
        for (var h = 0; h < hist.length; h++) {
          if (hist[h].freq !== freq || !hist[h].s) { continue; }
          histN++;
          if (!range) { range = { min: hist[h].s, max: hist[h].s }; }
          else {
            if (hist[h].s < range.min) { range.min = hist[h].s; }
            if (hist[h].s > range.max) { range.max = hist[h].s; }
          }
        }
      }
      var d = {
        lcn: lcn,
        name: (item && item.name) || ch.name || "",
        freq: freq,
        muxName: mux ? (mux.name || "") : "",
        muxLock: mux ? mux.lock : null,
        muxAt: mux ? mux.at : 0,
        muxStrength: mux ? mux.strength : -1,
        muxQuality: mux ? mux.quality : -1,
        range: range, histN: histN,
        nowTime: nowSec,
        title: (prog && prog.title) || (item && item.title) || "",
        desc: (prog && prog.desc) || "",
        subtitle: (prog && prog.subtitle) || "",
        episode: (prog && prog.episode) || "",
        rating: (prog && prog.rating) || "",
        start: (prog && prog.start) || (item && item.start) || 0,
        stop: (prog && prog.stop) || (item && item.stop) || 0,
        next: (item && item.next) || "",
        nextStart: (item && item.next_start) || 0,
        source: (item && item.source) || (row && row.source) || "",
        lcns: (item && item.lcns) || null,
        bridge: bridge
      };
      infoUi.data = d;
      infoUi.loadedAt = Date.now();
      renderInfo();
      log("info: loaded lcn=" + lcn + " title=" + (d.title || "?") + " audio=" + bridge.audioN + " sig=" + bridge.sigS);
    }
    infoGetJSON("/api/now", function (d) { st.nowDoc = d; step(); });
    infoGetJSON("/api/guide/grid?start=" + (nowSec - 1800) + "&end=" + (nowSec + 10800),
      function (d) { st.gridDoc = d; step(); });
    infoGetJSON("/api/signal", function (d) { st.sigDoc = d; step(); });
  }

  /* Verified audio codec IDs from Ag_audio_getType() (decoder codec, not DVB stream_type):
     1 = MP2, 4 = AAC-LATM (HE-AAC), 5 = Dolby AC-3. Show names only for known types. */
  function audioTypeLabel(t) {
    switch (num(t)) {
      case 1: return "MP2";
      case 4: return "AAC-LATM";
      case 5: return "AC-3";
      default: return "";
    }
  }

  function audioTypeFull(t) {
    t = num(t);
    if (t < 0) { return "\u2014"; }
    var n = audioTypeLabel(t);
    if (!n) { return "Type " + t; }
    if (t === 4) { return "Type 4 \u00b7 AAC-LATM (HE-AAC)"; }
    return "Type " + t + " \u00b7 " + n;
  }

  function infoTechLine(d) {
    var b = d.bridge || {};
    var parts = [];
    if (b.video) { parts.push(b.video); }
    if (b.audioN > 0) {
      var lang = "";
      if (b.audioCur >= 0 && b.tracks && b.tracks[b.audioCur]) { lang = b.tracks[b.audioCur].lang || ""; }
      var a = b.audioN + " audio track" + (b.audioN === 1 ? "" : "s");
      var meta = [];
      if (lang) { meta.push(lang); }
      var tn = audioTypeLabel(b.atype);
      if (tn) { meta.push(tn); }
      if (meta.length) { a += " (" + meta.join(", ") + ")"; }
      if (b.adCheck > 0) { a += " \u00b7 AD"; }
      parts.push(a);
    }
    var s = b.sigS >= 0 ? b.sigS : b.muxStrength;
    if (s >= 0) { parts.push("Signal " + Math.round(s / 10) + "%"); }
    return parts.length ? parts.join("  \u00b7  ") : "Live TV";
  }

  function infoArtApply(box, img, baseCls) {
    var w = img.naturalWidth || 0, h = img.naturalHeight || 0;
    if (!w || !h) {
      box.className = "ip-art hidden";
      box.style.width = "";
      return;
    }
    var cls = baseCls || "ip-art";
    if (cls.indexOf("logo") >= 0) {
      box.style.width = "";
      box.className = cls;
    } else {
      var aspect = w / h;
      var aw = Math.round(306 * aspect);
      if (aw < 204) { aw = 204; }
      if (aw > 620) { aw = 620; }
      box.style.width = aw + "px";
      box.className = cls + (aw > 214 ? " wide" : "");
    }
    if (box.parentNode) {
      var pn = box.parentNode;
      if (pn.className.indexOf("has-art") < 0) {
        pn.className = (pn.className ? pn.className + " " : "") + "has-art";
      }
    }
  }

  function infoArtHide(box) {
    box.className = "ip-art hidden";
    box.style.width = "";
  }

  function infoPanelRow(k, v, cls) {
    var r = el("div", "ip-row");
    r.appendChild(el("span", "ip-k", k));
    r.appendChild(el("span", "ip-v" + (cls ? " " + cls : ""), v));
    return r;
  }

  function renderInfo() {
    if (mode !== "info" && mode !== "pinfo" && mode !== "iptvinfo") { return; }
    if (infoUi.kind === "play") { renderPlayInfo(); return; }
    if (infoUi.kind === "iptv") { renderIptvInfo(); return; }
    var d = infoUi.data;
    var tsPaused = (ts.mode === "paused");
    var tsSeeking = (ts.seekTarget !== null);
    var tsBehind = (ts.mode === "behind");
    var tsInfo = tsPaused || tsSeeking || tsBehind;
    var tq = tsInfo ? tsPosition() : null;
    var lcn = d ? d.lcn : infoUi.lcn;
    var name = d ? d.name : (infoChannelFor(lcn).name || "");
    var src = d ? d.source : "";
    $("ip-ch").textContent = liveInfoHeaderText();
    var tag = $("ip-tag");
    tag.textContent = infoUi.view ? "ENGINEERING" : "INFO";
    tag.className = "iptag" + (infoUi.view ? " eng" : "");
    $("ip-clock").textContent = localClock(Math.floor(Date.now() / 1000));
    $("infop").className = infoUi.view ? "eng" : "";
    var body = $("ip-body");
    body.className = "";
    body.innerHTML = "";
    var b = d ? (d.bridge || {}) : infoBridge();
    if (!d) {
      body.appendChild(el("div", "ip-title", "Loading\u2026"));
      body.appendChild(el("div", "ip-tech", infoTechLine({ bridge: b })));
      $("ip-foot").textContent = "HDFR " + (daemon.version || "") + "  \u00b7  LIVE";
      $("ip-hint").textContent = tsInfo
        ? (tsPaused
          ? "LEFT/RIGHT: -30/+30 s  \u00b7  OK/PLAY: resume  \u00b7  BACK: hide"
          : "LEFT/RIGHT: -30/+30 s  \u00b7  INFO: engineering  \u00b7  BACK: close")
        : (infoUi.view
          ? "INFO: close  \u00b7  BACK: close"
          : "INFO: engineering  \u00b7  BACK: close");
      return;
    }
    if (!infoUi.view) {
      var nowSec = Math.floor(Date.now() / 1000);
      var ipArt = el("div", "ip-art hidden"), ipArtImg = document.createElement("img");
      ipArtImg.alt = "";
      ipArtImg.onload = function () { infoArtApply(ipArt, ipArtImg, "ip-art"); };
      ipArtImg.onerror = function () { infoArtHide(ipArt); };
      ipArt.appendChild(ipArtImg);
      var ipArtURL = artURLFor(d.title);
      if (ipArtURL) { ipArtImg.src = ipArtURL; }
      body.appendChild(ipArt);
      body.appendChild(el("div", "ip-title", d.title || "No programme guide information"));
      var m = el("div", "ip-meta");
      if (tsInfo) {
        var stEl = el("b", tsPaused ? "ip-paused" : "", tsPaused ? "Paused" : (tsSeeking ? "Seeking" : "Behind live"));
        stEl.id = "ip-ts-state";
        m.appendChild(stEl);
        var spEl = el("span", "", " " + tsFmt(tq.pos) + " / " + tsFmt(tq.rec) +
          "  \u00b7  " + tsFmt(tq.behind) + " behind live");
        spEl.id = "ip-ts-pos";
        m.appendChild(spEl);
        if (d.start && d.stop) { m.appendChild(document.createTextNode("  \u00b7  " + localClock(d.start) + " \u2013 " + localClock(d.stop))); }
      } else if (d.start && d.stop) {
        m.appendChild(el("b", "", localClock(d.start) + " \u2013 " + localClock(d.stop)));
        m.appendChild(document.createTextNode("  \u00b7  " + infoRemain(d.stop - nowSec)));
      }
      var ep = [d.episode, d.subtitle].filter(Boolean).join(" \u00b7 ");
      if (ep) { m.appendChild(document.createTextNode("  \u00b7  " + ep)); }
      if (d.rating) { m.appendChild(document.createTextNode("  \u00b7  " + d.rating)); }
      body.appendChild(m);
      if (tsInfo || (d.start && d.stop > d.start)) {
        var bar = el("div", "ip-bar");
        var fill = el("i", "");
        var pct = tsInfo
          ? (tq.rec > 0 ? Math.max(0, Math.min(100, (tq.pos / tq.rec) * 100)) : 0)
          : Math.max(0, Math.min(100, (nowSec - d.start) / (d.stop - d.start) * 100));
        fill.style.width = pct.toFixed(1) + "%";
        if (tsInfo) { fill.id = "ip-ts-fill"; }
        bar.appendChild(fill);
        body.appendChild(bar);
      }
      if (d.desc) { body.appendChild(el("div", "ip-desc", d.desc)); }
      if (d.next) {
        body.appendChild(el("div", "ip-next", "Next " + (d.nextStart ? localClock(d.nextStart) + " \u00b7 " : "") + d.next));
      }
      body.appendChild(el("div", "ip-tech", infoTechLine(d)));
      $("ip-foot").textContent = "HDFR " + (daemon.version || "") + "  \u00b7  LIVE";
      $("ip-hint").textContent = tsInfo
        ? (tsPaused
          ? "LEFT/RIGHT: -30/+30 s  \u00b7  OK/PLAY: resume  \u00b7  BACK: hide"
          : "LEFT/RIGHT: -30/+30 s  \u00b7  INFO: engineering  \u00b7  BACK: close")
        : "INFO: engineering  \u00b7  BACK: close";
      return;
    }

    /* Engineering view: three compact columns. */
    var audioSel = infoUi.audioSel;
    if (b.audioN > 0) {
      if (audioSel < 0 || audioSel >= b.audioN) {
        audioSel = b.audioCur >= 0 ? b.audioCur : 0;
        infoUi.audioSel = audioSel;
      }
    } else {
      audioSel = -1;
      infoUi.audioSel = -1;
    }
    var eng = el("div", "ip-eng");
    var c1 = el("div", "ip-ecol"), c2 = el("div", "ip-ecol"), c3 = el("div", "ip-ecol");
    var gm = (daemon.guide && daemon.guide.mode) ? String(daemon.guide.mode).toUpperCase() : "?";
    if (d.source === "eit") { gm += " \u2192 EIT fallback"; }
    var sNow = b.sigS >= 0 ? b.sigS : d.muxStrength;
    c1.appendChild(el("div", "ip-sec", "Channel"));
    c1.appendChild(infoPanelRow("LCN", String(d.lcn) + (d.lcns && d.lcns.length > 1 ? "  /  " + d.lcns.join(", ") : ""), "green"));
    c1.appendChild(infoPanelRow("Mux", (d.muxName ? d.muxName + "  \u00b7  " : "") + infoFreqMHz(d.freq)));
    c1.appendChild(infoPanelRow("Guide", gm + (daemon.guide && daemon.guide.age_hours ? "  \u00b7  " + daemon.guide.age_hours + "h" : "")));
    c1.appendChild(el("div", "ip-sec sp", "Signal"));
    if (sNow >= 0) {
      c1.appendChild(infoPanelRow("Level", sNow + " / 1000  (" + Math.round(sNow / 10) + "%)", "green"));
    } else {
      c1.appendChild(infoPanelRow("Level", "\u2014", "dim"));
    }
    c1.appendChild(infoPanelRow("Quality", b.sigQ >= 0 ? String(b.sigQ) : (d.muxQuality >= 0 ? String(d.muxQuality) : "\u2014")));
    c1.appendChild(infoPanelRow("Lock", d.muxLock === null || d.muxLock === undefined ? "\u2014" : (d.muxLock ? "yes" : "NO")));
    if (d.muxStrength >= 0) {
      c1.appendChild(infoPanelRow("Sweep", d.muxStrength + "  \u00b7  " + localClock(d.muxAt || 0) + (d.muxAt ? "  (" + infoAge(d.muxAt) + ")" : "")));
    } else {
      c1.appendChild(infoPanelRow("Sweep", "\u2014", "dim"));
    }
    if (d.range) {
      c1.appendChild(infoPanelRow("Range", d.range.min + "\u2013" + d.range.max + "  \u00b7  " + d.histN + " samples", "dim"));
    }

    c2.appendChild(el("div", "ip-sec", "Streams"));
    c2.appendChild(infoPanelRow("Video", b.video || "\u2014"));
    c2.appendChild(infoPanelRow("Audio", b.audioN > 0 ? b.audioN + " track" + (b.audioN === 1 ? "" : "s") + "  \u00b7  current #" + (b.audioCur + 1) : (b.audioN >= 0 ? "none" : "\u2014")));
    if (b.tracks && b.tracks.length) {
      for (var ti = 0; ti < b.tracks.length; ti++) {
        var tr = b.tracks[ti];
        var isCurTrack = ti === b.audioCur;
        var isSelTrack = b.audioN > 1 && ti === audioSel;
        var line = (isCurTrack ? "\u25b6 " : (isSelTrack ? "\u25b8 " : "  ")) + "#" + (ti + 1) + "  " +
          (tr.lang || "?") + "  \u00b7  PID " + tr.pid;
        c2.appendChild(el("div", "ip-track" + (isCurTrack ? " cur" : "") + (isSelTrack ? " sel" : ""), line));
      }
      if (b.audioN > 1) {
        c2.appendChild(el("div", "ip-sub ip-audiohint", "UP/DOWN select  \u00b7  OK switch"));
      }
    }
    c2.appendChild(infoPanelRow("Audio AD", b.adCheck > 0 ? "available" + (b.adMode > 0 ? "  \u00b7  mode " + b.adMode : "") : (b.adCheck === 0 ? "none" : "\u2014"),
      b.adCheck > 0 ? "amber" : "dim"));
    c2.appendChild(infoPanelRow("Subs", b.subN >= 0 ? b.subN + " DVB track" + (b.subN === 1 ? "" : "s") : "n/a", b.subN >= 0 ? "" : "dim"));
    c2.appendChild(infoPanelRow("Stereo/type", b.stereo >= 0 || b.atype >= 0
      ? ((b.stereo >= 0 ? b.stereo : "?") + " / " + audioTypeFull(b.atype))
      : "\u2014", "dim"));

    c3.appendChild(el("div", "ip-sec", "Programme"));
    c3.appendChild(infoPanelRow("Title", d.title || "\u2014"));
    c3.appendChild(infoPanelRow("Time", d.start && d.stop ? localClock(d.start) + " \u2013 " + localClock(d.stop) : "\u2014"));
    c3.appendChild(infoPanelRow("Left", d.stop ? infoRemain(d.stop - Math.floor(Date.now() / 1000)) : "\u2014"));
    var ep2 = [d.episode, d.subtitle, d.rating].filter(Boolean).join(" \u00b7 ");
    c3.appendChild(infoPanelRow("Details", ep2 || "\u2014", ep2 ? "" : "dim"));
    c3.appendChild(infoPanelRow("Next", d.nextStart ? localClock(d.nextStart) + "  " + (d.next || "") : (d.next || "\u2014"), d.next ? "" : "dim"));
    if (tsInfo) {
      c3.appendChild(el("div", "ip-sec sp", "Timeshift"));
      c3.appendChild(infoPanelRow("State", tsPaused ? "PAUSED" : (tsSeeking ? "SEEKING" : "BEHIND LIVE"), tsPaused ? "amber" : "green"));
      c3.appendChild(infoPanelRow("Position", tsFmt(tq.pos) + " / " + tsFmt(tq.rec)));
      c3.appendChild(infoPanelRow("Behind", tsFmt(tq.behind)));
    }
    c3.appendChild(el("div", "ip-sec sp", "Timing / system"));
    c3.appendChild(infoPanelRow("Clock", localDateLabel(Math.floor(Date.now() / 1000)) + "  " + localClock(Math.floor(Date.now() / 1000)) + "  " + infoTZ(), "green"));
    c3.appendChild(infoPanelRow("HDFR", (daemon.version || "?") + "  \u00b7  " + (daemon.engine || "?")));
    c3.appendChild(infoPanelRow("Tuners", (daemon.tuner_count || "?") + " max  \u00b7  live tuner 1", "dim"));

    eng.appendChild(c1); eng.appendChild(c2); eng.appendChild(c3);
    body.appendChild(eng);
    var foot = "HDFR " + (daemon.version || "") + "  \u00b7  " + infoTZ();
    if (infoUi.note) { foot = infoUi.note + "  \u00b7  " + foot; }
    $("ip-foot").textContent = foot;
    if (tsInfo) {
      $("ip-hint").textContent = tsPaused
        ? (b.audioN > 1
          ? "UP/DOWN: audio  \u00b7  OK: switch  \u00b7  PLAY: resume  \u00b7  INFO: close"
          : "PLAY: resume  \u00b7  INFO: close  \u00b7  BACK: hide")
        : "LEFT/RIGHT: -30/+30 s  \u00b7  INFO: close  \u00b7  BACK: close";
    } else {
      $("ip-hint").textContent = b.audioN > 1
        ? "UP/DOWN: audio  \u00b7  OK: switch  \u00b7  INFO: close  \u00b7  BACK: close"
        : "INFO: close  \u00b7  BACK: close";
    }
  }

  function infoApplyAudio(idx) {
    var b = infoUi.data && infoUi.data.bridge;
    if (!b || b.audioN <= 1 || idx < 0 || idx >= b.audioN) { return; }
    var r = infoCall("Ag_audio_setTrackByIndex", [idx]);
    var cur = infoCall("Ag_audio_getTrack", []);
    cur = cur === null ? -1 : num(cur);
    if (cur !== idx) {
      log("info: audio switch failed idx=" + idx + " set=" + r + " cur=" + cur);
      infoUi.note = "Audio switch failed";
      renderInfo();
      return;
    }
    infoUi.data.bridge = infoBridge();
    var nb = infoUi.data.bridge;
    var tr = (nb.tracks && nb.tracks[idx]) ? nb.tracks[idx] : null;
    infoUi.note = "Audio track #" + (idx + 1) + (tr && tr.pid >= 0 ? " \u00b7 PID " + tr.pid : "");
    infoUi.audioSel = idx;
    log("info: audio track -> #" + (idx + 1) + " (set=" + r + " cur=" + cur + ")");
    renderInfo();
    infoArmTimer();
  }

  /* ---------- Info over recording playback ------------------------------ */

  function playInfoStreamParts(st) {
    if (!st || !st.length) { return []; }
    var v = [], a = [], s = [];
    for (var i = 0; i < st.length; i++) {
      var x = st[i];
      if (x.kind === "video") { v.push(x.codec); }
      else if (x.kind === "audio") { a.push(x.codec); }
      else if (x.kind === "subtitle") { s.push(x.codec + (x.page ? " " + x.page : "")); }
    }
    var parts = [];
    if (v.length) { parts.push(v.join(" + ")); }
    if (a.length) { parts.push(a.join(" + ")); }
    if (s.length) { parts.push(s.join(" + ")); }
    return parts;
  }

  function playAvgBitrate(size, dur) {
    if (!size || !dur || dur <= 0) { return ""; }
    var mbps = (size * 8) / dur / 1000000;
    return (mbps >= 10 ? mbps.toFixed(0) : mbps.toFixed(1)) + " Mb/s avg";
  }

  function playInfoHeaderText() {
    var r = infoUi.rec || {};
    var lcn = r.lcn || pb.lcn || 0;
    var name = r.channel || pb.channel || "";
    var paused = (pb.mode === "paused");
    var seeking = (pb.seekTarget !== null);
    return "RECORDING" + (lcn ? "  \u00b7  CH " + lcn + (name ? " \u00b7 " + name : "") : (name ? "  \u00b7  " + name : "")) +
      (paused ? "  \u00b7  PAUSED" : (seeking ? "  \u00b7  SEEKING" : ""));
  }

  /* In-place playback Info updates (position text + playback location bar) so
     the window does not rebuild/flash while the every-second tick runs. */
  function updatePlayInfo() {
    if (mode !== "pinfo" || infoUi.kind !== "play" || infoUi.view) { return; }
    var posEl = $("ip-pb-pos"), fillEl = $("ip-pb-fill"), stEl = $("ip-pb-state");
    if (!posEl && !fillEl) { return; }
    var r = infoUi.rec || {};
    var pos = num(pbDisplayPos());
    var total = pb.total > 0 ? pb.total : num(r.duration);
    var left = Math.max(0, total - pos);
    var paused = (pb.mode === "paused");
    var seeking = (pb.seekTarget !== null);
    $("ip-ch").textContent = playInfoHeaderText();
    if (stEl) {
      stEl.className = paused ? "ip-paused" : "";
      stEl.textContent = paused ? "Paused" : (seeking ? "Seeking" : "Playing");
    }
    if (posEl) { posEl.textContent = " " + pbFmt(pos) + (total > 0 ? " / " + pbFmt(total) : ""); }
    var leftEl = $("ip-pb-left");
    if (leftEl && total > 0) { leftEl.textContent = "  \u00b7  " + (left > 0 ? pbFmt(left) + " left" : "at end"); }
    var endsEl = $("ip-pb-ends");
    if (endsEl) {
      var ends = pbEndsAt(pos);
      endsEl.textContent = (ends && !paused) ? ("  \u00b7  Ends " + localClock(ends)) : "";
    }
    if (fillEl) {
      fillEl.style.width = (total > 0 ? Math.max(0, Math.min(100, (pos / total) * 100)) : 0).toFixed(1) + "%";
    }
    $("ip-hint").textContent = paused
      ? "LEFT/RIGHT: -30/+30 s  \u00b7  OK/PLAY: resume  \u00b7  BACK: hide"
      : "LEFT/RIGHT: -30/+30 s  \u00b7  OK/PLAY: pause  \u00b7  INFO: engineering  \u00b7  BACK: close";
  }

  function renderPlayInfo() {
    var r = infoUi.rec || {};
    var lcn = r.lcn || pb.lcn || 0;
    var name = r.channel || pb.channel || "";
    var title = r.title || pb.title || "Recording";
    var pos = num(pbDisplayPos());
    var total = pb.total > 0 ? pb.total : num(r.duration);
    var left = Math.max(0, total - pos);
    var paused = (pb.mode === "paused");
    var seeking = (pb.seekTarget !== null);
    var stT = r.started_at || r.start || 0;
    var enT = r.end || r.stop || 0;
    $("ip-ch").textContent = playInfoHeaderText();
    var tag = $("ip-tag");
    tag.textContent = infoUi.view ? "ENGINEERING" : "INFO";
    tag.className = "iptag" + (infoUi.view ? " eng" : "");
    $("ip-clock").textContent = localClock(Math.floor(Date.now() / 1000));
    $("infop").className = infoUi.view ? "eng" : "";
    var body = $("ip-body");
    body.className = "rec-info";
    body.innerHTML = "";
    var size = num(infoUi.rec && infoUi.rec.size ? infoUi.rec.size : 0);
    var sparts = playInfoStreamParts(infoUi.streams);
    var bitrate = playAvgBitrate(size, total);

    if (!infoUi.view) {
      var ipArtURL = artURLFor(title);
      if (ipArtURL) {
        var ipArt = el("div", "ip-art hidden"), ipArtImg = document.createElement("img");
        ipArtImg.alt = "";
        ipArtImg.onload = function () { infoArtApply(ipArt, ipArtImg, "ip-art"); };
        ipArtImg.onerror = function () { infoArtHide(ipArt); };
        ipArtImg.src = ipArtURL;
        ipArt.appendChild(ipArtImg);
        body.appendChild(ipArt);
      }
      body.appendChild(el("div", "ip-title", title));
      var m = el("div", "ip-meta");
      if (stT) {
        m.appendChild(el("b", "", localDateLabel(stT) + (enT ? " \u00b7 " + localClock(stT) + " \u2013 " + localClock(enT) : " \u00b7 " + localClock(stT))));
        m.appendChild(document.createTextNode("  \u00b7  "));
      }
      var stEl = el("b", paused ? "ip-paused" : "", paused ? "Paused" : (seeking ? "Seeking" : "Playing"));
      stEl.id = "ip-pb-state";
      m.appendChild(stEl);
      var posEl = el("span", "", " " + pbFmt(pos) + (total > 0 ? " / " + pbFmt(total) : ""));
      posEl.id = "ip-pb-pos";
      m.appendChild(posEl);
      if (total > 0) {
        var leftEl = el("span", "", "  \u00b7  " + (left > 0 ? pbFmt(left) + " left" : "at end"));
        leftEl.id = "ip-pb-left";
        m.appendChild(leftEl);
        var ends = pbEndsAt(pos);
        if (ends && !paused) {
          var endsEl = el("span", "", "  \u00b7  Ends " + localClock(ends));
          endsEl.id = "ip-pb-ends";
          m.appendChild(endsEl);
        }
      }
      body.appendChild(m);
      if (total > 0) {
        var bar = el("div", "ip-bar");
        var fill = el("i", "");
        fill.id = "ip-pb-fill";
        fill.style.width = Math.max(0, Math.min(100, (pos / total) * 100)).toFixed(1) + "%";
        bar.appendChild(fill);
        body.appendChild(bar);
      }
      body.appendChild(el("div", "ip-desc", r.desc || "No description saved for this recording."));
      var tech = [];
      if (sparts.length) { tech.push(sparts.join("  \u00b7  ")); }
      if (size) { tech.push(recSize(size)); }
      if (bitrate) { tech.push(bitrate); }
      if (!tech.length) { tech.push("Saved recording"); }
      body.appendChild(el("div", "ip-tech", tech.join("  \u00b7  ")));
      $("ip-foot").textContent = "HDFR " + (daemon.version || "") + "  \u00b7  PLAYBACK";
      $("ip-hint").textContent = paused
        ? "LEFT/RIGHT: -30/+30 s  \u00b7  OK/PLAY: resume  \u00b7  BACK: hide"
        : "LEFT/RIGHT: -30/+30 s  \u00b7  OK/PLAY: pause  \u00b7  INFO: engineering  \u00b7  BACK: close";
      return;
    }

    var eng = el("div", "ip-eng");
    var c1 = el("div", "ip-ecol"), c2 = el("div", "ip-ecol"), c3 = el("div", "ip-ecol");
    c1.appendChild(el("div", "ip-sec", "Recording"));
    c1.appendChild(infoPanelRow("Channel", (lcn ? "CH " + lcn : "\u2014") + (name ? "  \u00b7  " + name : ""), "green"));
    c1.appendChild(infoPanelRow("Status", (r.status || "playing").toUpperCase() + (r.watched ? "  \u00b7  watched" : "")));
    if (stT) { c1.appendChild(infoPanelRow("Started", localDateLabel(stT) + "  " + localClock(stT))); }
    if (enT) { c1.appendChild(infoPanelRow("Ended", localClock(enT))); }
    if (total > 0) { c1.appendChild(infoPanelRow("Duration", pbFmt(total))); }
    if (size) { c1.appendChild(infoPanelRow("File size", recSize(size))); }
    if (bitrate) { c1.appendChild(infoPanelRow("Average", bitrate)); }
    if (r.id) { c1.appendChild(infoPanelRow("ID", r.id, "dim")); }
    if (r.file) { c1.appendChild(infoPanelRow("File", r.file, "dim")); }

    c2.appendChild(el("div", "ip-sec", "Streams"));
    if (infoUi.streamErr) {
      c2.appendChild(infoPanelRow("Scan", infoUi.streamErr, "amber"));
    } else if (!infoUi.streams) {
      c2.appendChild(infoPanelRow("Scan", "reading file\u2026", "dim"));
    } else if (!infoUi.streams.length) {
      c2.appendChild(infoPanelRow("Streams", "none found", "dim"));
    } else {
      var vn = 0, an = 0, sn = 0, on = 0;
      for (var i = 0; i < infoUi.streams.length; i++) {
        var st = infoUi.streams[i];
        var lbl = "OTHER";
        if (st.kind === "video") { lbl = vn ? "VIDEO " + (vn + 1) : "VIDEO"; vn++; }
        else if (st.kind === "audio") { lbl = "AUDIO " + (an + 1); an++; }
        else if (st.kind === "subtitle") { lbl = sn ? "SUBS " + (sn + 1) : "SUBS"; sn++; }
        else { lbl = "DATA " + (on + 1); on++; }
        var val = (st.codec || "?") + (st.language ? "  \u00b7  " + st.language : "") +
          (st.page ? "  " + st.page : "") + "  \u00b7  PID " + (st.hex || st.pid) +
          (st.stream_type ? "  \u00b7  st " + st.stream_type : "");
        c2.appendChild(infoPanelRow(lbl, val));
      }
      c2.appendChild(el("div", "ip-sub", infoUi.streams.length + " streams  \u00b7  MPEG-TS"));
    }

    c3.appendChild(el("div", "ip-sec", "Playback / system"));
    c3.appendChild(infoPanelRow("State", paused ? "PAUSED" : "PLAYING", paused ? "amber" : "green"));
    c3.appendChild(infoPanelRow("Position", pbFmt(pos) + (total > 0 ? " / " + pbFmt(total) : "")));
    if (total > 0) { c3.appendChild(infoPanelRow("Left", left > 0 ? pbFmt(left) : "at end")); }
    var ends2 = pbEndsAt(pos);
    if (ends2) { c3.appendChild(infoPanelRow("Ends", paused ? "paused at " + localClock(pb.pausedAt || 0) : localClock(ends2))); }
    c3.appendChild(infoPanelRow("Clock", localDateLabel(Math.floor(Date.now() / 1000)) + "  " + localClock(Math.floor(Date.now() / 1000)) + "  " + infoTZ(), "green"));
    c3.appendChild(infoPanelRow("HDFR", (daemon.version || "?") + "  \u00b7  " + (daemon.engine || "?")));
    c3.appendChild(infoPanelRow("Source", "saved recording (local)", "dim"));
    eng.appendChild(c1); eng.appendChild(c2); eng.appendChild(c3);
    body.appendChild(eng);
    $("ip-foot").textContent = "HDFR " + (daemon.version || "") + "  \u00b7  " + infoTZ();
    $("ip-hint").textContent = "INFO: close  \u00b7  " + (paused ? "PLAY: resume  \u00b7  BACK: hide" : "BACK: close");
  }

  function openPlayInfo() {
    if (mode !== "play" || !pb.active || !pb.id) { return; }
    hideOsd(); hideMsg(); hideTsOsd();
    infoUi.open = true;
    infoUi.kind = "play";
    infoUi.view = 0;
    infoUi.note = "";
    infoUi.lcn = pb.lcn || 0;
    infoUi.data = null;
    infoUi.rec = null;
    for (var ci = 0; ci < recUi.items.length; ci++) {
      if (recUi.items[ci].id === pb.id) { infoUi.rec = recUi.items[ci]; break; }
    }
    infoUi.streams = null;
    infoUi.streamErr = "";
    infoUi.playId = pb.id;
    infoUi.pausedWas = false;
    infoUi.seq++;
    var seq = infoUi.seq;
    mode = "pinfo";
    $("infop").className = "";
    renderInfo();
    infoArmTimer();
    infoStartTick();
    log("pinfo: open id=" + pb.id + " title=" + JSON.stringify(pb.title || ""));
    var pending = 2;
    function step() {
      pending--;
      if (seq !== infoUi.seq || !infoUi.open || mode !== "pinfo") { return; }
      if (pending > 0) { return; }
      renderInfo();
      log("pinfo: loaded id=" + infoUi.playId + " streams=" + (infoUi.streams ? infoUi.streams.length : 0) + (infoUi.streamErr ? " err=" + infoUi.streamErr : ""));
    }
    infoGetJSON("/api/recordings", function (d) {
      if (d && d.recordings) {
        for (var i = 0; i < d.recordings.length; i++) {
          if (d.recordings[i].id === pb.id) { infoUi.rec = d.recordings[i]; break; }
        }
      }
      step();
    });
    infoGetJSON("/api/recording/info?id=" + encodeURIComponent(pb.id), function (d) {
      if (d) {
        if (d.streams) { infoUi.streams = d.streams; }
        if (d.error) { infoUi.streamErr = d.error; }
        if (!d.streams && !d.error) { infoUi.streamErr = "no stream data"; }
      } else {
        infoUi.streamErr = "probe unavailable";
      }
      step();
    });
  }

  /* ---------- Internet TV Info overlay ----------------------------------- */

  function iptvInfoBodyClass(on) {
    var c = " " + String(document.body.className || "") + " ";
    if (on) {
      if (c.indexOf(" iptv-info ") < 0) {
        document.body.className = (document.body.className ? document.body.className + " " : "") + "iptv-info";
      }
    } else if (c.indexOf(" iptv-info ") >= 0) {
      document.body.className = c.replace(" iptv-info ", " ").replace(/^\s+|\s+$/g, "");
    }
  }

  /* The HTML <video> overlay sits at z-index 200 above #stage (0), so toasts
     and other stage UI must raise #stage above it while IPTV video is shown.
     Info already does this with iptv-info (z-index 300). */
  function iptvVideoBodyClass(on) {
    var c = " " + String(document.body.className || "") + " ";
    if (on) {
      if (c.indexOf(" iptv-video ") < 0) {
        document.body.className = (document.body.className ? document.body.className + " " : "") + "iptv-video";
      }
    } else if (c.indexOf(" iptv-video ") >= 0) {
      document.body.className = c.replace(" iptv-video ", " ").replace(/^\s+|\s+$/g, "");
    }
  }

  function iptvVideoStats() {
    var v = $("iptvvideo");
    var out = { rs: -1, w: 0, h: 0, ct: 0, buf: 0, paused: false, err: "" };
    try {
      if (v) {
        out.rs = v.readyState;
        out.w = v.videoWidth || 0;
        out.h = v.videoHeight || 0;
        out.ct = v.currentTime || 0;
        out.paused = !!v.paused;
        if (v.buffered && v.buffered.length) {
          var end = v.buffered.end(v.buffered.length - 1);
          out.buf = Math.max(0, end - out.ct);
        }
        if (v.error) { out.err = "code " + v.error.code; }
      }
    } catch (e) { }
    return out;
  }

  function iptvReadyLabel(rs) {
    switch (rs) {
      case 0: return "nothing";
      case 1: return "metadata";
      case 2: return "loading";
      case 3: return "future data";
      case 4: return "enough data";
    }
    return "?";
  }

  function iptvStreamHost(raw) {
    var m = String(raw || "").match(/^[a-z]+:\/\/([^\/?#]+)/i);
    return m ? m[1] : "";
  }

  function iptvTimeFmt(sec) {
    sec = Math.max(0, Math.floor(num(sec)));
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return (h ? (h + ":") : "") + (h && m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s;
  }

  function iptvHlsLevelLabel() {
    try {
      if (iptvUi.hls && iptvUi.hls.levels && iptvUi.hls.levels.length) {
        var lv = iptvUi.hls.currentLevel;
        if (lv >= 0 && iptvUi.hls.levels[lv] && iptvUi.hls.levels[lv].height) {
          return iptvUi.hls.levels.length + "  \u00b7  " + iptvUi.hls.levels[lv].height + "p";
        }
        return iptvUi.hls.levels.length + "  \u00b7  auto";
      }
    } catch (e) { }
    return "\u2014";
  }

  function iptvInfoTechLine(ch, st) {
    var parts = [];
    if (st.w && st.h) { parts.push(st.w + "\u00d7" + st.h); }
    if (ch.quality) { parts.push(ch.quality); }
    parts.push(iptvStreamKind(ch));
    if (st.buf > 0) { parts.push("Buffer " + st.buf.toFixed(1) + "s"); }
    if (ch.user_agent) { parts.push("custom UA"); }
    if (iptvUi.retries) { parts.push("retries " + iptvUi.retries); }
    return parts.join("  \u00b7  ");
  }

  function renderIptvInfo() {
    if (mode !== "iptvinfo") { return; }
    var ch = infoUi.iptvCh || iptvUi.ch || {};
    var playlist = infoUi.iptvPlaylist || "";
    var st = iptvVideoStats();
    var nowSec = Math.floor(Date.now() / 1000);
    var showRing = !iptvUi.tsDenied && !iptvUi.directFallback &&
      (iptvUi.paused || !!iptvUi.tsStatus);
    $("ip-ch").textContent = "INTERNET TV  \u00b7  " + (ch.name || "Stream") + (iptvUi.paused ? "  \u00b7  PAUSED" : "");
    var tag = $("ip-tag");
    tag.textContent = infoUi.view ? "ENGINEERING" : "INFO";
    tag.className = "iptag" + (infoUi.view ? " eng" : "");
    $("ip-clock").textContent = localClock(nowSec);
    $("infop").className = infoUi.view ? "eng" : "";
    var body = $("ip-body");
    body.className = "";
    body.innerHTML = "";

    if (!infoUi.view) {
      var ipArt = el("div", "ip-art hidden"), ipArtImg = document.createElement("img");
      ipArtImg.alt = "";
      var ipArtGen = "/api/artwork?show=" + encodeURIComponent(ch.name || "Internet TV") + "&gen=1";
      var artURL = ch.logo_cache || ch.logo || "";
      var artUsingLogo = !!artURL;
      ipArtImg.onload = function () {
        if (artUsingLogo) { ipArt.style.width = ""; ipArt.className = "ip-art logo"; body.className = "has-art"; }
        else { infoArtApply(ipArt, ipArtImg, "ip-art"); }
      };
      ipArtImg.onerror = function () {
        if (artUsingLogo) {
          artUsingLogo = false;
          infoArtHide(ipArt);
          ipArtImg.src = ipArtGen;
          return;
        }
        infoArtHide(ipArt);
      };
      ipArtImg.src = artURL || ipArtGen;
      ipArt.appendChild(ipArtImg);
      body.appendChild(ipArt);
      body.appendChild(el("div", "ip-title", ch.name || "Internet TV"));
      var m = el("div", "ip-meta");
      if (iptvUi.paused) {
        m.appendChild(el("b", "ip-paused", "Paused"));
        if (ch.quality) { m.appendChild(document.createTextNode("  \u00b7  " + ch.quality)); }
        if (ch.group) { m.appendChild(document.createTextNode("  \u00b7  " + ch.group)); }
      } else {
        m.appendChild(el("b", "", "LIVE IPTV"));
        if (ch.quality) { m.appendChild(document.createTextNode("  \u00b7  " + ch.quality)); }
        m.appendChild(document.createTextNode("  \u00b7  " + iptvStreamKind(ch)));
        if (ch.group) { m.appendChild(document.createTextNode("  \u00b7  " + ch.group)); }
        if (showRing) {
          var offNow = iptvPlayheadOffset();
          if (offNow > 0) { m.appendChild(document.createTextNode("  \u00b7  " + iptvTimeFmt(offNow) + " behind live")); }
        }
      }
      body.appendChild(m);
      if (infoUi.iptvNow && infoUi.iptvNow.title) {
        var nrow = el("div", "ip-programme");
        nrow.appendChild(el("b", "", "NOW  "));
        nrow.appendChild(document.createTextNode(iptvProgFull(infoUi.iptvNow) + "  \u00b7  " +
          localClock(infoUi.iptvNow.start) + " \u2013 " + localClock(infoUi.iptvNow.stop)));
        body.appendChild(nrow);
      }
      if (showRing) {
        var ring = iptvRingFill();
        var ringRow = el("div", "ip-bufrow");
        ringRow.appendChild(el("span", "ip-buflab", "Ring fill"));
        var rpos = el("span", "ip-bufval", iptvTimeFmt(ring.sec) + " / " + iptvTimeFmt(ring.max));
        rpos.id = "ip-ring-pos";
        ringRow.appendChild(rpos);
        body.appendChild(ringRow);
        var rbar = el("div", "ip-bar ring");
        var rfill = el("i", "");
        rfill.id = "ip-ring-fill";
        rfill.style.width = (ring.sec / ring.max * 100).toFixed(1) + "%";
        rbar.appendChild(rfill);
        var rmark = el("span", "ip-ring-mark");
        rmark.id = "ip-ring-mark";
        rbar.appendChild(rmark);
        body.appendChild(rbar);
        body.appendChild(el("div", "ip-next", iptvUi.paused
          ? "White marker is the playhead \u00b7 auto-resume at live when it reaches the oldest edge"
          : "White marker is the playhead \u00b7 LEFT/RIGHT: -30/+30 s"));
        iptvUpdatePauseBar();
      }
      if (st.w && st.h) {
        body.appendChild(el("div", "ip-next", "Picture  " + st.w + "\u00d7" + st.h));
      }
      var descParts = [];
      if (playlist) { descParts.push("Playlist: " + playlist); }
      descParts.push(ch.user_agent ? "Custom user-agent" : "Default browser user-agent");
      if (ch.geo_blocked) { descParts.push("Marked geo-blocked"); }
      if (ch.not_247) { descParts.push("Marked not 24/7"); }
      body.appendChild(el("div", "ip-desc", descParts.join("  \u00b7  ")));
      $("ip-foot").textContent = "HDFR " + (daemon.version || "") + "  \u00b7  INTERNET TV";
      $("ip-hint").textContent = iptvUi.paused
        ? "LEFT/RIGHT: -30/+30 s  \u00b7  OK/PLAY: resume  \u00b7  STOP: stop  \u00b7  BACK: close"
        : (showRing
          ? "LEFT/RIGHT: -30/+30 s  \u00b7  INFO: engineering  \u00b7  BACK: close"
          : "INFO: engineering  \u00b7  BACK: close");
      return;
    }

    var eng = el("div", "ip-eng");
    var c1 = el("div", "ip-ecol"), c2 = el("div", "ip-ecol"), c3 = el("div", "ip-ecol");
    c1.appendChild(el("div", "ip-sec", "Stream"));
    c1.appendChild(infoPanelRow("Playlist", playlist || "\u2014", "green"));
    c1.appendChild(infoPanelRow("Channel", ch.name || "\u2014", "green"));
    c1.appendChild(infoPanelRow("Programme", (infoUi.iptvNow && infoUi.iptvNow.title) ? (iptvProgFull(infoUi.iptvNow) + "  \u00b7  " + localClock(infoUi.iptvNow.start) + " \u2013 " + localClock(infoUi.iptvNow.stop)) : "\u2014", infoUi.iptvNow ? "green" : "dim"));
    c1.appendChild(infoPanelRow("Group", ch.group || "\u2014"));
    c1.appendChild(infoPanelRow("Quality", ch.quality || "unknown"));
    c1.appendChild(infoPanelRow("Type", iptvStreamKind(ch) === "HLS" ? "HLS via hls.js" : "Direct stream"));
    var flags = [];
    if (ch.geo_blocked) { flags.push("geo-blocked"); }
    if (ch.not_247) { flags.push("not 24/7"); }
    if (ch.user_agent) { flags.push("custom UA"); }
    c1.appendChild(infoPanelRow("Flags", flags.join(", ") || "none"));
    if (ch.id) { c1.appendChild(infoPanelRow("ID", ch.id, "dim")); }

    c2.appendChild(el("div", "ip-sec", "Playback"));
    c2.appendChild(infoPanelRow("State", st.paused ? "PAUSED" : "PLAYING", st.paused ? "amber" : "green"));
    c2.appendChild(infoPanelRow("Picture", (st.w && st.h) ? (st.w + "\u00d7" + st.h) : "\u2014"));
    c2.appendChild(infoPanelRow("Ready", iptvReadyLabel(st.rs) + " (" + st.rs + ")"));
    c2.appendChild(infoPanelRow("Buffer", st.buf.toFixed(1) + " s"));
    c2.appendChild(infoPanelRow("Position", iptvTimeFmt(st.ct)));
    c2.appendChild(infoPanelRow("Levels", iptvStreamKind(ch) === "HLS" ? iptvHlsLevelLabel() : "\u2014"));
    c2.appendChild(infoPanelRow("Retries", String(iptvUi.retries || 0)));
    c2.appendChild(infoPanelRow("Subtitles", "disabled"));
    if (st.err) { c2.appendChild(infoPanelRow("Error", st.err, "amber")); }

    c3.appendChild(el("div", "ip-sec", "Network / system"));
    c3.appendChild(infoPanelRow("Upstream", ch.source || iptvStreamHost(ch.url) || "\u2014"));
    c3.appendChild(infoPanelRow("User agent", ch.user_agent ? "custom (per entry)" : "HDFR default", ch.user_agent ? "green" : "dim"));
    c3.appendChild(infoPanelRow("Referer", ch.referer || "\u2014", "dim"));
    c3.appendChild(infoPanelRow("Origin", ch.origin || "\u2014", "dim"));
    c3.appendChild(infoPanelRow("Clock", localDateLabel(nowSec) + "  " + localClock(nowSec) + "  " + infoTZ(), "green"));
    c3.appendChild(infoPanelRow("HDFR", (daemon.version || "?") + "  \u00b7  Internet TV"));
    c3.appendChild(infoPanelRow("Engine", iptvStreamKind(ch) === "HLS" ? "hls.js 1.2.0" : "native video"));
    eng.appendChild(c1); eng.appendChild(c2); eng.appendChild(c3);
    body.appendChild(eng);
    $("ip-foot").textContent = "HDFR " + (daemon.version || "") + "  \u00b7  " + infoTZ();
    $("ip-hint").textContent = iptvUi.paused
      ? "LEFT/RIGHT: -30/+30 s  \u00b7  OK/PLAY: resume  \u00b7  STOP: stop  \u00b7  BACK: close"
      : "INFO: close  \u00b7  BACK: close";
  }

  function openIptvInfo() {
    if (mode !== "iptvplay" || !iptvUi.ch) { return; }
    if (iptvUi.nowTimer) { clearTimeout(iptvUi.nowTimer); iptvUi.nowTimer = null; }
    if ($("iptv-now")) { $("iptv-now").className = "hidden"; }
    hideOsd(); hideMsg();
    infoUi.open = true;
    infoUi.kind = "iptv";
    infoUi.view = 0;
    infoUi.note = "";
    infoUi.iptvCh = iptvUi.ch;
    infoUi.iptvPlaylist = (iptvUi.current && iptvUi.current.name) || "";
    infoUi.iptvNow = null;
    infoUi.seq++;
    mode = "iptvinfo";
    iptvInfoBodyClass(true);
    $("infop").className = "";
    renderIptvInfo();
    var chRef = iptvUi.ch;
    iptvFetchNow(chRef, function (prog) {
      if (infoUi.iptvCh !== chRef || mode !== "iptvinfo") { return; }
      infoUi.iptvNow = prog;
      renderIptvInfo();
    });
    infoArmTimer();
    infoStartTick();
    log("iptvinfo: open id=" + iptvUi.ch.id + " name=" + JSON.stringify(iptvUi.ch.name || ""));
  }

  function infoResetCountdown(ms) {
    var el = $("ip-cd");
    if (!el) { return; }
    el.style.webkitTransition = "none";
    el.style.transition = "none";
    el.style.webkitTransform = "scaleY(1)";
    el.style.transform = "scaleY(1)";
    void el.offsetHeight;
    el.style.webkitTransition = "transform " + ms + "ms linear";
    el.style.transition = "transform " + ms + "ms linear";
    el.style.webkitTransform = "scaleY(0)";
    el.style.transform = "scaleY(0)";
  }

  function infoArmTimer() {
    if (infoUi.timer) { clearTimeout(infoUi.timer); infoUi.timer = null; }
    /* All Info windows close after 5 s, Engineering after 10 s (0.9.73). */
    var ms = infoUi.view ? 10000 : 5000;
    infoUi.timer = setTimeout(function () {
      if (mode === "info" || mode === "pinfo" || mode === "iptvinfo" || mode === "jfinfo") { closeInfo(); }
    }, ms);
    infoResetCountdown(ms);
  }

  function infoStartTick() {
    if (infoUi.tick) { clearInterval(infoUi.tick); }
    infoUi.tick = setInterval(function () {
      if (mode !== "info" && mode !== "pinfo" && mode !== "iptvinfo" && mode !== "jfinfo") { return; }
      if (mode === "jfinfo") {
        updateJfInfo();
        return;
      }
      if (mode === "pinfo" && infoUi.kind === "play" && infoUi.view === 0 && $("ip-pb-fill")) {
        updatePlayInfo();
        return;
      }
      if (mode === "iptvinfo") {
        var iclk = $("ip-clock");
        if (iclk) { iclk.textContent = localClock(Math.floor(Date.now() / 1000)); }
        if (iptvUi.paused || $("ip-ring-mark")) { iptvUpdatePauseBar(); }
        return;
      }
      if (mode === "info" && infoUi.kind === "live" && !infoUi.view &&
          (ts.mode === "paused" || ts.mode === "behind" || ts.seekTarget !== null)) {
        updateLiveTsInfo();
        return;
      }
      var clock = $("ip-clock");
      if (clock) { clock.textContent = localClock(Math.floor(Date.now() / 1000)); }
    }, 1000);
  }

  function openInfo() {
    if (mode !== "live") { return; }
    microClose();
    if (weakSig.active) { weakRestore(); log("info: blocked (weak signal)"); return; }
    if (tunePending) { log("info: deferred (tuning)"); return; }
    hideOsd(); hideMsg(); clearDigits();
    infoUi.pausedWas = (ts.mode === "paused");
    if (infoUi.pausedWas) { hideTsOsd(); }
    infoUi.open = true;
    infoUi.kind = "live";
    infoUi.view = 0;
    infoUi.audioSel = -1;
    infoUi.note = "";
    infoUi.rec = null; infoUi.streams = null; infoUi.streamErr = ""; infoUi.playId = "";
    infoUi.lcn = infoNowLcn();
    infoUi.data = null;
    infoUi.loadedAt = 0;
    mode = "info";
    $("infop").className = "";
    renderInfo();
    infoArmTimer();
    infoStartTick();
    log("info: open lcn=" + infoUi.lcn);
    infoLoad();
  }

  function closeInfo() {
    if (!infoUi.open && mode !== "info" && mode !== "iptvinfo") { return; }
    if (infoUi.timer) { clearTimeout(infoUi.timer); infoUi.timer = null; }
    if (infoUi.tick) { clearInterval(infoUi.tick); infoUi.tick = null; }
    infoUi.open = false;
    infoUi.seq++;
    if (infoUi.kind === "iptv") { iptvInfoBodyClass(false); }
    $("infop").className = "hidden";
    if (mode === "info") { mode = "live"; }
    else if (mode === "pinfo") { mode = "play"; }
    else if (mode === "iptvinfo") { mode = "iptvplay"; }
    else if (mode === "jfinfo") { mode = "jfplay"; }
    if (infoUi.kind === "play") { infoUi.rec = null; infoUi.streams = null; infoUi.streamErr = ""; }
    if (infoUi.kind === "iptv") { infoUi.iptvCh = null; infoUi.iptvPlaylist = ""; }
    if (infoUi.pausedWas && ts.mode === "paused") { hideTsOsd(); }
    infoUi.pausedWas = false;
    log("info: close");
  }

  /* ---------- keys ----------------------------------------------------- */

  /* Support hook: lets a remote session read the page's state without a console
     (the box has none). Read-only. */
  window.__hdfr = {
    mode: function () { return mode; },
    tab: function () { return tabIdx; },
    sel: function () { return menuSel; },
    display: function () {
      var sup = displaySupported();
      return { mode: mode, cur: displayActual(), req: displayRequested(), label: displayLabel(), sel: displaySel,
        supported: sup,
        options: displayModes().map(function (m) { return m.label + (sup.indexOf(m.idx) >= 0 ? "*" : ""); }),
        confirm: dispConfirm ? { prev: dispConfirm.prev, next: dispConfirm.next, sel: dispConfirm.sel, timer: !!dispConfirm.timer } : null };
    },
    daemon: function () { return daemon; },
    key: function (kc) { handle(kc); },
    cecProbe: function () {
      var names = ["Ag_HDMI_setSTBCECInfo", "Ag_HDMI_getSTBCECInfo", "Ag_HDMI_CECInit",
        "Ag_HDMI_getCECMs", "Ag_HDMI_sendCECMs", "Ag_HDMI_disableSTBCEC"];
      var out = {};
      for (var i = 0; i < names.length; i++) {
        var f = p ? p[names[i]] : null;
        out[names[i]] = f ? { type: typeof f, length: f.length, src: String(f).slice(0, 80) } : null;
      }
      return out;
    },
    cecCall: function (fn, args) { return call(fn, args); },
    cecInject: function (hex) { return cecHandleUserControl(String(hex || "").toUpperCase()); },
    cec: function () {
      return { started: cecUi.started, ready: cecUi.ready, phys: cecUi.phys, last: cecUi.last,
        frames: cecUi.frames, keys: cecUi.keys, powerReplies: cecUi.powerReplies,
        active: cecUi.active, otherPa: cecUi.otherPa, err: cecUi.err, timer: !!cecUi.timer, recent: cecUi.recent.slice(-8),
        cfg: !!(daemon && daemon.cec) };
    },
    shot: function (bg, cb) {
      if (typeof bg === "function") { cb = bg; bg = "blob"; }
      captureScreenUi(bg || "blob", cb || function () { });
      return "capturing";
    },
    ts: function () { return { active: ts.active, ready: ts.ready, mode: ts.mode, digits: digits }; },
    last: function () { return lastLcn; },
    pvr: function () { return { count: oldPvr.count, total: oldPvr.total, index: oldPvr.index, loaded: oldPvr.loaded }; },
    pvrSet: function (c, t, i) { oldPvr.count = c; oldPvr.total = t; oldPvr.index = i; oldPvr.loaded = true; if (mode === "menu") { buildMenu(); } return oldPvrSummary(); },
    pb: function () {
      var dp = pbDisplayPos();
      var ends = pbEndsAt(dp);
      return { mode: mode, active: pb.active, starting: pb.starting, restoring: pb.restoring,
        id: pb.id, title: pb.title, pMode: pb.mode, pos: pb.pos, disp: dp, total: pb.total,
        pausedAt: pb.pausedAt, seekTarget: pb.seekTarget, ends: ends, lcn: pb.lcn };
    },
    recs: function () {
      var row = recUi.rows[recUi.sel] || null;
      var rec = row ? (row.kind === "show" ? row.group.items[0] : row.rec) : null;
      return { mode: mode, n: recUi.items.length, rows: recUi.rows.length, sel: recUi.sel, top: recUi.top,
        sort: recUi.sort, group: recUi.group, view: recUi.view, filter: recUi.filter, focus: recUi.focus, opt: recUi.opt,
        viewMode: recUi.viewMode, showKey: recUi.showKey, showEps: recUi.showEps.length, showSel: recUi.showSel, showTop: recUi.showTop,
        showFocus: recUi.showFocus, showAct: recUi.showAct,
        confirmMsg: recUi.confirm ? recUi.confirm.msg : "", confirmSel: recUi.confirm ? recUi.confirm.sel : -1,
        kind: row ? row.kind : "", key: row ? row.key : "",
        id: rec ? rec.id : "", title: rec ? (rec.title || "") : "", show: row && row.kind === "show" ? row.group.name : "",
        watched: rec ? !!rec.watched : false, status: rec ? rec.status : "", size: rec ? rec.size : 0,
        popOpen: mode === "rdetail", popTitle: recUi.popRec ? recUi.popRec.title : "",
        popAct: recUi.popAct, popActions: (recUi.popActions || []).map(function (a) { return a.label; }) };
    },
    sched: function () {
      var row = schedUi.rows[schedUi.sel] || null;
      var x = row ? (row.entry || row.rule) : null;
      return { mode: mode, entries: schedUi.entries.length, rules: schedUi.rules.length, rows: schedUi.rows.length,
        next: schedUi.next.length, nextFirst: schedUi.next.length ? (schedUi.next[0].show || schedUi.next[0].title || "") : "",
        groupN: row && row.entries ? row.entries.length : 0,
        sel: schedUi.sel, top: schedUi.top, sort: schedUi.sort, view: schedUi.view, filter: schedUi.filter,
        focus: schedUi.focus, opt: schedUi.opt, loaded: schedUi.loaded, kind: row ? row.kind : "",
        title: row ? schedRowTitle(row) : "", lcn: x ? num(x.lcn) : 0,
        start: x ? num(x.start) : 0, stop: x ? num(x.stop) : 0, status: x ? (x.status || "") : "",
        upcoming: x ? num(x.upcoming) : 0,
        ruleId: row ? schedRowRuleId(row) : "",
        popOpen: mode === "sdetail", popTitle: schedUi.popItem ? (schedUi.popItem.title || schedUi.popItem.show || "") : "",
        popAct: schedUi.popAct, popActions: (schedUi.popActions || []).map(function (a) { return a.label; }),
        confirmMsg: recUi.confirm ? recUi.confirm.msg : "", confirmSel: recUi.confirm ? recUi.confirm.sel : -1 };
    },
    quick: function () { instantRecord(); },
    iptv: function () {
      var pls = [], chs = [];
      for (var i = 0; i < iptvUi.playlists.length; i++) {
        var p = iptvUi.playlists[i];
        pls.push({ id: p.id, name: p.name, loading: p.loading ? 1 : 0, error: p.error || "", count: num(p.count), url: p.url || "", guide: p.guide_url || "" });
      }
      var rows = [];
      for (var ri = 0; ri < iptvUi.rows.length && ri < 8; ri++) {
        var row = iptvUi.rows[ri];
        if (row.kind === "playlist") { rows.push({ kind: "playlist", id: row.playlist.id, name: row.playlist.name }); }
        else { rows.push({ kind: "channel", id: row.ch.id, key: row.ch.key || "", name: row.ch.name, group: row.ch.group || "", quality: row.ch.quality || "", measured: row.ch.measured || "", fav: iptvFav(row.ch) ? 1 : 0, hidden: iptvHidden(row.ch) ? 1 : 0, ua: row.ch.user_agent ? 1 : 0, geo: row.ch.geo_blocked ? 1 : 0 }); }
      }
      for (var ci = 0; ci < iptvUi.channels.length && ci < 8; ci++) {
        var ch = iptvUi.channels[ci];
        chs.push({ id: ch.id, key: ch.key || "", name: ch.name, group: ch.group || "", quality: ch.quality || "", measured: ch.measured || "", ua: ch.user_agent ? 1 : 0, geo: ch.geo_blocked ? 1 : 0, hls: ch.hls ? 1 : 0, probe: ch.hls_probe ? 1 : 0 });
      }
      var cur = iptvUi.current || null;
      var pop = iptvUi.pop ? {
        name: iptvUi.pop.ch ? (iptvUi.pop.ch.name || "") : "", key: iptvUi.pop.ch ? (iptvUi.pop.ch.key || "") : "",
        act: iptvUi.pop.act, actions: iptvUi.pop.ch ? iptvPopActions(iptvUi.pop.ch) : [], note: iptvUi.pop.note || "",
        title: ($("gp-title") || {}).textContent || "", meta: ($("gp-meta") || {}).textContent || ""
      } : null;
      var nf = 0, nh = 0, kk;
      for (kk in iptvUi.favs) { if (iptvUi.favs[kk]) { nf++; } }
      for (kk in iptvUi.hidden) { if (iptvUi.hidden[kk]) { nh++; } }
      return {
        mode: mode, view: iptvUi.view, open: iptvUi.open,
        sel: iptvUi.sel, top: iptvUi.top, focus: iptvUi.focus, opt: iptvUi.opt,
        sort: iptvUi.sort, filter: iptvUi.filter, layout: iptvUi.layout,
        loaded: iptvUi.loaded, err: iptvUi.err,
        n: iptvUi.rows.length, total: iptvUi.channels.length,
        favCount: nf, hiddenCount: nh, pop: pop,
        playlists: pls,
        current: cur ? { id: cur.id, name: cur.name || "", loading: cur.loading ? 1 : 0, error: cur.error || "", detailLoaded: cur.detailLoaded ? 1 : 0 } : null,
        rows: rows, channels: chs,
        playing: iptvUi.playing, id: iptvUi.ch ? iptvUi.ch.id : "",
        name: iptvUi.ch ? (iptvUi.ch.name || "") : "", ua: iptvUi.ch ? (iptvUi.ch.user_agent || "") : "",
        lcn: iptvUi.lcn, retries: iptvUi.retries,
        paused: !!iptvUi.paused, pauseEnabled: iptvPauseAvailable(iptvUi.ch),
        retryWin: retryWin.shown ? {
          msg: ($("iptv-retry-msg") || {}).textContent || "",
          count: ($("iptv-retry-count") || {}).textContent || "",
          fill: $("iptv-retry-fill") ? ($("iptv-retry-fill").style.width || "") : ""
        } : null,
        resDone: iptvUi.resDone ? 1 : 0, resLast: iptvUi.resLast || ""
      };
    },
    iptvOpen: function () { if (mode === "live" || mode === "menu") { openIPTV(); } return mode; },
    iptvPlaylist: function (id) { if (mode === "iptv" && iptvUi.view === "playlists") { iptvEnterPlaylist(id); } return mode; },
    iptvPlay: function (i) {
      if (mode === "iptv" && iptvUi.view === "channels" && iptvUi.rows.length) {
        if (typeof i === "number" && i >= 0 && i < iptvUi.rows.length) { iptvUi.sel = i; }
        var row = iptvUi.rows[iptvUi.sel];
        if (row && row.kind === "channel") { iptvStart(row.ch); }
      }
      return mode;
    },
    iptvBack: function () { if (mode === "iptv") { iptvBack(); } return mode; },
    iptvStop: function () { if (mode === "iptvplay" || mode === "iptvwait") { iptvStop(true, null); } return mode; },
    jellyfin: function () {
      var f = jfCurFrame(), list = jfCurrentList();
      return { mode: mode, loaded: jfUi.loaded, error: f ? f.error : jfUi.error, sel: jfUi.sel, top: jfUi.top,
        depth: jfUi.stack.length, frame: f ? { kind: f.kind || "items", title: f.title, types: f.types, recursive: f.recursive, parent: f.parentId, loading: f.loading, total: f.total || 0, n: f.items ? f.items.length : 0, seasons: f.seasons ? f.seasons.length : 0, episodes: f.episodes ? f.episodes.length : 0, audio: f.audio, audioTrack: f.audioTrack, seasonNames: f.seasons ? f.seasons.map(function (s) { return s.name; }) : [], detail: f.detail ? { name: f.detail.name, overview: f.detail.overview || "", image: f.detail.image || "", status: f.detail.series_status || "" } : null } : null,
        libs: jfUi.libraries.map(function (x) { return { id: x.id, name: x.name, type: x.collection_type || "", image: x.image || "" }; }),
        items: list.slice(0, 40).map(function (x) { return { id: x.id, name: x.name, type: x.type || "", image: x.image || "" }; }),
        count: list.length,
        focus: jfUi.focus, opt: jfUi.opt, btn: jfUi.btn, showFocus: jfUi.showFocus, sort: jfUi.sort, filter: jfUi.filter, series: jfUi.series, view: jfUi.view,
        optsShown: $("jf-opts") ? $("jf-opts").className : "",
        cells: document.querySelectorAll("#jf-body .rgcell").length,
        rows: document.querySelectorAll("#jf-body .rrow").length,
        shown: $("jf") ? $("jf").className : "",
        play: { active: jfPlay.active, starting: jfPlay.starting, paused: jfPlay.paused, item: jfPlay.item ? jfPlay.item.name : "", cur: jfPlay.lastCur, total: jfPlay.total, seekTarget: jfPlay.seekTarget } };
    },
    micro: function () {
      var sel = document.querySelector("#micro .miitem.sel");
      return {
        open: microUi.open, sel: microUi.sel, shown: $("micro") ? $("micro").className : "",
        selected: sel ? sel.textContent : "",
        items: microItems().map ? microItems().map(function (x) { return x.label; }) : [],
        date: $("micro-date") ? $("micro-date").textContent : "",
        time: $("micro-time") ? $("micro-time").textContent : "",
        tsMode: ts.mode, tsActive: ts.active
      };
    },
    guide: function () {
      var row = guideSelRow(), p = guideSelProg();
      return { mode: mode, row: gd.sel, n: gd.rows.length, top: gd.top,
        kind: gd.kind, playlist: gd.playlist, guideErr: gd.guideErr || "",
        rowKind: row ? (row.kind || "") : "", rowKey: row ? (row.key || "") : "",
        acts: (gd.acts || []).slice(), act: gd.act,
        lcn: row ? row.lcn : 0, name: row ? row.name : "", source: row ? (row.source || "") : "", start: gd.start, focus: gd.focus,
        title: p ? p.title : "", pstart: p ? p.start : 0, pstop: p ? p.stop : 0,
        popTitle: gd.popProg ? gd.popProg.title : "", note: gd.note || "" };
    },
    cp: function () {
      var it = cpItemAt(0);
      return { mode: mode, idx: cp.idx, lcn: cpDisplayLcn(it), title: it ? (it.title || "") : "", next: it ? (it.next || "") : "", n: cp.items.length };
    },
    info: function () {
      var d = infoUi.data || {};
      var b = d.bridge || {};
      var body = document.getElementById("ip-body");
      return { mode: mode, open: infoUi.open, view: infoUi.view, kind: infoUi.kind, lcn: infoUi.lcn,
        playId: infoUi.playId, recTitle: infoUi.rec ? (infoUi.rec.title || "") : "", recFile: infoUi.rec ? (infoUi.rec.file || "") : "",
        streams: infoUi.streams ? infoUi.streams.length : -1, streamErr: infoUi.streamErr,
        title: d.title || "", source: d.source || "", start: d.start || 0, stop: d.stop || 0,
        next: d.next || "", video: b.video || "", audioN: b.audioN === undefined ? -1 : b.audioN,
        tracks: b.tracks || [], sigS: b.sigS === undefined ? -1 : b.sigS, sigQ: b.sigQ === undefined ? -1 : b.sigQ,
        loaded: !!infoUi.data, audioSel: infoUi.audioSel, note: infoUi.note,
        iptvName: infoUi.iptvCh ? (infoUi.iptvCh.name || "") : "", iptvPlaylist: infoUi.iptvPlaylist || "",
        text: body ? body.textContent.slice(0, 500) : "" };
    },
    weak: function () {
      var w = document.getElementById("weak");
      return { active: weakSig.active, mode: mode, lcn: weakSig.lcn, name: weakSig.name,
        strength: weakSig.strength, quality: weakSig.quality, threshold: weakSig.threshold,
        visible: w ? w.className !== "hidden" : false,
        text: w ? w.textContent.slice(0, 300) : "", lastLcn: lastLcn };
    }
  };

  function onKey(e) {
    var kc = (e && (e.keyCode || e.which)) || 0;
    var now = new Date().getTime();
    var ets = (e && e.timeStamp) || 0;
    /* The webview can deliver the same keydown more than once, sometimes a few
       hundred ms apart (it carries the same timeStamp). Dedup by event
       timestamp so one press never steps two channels or toggles pause twice. */
    if (kc === lastKey && (ets === lastKeyTs || now - lastKeyAt < 200)) { return; }
    lastKey = kc; lastKeyAt = now; lastKeyTs = ets;
    /* Held buttons auto-repeat keydown events; ignore those too. */
    if (e && e.repeat) { return; }
    if (infoUi.open && (mode === "info" || mode === "pinfo" || mode === "iptvinfo" || mode === "jfinfo") &&
        kc !== K.BACK && kc !== K.EXIT && kc !== K.DOWN) {
      infoArmTimer();
    }
    handle(kc);
    if (e && e.preventDefault) { e.preventDefault(); }
  }

  /* ---------- weather location picker (Setup, capitals only) ------------- */

  var weatherLocChoices = ["Off", "Adelaide", "Brisbane", "Canberra", "Darwin", "Hobart", "Melbourne", "Perth", "Sydney"];
  var weatherLocSel = 0;

  function weatherLocationLabel() {
    var l = String((daemon && daemon.weather_location) || "").trim();
    return l || "off";
  }

  function openWeatherLocationPicker() {
    mode = "weatherloc";
    hideOsd();
    var cur = String((daemon && daemon.weather_location) || "");
    weatherLocSel = 0;
    for (var i = 0; i < weatherLocChoices.length; i++) {
      if (weatherLocChoices[i] === "Off" ? cur === "" : weatherLocChoices[i] === cur) { weatherLocSel = i; }
    }
    showModal("Weather location", "Australian capital cities \u00b7 custom IDs on the web admin Data Sources tab");
    renderWeatherLocation();
    menuEl.className = "";
    log("weather location picker cur=" + JSON.stringify(cur));
  }

  function renderWeatherLocation() {
    modalList.innerHTML = "";
    var cur = String((daemon && daemon.weather_location) || "");
    var matched = false;
    for (var i = 0; i < weatherLocChoices.length; i++) {
      var ch = weatherLocChoices[i];
      var isCur = (ch === "Off") ? (cur === "") : (ch === cur);
      if (isCur) { matched = true; }
      modalList.appendChild(pickRow(ch === "Off" ? "Off" : ch, isCur, i === weatherLocSel));
    }
    if (cur && !matched) {
      modalList.appendChild(el("div", "mnote", "currently custom: " + cur + " \u00b7 pick a capital to replace it"));
    }
  }

  function pickWeatherLocation() {
    var pick = weatherLocChoices[weatherLocSel];
    var v = pick === "Off" ? "" : pick;
    var x = new XMLHttpRequest();
    x.open("POST", "/api/config?weather_location=" + encodeURIComponent(v), true);
    x.onload = function () {
      if (x.status === 200) {
        var d = null;
        try { d = JSON.parse(x.responseText); } catch (e) { }
        daemon.weather_location = (d && typeof d.weather_location === "string") ? d.weather_location : v;
        log("weather location -> " + (daemon.weather_location || "off"));
        hideModal();
        mode = "menu";
        buildMenu();
        weatherRefresh();
      } else {
        log("weather location change failed: " + x.status + " " + String(x.responseText || "").slice(0, 80));
        toast("Weather location change failed");
      }
    };
    x.onerror = x.ontimeout = function () { log("weather location request failed"); };
    x.send();
  }

  /* ---------- weather summary (BOM public forecast XML) ------------------ */

  var weather = { enabled: false };
  var weatherUi = { prev: "live" };
  var lastWeatherLoc = "";
  var lastWeatherLocSet = false;

  function weatherAvailable() { return !!(weather && weather.enabled && weather.summary); }

  function weatherLine() {
    var s = weather && weather.summary ? String(weather.summary) : "";
    if (weather && weather.max_c) { s += " " + weather.max_c + "\u00b0C"; }
    return s;
  }

  /* Simple original icons drawn inline, not BOM artwork. */
  function weatherIconSVG(kind) {
    var s = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" aria-hidden="true">';
    var sun = '<circle cx="17" cy="17" r="7" fill="#ffd166"/><g stroke="#ffd166" stroke-width="3" stroke-linecap="round">' +
      '<line x1="17" y1="4" x2="17" y2="8"/><line x1="17" y1="26" x2="17" y2="30"/>' +
      '<line x1="4" y1="17" x2="8" y2="17"/><line x1="26" y1="17" x2="30" y2="17"/>' +
      '<line x1="7.8" y1="7.8" x2="10.6" y2="10.6"/><line x1="23.4" y1="23.4" x2="26.2" y2="26.2"/>' +
      '<line x1="26.2" y1="7.8" x2="23.4" y2="10.6"/><line x1="10.6" y1="23.4" x2="7.8" y2="26.2"/></g>';
    var cloud = '<circle cx="16" cy="24" r="8" fill="#c9d6e2"/><circle cx="25" cy="20" r="10" fill="#c9d6e2"/>' +
      '<circle cx="34" cy="25" r="7" fill="#c9d6e2"/><rect x="12" y="24" width="28" height="10" rx="5" fill="#c9d6e2"/>';
    switch (kind) {
      case "sunny": return s + sun + '</svg>';
      case "partly": return s + sun + '<g transform="translate(5 7) scale(0.92)">' + cloud + '</g></svg>';
      case "cloudy": return s + cloud + '</svg>';
      case "showers": return s + cloud + '<g stroke="#5b9cf6" stroke-width="3" stroke-linecap="round">' +
        '<line x1="17" y1="38" x2="15" y2="45"/><line x1="25" y1="38" x2="23" y2="45"/><line x1="33" y1="38" x2="31" y2="45"/></g></svg>';
      case "rain": return s + cloud + '<g stroke="#5b9cf6" stroke-width="3" stroke-linecap="round">' +
        '<line x1="16" y1="38" x2="14" y2="45"/><line x1="24" y1="38" x2="22" y2="45"/><line x1="32" y1="38" x2="30" y2="45"/><line x1="38" y1="38" x2="36" y2="45"/></g></svg>';
      case "storm": return s + cloud + '<polygon points="26,35 19,44 25,44 22,48 32,40 26,40" fill="#ffd166"/></svg>';
      case "snow": return s + cloud + '<g fill="#ffffff"><circle cx="16" cy="40" r="2.2"/><circle cx="25" cy="42" r="2.2"/>' +
        '<circle cx="34" cy="40" r="2.2"/><circle cx="20" cy="46" r="2"/><circle cx="30" cy="46" r="2"/></g></svg>';
      case "fog": return s + cloud + '<g stroke="#c9d6e2" stroke-width="3" stroke-linecap="round"><line x1="10" y1="39" x2="38" y2="39"/><line x1="14" y1="45" x2="34" y2="45"/></g></svg>';
      case "haze": return s + sun + '<g stroke="#d9c7a5" stroke-width="3" stroke-linecap="round"><line x1="10" y1="36" x2="38" y2="36"/><line x1="14" y1="42" x2="34" y2="42"/></g></svg>';
      case "wind": return s + '<g stroke="#c9d6e2" stroke-width="3" stroke-linecap="round" fill="none">' +
        '<path d="M8 20h22a6 6 0 1 0-5-9"/><path d="M8 28h28a5 5 0 1 1-4 8"/><path d="M8 36h14a4 4 0 1 1-3 6"/></g></svg>';
      default: return s + cloud + '</svg>';
    }
  }

  function weatherPlaceTitle() {
    return (weather && (weather.label || weather.area || weather.location)) || "Weather";
  }

  function weatherUpdatedLabel() {
    var u = (weather && weather.updated) || "";
    if (!u) { return ""; }
    var d = new Date(u);
    if (isNaN(d.getTime())) { return u; }
    var days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    var mons = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    return days[d.getDay()] + " " + d.getDate() + " " + mons[d.getMonth()] + " " + p2(d.getHours()) + ":" + p2(d.getMinutes());
  }

  function microClamp() {
    var n = microItems().length;
    if (microUi.sel >= n) { microUi.sel = n - 1; }
    if (microUi.sel < 0) { microUi.sel = 0; }
  }

  function weatherRender() {
    var mi = $("mi-weather"), bar = $("mi-weather-bar");
    if (!mi) { return; }
    if (!weatherAvailable()) {
      mi.className = "miitem miweather hidden";
      mi.innerHTML = "";
      if (bar) { bar.className = "mibar hidden"; }
      microClamp();
      return;
    }
    mi.className = "miitem miweather";
    if (bar) { bar.className = "mibar"; }
    mi.innerHTML = "";
    mi.appendChild(el("span", "miwx-txt", weatherLine()));
    var ico = el("span", "miwx-ico");
    ico.innerHTML = weatherIconSVG(weather.icon || "partly");
    mi.appendChild(ico);
    microClamp();
  }

  function weatherRefresh() {
    var x = new XMLHttpRequest();
    x.open("GET", "/api/weather?t=" + new Date().getTime(), true);
    x.timeout = 20000;
    x.onreadystatechange = function () {
      if (x.readyState !== 4 || x.status !== 200) { return; }
      try { weather = JSON.parse(x.responseText) || { enabled: false }; } catch (e) { return; }
      weatherRender();
      if (microUi.open) { microRefresh(); }
    };
    x.onerror = x.ontimeout = function () { };
    x.send();
  }

  /* Placeholder detail sheet for the weather item: enough to confirm the
     source and reading until a fuller forecast page is built. */
  function openWeatherDetails() {
    if (!weatherAvailable()) { toast("Weather unavailable"); return; }
    weatherUi.prev = mode;
    mode = "weather";
    hideOsd();
    var sub = weatherPlaceTitle();
    if (weather.area && weather.label && weather.label !== weather.area) { sub += " \u00b7 " + weather.area; }
    showModal("Weather", sub);
    modalList.innerHTML = "";
    var hdr = el("div", "mrow");
    hdr.appendChild(el("div", "", weatherLine()));
    var ico = el("span", "miwx-ico");
    ico.style.width = "54px"; ico.style.height = "54px";
    ico.innerHTML = weatherIconSVG(weather.icon || "partly");
    hdr.appendChild(ico);
    modalList.appendChild(hdr);
    modalList.appendChild(el("div", "mnote", "Max " + (weather.max_c ? weather.max_c + "\u00b0C" : "\u2014") +
      (weather.min_c ? "  \u00b7  Min " + weather.min_c + "\u00b0C" : "")));
    modalList.appendChild(el("div", "mnote", "Location: " + weatherPlaceTitle() +
      (weather.product_id ? "  \u00b7  " + weather.product_id : "") +
      (weather.area ? " / " + weather.area : "")));
    if (weather.updated) { modalList.appendChild(el("div", "mnote", "Issued: " + weatherUpdatedLabel())); }
    modalList.appendChild(el("div", "mnote", "Source: Bureau of Meteorology public forecast XML \u00b7 personal use"));
    menuEl.className = "hidden";
    log("weather: details " + weather.location);
  }

  /* ---------- Jellyfin library grid (same tile design as Recordings) -------- */

  var jfUi = { loaded: false, libraries: [], sel: 0, top: 0, error: "", timer: null, stack: [],
    focus: "list", opt: 0, sort: "name", filter: "all", series: "any", view: "grid", randSalt: 0, btn: 0,
    showFocus: "seasons", prefs: {}, optTouched: false };
  var jfPlay = { active: false, starting: false, item: null, lcn: 0, paused: false, timer: null, ticks: 0, gen: 0, lastCur: 0, total: 0,
    hls: false, token: "", hlsObj: null, _hlsLoading: false, seekTarget: null, seekTimer: null,
    seekMutePrev: null, seekUnmuteTimer: null, seekHlsMutedPrev: null, seekSeq: 0 };

  function jfTypeLabel(t) {
    switch (String(t || "").toLowerCase()) {
      case "movies": return "Movies";
      case "tvshows": return "TV Shows";
      case "boxsets": return "Collections";
      case "music": return "Music";
      case "musicvideos": return "Music Videos";
      case "books": return "Books";
      case "photos": return "Photos";
      case "livetv": return "Live TV";
      case "movie": return "Movie";
      case "series": return "Series";
      case "season": return "Season";
      case "episode": return "Episode";
      case "video": return "Video";
      default: return "Mixed";
    }
  }

  function jfInitials(name) {
    var s = String(name || "").replace(/[^A-Za-z0-9 ]/g, " ").replace(/\s+/g, " ").replace(/^\s+|\s+$/g, "");
    if (!s) { return "JF"; }
    var parts = s.split(" ");
    if (parts.length > 1) { return (parts[0].charAt(0) + parts[1].charAt(0)).toUpperCase(); }
    return s.slice(0, 2).toUpperCase();
  }

  var JF_ICON_PATHS = {
    play: "M8 19V5l11 7z",
    resume: "M6 18V6h2v12zm4 0l10-6l-10-6z",
    check: "m9.55 18l-5.7-5.7l1.425-1.425L9.55 15.15l9.175-9.175L20.15 7.4z",
    favorite: "m12 21l-1.45-1.3q-2.525-2.275-4.175-3.925T3.75 12.812T2.388 10.4T2 8.15Q2 5.8 3.575 4.225T7.5 2.65q1.3 0 2.475.55T12 4.75q.85-1 2.025-1.55t2.475-.55q2.35 0 3.925 1.575T22 8.15q0 1.15-.387 2.25t-1.363 2.412t-2.625 2.963T13.45 19.7z"
  };

  function jfIconSvg(name) {
    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "1em");
    svg.setAttribute("height", "1em");
    svg.setAttribute("aria-hidden", "true");
    var pth = document.createElementNS(ns, "path");
    pth.setAttribute("fill", "currentColor");
    pth.setAttribute("d", JF_ICON_PATHS[name] || JF_ICON_PATHS.play);
    svg.appendChild(pth);
    return svg;
  }

  function jfTickBadge(obj) {
    if (obj && obj.played) { return el("span", "tickbadge", "✓"); }
    return null;
  }

  function jfCoverBox(obj) {
    var box = el("div", "rgcov");
    function fallback() {
      box.innerHTML = "";
      box.appendChild(el("span", "rginit", jfInitials(obj && obj.name)));
      var b = jfTickBadge(obj);
      if (b) { box.appendChild(b); }
    }
    if (obj && obj.image) {
      var im = document.createElement("img");
      im.className = "art";
      im.src = obj.image;
      im.onerror = fallback;
      box.appendChild(im);
    } else {
      box.appendChild(el("span", "rginit", jfInitials(obj && obj.name)));
    }
    var badge = jfTickBadge(obj);
    if (badge) { box.appendChild(badge); }
    return box;
  }

  function jfArtBox(obj, cls) {
    var box = el("div", cls);
    function fallback() {
      box.innerHTML = "";
      box.appendChild(el("span", "rginit", jfInitials(obj && obj.name)));
      var b = jfTickBadge(obj);
      if (b) { box.appendChild(b); }
    }
    if (obj && obj.image) {
      var im = document.createElement("img");
      im.src = obj.image;
      im.onerror = fallback;
      box.appendChild(im);
    } else {
      box.appendChild(el("span", "rginit", jfInitials(obj && obj.name)));
    }
    var badge = jfTickBadge(obj);
    if (badge) { box.appendChild(badge); }
    return box;
  }

  function jfFmtRuntime(ticks) {
    var sec = Math.floor((num(ticks) || 0) / 10000000);
    if (sec <= 0) { return ""; }
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    if (h > 0) { return h + ":" + p2(m) + ":" + p2(s); }
    return m + ":" + p2(s);
  }

  function jfCurFrame() {
    return jfUi.stack.length ? jfUi.stack[jfUi.stack.length - 1] : null;
  }

  function jfRawList() {
    var f = jfUi.stack.length ? jfUi.stack[jfUi.stack.length - 1] : null;
    return f ? (f.items || []) : jfUi.libraries;
  }

  var JF_PREF_DEFAULTS = { sort: "name", filter: "all", series: "any", view: "grid" };

  function jfSetOptValues(p) {
    var d = JF_PREF_DEFAULTS;
    jfUi.sort = (p && validJfSort(p.sort)) ? p.sort : d.sort;
    jfUi.filter = (p && validJfFilter(p.filter)) ? p.filter : d.filter;
    jfUi.series = (p && validJfSeries(p.series)) ? p.series : d.series;
    jfUi.view = (p && validJfView(p.view)) ? p.view : d.view;
  }

  function validJfSort(v) { return v === "latest" || v === "name" || v === "random"; }
  function validJfFilter(v) { return v === "all" || v === "played" || v === "unplayed" || v === "favourite" || v === "continue"; }
  function validJfSeries(v) { return v === "any" || v === "continuing" || v === "ended"; }
  function validJfView(v) { return v === "grid" || v === "poster" || v === "list"; }

  function jfApplyLibraryPrefs(parent, resetDefault) {
    var p = jfUi.prefs && jfUi.prefs[parent];
    if (p) { jfSetOptValues(p); }
    else if (resetDefault) { jfSetOptValues(null); }
  }

  function jfSaveLibraryPrefs() {
    var f = jfCurFrame();
    if (!f || f.kind !== "items") { return; }
    var p = { sort: jfUi.sort, filter: jfUi.filter, series: jfUi.series, view: jfUi.view };
    if (!jfUi.prefs) { jfUi.prefs = {}; }
    jfUi.prefs[f.parentId] = p;
    var x = new XMLHttpRequest();
    x.open("POST", "/api/jellyfin/prefs", true);
    x.setRequestHeader("Content-Type", "application/json");
    x.timeout = 10000;
    x.send(JSON.stringify({ parent: f.parentId, sort: p.sort, filter: p.filter, series: p.series, view: p.view }));
  }

  function fetchJellyfinPrefs() {
    var x = new XMLHttpRequest();
    x.open("GET", "/api/jellyfin/prefs?t=" + Date.now(), true);
    x.timeout = 10000;
    x.onload = function () {
      var j = null;
      try { j = JSON.parse(x.responseText); } catch (e) { j = null; }
      if (x.status === 200 && j && j.ok && j.prefs) {
        jfUi.prefs = j.prefs;
        var f = jfCurFrame();
        if (f && f.kind === "items" && !jfUi.optTouched) {
          jfApplyLibraryPrefs(f.parentId, false);
          jfKeepVisible();
          if (mode === "jf") { renderJf(); }
        }
      }
    };
    x.send();
  }

  function jfOptDefs() {
    return [
      { key: "sort", label: "Sort", color: "blue",
        vals: [["latest", "Latest"], ["name", "Name"], ["random", "Random"]] },
      { key: "filter", label: "Filter", color: "red",
        vals: [["all", "All"], ["played", "Played"], ["unplayed", "Unplayed"], ["favourite", "Favourite"], ["continue", "Continue Watching"]] },
      { key: "series", label: "Series", color: "yellow",
        vals: [["any", "Any"], ["continuing", "Continuing"], ["ended", "Ended"]] },
      { key: "view", label: "View", color: "green",
        vals: [["grid", "Grid"], ["poster", "Poster Grid"], ["list", "List"]] }
    ];
  }

  function jfHash(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h * 16777619) >>> 0;
    }
    return h >>> 0;
  }

  function jfFilterPass(it) {
    var t = String(it.type || "").toLowerCase();
    if (jfUi.filter === "played" && !it.played) { return false; }
    if (jfUi.filter === "unplayed" && it.played) { return false; }
    if (jfUi.filter === "favourite" && !it.favorite) { return false; }
    if (jfUi.filter === "continue") {
      var partial = (num(it.position_ticks) > 0 && !it.played) ||
        (t === "series" && !it.played && num(it.played_percentage) > 0 && num(it.played_percentage) < 100);
      if (!partial) { return false; }
    }
    if (jfUi.series !== "any" && t === "series") {
      var ss = String(it.series_status || "").toLowerCase();
      if (jfUi.series === "continuing" && ss !== "continuing") { return false; }
      if (jfUi.series === "ended" && ss !== "ended") { return false; }
    }
    return true;
  }

  function jfCurrentList() {
    if (!jfUi.stack.length) {
      var libs = jfUi.libraries.slice();
      libs.sort(function (a, b) {
        var x = String(a.name || "").toLowerCase(), y = String(b.name || "").toLowerCase();
        return x < y ? -1 : (x > y ? 1 : 0);
      });
      return libs;
    }
    var raw = jfRawList();
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      if (jfFilterPass(raw[i])) { out.push(raw[i]); }
    }
    if (jfUi.sort === "name") {
      out.sort(function (a, b) {
        var x = String(a.name || "").toLowerCase(), y = String(b.name || "").toLowerCase();
        return x < y ? -1 : (x > y ? 1 : 0);
      });
    } else if (jfUi.sort === "latest") {
      out.sort(function (a, b) {
        var x = num(a.added) || 0, y = num(b.added) || 0;
        if (x !== y) { return y - x; }
        var an = String(a.name || "").toLowerCase(), bn = String(b.name || "").toLowerCase();
        return an < bn ? -1 : (an > bn ? 1 : 0);
      });
    } else if (jfUi.sort === "random") {
      out.sort(function (a, b) {
        return jfHash(String(a.id || a.name || "") + ":" + jfUi.randSalt) -
          jfHash(String(b.id || b.name || "") + ":" + jfUi.randSalt);
      });
    }
    return out;
  }

  function jfCurrentCount() {
    var f = jfCurFrame();
    if (f) { return (f.total && f.total > (f.items ? f.items.length : 0)) ? f.total : (f.items ? f.items.length : 0); }
    return jfUi.libraries.length;
  }

  function jfListView() {
    return jfUi.stack.length > 0 && jfUi.view === "list";
  }

  function jfVisibleRows() {
    if (jfListView()) { return 6; }
    return jfUi.stack.length > 0 && jfUi.view === "poster" ? 2 : 3;
  }

  function jfGridCols() {
    if (jfListView()) { return 1; }
    var body = $("jf-body");
    var wrap = document.querySelector("#jf-body .rgrid");
    if (wrap && !wrap.querySelector(".rgcell") && wrap.clientWidth) {
      var probe = el("div", "rgcell");
      wrap.appendChild(probe);
      var cw = probe.offsetWidth || 0;
      wrap.removeChild(probe);
      if (cw > 0) {
        var cols = Math.floor((wrap.clientWidth + 12) / (cw + 12));
        return cols > 0 ? cols : 6;
      }
    }
    return gridColsFor(wrap || body, 6);
  }

  function jfKeepVisible() {
    var n = jfCurrentList().length;
    if (!n) { jfUi.sel = 0; jfUi.top = 0; return; }
    if (jfUi.sel < 0) { jfUi.sel = 0; }
    if (jfUi.sel >= n) { jfUi.sel = n - 1; }
    if (jfListView()) {
      if (jfUi.sel < jfUi.top) { jfUi.top = jfUi.sel; }
      if (jfUi.sel >= jfUi.top + 6) { jfUi.top = jfUi.sel - 5; }
      if (jfUi.top > n - 6) { jfUi.top = Math.max(0, n - 6); }
      if (jfUi.top < 0) { jfUi.top = 0; }
      return;
    }
    var cols = jfGridCols();
    var rows = jfVisibleRows();
    var row = Math.floor(jfUi.sel / cols);
    var topRow = Math.floor(jfUi.top / cols);
    if (row < topRow) { topRow = row; }
    if (row >= topRow + rows) { topRow = row - rows + 1; }
    var maxTop = Math.max(0, Math.ceil(n / cols) - rows);
    if (topRow > maxTop) { topRow = maxTop; }
    if (topRow < 0) { topRow = 0; }
    jfUi.top = topRow * cols;
  }

  function jfItemMeta(it) {
    var t = String(it.type || "").toLowerCase();
    if (t === "episode") {
      var s = "S" + p2(num(it.season_number) || 0) + "E" + p2(num(it.episode_number) || 0);
      return it.series ? (s + " \u00b7 " + it.series) : s;
    }
    if (t === "season") {
      return it.series || (it.year ? String(it.year) : "Season");
    }
    var parts = [];
    if (it.year) { parts.push(String(it.year)); }
    var rt = jfFmtRuntime(it.runtime_ticks);
    if (rt) { parts.push(rt); }
    if (t === "series") { parts.push("TV Series"); }
    return parts.join(" \u00b7 ") || jfTypeLabel(it.type);
  }

  function renderJfGridCell(obj, sel, isItem) {
    var cell = el("div", "rgcell" + (sel ? " sel" : ""));
    cell.appendChild(jfCoverBox(obj));
    cell.appendChild(el("div", "rgttl", obj.name || (isItem ? "Item" : "Library")));
    if (isItem) {
      cell.appendChild(el("div", "rgmeta", jfItemMeta(obj)));
      cell.appendChild(el("div", "rgsub", String(obj.type || "Item").toUpperCase()));
    } else {
      cell.appendChild(el("div", "rgmeta", jfTypeLabel(obj.collection_type)));
      cell.appendChild(el("div", "rgsub", "JELLYFIN LIBRARY"));
    }
    return cell;
  }

  function jfListCover(obj) {
    var box = el("div", "rlogo");
    function fallback() {
      box.className = "rlogo noimg";
      box.innerHTML = "";
      box.appendChild(el("span", "rlogo-fb", jfInitials(obj && obj.name)));
      var b = jfTickBadge(obj);
      if (b) { box.appendChild(b); }
    }
    if (obj && obj.image) {
      var im = document.createElement("img");
      im.className = "art";
      im.src = obj.image;
      im.onerror = fallback;
      box.appendChild(im);
    } else {
      fallback();
      return box;
    }
    var badge = jfTickBadge(obj);
    if (badge) { box.appendChild(badge); }
    return box;
  }

  function renderJfListRow(it, sel) {
    var row = el("div", "rrow" + (sel ? " sel" : ""));
    var left = el("div", "rleft");
    left.appendChild(jfListCover(it));
    var c1 = el("div", "rcol1");
    c1.appendChild(el("div", "rchan", jfTypeLabel(it.type)));
    c1.appendChild(el("div", "rwhen", it.series || (it.year ? String(it.year) : "")));
    if (it.played) {
      c1.appendChild(el("div", "rwatch", "✓ WATCHED"));
    } else if (it.favorite) {
      c1.appendChild(el("div", "rwatch", "★ FAVOURITE"));
    }
    left.appendChild(c1);
    row.appendChild(left);
    var c2 = el("div", "rcol2");
    c2.appendChild(el("div", "rttl", it.name || ""));
    c2.appendChild(el("div", "repi", jfItemMeta(it)));
    row.appendChild(c2);
    return row;
  }

  function renderJfOpts() {
    var box = $("jf-opts");
    if (!box) { return; }
    if (!jfOptionsEnabled() || jfUi.focus !== "opts") {
      box.className = "ropts hidden";
      box.innerHTML = "";
      return;
    }
    box.className = "ropts";
    box.innerHTML = "";
    var defs = jfOptDefs();
    for (var i = 0; i < defs.length; i++) {
      var d = defs[i];
      var wrap = el("div", "ropt" + (jfUi.opt === i ? " focus" : ""));
      var lab = el("span", "olabel");
      lab.appendChild(el("span", "odot " + d.color, "●"));
      lab.appendChild(document.createTextNode(d.label));
      wrap.appendChild(lab);
      var curLabel = d.vals[0][1];
      for (var v = 0; v < d.vals.length; v++) {
        if (d.vals[v][0] === jfUi[d.key]) { curLabel = d.vals[v][1]; break; }
      }
      wrap.appendChild(el("span", "oval on", curLabel));
      box.appendChild(wrap);
    }
  }

  function jfOptSet(key, val) {
    jfUi[key] = val;
    jfUi.optTouched = true;
    if (key === "sort" && val === "random") { jfUi.randSalt++; }
    jfUi.sel = 0; jfUi.top = 0;
    log("jf: option " + key + "=" + val);
    jfSaveLibraryPrefs();
    renderJf();
  }

  function jfOptCycle() {
    var defs = jfOptDefs();
    var d = defs[jfUi.opt];
    if (!d) { return; }
    var cur = jfUi[d.key], next = d.vals[0][0];
    for (var i = 0; i < d.vals.length; i++) {
      if (d.vals[i][0] === cur) { next = d.vals[(i + 1) % d.vals.length][0]; break; }
    }
    jfOptSet(d.key, next);
  }

  function jfOptMove(dir) {
    var n = jfOptDefs().length;
    jfUi.opt = (jfUi.opt + dir + n) % n;
    renderJf();
  }

  function renderJfFoot() {
    var f = $("jf-foot");
    if (!f) { return; }
    var fr = jfCurFrame();
    if (fr && fr.kind === "movie") {
      f.textContent = "up/down: audio · left/right: button · OK: select · back: up";
    } else if (fr && fr.kind === "show") {
      if (fr.nextup) {
        f.textContent = jfUi.showFocus === "next"
          ? "left/right: button · OK: select · down: seasons · back: seasons"
          : "up: next up · left/right: season · OK: episodes · back: up";
      } else {
        f.textContent = "left/right: season · OK: episodes · back: up";
      }
    } else if (fr && fr.kind === "episodes") {
      f.textContent = "up/down: episode · left/right: button · OK: select · back: up";
    } else if (jfUi.focus === "opts") {
      f.textContent = "up/down: option · OK: change · right/back: grid";
    } else if (jfUi.stack.length) {
      if (fr && fr.error) { f.textContent = "back: up"; }
      else if (jfListView()) { f.textContent = "up/down: move · left: options · OK: play/open · back: up"; }
      else { f.textContent = "arrows: move · left at edge: options · OK: play/open · back: up"; }
    } else {
      f.textContent = jfUi.error ? "back: close" : "arrows: move · OK: open · back: close";
    }
  }

  function renderJf() {
    if (mode !== "jf") { return; }
    $("jf-brand").textContent = "Jellyfin";
    var frame = jfCurFrame();
    var list = jfCurrentList();
    var rawCount = frame ? (frame.items ? frame.items.length : 0) : jfUi.libraries.length;
    if (frame) {
      if (frame.kind === "movie") {
        $("jf-sub").textContent = frame.title +
          ((frame.loading && !frame.detail) ? " · loading…" : (frame.error && !frame.detail ? " · unavailable" : ""));
      } else if (frame.kind === "show") {
        $("jf-sub").textContent = frame.title +
          ((frame.loading && !frame.detail) ? " · loading…" : (frame.error ? " · unavailable" : ""));
      } else if (frame.kind === "episodes") {
        var epPre = frame.seriesTitle ? frame.seriesTitle + " · " : "";
        if (frame.loading && !(frame.episodes && frame.episodes.length)) {
          $("jf-sub").textContent = epPre + frame.title + " · loading…";
        } else if (frame.error) {
          $("jf-sub").textContent = epPre + frame.title + " · unavailable";
        } else {
          var en = frame.episodes ? frame.episodes.length : 0;
          $("jf-sub").textContent = epPre + frame.title + " · " + en + " episode" + (en === 1 ? "" : "s");
        }
      } else if (frame.loading && !rawCount) { $("jf-sub").textContent = frame.title + " · loading…"; }
      else if (frame.error) { $("jf-sub").textContent = frame.title + " · unavailable"; }
      else {
        var cnt = jfCurrentCount();
        if (list.length !== cnt) {
          $("jf-sub").textContent = frame.title + " · " + list.length + " of " + cnt + " items";
        } else {
          $("jf-sub").textContent = frame.title + " · " + cnt + " item" + (cnt === 1 ? "" : "s");
        }
      }
    } else if (jfUi.error) {
      $("jf-sub").textContent = "unavailable";
    } else if (!jfUi.loaded) {
      $("jf-sub").textContent = "loading…";
    } else {
      $("jf-sub").textContent = jfUi.libraries.length + " librar" + (jfUi.libraries.length === 1 ? "y" : "ies");
    }
    $("jf-clock").textContent = localClock(Math.floor(Date.now() / 1000));
    renderJfOpts();
    var body = $("jf-body");
    body.innerHTML = "";
    if (!jfUi.loaded) { renderJfFoot(); return; }
    if (frame && frame.kind === "movie") {
      renderJfMovie(frame, body);
      renderJfFoot();
      return;
    }
    if (frame && frame.kind === "show") {
      renderJfShow(frame, body);
      renderJfFoot();
      return;
    }
    if (frame && frame.kind === "episodes") {
      renderJfEpisodes(frame, body);
      renderJfFoot();
      return;
    }
    if (frame) {
      if (frame.loading && !(frame.items && frame.items.length)) {
        body.appendChild(el("div", "rempty", "Loading…"));
        renderJfFoot();
        return;
      }
      if (frame.error) {
        body.appendChild(el("div", "rempty", frame.error));
        renderJfFoot();
        return;
      }
      if (!list.length) {
        body.appendChild(el("div", "rempty", rawCount ? "No items match these options" : "This view is empty"));
        renderJfFoot();
        return;
      }
    } else {
      if (jfUi.error) {
        body.appendChild(el("div", "rempty", jfUi.error));
        renderJfFoot();
        return;
      }
      if (!jfUi.libraries.length) {
        body.appendChild(el("div", "rempty", "No Jellyfin libraries found"));
        renderJfFoot();
        return;
      }
    }
    var isItem = !!frame;
    if (isItem && jfUi.view === "list") {
      var endL = Math.min(list.length, jfUi.top + 6);
      for (var li = jfUi.top; li < endL; li++) {
        body.appendChild(renderJfListRow(list[li], li === jfUi.sel));
      }
    } else {
      var wrap = el("div", "rgrid" + (isItem && jfUi.view === "poster" ? " poster" : ""));
      body.appendChild(wrap);
      var rows = jfVisibleRows();
      var end = Math.min(list.length, jfUi.top + rows * jfGridCols());
      for (var i = jfUi.top; i < end; i++) {
        wrap.appendChild(renderJfGridCell(list[i], i === jfUi.sel, isItem));
      }
    }
    renderJfFoot();
  }

  function fetchJellyfinLibraries() {
    var x = new XMLHttpRequest();
    x.open("GET", "/api/jellyfin/libraries?t=" + Date.now(), true);
    x.timeout = 12000;
    x.onload = function () {
      var j = null;
      try { j = JSON.parse(x.responseText); } catch (e) { j = null; }
      if (x.status === 200 && j && j.ok && j.libraries) {
        jfUi.libraries = j.libraries;
        jfUi.error = "";
      } else {
        jfUi.libraries = [];
        jfUi.error = (x.status === 503 ? "Jellyfin is not configured" : "Jellyfin unavailable");
      }
      jfUi.loaded = true;
      if (!jfUi.stack.length) { jfKeepVisible(); }
      if (mode === "jf") { renderJf(); }
    };
    x.onerror = function () {
      jfUi.libraries = [];
      jfUi.error = "Jellyfin unavailable";
      jfUi.loaded = true;
      if (mode === "jf" && !jfUi.stack.length) { renderJf(); }
    };
    x.ontimeout = x.onerror;
    x.send();
  }

  function jfFetchFrame(frame) {
    frame.loading = true;
    frame.error = "";
    if (mode === "jf") { renderJf(); }
    var x = new XMLHttpRequest();
    x.open("GET", "/api/jellyfin/items?parent=" + encodeURIComponent(frame.parentId) +
      "&types=" + encodeURIComponent(frame.types) +
      "&recursive=" + (frame.recursive ? "1" : "0") + "&t=" + Date.now(), true);
    x.timeout = 20000;
    x.onload = function () {
      var j = null;
      try { j = JSON.parse(x.responseText); } catch (e) { j = null; }
      frame.loading = false;
      if (x.status === 200 && j && j.ok && j.items) {
        frame.items = j.items;
        frame.total = j.total || j.items.length;
        frame.error = "";
      } else {
        frame.items = [];
        frame.error = (x.status === 503 ? "Jellyfin is not configured" : "Jellyfin unavailable");
      }
      if (mode === "jf" && jfCurFrame() === frame) { jfKeepVisible(); renderJf(); }
    };
    x.onerror = function () {
      frame.loading = false;
      frame.items = [];
      frame.error = "Jellyfin unavailable";
      if (mode === "jf" && jfCurFrame() === frame) { renderJf(); }
    };
    x.ontimeout = x.onerror;
    x.send();
  }

  function jfDuration(ticks) {
    var sec = Math.round((num(ticks) || 0) / 10000000);
    if (sec <= 0) { return ""; }
    var h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
    if (m === 60) { h++; m = 0; }
    if (h > 0) { return h + "h " + m + "m"; }
    return m + " min";
  }

  function jfOptionsEnabled() {
    var f = jfCurFrame();
    return !!(jfUi.stack.length && f && (f.kind === "items" || !f.kind));
  }

  function jfShowKeepVisible(frame) {
    var n = (frame && frame.seasons ? frame.seasons.length : 0);
    if (!n) { jfUi.sel = 0; jfUi.top = 0; return; }
    if (jfUi.sel < 0) { jfUi.sel = 0; }
    if (jfUi.sel >= n) { jfUi.sel = n - 1; }
    var cols = 5;
    if (jfUi.sel < jfUi.top) { jfUi.top = jfUi.sel; }
    if (jfUi.sel >= jfUi.top + cols) { jfUi.top = jfUi.sel - cols + 1; }
    var maxTop = Math.max(0, n - cols);
    if (jfUi.top > maxTop) { jfUi.top = maxTop; }
    if (jfUi.top < 0) { jfUi.top = 0; }
  }

  function jfEpKeepVisible(frame) {
    var n = (frame && frame.episodes ? frame.episodes.length : 0);
    if (!n) { jfUi.sel = 0; jfUi.top = 0; return; }
    if (jfUi.sel < 0) { jfUi.sel = 0; }
    if (jfUi.sel >= n) { jfUi.sel = n - 1; }
    var rows = 5;
    if (jfUi.sel < jfUi.top) { jfUi.top = jfUi.sel; }
    if (jfUi.sel >= jfUi.top + rows) { jfUi.top = jfUi.sel - rows + 1; }
    var maxTop = Math.max(0, n - rows);
    if (jfUi.top > maxTop) { jfUi.top = maxTop; }
    if (jfUi.top < 0) { jfUi.top = 0; }
  }

  function jfFetchShow(frame) {
    frame.loading = true;
    frame.error = "";
    if (mode === "jf" && jfCurFrame() === frame) { renderJf(); }
    var res = { detail: null, seasons: null, nextup: null, err: "" };
    var left = 3;
    function check() {
      if (--left > 0) { return; }
      frame.loading = false;
      if (res.err) {
        frame.error = res.err;
      } else {
        frame.detail = res.detail;
        frame.seasons = res.seasons || [];
        var oldNextId = frame.nextup ? frame.nextup.id : "";
        frame.nextup = res.nextup || null;
        if (frame.nextup && frame.nextup.id !== oldNextId) { jfUi.btn = 0; }
        if (!frame.nextup) { jfUi.showFocus = "seasons"; }
      }
      if (mode === "jf" && jfCurFrame() === frame) { renderJf(); }
    }
    var x1 = new XMLHttpRequest();
    x1.open("GET", "/api/jellyfin/item?id=" + encodeURIComponent(frame.parentId) + "&t=" + Date.now(), true);
    x1.timeout = 15000;
    x1.onload = function () {
      var j = null;
      try { j = JSON.parse(x1.responseText); } catch (e) { j = null; }
      if (x1.status === 200 && j && j.ok && j.item) { res.detail = j.item; }
      else if (!res.err) { res.err = "Jellyfin unavailable"; }
      check();
    };
    x1.onerror = function () { if (!res.err) { res.err = "Jellyfin unavailable"; } check(); };
    x1.ontimeout = x1.onerror;
    x1.send();
    var x2 = new XMLHttpRequest();
    x2.open("GET", "/api/jellyfin/items?parent=" + encodeURIComponent(frame.parentId) +
      "&types=Season&recursive=0&t=" + Date.now(), true);
    x2.timeout = 15000;
    x2.onload = function () {
      var j = null;
      try { j = JSON.parse(x2.responseText); } catch (e) { j = null; }
      if (x2.status === 200 && j && j.ok && j.items) { res.seasons = j.items; }
      else if (!res.err) { res.err = "Jellyfin unavailable"; }
      check();
    };
    x2.onerror = function () { if (!res.err) { res.err = "Jellyfin unavailable"; } check(); };
    x2.ontimeout = x2.onerror;
    x2.send();
    var x3 = new XMLHttpRequest();
    x3.open("GET", "/api/jellyfin/nextup?series=" + encodeURIComponent(frame.parentId) + "&t=" + Date.now(), true);
    x3.timeout = 15000;
    x3.onload = function () {
      var j = null;
      try { j = JSON.parse(x3.responseText); } catch (e) { j = null; }
      if (x3.status === 200 && j && j.ok && j.item) { res.nextup = j.item; }
      check();
    };
    x3.onerror = function () { check(); };
    x3.ontimeout = x3.onerror;
    x3.send();
  }

  function jfOpenShow(series) {
    var cur = jfCurFrame();
    if (cur) { cur.sel = jfUi.sel; cur.top = jfUi.top; }
    else { jfUi.libSel = jfUi.sel; jfUi.libTop = jfUi.top; }
    var frame = { kind: "show", parentId: series.id, series: series, title: series.name,
      detail: null, seasons: null, nextup: null, loading: true, error: "", sel: 0, top: 0 };
    jfUi.stack.push(frame);
    jfUi.sel = 0; jfUi.top = 0; jfUi.focus = "list"; jfUi.showFocus = "seasons";
    log("jf: show " + series.name + " id=" + series.id);
    jfFetchShow(frame);
  }

  function jfFetchEpisodes(frame) {
    frame.loading = true;
    frame.error = "";
    if (mode === "jf" && jfCurFrame() === frame) { renderJf(); }
    var x = new XMLHttpRequest();
    x.open("GET", "/api/jellyfin/items?parent=" + encodeURIComponent(frame.parentId) +
      "&types=Episode&recursive=0&t=" + Date.now(), true);
    x.timeout = 15000;
    x.onload = function () {
      var j = null;
      try { j = JSON.parse(x.responseText); } catch (e) { j = null; }
      frame.loading = false;
      if (x.status === 200 && j && j.ok && j.items) {
        frame.episodes = j.items;
        frame.total = j.total || j.items.length;
        frame.error = "";
      } else {
        frame.episodes = [];
        frame.error = (x.status === 503 ? "Jellyfin is not configured" : "Jellyfin unavailable");
      }
      if (mode === "jf" && jfCurFrame() === frame) { renderJf(); }
    };
    x.onerror = function () {
      frame.loading = false;
      frame.episodes = [];
      frame.error = "Jellyfin unavailable";
      if (mode === "jf" && jfCurFrame() === frame) { renderJf(); }
    };
    x.ontimeout = x.onerror;
    x.send();
  }

  function jfOpenEpisodes(season, showFrame) {
    if (showFrame) { showFrame.sel = jfUi.sel; showFrame.top = jfUi.top; }
    var sImg = (season && season.image) ? season.image : "";
    var serImg = (showFrame && showFrame.detail && showFrame.detail.image) ? showFrame.detail.image :
      (showFrame && showFrame.series ? showFrame.series.image : "");
    var frame = { kind: "episodes", parentId: season.id, season: season, title: season.name || "Season",
      seriesTitle: showFrame ? showFrame.title : "", seriesImage: serImg || sImg,
      episodes: null, total: 0, loading: true, error: "", sel: 0, top: 0 };
    jfUi.stack.push(frame);
    jfUi.sel = 0; jfUi.top = 0; jfUi.btn = 0; jfUi.focus = "list";
    log("jf: season " + frame.title + " id=" + season.id);
    jfFetchEpisodes(frame);
  }

  function jfShowMove(d) {
    var f = jfCurFrame();
    if (!f || f.kind !== "show") { return; }
    var n = (f.seasons || []).length;
    if (!n) { return; }
    jfUi.sel = (jfUi.sel + d + n) % n;
    jfShowKeepVisible(f);
    renderJf();
  }

  function jfShowBtnMove(dx) {
    if (jfUi.showFocus !== "next") { return; }
    jfUi.btn = (jfUi.btn + dx + 4) % 4;
    renderJf();
  }

  function jfShowActivate() {
    var f = jfCurFrame();
    if (!f || f.kind !== "show") { return; }
    if (jfUi.showFocus === "next" && f.nextup) {
      var acts = ["play", "resume", "played", "fav"];
      var act = acts[jfUi.btn] || "play";
      if (act === "resume" && !(num(f.nextup.position_ticks) > 0)) { toast("No resume point"); return; }
      jfEpDoAction(f.nextup, act);
      return;
    }
    var list = f.seasons || [];
    var season = list[jfUi.sel];
    if (season) { jfOpenEpisodes(season, f); }
  }

  function jfEpMove(d) {
    var f = jfCurFrame();
    if (!f || f.kind !== "episodes") { return; }
    var n = (f.episodes || []).length;
    if (!n) { return; }
    var ns = jfUi.sel + d;
    if (ns < 0 || ns >= n) { return; }
    jfUi.sel = ns;
    jfEpKeepVisible(f);
    renderJf();
  }

  function jfEpActivate() {
    var f = jfCurFrame();
    if (!f || f.kind !== "episodes") { return; }
    var ep = (f.episodes || [])[jfUi.sel];
    if (ep) {
      log("jf: activate " + ep.name + " type=" + ep.type + " id=" + ep.id);
      jfStartPlay(ep);
    }
  }

  function jfEpSelected() {
    var f = jfCurFrame();
    if (!f || f.kind !== "episodes") { return null; }
    return (f.episodes || [])[jfUi.sel] || null;
  }

  function jfEpActions(ep, rowSel, btnIdx) {
    var wrap = el("div", "jfep-actions");
    var hasResume = (num(ep.position_ticks) || 0) > 0;
    var defs = [
      ["play", "play", "Play", false],
      ["resume", "resume", "Resume", !hasResume],
      ["played", "check", ep.played ? "Mark unplayed" : "Mark played", false],
      ["fav", "favorite", ep.favorite ? "Remove favourite" : "Favourite", false]
    ];
    for (var i = 0; i < defs.length; i++) {
      var d = defs[i];
      var cls = "jfep-btn " + d[0];
      if (rowSel && btnIdx === i) { cls += " focus"; }
      if (d[0] === "played" && ep.played) { cls += " on"; }
      if (d[0] === "fav" && ep.favorite) { cls += " on"; }
      if (d[3]) { cls += " disabled"; }
      var b = el("span", cls);
      b.setAttribute("title", d[2]);
      b.appendChild(jfIconSvg(d[1]));
      (function (item, action, disabled) {
        b.onclick = function () { if (!disabled) { jfEpDoAction(item, action); } };
      })(ep, d[0], d[3]);
      wrap.appendChild(b);
    }
    return wrap;
  }

  function jfEpPlay(ep, resume, audioIndex, audioTrack) {
    if (!ep) { return; }
    if (resume) {
      var sec = Math.floor((num(ep.position_ticks) || 0) / 10000000);
      if (sec <= 0) { toast("No resume point"); return; }
      jfStartPlay(ep, sec, audioIndex, audioTrack);
      return;
    }
    jfStartPlay(ep, 0, audioIndex, audioTrack);
  }

  function jfEpSetFlag(ep, flag, on) {
    if (!ep || ep._busy) { return; }
    ep._busy = true;
    var url = (flag === "played" ? "/api/jellyfin/played?id=" : "/api/jellyfin/favorite?id=") +
      encodeURIComponent(ep.id) + (flag === "played" ? "&played=" + (on ? "1" : "0") : "&favorite=" + (on ? "1" : "0"));
    var x = new XMLHttpRequest();
    x.open("POST", url, true);
    x.timeout = 12000;
    x.onload = function () {
      ep._busy = false;
      if (x.status === 200) {
        if (flag === "played") {
          ep.played = on;
          ep.position_ticks = 0;
        } else {
          ep.favorite = on;
        }
        jfSyncItemObject(ep);
        toast(flag === "played" ? (on ? "Marked played" : "Marked unplayed") : (on ? "Added to favourites" : "Removed from favourites"));
        if (mode === "jf") {
          var sf = jfCurFrame();
          if (flag === "played" && on && sf && sf.kind === "show" && sf.nextup && sf.nextup.id === ep.id) {
            jfFetchShow(sf);
          } else {
            renderJf();
          }
        }
      } else {
        toast("Jellyfin update failed");
      }
    };
    x.onerror = function () { ep._busy = false; toast("Jellyfin unavailable"); };
    x.ontimeout = x.onerror;
    x.send();
  }

  function jfEpTogglePlayed(ep) {
    if (ep) { jfEpSetFlag(ep, "played", !ep.played); }
  }

  function jfEpToggleFavourite(ep) {
    if (ep) { jfEpSetFlag(ep, "fav", !ep.favorite); }
  }

  function jfEpDoAction(ep, action) {
    if (action === "play") { jfEpPlay(ep, false); }
    else if (action === "resume") { jfEpPlay(ep, true); }
    else if (action === "played") { jfEpTogglePlayed(ep); }
    else if (action === "fav") { jfEpToggleFavourite(ep); }
  }

  function jfEpPage(dir) {
    var f = jfCurFrame();
    if (!f || f.kind !== "episodes") { return; }
    var n = (f.episodes || []).length;
    var rows = 5;
    var pages = Math.ceil(n / rows);
    if (n <= 0 || pages < 2) { return; }
    var maxTop = Math.max(0, n - rows);
    var p = Math.floor(jfUi.top / rows);
    if (jfUi.top >= maxTop && maxTop > 0) { p = pages - 1; }
    if (p < 0) { p = 0; }
    if (p > pages - 1) { p = pages - 1; }
    var np = p + dir;
    if (np < 0) { np = 0; }
    if (np > pages - 1) { np = pages - 1; }
    if (np === p) { return; }
    var offset = jfUi.sel - jfUi.top;
    if (offset < 0) { offset = 0; }
    if (offset >= rows) { offset = rows - 1; }
    var ntop = Math.min(np * rows, maxTop);
    jfUi.top = ntop;
    jfUi.sel = Math.min(n - 1, ntop + offset);
    renderJf();
  }

  function jfPage(dir) {
    var f = jfCurFrame();
    if (f && f.kind === "show") { jfShowMove(dir * 5); return; }
    if (f && f.kind === "episodes") { jfEpPage(dir); return; }
    var n = jfCurrentList().length;
    if (!n) { return; }
    var page = jfListView() ? 6 : ((jfUi.view === "poster" ? 2 : 3) * jfGridCols());
    var maxTop = Math.max(0, n - (jfListView() ? 6 : (jfUi.view === "poster" ? 2 : 3) * jfGridCols()));
    var offset = jfUi.sel - jfUi.top;
    if (offset < 0) { offset = 0; }
    if (offset >= page) { offset = page - 1; }
    var ntop = Math.max(0, Math.min(maxTop, jfUi.top + dir * page));
    jfUi.top = ntop;
    jfUi.sel = Math.min(n - 1, ntop + offset);
    jfKeepVisible();
    renderJf();
  }

  var JF_EP_ACTIONS = ["play", "resume", "played", "fav"];
  var JF_MOVIE_ACTIONS = ["play", "resume", "played", "fav"];

  function jfEpFocusMove(dx) {
    var f = jfCurFrame();
    if (!f || f.kind !== "episodes") { return; }
    if (jfUi.btn === -1) {
      if (dx > 0) { jfUi.btn = 0; }
    } else {
      var nb = jfUi.btn + dx;
      if (nb < 0) { jfUi.btn = -1; }
      else if (nb > 3) { jfUi.btn = 0; }
      else { jfUi.btn = nb; }
    }
    renderJf();
  }

  function jfEpPressSelected() {
    var f = jfCurFrame();
    if (!f || f.kind !== "episodes") { return; }
    if (jfUi.btn === -1) { jfMarkSeasonPlayed(); return; }
    var ep = jfEpSelected();
    if (!ep) { return; }
    jfEpDoAction(ep, JF_EP_ACTIONS[jfUi.btn] || "play");
  }

  function jfMarkSeasonPlayed() {
    var f = jfCurFrame();
    if (!f || f.kind !== "episodes") { return; }
    var eps = f.episodes || [];
    if (!eps.length) { return; }
    var unplayed = false;
    for (var i = 0; i < eps.length; i++) {
      if (!eps[i].played) { unplayed = true; break; }
    }
    if (!unplayed) { toast("Season already played"); return; }
    if (f._marking) { return; }
    f._marking = true;
    var x = new XMLHttpRequest();
    x.open("POST", "/api/jellyfin/season/played?id=" + encodeURIComponent(f.parentId), true);
    x.timeout = 30000;
    x.onload = function () {
      f._marking = false;
      var j = null;
      try { j = JSON.parse(x.responseText); } catch (e) { j = null; }
      if (x.status === 200 && j && j.ok) {
        for (var k = 0; k < eps.length; k++) {
          eps[k].played = true;
          eps[k].position_ticks = 0;
        }
        if (f.season) { f.season.played = true; }
        toast("Season marked played");
        if (mode === "jf") { renderJf(); }
      } else {
        toast("Jellyfin update failed");
      }
    };
    x.onerror = function () { f._marking = false; toast("Jellyfin unavailable"); };
    x.ontimeout = x.onerror;
    x.send();
  }

  function jfSyncItemObject(src) {
    if (!src || !src.id) { return; }
    function copy(dst) {
      if (!dst || dst === src || dst.id !== src.id) { return; }
      dst.played = src.played;
      dst.favorite = src.favorite;
      dst.position_ticks = src.position_ticks;
      if (src.played_percentage !== undefined) { dst.played_percentage = src.played_percentage; }
    }
    for (var i = 0; i < jfUi.stack.length; i++) {
      var fr = jfUi.stack[i];
      if (fr.detail) { copy(fr.detail); }
      if (fr.movie) { copy(fr.movie); }
      if (fr.nextup) { copy(fr.nextup); }
      if (fr.items) {
        for (var j = 0; j < fr.items.length; j++) { copy(fr.items[j]); }
      }
    }
  }

  function jfFetchMovie(frame) {
    frame.loading = true;
    frame.error = "";
    if (mode === "jf" && jfCurFrame() === frame) { renderJf(); }
    var x = new XMLHttpRequest();
    x.open("GET", "/api/jellyfin/item?id=" + encodeURIComponent(frame.parentId) + "&t=" + Date.now(), true);
    x.timeout = 15000;
    x.onload = function () {
      var j = null;
      try { j = JSON.parse(x.responseText); } catch (e) { j = null; }
      frame.loading = false;
      if (x.status === 200 && j && j.ok && j.item) {
        frame.detail = j.item;
        var ad = jfAudioDefault(j.item);
        frame.audio = ad ? num(ad.index) : -1;
        frame.audioTrack = ad ? jfAudioOrdinalOf(j.item, ad) : -1;
        frame.error = "";
      } else {
        frame.error = (x.status === 503 ? "Jellyfin is not configured" : "Jellyfin unavailable");
      }
      if (mode === "jf" && jfCurFrame() === frame) { renderJf(); }
    };
    x.onerror = function () {
      frame.loading = false;
      frame.error = "Jellyfin unavailable";
      if (mode === "jf" && jfCurFrame() === frame) { renderJf(); }
    };
    x.ontimeout = x.onerror;
    x.send();
  }

  function jfOpenMovie(movie) {
    var cur = jfCurFrame();
    if (cur) { cur.sel = jfUi.sel; cur.top = jfUi.top; }
    else { jfUi.libSel = jfUi.sel; jfUi.libTop = jfUi.top; }
    var frame = { kind: "movie", parentId: movie.id, movie: movie, title: movie.name,
      detail: null, loading: true, error: "", sel: 0, top: 0, audio: -1, audioTrack: -1 };
    jfUi.stack.push(frame);
    jfUi.sel = 0; jfUi.top = 0; jfUi.btn = 0;
    jfUi.focus = "list";
    log("jf: movie " + movie.name + " id=" + movie.id);
    jfFetchMovie(frame);
  }

  function jfMovieSelected() {
    var f = jfCurFrame();
    if (!f || f.kind !== "movie") { return null; }
    return f.detail || f.movie || null;
  }

  function jfMovieFocusMove(dx) {
    jfUi.btn = (jfUi.btn + dx + 4) % 4;
    renderJf();
  }

  function jfMovieAudioMove(dir) {
    var f = jfCurFrame();
    if (!f || f.kind !== "movie" || !f.detail) { return; }
    var list = jfAudioStreams(f.detail);
    if (list.length < 2) { return; }
    jfSelectedAudio(f, f.detail);
    var cur = num(f.audioTrack);
    if (cur < 0 || cur >= list.length) { cur = 0; }
    cur = (cur + dir + list.length) % list.length;
    f.audio = num(list[cur].index);
    f.audioTrack = cur;
    renderJf();
  }

  function jfMovieAction(action) {
    var d = jfMovieSelected();
    if (!d) { return; }
    var f = jfCurFrame();
    if (f && f.kind === "movie" && f.detail) { jfSelectedAudio(f, f.detail); }
    var ai = f ? f.audio : -1, at = f ? f.audioTrack : -1;
    if (action === "play") { jfStartPlay(d, 0, ai, at); }
    else if (action === "resume") { jfEpPlay(d, true, ai, at); }
    else if (action === "played") { jfEpTogglePlayed(d); }
    else if (action === "fav") { jfEpToggleFavourite(d); }
  }

  function jfMoviePressSelected() {
    jfMovieAction(JF_MOVIE_ACTIONS[jfUi.btn] || "play");
  }

  var JF_VIDEO_CODECS = { h264: "H.264", avc: "H.264", avc1: "H.264", hevc: "HEVC", h265: "HEVC", av1: "AV1", vp9: "VP9", vp8: "VP8", mpeg2video: "MPEG-2", vc1: "VC-1" };
  var JF_AUDIO_CODECS = { aac: "AAC", ac3: "AC-3", eac3: "E-AC-3", truehd: "TrueHD", dts: "DTS", flac: "FLAC", opus: "Opus", mp3: "MP3", vorbis: "Vorbis", pcm: "PCM" };

  function jfVideoStream(d) {
    var media = (d && d.media) ? d.media : [];
    for (var i = 0; i < media.length; i++) {
      if (String(media[i].type || "").toLowerCase() === "video") { return media[i]; }
    }
    return null;
  }

  function jfVideoResLabel(v) {
    var w = num(v && v.width) || 0, h = num(v && v.height) || 0;
    if ((w === 3840 || w === 4096) && h === 2160) { return "4K"; }
    if (w === 2560 && h === 1440) { return "1440p"; }
    if (w === 1920 && h === 1080) { return "1080p"; }
    if (w === 1280 && h === 720) { return "720p"; }
    if (w === 720 && h === 576) { return "576p"; }
    if ((w === 720 || w === 854) && h === 480) { return "480p"; }
    if (w > 0 && h > 0) { return w + "\u00d7" + h; }
    if (h > 0) { return h + "p"; }
    return "";
  }

  function jfVideoSummary(d) {
    var v = jfVideoStream(d);
    if (!v) { return ""; }
    var parts = [];
    var res = jfVideoResLabel(v);
    if (res) { parts.push(res); }
    var codec = jfVideoCodecs(v.codec);
    if (codec) { parts.push(codec); }
    var raw = String(v.video_range || "").toUpperCase();
    var range = "";
    if (!raw || raw === "SDR") { range = "SDR"; }
    else if (raw.indexOf("DOVI") >= 0) { range = "Dolby Vision"; }
    else if (raw.indexOf("HDR10PLUS") >= 0) { range = "HDR10+"; }
    else if (raw.indexOf("HDR10") >= 0) { range = "HDR10"; }
    else if (raw.indexOf("HLG") >= 0) { range = "HLG"; }
    else if (raw !== "UNKNOWN") { range = raw; }
    if (range) { parts.push(range); }
    var fps = num(v.frame_rate) || 0;
    if (fps > 31) { parts.push(Math.round(fps) + "fps"); }
    return parts.join(" ");
  }

  function jfVideoCodecs(codec) {
    var c = String(codec || "").toLowerCase();
    if (!c) { return ""; }
    return JF_VIDEO_CODECS[c] || c.toUpperCase();
  }

  function jfAudioSummary(a) {
    var parts = [];
    var codec = String(a.codec || "").toLowerCase();
    if (codec) { parts.push(JF_AUDIO_CODECS[codec] || codec.toUpperCase()); }
    var ch = num(a.channels) || 0;
    var layout = String(a.channel_layout || "").toLowerCase();
    var chLabel = "";
    if (ch === 1) { chLabel = "Mono"; }
    else if (ch === 2) { chLabel = "2.0"; }
    else if (ch === 6 || layout.indexOf("5.1") >= 0) { chLabel = "5.1"; }
    else if (ch === 8 || layout.indexOf("7.1") >= 0) { chLabel = "7.1"; }
    else if (ch > 0) { chLabel = ch + "ch"; }
    if (chLabel) { parts.push(chLabel); }
    var title = String(a.title || "").trim();
    if (title && title.length <= 28 && title.toLowerCase().indexOf(codec) < 0) { parts.push(title); }
    if (a.default) { parts.push("Default"); }
    return parts.join(" - ");
  }

  function jfAudioStreams(d) {
    var media = (d && d.media) ? d.media : [];
    var out = [];
    for (var i = 0; i < media.length; i++) {
      if (String(media[i].type || "").toLowerCase() === "audio") { out.push(media[i]); }
    }
    return out;
  }

  function jfAudioOrdinalOf(d, stream) {
    var list = jfAudioStreams(d);
    for (var i = 0; i < list.length; i++) {
      if (list[i] === stream || (num(list[i].index) === num(stream.index) && num(list[i].index) >= 0)) { return i; }
    }
    return -1;
  }

  function jfAudioDefault(d) {
    var list = jfAudioStreams(d);
    if (!list.length) { return null; }
    var def = null;
    for (var i = 0; i < list.length; i++) {
      if (list[i].default) { def = list[i]; break; }
    }
    if (def && def.direct_playable) { return def; }
    for (var j = 0; j < list.length; j++) {
      if (list[j].direct_playable) { return list[j]; }
    }
    return def || list[0];
  }

  function jfSelectedAudio(frame, d) {
    var list = jfAudioStreams(d);
    if (!list.length) { return null; }
    var want = frame ? num(frame.audio) : -1;
    for (var i = 0; i < list.length; i++) {
      if (num(list[i].index) === want) {
        if (frame) { frame.audioTrack = i; }
        return list[i];
      }
    }
    var ad = jfAudioDefault(d);
    if (frame && ad) {
      frame.audio = num(ad.index);
      frame.audioTrack = jfAudioOrdinalOf(d, ad);
    }
    return ad;
  }

  function jfMovieActions(d, btnIdx) {
    var wrap = el("div", "jfmovie-actions");
    var hasResume = (num(d.position_ticks) || 0) > 0;
    var defs = [
      ["play", "play", "Play", false],
      ["resume", "resume", "Resume", !hasResume],
      ["played", "check", d.played ? "Played" : "Mark Played", false],
      ["fav", "favorite", "Favourite", false]
    ];
    for (var i = 0; i < defs.length; i++) {
      var def = defs[i];
      var cls = "jfmovie-btn " + def[0];
      if (btnIdx === i) { cls += " focus"; }
      if (def[0] === "played" && d.played) { cls += " on"; }
      if (def[0] === "fav" && d.favorite) { cls += " on"; }
      if (def[3]) { cls += " disabled"; }
      var b = el("span", cls);
      b.setAttribute("title", def[2]);
      b.setAttribute("aria-label", def[2]);
      b.appendChild(jfIconSvg(def[1]));
      (function (item, action, disabled) {
        b.onclick = function () { if (!disabled) { jfMovieAction(action); } };
      })(d, def[0], def[3]);
      wrap.appendChild(b);
    }
    return wrap;
  }

  function renderJfMovie(frame, body) {
    if (frame.loading && !frame.detail) {
      body.appendChild(el("div", "rempty", "Loading…"));
      return;
    }
    if (frame.error && !frame.detail) {
      body.appendChild(el("div", "rempty", frame.error));
      return;
    }
    var d = frame.detail || frame.movie || {};
    var wrap = el("div", "jfshow jfmovie");
    wrap.appendChild(jfArtBox(d, "jfshow-art"));
    var info = el("div", "jfshow-info");
    info.appendChild(el("div", "jfshow-title", d.name || frame.title || ""));
    var meta = [];
    if (d.year) { meta.push(String(d.year)); }
    var dur = jfDuration(d.runtime_ticks);
    if (dur) { meta.push(dur); }
    if (d.official_rating) { meta.push(d.official_rating); }
    if (num(d.community_rating) > 0) { meta.push("★ " + (Math.round(num(d.community_rating) * 10) / 10)); }
    if (d.genres && d.genres.length) { meta.push(d.genres.slice(0, 3).join(", ")); }
    if (d.played) { meta.push("Watched"); }
    else if (num(d.played_percentage) > 0) { meta.push(Math.round(num(d.played_percentage)) + "% watched"); }
    info.appendChild(el("div", "jfshow-meta", meta.join(" · ")));
    if (d.overview) { info.appendChild(el("div", "jfshow-overview", d.overview)); }
    var vsum = jfVideoSummary(d);
    var auds = jfAudioStreams(d);
    var sela = jfSelectedAudio(frame, d);
    if (vsum || auds.length) {
      var md = el("div", "jfmedia");
      if (vsum) {
        var vr = el("div", "jfmedia-row");
        vr.appendChild(el("span", "jfmedia-lab", "Video"));
        vr.appendChild(el("span", "jfmedia-val", vsum));
        md.appendChild(vr);
      }
      if (auds.length) {
        var selOrd = num(frame.audioTrack);
        if (selOrd < 0 || selOrd >= auds.length) { selOrd = jfAudioOrdinalOf(d, sela); }
        var maxA = 3, startA = 0;
        if (auds.length > maxA) {
          startA = Math.max(0, Math.min(selOrd - 1, auds.length - maxA));
        }
        var endA = Math.min(auds.length, startA + maxA);
        for (var ai = startA; ai < endA; ai++) {
          var ar = el("div", "jfmedia-row jfaudio" + (ai === selOrd ? " sel" : ""));
          ar.appendChild(el("span", "jfmedia-lab", "Audio"));
          ar.appendChild(el("span", "jfmedia-val", jfAudioSummary(auds[ai])));
          if (auds.length > 1) {
            ar.appendChild(el("span", "jfmedia-count", (ai + 1) + "/" + auds.length));
          }
          md.appendChild(ar);
        }
      }
      info.appendChild(md);
    }
    var needWarn = sela ? !sela.direct_playable : !!d.needs_transcode;
    if (needWarn) {
      var wv = jfVideoStream(d);
      var wres = jfVideoResLabel(wv);
      var wtxt = "Transcode needed \u2014 plays as " + (d.transcode_target || "720p30 H.264/AAC (HLS)");
      if (wres) { wtxt += " \u00b7 source " + wres; }
      info.appendChild(el("div", "jfwarn", wtxt));
    }
    info.appendChild(jfMovieActions(d, jfUi.btn));
    wrap.appendChild(info);
    body.appendChild(wrap);
  }

  function renderJfShow(frame, body) {
    if (frame.loading && !frame.detail) {
      body.appendChild(el("div", "rempty", "Loading…"));
      return;
    }
    if (frame.error) {
      body.appendChild(el("div", "rempty", frame.error));
      return;
    }
    var d = frame.detail || frame.series || {};
    var wrap = el("div", "jfshow" + (frame.nextup ? " has-nextup" : ""));
    wrap.appendChild(jfArtBox(d, "jfshow-art"));
    var info = el("div", "jfshow-info");
    info.appendChild(el("div", "jfshow-title", d.name || frame.title || ""));
    var meta = [];
    if (d.year) { meta.push(String(d.year)); }
    if (d.series_status) { meta.push(d.series_status); }
    var seasons = frame.seasons || [];
    meta.push(seasons.length + " season" + (seasons.length === 1 ? "" : "s"));
    if (d.played) { meta.push("Watched"); }
    else if (num(d.played_percentage) > 0) { meta.push(Math.round(num(d.played_percentage)) + "% watched"); }
    info.appendChild(el("div", "jfshow-meta", meta.join(" · ")));
    if (d.overview) { info.appendChild(el("div", "jfshow-overview", d.overview)); }
    if (frame.nextup) {
      var nx = frame.nextup;
      info.appendChild(el("div", "jfseasons-head jfnext-head", "Next up"));
      var nl = el("div", "jfnext");
      var nrow = el("div", "jfep-row jfnext-row" + (jfUi.showFocus === "next" ? " sel" : ""));
      nrow.appendChild(jfArtBox(nx, "jfep-thumb"));
      var ninfo = el("div", "jfep-info");
      var nseason = num(nx.season_number) || 0;
      var nep = num(nx.episode_number) || 0;
      var nnum = nseason > 0 ? ("S" + p2(nseason) + " E" + p2(nep)) : ("E" + p2(nep));
      ninfo.appendChild(el("div", "jfep-name", nnum + (nx.name ? " - " + nx.name : "")));
      var nparts = [];
      var nowSec = Math.floor(Date.now() / 1000);
      var rt = num(nx.runtime_ticks) || 0, posT = num(nx.position_ticks) || 0;
      var rem = (rt > 0 && posT > 0) ? Math.max(0, rt - posT) : rt;
      var ndur = jfDuration(rem > 0 ? rem : rt);
      if (ndur) { nparts.push(ndur + (posT > 0 ? " left" : "")); }
      var nsecs = Math.round((rem > 0 ? rem : rt) / 10000000);
      if (nsecs > 0) { nparts.push("Ends at " + localClock(nowSec + nsecs)); }
      ninfo.appendChild(el("div", "jfep-meta", nparts.join(" · ")));
      nrow.appendChild(ninfo);
      nrow.appendChild(jfEpActions(nx, jfUi.showFocus === "next", jfUi.btn));
      nl.appendChild(nrow);
      info.appendChild(nl);
    }
    info.appendChild(el("div", "jfseasons-head", "Seasons"));
    var sw = el("div", "jfseasons");
    if (!seasons.length) {
      sw.appendChild(el("div", "jfshow-meta", "No seasons"));
    } else {
      jfShowKeepVisible(frame);
      var end = Math.min(seasons.length, jfUi.top + 5);
      for (var i = jfUi.top; i < end; i++) {
        var s = seasons[i];
        var card = el("div", "jfseason" + (i === jfUi.sel ? " sel" : ""));
        card.appendChild(jfArtBox(s, "jfseason-art"));
        card.appendChild(el("div", "jfseason-name", s.name || ("Season " + (s.index_number || ""))));
        sw.appendChild(card);
      }
    }
    info.appendChild(sw);
    wrap.appendChild(info);
    body.appendChild(wrap);
  }

  function renderJfEpisodes(frame, body) {
    if (frame.loading && !(frame.episodes && frame.episodes.length)) {
      body.appendChild(el("div", "rempty", "Loading…"));
      return;
    }
    if (frame.error) {
      body.appendChild(el("div", "rempty", frame.error));
      return;
    }
    var season = frame.season || {};
    var eps = frame.episodes || [];
    var wrap = el("div", "jfep");
    var left = el("div", "jfep-left");
    var artObj = { name: season.name || frame.title, image: season.image || frame.seriesImage, played: season.played };
    left.appendChild(jfArtBox(artObj, "jfep-art"));
    var allPlayed = eps.length > 0;
    for (var ai = 0; ai < eps.length; ai++) { if (!eps[ai].played) { allPlayed = false; break; } }
    var mark = el("div", "jfseason-mark" + (allPlayed ? " done" : "") + (jfUi.btn === -1 ? " focus" : ""));
    mark.appendChild(jfIconSvg("check"));
    mark.appendChild(el("span", "jfseason-mark-txt", allPlayed ? "Season Played" : "Mark Season Played"));
    mark.onclick = function () { jfMarkSeasonPlayed(); };
    left.appendChild(mark);
    wrap.appendChild(left);
    var right = el("div", "jfep-right");
    var head = el("div", "jfep-head");
    head.appendChild(el("div", "jfep-title", season.name || frame.title || "Season"));
    var subText = (frame.seriesTitle ? frame.seriesTitle + " · " : "") + eps.length + " episode" + (eps.length === 1 ? "" : "s");
    head.appendChild(el("div", "jfep-sub", subText));
    right.appendChild(head);
    var list = el("div", "jfep-list");
    if (!eps.length) {
      list.appendChild(el("div", "rempty", "No episodes"));
    } else {
      jfEpKeepVisible(frame);
      var now = Math.floor(Date.now() / 1000);
      var end = Math.min(eps.length, jfUi.top + 5);
      for (var i = jfUi.top; i < end; i++) {
        var ep = eps[i];
        var row = el("div", "jfep-row" + (i === jfUi.sel ? " sel" : ""));
        row.appendChild(jfArtBox(ep, "jfep-thumb"));
        var inf = el("div", "jfep-info");
        var numStr = "E" + p2(num(ep.episode_number) || 0);
        inf.appendChild(el("div", "jfep-name", numStr + (ep.name ? " · " + ep.name : "")));
        var parts = [];
        var dur = jfDuration(ep.runtime_ticks);
        if (dur) { parts.push(dur); }
        var secs = Math.round((num(ep.runtime_ticks) || 0) / 10000000);
        if (secs > 0) { parts.push("Ends at " + localClock(now + secs)); }
        var m = el("div", "jfep-meta", parts.join(" · "));
        if (ep.played) { m.appendChild(el("span", "watched", " · ✓ Watched")); }
        inf.appendChild(m);
        row.appendChild(inf);
        row.appendChild(jfEpActions(ep, i === jfUi.sel, jfUi.btn));
        list.appendChild(row);
      }
    }
    right.appendChild(list);
    wrap.appendChild(right);
    body.appendChild(wrap);
  }

  function jfPushFrame(parentId, types, recursive, title) {
    var cur = jfCurFrame();
    if (cur) { cur.sel = jfUi.sel; cur.top = jfUi.top; }
    else { jfUi.libSel = jfUi.sel; jfUi.libTop = jfUi.top; }
    var frame = { kind: "items", parentId: parentId, types: types, recursive: !!recursive, title: title,
      items: null, total: 0, loading: true, error: "", sel: 0, top: 0 };
    jfUi.stack.push(frame);
    jfUi.sel = 0; jfUi.top = 0;
    jfUi.focus = "list";
    jfUi.optTouched = false;
    jfApplyLibraryPrefs(parentId, true);
    log("jf: open " + title + " types=" + types + " parent=" + parentId);
    jfFetchFrame(frame);
  }

  function openJellyfin() {
    if (mode !== "live" && mode !== "menu") { return; }
    microClose();
    if (mode === "menu") { closeMenu(); }
    weakHide();
    hideOsd(); hideMsg(); clearDigits();
    if (ts.mode === "paused") { hideTsOsd(); }
    mode = "jf";
    jfUi.loaded = false;
    jfUi.libraries = [];
    jfUi.error = "";
    jfUi.sel = 0; jfUi.top = 0;
    jfUi.stack = [];
    jfUi.focus = "list"; jfUi.opt = 0;
    $("jf").className = "";
    if (jfUi.timer) { clearInterval(jfUi.timer); }
    jfUi.timer = setInterval(function () {
      if (mode === "jf" && !jfUi.stack.length) { fetchJellyfinLibraries(); }
    }, 30000);
    log("jf: open");
    fetchJellyfinPrefs();
    renderJf();
    fetchJellyfinLibraries();
  }

  function closeJellyfin(silent) {
    if (jfUi.timer) { clearInterval(jfUi.timer); jfUi.timer = null; }
    $("jf").className = "hidden";
    mode = "live";
    if (!silent) {
      if (weakRestore()) { log("jf: close"); return; }
      if (ts.mode === "paused") { livePauseInfoRefresh(); }
    } else {
      weakHide();
    }
    log("jf: close");
  }

  function jfMove(dx, dy) {
    var n = jfCurrentList().length;
    if (!n) { return; }
    if (jfListView()) {
      if (dy !== 0) {
        var nv = jfUi.sel + dy;
        if (nv >= 0 && nv < n) { jfUi.sel = nv; }
      }
    } else {
      var cols = jfGridCols();
      if (dy !== 0) {
        var ny = jfUi.sel + dy * cols;
        if (ny >= 0 && ny < n) { jfUi.sel = ny; }
      } else if (dx !== 0) {
        jfUi.sel = (jfUi.sel + dx + n) % n;
      }
    }
    jfKeepVisible();
    renderJf();
  }

  function jfBack() {
    var cf = jfCurFrame();
    if (cf && cf.kind === "show" && jfUi.showFocus === "next") { jfUi.showFocus = "seasons"; renderJf(); return; }
    if (jfUi.focus === "opts") { jfUi.focus = "list"; renderJf(); return; }
    if (!jfUi.stack.length) { closeJellyfin(); return; }
    jfUi.stack.pop();
    jfUi.focus = "list";
    jfUi.optTouched = false;
    var f = jfCurFrame();
    if (f) {
      jfUi.sel = num(f.sel) || 0;
      jfUi.top = num(f.top) || 0;
      if (f.kind === "items") { jfApplyLibraryPrefs(f.parentId, false); }
    } else {
      jfUi.sel = num(jfUi.libSel) || 0;
      jfUi.top = num(jfUi.libTop) || 0;
    }
    log("jf: back stack=" + jfUi.stack.length);
    renderJf();
  }

  function jfActivate() {
    var list = jfCurrentList();
    var x = list[jfUi.sel];
    if (!x) { return; }
    var frame = jfCurFrame();
    if (!frame) {
      var types = (x.collection_type === "tvshows") ? "Series" : "Movie,Series,Video";
      var rec = (x.collection_type === "tvshows");
      jfPushFrame(x.id, types, rec, x.name);
      return;
    }
    var t = String(x.type || "").toLowerCase();
    if (t === "series") {
      jfOpenShow(x);
      return;
    }
    if (t === "movie") {
      jfOpenMovie(x);
      return;
    }
    if (t === "season") {
      jfOpenEpisodes(x, frame && frame.kind === "show" ? frame : null);
      return;
    }
    log("jf: activate " + x.name + " type=" + x.type + " id=" + x.id);
    jfStartPlay(x);
  }

  function jfHlsLoadScript(cb) {
    if (window.Hls) { cb(); return; }
    if (jfPlay._hlsLoading) { return; }
    jfPlay._hlsLoading = true;
    var s = document.createElement("script");
    s.src = "/hls-1.2.0.min.js";
    s.onload = function () { jfPlay._hlsLoading = false; cb(); };
    s.onerror = function () {
      jfPlay._hlsLoading = false;
      toast("hls.js failed to load");
      jfStopPlay("jf");
    };
    document.head.appendChild(s);
  }

  function jfStartHlsPlay(item, planUrl, token, startSec, gen) {
    if (gen !== jfPlay.gen || mode !== "jfplay") { return; }
    jfPlay.hls = true;
    jfPlay.token = token || "";
    jfPlay.hlsObj = null;
    jfHlsLoadScript(function () {
      if (gen !== jfPlay.gen || mode !== "jfplay") { return; }
      if (!window.Hls || !Hls.isSupported()) {
        toast("HLS not supported");
        jfStopPlay("jf");
        return;
      }
      var wrap = $("jfvideo-wrap"), v = $("jfvideo");
      if (!wrap || !v) {
        toast("Playback failed");
        jfStopPlay("jf");
        return;
      }
      $("jf").className = "hidden";
      try { v.onerror = null; v.pause(); v.removeAttribute("src"); v.load(); } catch (e) { }
      v.muted = true;
      v.volume = 0.5;
      wrap.className = "";
      iptvVideoBodyClass(true);
      var hcfg = { debug: false, enableWorker: false, subtitleDisplay: false, renderTextTracksNatively: false,
        manifestLoadingMaxRetry: 2, manifestLoadingRetryDelay: 1000, manifestLoadingMaxRetryTimeout: 16000 };
      if (typeof startSec === "number" && startSec > 0) { hcfg.startPosition = startSec; }
      var hls = new Hls(hcfg);
      jfPlay.hlsObj = hls;
      hls.on(Hls.Events.ERROR, function (ev, data) {
        if (gen !== jfPlay.gen) { return; }
        if (data && data.fatal) {
          log("jf: hls error " + (data.details || ""));
          toast("Playback failed");
          jfStopPlay("jf");
        }
      });
      hls.on(Hls.Events.MANIFEST_PARSED, function () {
        if (gen !== jfPlay.gen || mode !== "jfplay") { return; }
        try { hls.subtitleTrack = -1; } catch (e) { }
        iptvDisableSubs(v);
        jfPlay.starting = false;
        jfPlay.active = true;
        jfPlay.ticks = 0;
        if (jfPlay.timer) { clearInterval(jfPlay.timer); }
        jfPlay.timer = setInterval(jfPlayTick, 1000);
        v.muted = true;
        try { v.play(); } catch (e) { }
        setTimeout(function () {
          if (gen !== jfPlay.gen || !jfPlay.active || jfPlay.paused) { return; }
          v.muted = false;
          if (v.paused) { try { v.play(); } catch (e) { } }
        }, 1500);
        log("jf: hls start " + item.name + " start=" + (startSec || 0));
        if (startSec > 0) { toast("Resuming at " + jfFmtRuntime(startSec * 10000000)); }
      });
      v.onerror = function () {
        if (gen !== jfPlay.gen) { return; }
        log("jf: hls video error");
        toast("Playback failed");
        jfStopPlay("jf");
      };
      hls.loadSource(planUrl);
      hls.attachMedia(v);
    });
  }

  function jfSetNativeAudio(gen, audioIndex, fallbackTrack, tries) {
    if (!(audioIndex >= 0) && !(fallbackTrack >= 0)) { return; }
    tries = tries || 0;
    setTimeout(function () {
      if (!jfPlay.active || jfPlay.gen !== gen) { return; }
      var n = -1;
      try { n = num(call("Ag_audio_getNoOfTrack", [])); } catch (e) { }
      if (!(n > 0)) {
        if (tries < 14) { jfSetNativeAudio(gen, audioIndex, fallbackTrack, tries + 1); }
        return;
      }
      var want = -1;
      var pidWanted = audioIndex >= 0 ? audioIndex + 1 : -1;
      if (n > 0 && pidWanted >= 0) {
        for (var i = 0; i < n; i++) {
          var pid = -1;
          try { pid = num(call("Ag_audio_getPIDByIndex", [i])); } catch (e) { }
          if (pid === pidWanted) { want = i; break; }
        }
      }
      if (want < 0 && fallbackTrack >= 0 && fallbackTrack < n) { want = fallbackTrack; }
      var cur = -1;
      try { cur = num(call("Ag_audio_getTrack", [])); } catch (e) { }
      if (want < 0 && n > 0) {
        if (cur < 0 || cur >= n) { want = 0; }
      }
      if (want < 0) {
        if (tries < 14) { jfSetNativeAudio(gen, audioIndex, fallbackTrack, tries + 1); }
        return;
      }
      if (cur === want && tries > 0) {
        if (tries === 1) { log("jf: native audio ok track=" + cur + " n=" + n + " index=" + audioIndex); }
        return;
      }
      var r = -1;
      try { r = call("Ag_audio_setTrackByIndex", [want]); } catch (e) { }
      log("jf: native audio index=" + audioIndex + " pid=" + pidWanted + " -> track=" + want + " r=" + r + " cur=" + cur + " n=" + n + " try=" + tries);
      if (tries < 12) { jfSetNativeAudio(gen, audioIndex, fallbackTrack, tries + 1); }
    }, tries === 0 ? 400 : 450);
  }

  function jfResumeSeekReady(gen, sec, tries) {
    if (!jfPlay.active || jfPlay.gen !== gen) { return; }
    tries = tries || 0;
    var st = -1, cur = -1, n = -1;
    try {
      st = num(call("Ag_vod_getStatus", []));
      cur = num(call("Ag_vod_getCurrentTime", []));
      n = num(call("Ag_audio_getNoOfTrack", []));
    } catch (e) { }
    var ready = (st === 1 && n > 0 && cur > 0);
    if (ready || tries >= 20) {
      var sr = -1;
      try { sr = call("Ag_vod_seek", [sec]); } catch (e) { }
      log("jf: resume seek " + sec + " r=" + sr + " st=" + st + " cur=" + cur + " n=" + n + " tries=" + tries);
      toast("Resuming at " + jfFmtRuntime(sec * 10000000));
      setTimeout(function () {
        if (jfPlay.active && jfPlay.gen === gen) { jfSetNativeAudio(gen, jfPlay.audioIndex, jfPlay.audioTrack, 0); }
      }, 350);
      if (num(sr) !== 0 && tries < 24) {
        setTimeout(function () { jfResumeSeekReady(gen, sec, tries + 1); }, 300);
      }
      return;
    }
    setTimeout(function () { jfResumeSeekReady(gen, sec, tries + 1); }, 250);
  }

  function jfStartNativePlay(item, gen) {
    if (gen !== jfPlay.gen || mode !== "jfplay") { return; }
    jfPlay.hls = false;
    var base = window.location.protocol + "//" + window.location.host;
    var url = base + "/api/jellyfin/stream?id=" + encodeURIComponent(item.id);
    var r = -1;
    try { r = call("Ag_vod_play", [url, 0]); } catch (e) { log("jf: play err " + e); }
    log("jf: native play r=" + r);
    jfPlay.starting = false;
    if (num(r) !== 0) {
      toast("Playback failed");
      jfStopPlay("jf");
      return;
    }
    jfPlay.active = true;
    jfPlay.ticks = 0;
    if (jfPlay.timer) { clearInterval(jfPlay.timer); }
    jfPlay.timer = setInterval(jfPlayTick, 1000);
    jfSetNativeAudio(gen, jfPlay.audioIndex, jfPlay.audioTrack, 0);
    if (jfPlay.startAt > 0) {
      jfResumeSeekReady(gen, jfPlay.startAt, 0);
    }
  }

  function jfStartPlay(item, startSec, audioIndex, audioTrack) {
    if (jfPlay.active || jfPlay.starting) { return; }
    var v = daemon && daemon.viewing_lcn ? daemon.viewing_lcn : null;
    var lcn = (v && num(v.lcn)) || lastLcn || 7;
    jfPlay.gen++;
    var gen = jfPlay.gen;
    jfPlay.item = item;
    jfPlay.audioIndex = (audioIndex !== undefined && audioIndex !== null) ? num(audioIndex) : -1;
    jfPlay.audioTrack = (audioTrack !== undefined && audioTrack !== null) ? num(audioTrack) : -1;
    jfPlay.lcn = lcn;
    jfPlay.paused = false;
    jfPlay.starting = true;
    jfPlay.hls = false;
    jfPlay.token = "";
    jfPlay.hlsObj = null;
    jfPlay.startAt = Math.max(0, Math.floor(num(startSec) || 0));
    jfPlay.overviewId = "";
    if (jfPlay.seekTimer) { clearTimeout(jfPlay.seekTimer); jfPlay.seekTimer = null; }
    if (jfPlay.seekUnmuteTimer) { clearTimeout(jfPlay.seekUnmuteTimer); jfPlay.seekUnmuteTimer = null; }
    if (jfPlay.seekMutePrev !== null && jfPlay.seekMutePrev !== undefined) { playerMuteRestore(jfPlay.seekMutePrev); jfPlay.seekMutePrev = null; }
    jfPlay.seekTarget = null;
    jfPlay.ticks = 0;
    jfPlay.lastCur = 0;
    jfPlay.total = 0;
    $("jf").className = "hidden";
    mode = "jfplay";
    log("jf: play " + item.name + " id=" + item.id + " lcn=" + lcn);
    toast("Starting " + item.name);
    try { call("Ag_timeShift_stop", [1]); } catch (e) { }
    try { call("Ag_dvb_stop", [0]); } catch (e) { }
    setTimeout(function () {
      if (gen !== jfPlay.gen || mode !== "jfplay") { return; }
      var x = new XMLHttpRequest();
      var planUrl = "/api/jellyfin/plan?id=" + encodeURIComponent(item.id) + "&t=" + Date.now();
      if (jfPlay.audioIndex >= 0) { planUrl += "&audio=" + jfPlay.audioIndex; }
      x.open("GET", planUrl, true);
      x.timeout = 15000;
      x.onload = function () {
        if (gen !== jfPlay.gen || mode !== "jfplay") { return; }
        var j = null;
        try { j = JSON.parse(x.responseText); } catch (e) { j = null; }
        if (x.status === 200 && j && j.ok && j.mode === "direct") {
          if (j.audio_index !== undefined && j.audio_index !== null && jfPlay.audioIndex < 0) {
            jfPlay.audioIndex = num(j.audio_index);
            log("jf: plan default audio index=" + jfPlay.audioIndex);
          }
          jfStartNativePlay(item, gen);
        } else if (x.status === 200 && j && j.ok && j.mode === "hls" && j.url) {
          jfStartHlsPlay(item, j.url, j.token, jfPlay.startAt, gen);
        } else {
          toast("Playback failed");
          jfStopPlay("jf");
        }
      };
      x.onerror = function () {
        if (gen !== jfPlay.gen) { return; }
        toast("Jellyfin unavailable");
        jfStopPlay("jf");
      };
      x.ontimeout = x.onerror;
      x.send();
    }, 2500);
  }

  function jfPlayTick() {
    if (!jfPlay.active) { return; }
    if (jfPlay.hls) {
      var v = $("jfvideo");
      if (!v) { return; }
      var hcur = num(v.currentTime) || 0;
      var htot = num(v.duration) || 0;
      jfPlay.lastCur = hcur;
      jfPlay.total = htot;
      jfPlay.ticks++;
      if (v.ended && jfPlay.ticks > 2) {
        log("jf: hls ended");
        jfStopPlay("jf");
      }
      return;
    }
    var st = -1, cur = -1, tot = 0;
    try {
      st = num(call("Ag_vod_getStatus", []));
      cur = num(call("Ag_vod_getCurrentTime", []));
      tot = num(call("Ag_vod_getTotalTime", []));
    } catch (e) { }
    jfPlay.lastCur = cur;
    jfPlay.total = tot;
    jfPlay.ticks++;
    if (st === 8 && jfPlay.ticks > 2) {
      log("jf: playback ended");
      jfStopPlay("jf");
    }
  }

  function jfReturnToJf() {
    if (jfPlay.timer) { clearInterval(jfPlay.timer); jfPlay.timer = null; }
    jfPlay.active = false;
    jfPlay.starting = false;
    $("jf").className = "";
    mode = "jf";
    renderJf();
  }

  function jfReportProgress(item, curSec, totSec) {
    if (!item) { return; }
    if (!(curSec > 0)) { return; }
    if (totSec > 0 && curSec >= totSec - 1) { return; }
    var ticks = Math.round(curSec * 10000000);
    item.position_ticks = ticks;
    item.played = false;
    if (totSec > 0) {
      item.played_percentage = Math.max(0, Math.min(100, (curSec / totSec) * 100));
    }
    jfSyncItemObject(item);
    log("jf: report progress " + item.name + " " + curSec.toFixed(1) + "s ticks=" + ticks);
    var x = new XMLHttpRequest();
    x.open("POST", "/api/jellyfin/progress", true);
    x.timeout = 12000;
    x.setRequestHeader("Content-Type", "application/json");
    x.onload = function () {
      if (x.status !== 200) { log("jf: progress failed " + x.status); }
    };
    x.onerror = function () { log("jf: progress error"); };
    x.ontimeout = x.onerror;
    x.send(JSON.stringify({ id: item.id, position_ticks: ticks }));
  }

  function jfInfoState() {
    var cur = 0, tot = 0, paused = !!jfPlay.paused;
    if (jfPlay.hls) {
      var v = $("jfvideo");
      if (v) {
        cur = num(v.currentTime) || 0;
        tot = num(v.duration) || 0;
        paused = !!v.paused;
      }
    } else {
      try {
        cur = num(call("Ag_vod_getCurrentTime", []));
        tot = num(call("Ag_vod_getTotalTime", []));
      } catch (e) { }
      if (cur < 0) { cur = num(jfPlay.lastCur) || 0; }
      if (tot <= 0) { tot = num(jfPlay.total) || 0; }
      try {
        var st = num(call("Ag_vod_getStatus", []));
        if (st === 2) { paused = true; }
        else if (st === 1) { paused = false; }
      } catch (e) { }
    }
    if (cur < 0) { cur = 0; }
    if (tot <= 0) { tot = num(jfPlay.total) || 0; }
    var seeking = (jfPlay.seekTarget !== null && jfPlay.seekTarget !== undefined);
    var dispCur = seeking ? jfPlay.seekTarget : cur;
    if (seeking) { paused = true; }
    if (!seeking) { jfPlay.lastCur = cur; }
    if (tot > 0) { jfPlay.total = tot; }
    jfPlay.paused = paused;
    var now = Math.floor(Date.now() / 1000);
    if (paused && !jfPlay.pausedAt) { jfPlay.pausedAt = now; }
    if (!paused) { jfPlay.pausedAt = 0; }
    var rem = Math.max(0, tot - dispCur);
    var base = (paused && jfPlay.pausedAt) ? jfPlay.pausedAt : now;
    return { cur: dispCur, total: tot, remaining: rem, paused: paused, ends: tot > 0 ? base + rem : 0, seeking: seeking };
  }

  function jfInfoUpdateFields(st) {
    if (mode !== "jfinfo") { return; }
    $("ip-ch").textContent = "JELLYFIN" + (st.paused ? "  \u00b7  PAUSED" : "");
    var clock = $("ip-clock");
    if (clock) { clock.textContent = localClock(Math.floor(Date.now() / 1000)); }
    var stEl = $("ip-jf-state");
    if (stEl) {
      stEl.className = st.paused ? "ip-paused" : "";
      stEl.textContent = st.paused ? "Paused" : "Playing";
    }
    var posEl = $("ip-jf-pos");
    if (posEl) { posEl.textContent = " " + jfFmtRuntime(st.cur * 10000000) + (st.total > 0 ? " / " + jfFmtRuntime(st.total * 10000000) : ""); }
    var leftEl = $("ip-jf-left");
    if (leftEl) { leftEl.textContent = st.total > 0 ? ("  \u00b7  " + (st.remaining > 0 ? jfFmtRuntime(st.remaining * 10000000) + " left" : "at end")) : ""; }
    var endsEl = $("ip-jf-ends");
    if (endsEl) { endsEl.textContent = st.ends ? ("  \u00b7  Ends at " + localClock(st.ends)) : ""; }
    var pct = st.total > 0 ? Math.max(0, Math.min(100, (st.cur / st.total) * 100)) : 0;
    var fill = $("ip-jf-fill");
    if (fill) { fill.style.width = pct.toFixed(1) + "%"; }
    var mark = $("ip-jf-mark");
    if (mark) { mark.style.left = pct.toFixed(1) + "%"; }
    var hint = $("ip-hint");
    if (hint) {
      hint.textContent = st.paused
        ? "LEFT/RIGHT: -30/+30 s  \u00b7  OK/PLAY: resume  \u00b7  DOWN: menu  \u00b7  BACK: close"
        : "LEFT/RIGHT: -30/+30 s  \u00b7  OK/PLAY: pause  \u00b7  DOWN: menu  \u00b7  BACK: close";
    }
  }

  function updateJfInfo() {
    if (mode !== "jfinfo") { return; }
    jfInfoUpdateFields(jfInfoState());
  }

  function jfFetchInfoOverview(it) {
    if (!it || !it.id || it.overview) { return; }
    if (jfPlay.overviewId === it.id) { return; }
    jfPlay.overviewId = it.id;
    var x = new XMLHttpRequest();
    x.open("GET", "/api/jellyfin/item?id=" + encodeURIComponent(it.id) + "&t=" + Date.now(), true);
    x.timeout = 8000;
    x.onload = function () {
      var j = null;
      try { j = JSON.parse(x.responseText); } catch (e) { j = null; }
      if (x.status === 200 && j && j.ok && j.item && j.item.overview && jfPlay.item && jfPlay.item.id === it.id) {
        jfPlay.item.overview = j.item.overview;
        if (mode === "jfinfo") { renderJfInfo(); }
      }
    };
    x.send();
  }

  function renderJfInfo() {
    if (mode !== "jfinfo") { return; }
    var it = jfPlay.item || {};
    var st = jfInfoState();
    var now = Math.floor(Date.now() / 1000);
    var tag = $("ip-tag");
    tag.textContent = "INFO";
    tag.className = "iptag";
    $("infop").className = "";
    var body = $("ip-body");
    body.className = "";
    body.innerHTML = "";
    var imgURL = it.image || (it.id ? "/api/jellyfin/image?id=" + encodeURIComponent(it.id) + "&type=Primary&max=600" : "");
    if (imgURL) {
      var art = el("div", "ip-art hidden"), img = document.createElement("img");
      img.alt = "";
      img.onload = function () { infoArtApply(art, img, "ip-art"); };
      img.onerror = function () { infoArtHide(art); };
      img.src = imgURL;
      art.appendChild(img);
      body.appendChild(art);
    }
    body.appendChild(el("div", "ip-title", it.series || it.name || "Jellyfin"));
    if (it.series) {
      var sub = "";
      if (it.season_number || it.episode_number) {
        sub += (it.season_number ? "S" + p2(num(it.season_number)) : "") + (it.episode_number ? " E" + p2(num(it.episode_number)) : "");
      }
      if (it.name) { sub += (sub ? " - " : "") + it.name; }
      if (sub) { body.appendChild(el("div", "ip-programme", sub)); }
    } else if (it.season_number || it.episode_number) {
      var sub2 = (it.season_number ? "S" + p2(num(it.season_number)) : "") + (it.episode_number ? " E" + p2(num(it.episode_number)) : "");
      if (sub2) { body.appendChild(el("div", "ip-programme", sub2)); }
    }
    var m = el("div", "ip-meta");
    var stEl = el("b", st.paused ? "ip-paused" : "", st.paused ? "Paused" : "Playing");
    stEl.id = "ip-jf-state";
    m.appendChild(stEl);
    var posEl = el("span", "", " " + jfFmtRuntime(st.cur * 10000000) + (st.total > 0 ? " / " + jfFmtRuntime(st.total * 10000000) : ""));
    posEl.id = "ip-jf-pos";
    m.appendChild(posEl);
    if (st.total > 0) {
      var leftEl = el("span", "", "  \u00b7  " + (st.remaining > 0 ? jfFmtRuntime(st.remaining * 10000000) + " left" : "at end"));
      leftEl.id = "ip-jf-left";
      m.appendChild(leftEl);
      var endsEl = el("span", "", st.ends ? ("  \u00b7  Ends at " + localClock(st.ends)) : "");
      endsEl.id = "ip-jf-ends";
      m.appendChild(endsEl);
    }
    body.appendChild(m);
    if (st.total > 0) {
      var pct = Math.max(0, Math.min(100, (st.cur / st.total) * 100));
      var bar = el("div", "ip-bar ring");
      var fill = el("i", "");
      fill.id = "ip-jf-fill";
      fill.style.width = pct.toFixed(1) + "%";
      bar.appendChild(fill);
      var mark = el("span", "ip-ring-mark");
      mark.id = "ip-jf-mark";
      mark.style.left = pct.toFixed(1) + "%";
      bar.appendChild(mark);
      body.appendChild(bar);
    }
    if (it.overview) {
      body.appendChild(el("div", "ip-desc jf-desc", it.overview));
    } else {
      jfFetchInfoOverview(it);
    }
    $("ip-foot").textContent = "HDFR " + (daemon.version || "") + "  \u00b7  JELLYFIN";
    jfInfoUpdateFields(st);
    log("jfinfo: render " + (it.series || it.name || "") + " pos=" + Math.round(st.cur) + "/" + Math.round(st.total) + (st.paused ? " paused" : ""));
  }

  function openJfInfo() {
    if (!jfPlay.active || !jfPlay.item) { return; }
    if (mode === "jfinfo") { renderJfInfo(); infoArmTimer(); return; }
    hideOsd(); hideMsg(); hideTsOsd(); microClose();
    infoUi.open = true;
    infoUi.kind = "jellyfin";
    infoUi.view = 0;
    infoUi.note = "";
    infoUi.seq++;
    mode = "jfinfo";
    $("infop").className = "";
    renderJfInfo();
    infoArmTimer();
    infoStartTick();
    log("jfinfo: open " + (jfPlay.item.series || jfPlay.item.name || ""));
  }

  function jfTogglePause() {
    if (!jfPlay.active) { return; }
    jfSeekUnmute();
    if (jfPlay.seekTarget !== null && jfPlay.seekTarget !== undefined) {
      var tgt = jfPlay.seekTarget;
      if (jfPlay.seekTimer) { clearTimeout(jfPlay.seekTimer); jfPlay.seekTimer = null; }
      jfPlay.seekTarget = null;
      if (jfPlay.hls) {
        var hv = $("jfvideo");
        if (hv) {
          try { hv.currentTime = tgt; } catch (e) { }
          try { hv.play(); } catch (e) { }
        }
        jfPlay.lastCur = tgt;
        jfPlay.paused = false;
        jfPlay.pausedAt = 0;
        log("jf: seek+play hls " + Math.round(tgt * 10) / 10);
      } else {
        try { call("Ag_vod_seek", [Math.floor(tgt)]); } catch (e) { }
        jfPlay.lastCur = tgt;
        jfPlay.paused = false;
        jfPlay.pausedAt = 0;
        setTimeout(function () {
          if (jfPlay.active) { try { call("Ag_vod_resume", []); } catch (e) { } }
        }, 300);
        log("jf: seek+play native " + Math.floor(tgt));
      }
      if (mode === "jfinfo") { closeInfo(); }
      return;
    }
    var st = jfInfoState();
    if (st.paused) {
      if (jfPlay.hls) {
        var v = $("jfvideo");
        if (v) { try { v.play(); } catch (e) { } }
      } else {
        try { call("Ag_vod_resume", []); } catch (e) { }
      }
      jfPlay.paused = false;
      jfPlay.pausedAt = 0;
      if (mode === "jfinfo") { closeInfo(); }
      return;
    }
    if (jfPlay.hls) {
      var v2 = $("jfvideo");
      if (v2) { try { v2.pause(); } catch (e) { } }
    } else {
      try { call("Ag_vod_pause", []); } catch (e) { }
    }
    jfPlay.paused = true;
    jfPlay.pausedAt = Math.floor(Date.now() / 1000);
    if (mode === "jfinfo") { renderJfInfo(); infoArmTimer(); }
    else { openJfInfo(); }
  }

  function jfSeekUnmute() {
    jfPlay.seekSeq++;
    if (jfPlay.seekUnmuteTimer) { clearTimeout(jfPlay.seekUnmuteTimer); jfPlay.seekUnmuteTimer = null; }
    if (jfPlay.seekHlsMutedPrev !== null && jfPlay.seekHlsMutedPrev !== undefined) {
      var hv = $("jfvideo");
      if (hv) { try { hv.muted = !!jfPlay.seekHlsMutedPrev; } catch (e) { } }
      jfPlay.seekHlsMutedPrev = null;
    }
    if (jfPlay.seekMutePrev !== null && jfPlay.seekMutePrev !== undefined) {
      playerMuteRestore(jfPlay.seekMutePrev);
      jfPlay.seekMutePrev = null;
    }
  }

  function jfSeekBy(delta) {
    if (!jfPlay.active) { return; }
    var hv = jfPlay.hls ? $("jfvideo") : null;
    if (jfPlay.hls && !hv) { return; }
    var cur = 0, tot = 0;
    if (jfPlay.hls) {
      cur = num(hv.currentTime) || 0;
      tot = num(hv.duration) || 0;
    } else {
      try {
        cur = num(call("Ag_vod_getCurrentTime", []));
        tot = num(call("Ag_vod_getTotalTime", []));
      } catch (e) { }
      if (cur < 0) { cur = num(jfPlay.lastCur) || 0; }
      if (!(tot > 0)) { tot = num(jfPlay.total) || 0; }
    }
    if (!(tot > 0)) { return; }
    if (!jfPlay.paused) {
      if (jfPlay.hls) { try { hv.pause(); } catch (e) { } }
      else { try { call("Ag_vod_pause", []); } catch (e) { } }
      jfPlay.paused = true;
      jfPlay.pausedAt = Math.floor(Date.now() / 1000);
      log("jf: seek pause " + (jfPlay.hls ? "hls" : "native") + " at " + Math.round(cur * 10) / 10);
    }
    var base = (jfPlay.seekTarget !== null && jfPlay.seekTarget !== undefined) ? jfPlay.seekTarget : cur;
    var target = Math.max(0, Math.min(tot - 1, base + delta));
    jfPlay.seekTarget = target;
    if (jfPlay.seekTimer) { clearTimeout(jfPlay.seekTimer); }
    var gen = jfPlay.gen;
    jfPlay.seekTimer = setTimeout(function () { jfSeekCommit(gen); }, 500);
    if (mode === "jfinfo") { updateJfInfo(); infoArmTimer(); }
    else { openJfInfo(); }
    log("jf: seek pending " + Math.round(target * 10) / 10 + " (delta " + delta + ", base " + Math.round(base * 10) / 10 + ")");
  }

  function jfHlsSeekRefresh(gen, target, seq, tries) {
    if (!jfPlay.active || jfPlay.gen !== gen || !jfPlay.hls || jfPlay.seekSeq !== seq) { return; }
    var v = $("jfvideo");
    if (!v) { jfSeekUnmute(); return; }
    tries = tries || 0;
    var cur = num(v.currentTime) || 0;
    var bufAt = false;
    try {
      for (var bi = 0; bi < v.buffered.length; bi++) {
        if (target >= v.buffered.start(bi) - 0.5 && target <= v.buffered.end(bi) + 0.5) { bufAt = true; break; }
      }
    } catch (e) { }
    var ready = (v.readyState >= 2) && (Math.abs(cur - target) <= 2) && bufAt;
    if (!ready && tries < 60) {
      if (tries === 0 || tries % 10 === 0) {
        log("jf: hls seek wait t=" + Math.round(target) + " cur=" + Math.round(cur * 10) / 10 + " seeking=" + (v.seeking ? 1 : 0) + " rs=" + v.readyState + " buf=" + (bufAt ? 1 : 0) + " try=" + tries);
      }
      setTimeout(function () { jfHlsSeekRefresh(gen, target, seq, tries + 1); }, 100);
      return;
    }
    log("jf: hls seek start refresh t=" + Math.round(target) + " cur=" + Math.round(cur * 10) / 10 + " ready=" + (ready ? 1 : 0) + " rs=" + v.readyState + " try=" + tries);
    try { v.pause(); } catch (e) { }
    try { v.muted = true; } catch (e) { }
    var started = false;
    function step(n) {
      if (!jfPlay.active || jfPlay.gen !== gen || !jfPlay.hls || jfPlay.seekSeq !== seq) { return; }
      var vv = $("jfvideo");
      if (!vv) { jfSeekUnmute(); return; }
      var nowCur = num(vv.currentTime) || 0;
      var moved = (!vv.paused) && (nowCur > cur + 0.03 || vv.readyState >= 3);
      if (!moved && n < 40) {
        try {
          vv.muted = true;
          var p = vv.play();
          if (p && typeof p.catch === "function") { p.catch(function (err) { log("jf: hls seek play rejected " + (err && err.name ? err.name : err)); }); }
        } catch (e) { }
        setTimeout(function () { step(n + 1); }, 100);
        return;
      }
      if (started) { return; }
      started = true;
      log("jf: hls seek playing cur=" + Math.round(nowCur * 10) / 10 + " tries=" + n);
      setTimeout(function () {
        if (!jfPlay.active || jfPlay.gen !== gen || !jfPlay.hls || jfPlay.seekSeq !== seq) { return; }
        var v2 = $("jfvideo");
        if (v2) { try { v2.pause(); } catch (e) { } }
        jfPlay.paused = true;
        jfPlay.lastCur = v2 ? num(v2.currentTime) : target;
        log("jf: hls seek re-paused at " + Math.round(jfPlay.lastCur * 10) / 10);
        jfSeekUnmute();
        if (mode === "jfinfo") { updateJfInfo(); }
      }, 350);
    }
    try {
      v.muted = true;
      var p0 = v.play();
      if (p0 && typeof p0.catch === "function") { p0.catch(function (err) { log("jf: hls seek play rejected " + (err && err.name ? err.name : err)); }); }
    } catch (e) { }
    setTimeout(function () { step(0); }, 120);
  }

  function jfSeekCommit(gen) {
    jfPlay.seekTimer = null;
    if (!jfPlay.active || jfPlay.gen !== gen) { return; }
    var target = jfPlay.seekTarget;
    if (target === null || target === undefined) { return; }
    jfPlay.seekTarget = null;
    jfSeekUnmute();
    if (jfPlay.hls) {
      var hv = $("jfvideo");
      if (hv) {
        try { if (!hv.paused) { hv.pause(); } } catch (e) { }
        jfPlay.seekHlsMutedPrev = !!hv.muted;
        try { hv.muted = true; } catch (e) { }
        try { hv.currentTime = target; } catch (e) { }
      }
      jfPlay.seekMutePrev = playerMuteSave();
      jfPlay.lastCur = target;
      jfPlay.paused = true;
      var seq = ++jfPlay.seekSeq;
      log("jf: seek hls " + Math.round(target * 10) / 10 + " (waiting for data)");
      jfPlay.seekUnmuteTimer = setTimeout(function () {
        if (jfPlay.active && jfPlay.gen === gen && jfPlay.seekSeq === seq) {
          var v3 = $("jfvideo");
          if (v3) { try { v3.pause(); } catch (e) { } }
          log("jf: hls seek safety pause");
        }
        jfSeekUnmute();
        if (mode === "jfinfo") { updateJfInfo(); }
      }, 9000);
      jfHlsSeekRefresh(gen, target, seq, 0);
    } else {
      var mutePrev = playerMuteSave();
      jfPlay.seekMutePrev = mutePrev;
      var r = -1;
      try { r = call("Ag_vod_seek", [Math.floor(target)]); } catch (e) { }
      jfPlay.lastCur = Math.floor(target);
      jfPlay.paused = true;
      log("jf: seek native " + Math.floor(target) + " r=" + r + " (brief play, muted " + mutePrev + ")");
      jfPlay.seekUnmuteTimer = setTimeout(function () {
        jfPlay.seekUnmuteTimer = null;
        if (jfPlay.active && jfPlay.gen === gen) {
          var st = -1;
          try { st = num(call("Ag_vod_getStatus", [])); } catch (e) { }
          try { call("Ag_vod_pause", []); } catch (e) { }
          jfPlay.paused = true;
          log("jf: seek native re-paused after brief play (status " + st + ")");
        }
        jfSeekUnmute();
        if (mode === "jfinfo") { updateJfInfo(); }
      }, 400);
      setTimeout(function () {
        if (!jfPlay.active || jfPlay.gen !== gen) { return; }
        try { call("Ag_vod_resume", []); } catch (e) { }
      }, 80);
    }
    if (mode === "jfinfo") { updateJfInfo(); }
  }

  function jfInfoKey(kc) {
    if (kc === K.BACK || kc === K.EXIT) { closeInfo(); return; }
    if (kc === K.DOWN) { closeInfo(); microOpen(); return; }
    if (kc === K.OK || kc === K.PLAY) { jfTogglePause(); return; }
    if (kc === K.LEFT) { jfSeekBy(-30); return; }
    if (kc === K.RIGHT) { jfSeekBy(30); return; }
    if (kc === K.UP || kc === K.INFO) { infoArmTimer(); return; }
    if (kc === K.STOP) { closeInfo(); jfStopPlay("jf"); return; }
    if (kc === K.MENU) { closeInfo(); jfStopPlay("menu"); return; }
    if (kc === K.GUIDE) { closeInfo(); jfStopPlay("guide"); return; }
    if (kc === K.APPS) { closeInfo(); jfStopPlay("recs"); return; }
    return;
  }

  function jfMicroActivate() {
    var list = microItems();
    var it = list[microUi.sel] || list[list.length - 1];
    var dests = { guide: "guide", recs: "recs", sched: "sched", iptv: "iptv", jellyfin: "jf", settings: "menu", weather: "weather" };
    var dest = (it && dests[it.id]) || "jf";
    microClose();
    log("jf micro: activate " + (it ? it.label : dest));
    jfStopPlay(dest);
  }

  function jfStopPlay(dest) {
    microClose();
    if (infoUi.open && infoUi.kind === "jellyfin") { closeInfo(); }
    jfSeekUnmute();
    var stopItem = jfPlay.item;
    var stopCur = 0;
    var stopTot = 0;
    var wasHls = !!jfPlay.hls;
    if (wasHls) {
      var hv = $("jfvideo");
      if (hv) {
        stopCur = num(hv.currentTime) || 0;
        stopTot = num(hv.duration) || 0;
      }
    } else {
      stopCur = num(jfPlay.lastCur) || 0;
      stopTot = num(jfPlay.total) || 0;
      try {
        var cc = num(call("Ag_vod_getCurrentTime", []));
        if (cc > stopCur) { stopCur = cc; }
      } catch (e) { }
      try {
        var tt = num(call("Ag_vod_getTotalTime", []));
        if (tt > 0) { stopTot = tt; }
      } catch (e) { }
    }
    if (stopCur > 0) { jfReportProgress(stopItem, stopCur, stopTot); }
    if (jfPlay.seekTimer) { clearTimeout(jfPlay.seekTimer); jfPlay.seekTimer = null; }
    jfPlay.seekTarget = null;
    jfPlay.gen++;
    if (jfPlay.timer) { clearInterval(jfPlay.timer); jfPlay.timer = null; }
    jfPlay.active = false;
    jfPlay.starting = false;
    var stopToken = jfPlay.token || "";
    jfPlay.token = "";
    jfPlay.hls = false;
    if (wasHls) {
      if (jfPlay.hlsObj) { try { jfPlay.hlsObj.destroy(); } catch (e) { } jfPlay.hlsObj = null; }
      var hv2 = $("jfvideo");
      if (hv2) {
        hv2.onerror = null;
        try { hv2.pause(); hv2.removeAttribute("src"); hv2.load(); } catch (e) { }
      }
      if ($("jfvideo-wrap")) { $("jfvideo-wrap").className = "hidden"; }
      iptvVideoBodyClass(false);
      if (stopToken) {
        try {
          var sx = new XMLHttpRequest();
          sx.open("POST", "/api/jellyfin/hls/" + encodeURIComponent(stopToken) + "?stop=1", true);
          sx.timeout = 10000;
          sx.send();
        } catch (e) { }
      }
    } else {
      if (jfPlay.hlsObj) { try { jfPlay.hlsObj.destroy(); } catch (e) { } jfPlay.hlsObj = null; }
      try { call("Ag_vod_close", []); } catch (e) { }
    }
    var lcn = jfPlay.lcn || lastLcn || 7;
    setTimeout(function () {
      try { call("Ag_dvb_stop", [0]); } catch (e) { }
      setTimeout(function () {
        mode = "live";
        if (typeof tune === "function") { tune(lcn, "jf"); }
        if (dest && dest !== "jf") {
          setTimeout(function () {
            if (dest === "menu") { closeJellyfin(true); openMenu(); return; }
            if (dest === "guide") { closeJellyfin(true); openGuide(); return; }
            if (dest === "recs") { closeJellyfin(true); openRecs(); return; }
            if (dest === "sched") { closeJellyfin(true); openRecs(); openScheduler(); return; }
            if (dest === "iptv") { closeJellyfin(true); openIPTV(); return; }
            if (dest === "weather") { closeJellyfin(true); openWeatherDetails(); return; }
          }, 1500);
          return;
        }
        $("jf").className = "";
        mode = "jf";
        renderJf();
      }, 1000);
    }, 1500);
  }

  function jfPlayKey(kc) {
    if (jfPlay.starting) {
      if (kc === K.BACK || kc === K.EXIT || kc === K.STOP) {
        jfStopPlay("jf");
      }
      return;
    }
    if (microUi.open) {
      if (kc === K.LEFT) { microMove(-1); return; }
      if (kc === K.RIGHT) { microMove(1); return; }
      if (kc === K.OK) { jfMicroActivate(); return; }
      if (kc === K.DOWN || kc === K.UP || kc === K.BACK || kc === K.EXIT) { microClose(); return; }
      if (kc === K.STOP) { microClose(); jfStopPlay("jf"); return; }
      if (kc === K.INFO) { microClose(); openJfInfo(); return; }
      if (kc === K.PLAY) { jfTogglePause(); return; }
      return;
    }
    if (kc === K.OK || kc === K.PLAY) { jfTogglePause(); return; }
    if (kc === K.UP) { openJfInfo(); return; }
    if (kc === K.DOWN) { microOpen(); return; }
    if (kc === K.INFO) { openJfInfo(); return; }
    if (kc === K.LEFT) { jfSeekBy(-30); return; }
    if (kc === K.RIGHT) { jfSeekBy(30); return; }
    if (kc === K.BACK || kc === K.EXIT || kc === K.STOP) { jfStopPlay("jf"); return; }
    if (kc === K.MENU) { jfStopPlay("menu"); return; }
  }

  /* ---------- micro menu: bottom strip on live TV (DOWN toggles) ---------- */

  var microUi = { open: false, sel: 0, timer: null };

  function microItems() {
    var list = [
      { id: "guide", label: "Guide", act: function () { openGuide(); } },
      { id: "recs", label: "Recordings", act: function () { openRecs(); } },
      { id: "sched", label: "Scheduler", act: function () { openRecs(); openScheduler(); } },
      { id: "iptv", label: "Internet TV", act: function () { openIPTV(); } },
      { id: "jellyfin", label: "Jellyfin", act: function () { openJellyfin(); } }
    ];
    if (weatherAvailable()) {
      list.push({ id: "weather", label: weatherLine(), act: openWeatherDetails });
    }
    list.push({ id: "settings", label: "Settings", act: function () { openMenu(); } });
    return list;
  }

  function microRefresh() {
    var d = new Date();
    var days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    var mons = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    if ($("micro-date")) { $("micro-date").textContent = days[d.getDay()] + " " + mons[d.getMonth()] + " " + d.getDate(); }
    if ($("micro-time")) { $("micro-time").textContent = p2(d.getHours()) + ":" + p2(d.getMinutes()); }
    microClamp();
    var items = document.querySelectorAll("#micro .miitem");
    var vi = 0;
    for (var i = 0; i < items.length; i++) {
      var cls = items[i].className || "";
      if (cls.indexOf("hidden") >= 0) { continue; }
      var base = items[i].id === "mi-weather" ? "miitem miweather" : "miitem";
      items[i].className = base + (vi === microUi.sel ? " sel" : "");
      vi++;
    }
  }

  function microOpen() {
    microUi.open = true;
    microUi.sel = 0;
    clearDigits(); hideOsd(); hideMsg(); weakHide();
    if ($("iptv-now")) { $("iptv-now").className = "hidden"; }
    if ($("micro")) { $("micro").className = ""; }
    microRefresh();
    if (microUi.timer) { clearInterval(microUi.timer); }
    microUi.timer = setInterval(microRefresh, 1000);
    log("micro: open");
  }

  function microClose() {
    if (!microUi.open) { return; }
    microUi.open = false;
    if (microUi.timer) { clearInterval(microUi.timer); microUi.timer = null; }
    if ($("micro")) { $("micro").className = "hidden"; }
    log("micro: close");
  }

  function microToggle() {
    if (microUi.open) { microClose(); } else { microOpen(); }
  }

  function microMove(d) {
    var items = microItems();
    microUi.sel = (microUi.sel + d + items.length) % items.length;
    microRefresh();
    log("micro: sel=" + microUi.sel + " " + items[microUi.sel].label);
  }

  function microActivate() {
    var items = microItems();
    var it = items[microUi.sel];
    if (!it) { return; }
    log("micro: activate " + it.label);
    microClose();
    it.act();
  }

  function pbMicroActivate() {
    var list = microItems();
    var sel = microUi.sel;
    var it = list[sel] || list[list.length - 1];
    if (it && it.id === "weather") { microClose(); openWeatherDetails(); return; }
    var dests = { guide: "guide", recs: "recs", sched: "sched", iptv: "iptv", settings: "menu" };
    var dest = (it && dests[it.id]) || "recs";
    microClose();
    log("play micro: activate " + (it ? it.label : dest));
    finishPlayback("micro", dest);
  }

  /* ---------- HDMI-CEC bridge (opt-in, config key "cec") ---------------- */

  var cecUi = { started: false, ready: false, timer: null, last: "", keys: 0, frames: 0, phys: "", err: "", initAt: 0, powerReplies: 0, recent: [], active: false, last8FAt: 0, same8FReplies: 0, otherPa: "", physTimer: null, pendingRoute: "" };
  var CEC_KEYMAP = { "00": K.OK, "01": K.UP, "02": K.DOWN, "03": K.LEFT, "04": K.RIGHT, "0D": K.BACK, "20": K.CHUP, "21": K.CHDOWN, "30": K.CHUP, "31": K.CHDOWN };

  function cecParsePhysical() {
    try {
      var s = String(call("Ag_HDMI_getSTBCECInfo", [1]) || "");
      var m = /physicalAddr:([0-9a-fA-F]{4})/.exec(s);
      return m ? m[1].toUpperCase() : "";
    } catch (e) { return ""; }
  }

  function cecRefreshPhys() {
    if (!cecUi.ready || !p) { return false; }
    var had = cecUi.phys;
    var np = cecParsePhysical();
    if (np && np !== had) {
      log("cec: physical address " + had + " -> " + np);
      cecUi.phys = np;
      if (!had && cecUi.pendingRoute) {
        var pr = cecUi.pendingRoute;
        cecUi.pendingRoute = "";
        if (pr === np) { cecUi.active = true; cecClaimActive("routing"); }
        else { cecUi.active = false; }
      }
      return true;
    }
    return false;
  }

  /* After a page reload the CEC stack can briefly report no physical address
     until the amp/TV re-announces topology. Wait for it instead of giving up
     with phys="" (which made every later Routing Change unmatched). */
  function cecWaitPhys() {
    if (cecUi.physTimer) { return; }
    var tries = 0;
    function tick() {
      cecUi.physTimer = null;
      if (!cecUi.ready || !p) { return; }
      if (cecUi.phys) {
        if (!cecUi.pendingRoute && !cecUi.active) {
          cecUi.active = true;
          cecClaimActive("start");
        }
        return;
      }
      var np = cecParsePhysical();
      if (!np) {
        tries++;
        if (tries <= 40) { cecUi.physTimer = setTimeout(tick, 500); }
        else { log("cec: physical address still unknown after 20s"); }
        return;
      }
      cecUi.phys = np;
      log("cec: physical address learned " + np);
      if (cecUi.pendingRoute) {
        var pr = cecUi.pendingRoute;
        cecUi.pendingRoute = "";
        if (pr === np) { cecUi.active = true; cecClaimActive("routing"); }
        else { cecUi.active = false; }
      } else {
        cecUi.active = true;
        cecClaimActive("start");
      }
    }
    cecUi.physTimer = setTimeout(tick, 300);
  }

  function cecClaimActive(why) {
    if (!cecUi.ready || !p || !cecUi.active || !cecUi.phys ||
        typeof p.Ag_HDMI_sendCECMs !== "function") { return; }
    var tries = 0;
    function attempt() {
      if (!cecUi.ready || !p || !cecUi.active || !cecUi.phys) { return; }
      tries++;
      var r;
      try { r = call("Ag_HDMI_sendCECMs", ["82" + cecUi.phys]); } catch (e) { r = "throw"; }
      var ok = (r === 0 || String(r) === "0");
      if (ok) {
        log("cec: active source 82" + cecUi.phys + " ok (" + why + (tries > 1 ? ", try " + tries : "") + ")");
        return;
      }
      log("cec: active source 82" + cecUi.phys + " failed " + r + " (" + why + ", try " + tries + ")");
      if (r === "throw") { return; }
      if (tries < 4) { setTimeout(attempt, 250 * tries); }
    }
    attempt();
  }

  function cecSendSimple(hex, why, maxTries) {
    maxTries = maxTries || 3;
    var tries = 0;
    function attempt() {
      if (!cecUi.ready || !p || typeof p.Ag_HDMI_sendCECMs !== "function") { return; }
      tries++;
      var r;
      try { r = call("Ag_HDMI_sendCECMs", [hex]); } catch (e) { r = "throw"; }
      var ok = (r === 0 || String(r) === "0");
      if (ok) {
        log("cec: " + why + " " + hex + " ok" + (tries > 1 ? " (try " + tries + ")" : ""));
        return;
      }
      log("cec: " + why + " " + hex + " failed " + r + " (try " + tries + ")");
      if (tries < maxTries && r !== "throw") { setTimeout(attempt, 200 * tries); }
    }
    attempt();
  }

  function cecStart() {
    if (cecUi.started || !p) { return; }
    if (typeof p.Ag_HDMI_CECInit !== "function" || typeof p.Ag_HDMI_setSTBCECInfo !== "function" ||
        typeof p.Ag_HDMI_getCECMs !== "function") {
      cecUi.err = "Ag_HDMI_CEC missing";
      log("cec: unavailable (" + cecUi.err + ")");
      return;
    }
    cecUi.started = true;
    var setr = call("Ag_HDMI_setSTBCECInfo", ["HDFR", "870102"]);
    var init = call("Ag_HDMI_CECInit", []);
    var ok = (init === 0 || String(init) === "0");
    cecUi.ready = ok;
    cecUi.initAt = Date.now();
    if (!ok) {
      cecUi.err = "CECInit=" + init;
      log("cec: init failed init=" + init + " set=" + setr);
      return;
    }
    cecUi.phys = cecParsePhysical();
    cecUi.pendingRoute = "";
    if (cecUi.phys && cecUi.phys !== "0000") {
      cecUi.active = true;
      cecClaimActive("start");
    } else {
      cecUi.active = false;
      log("cec: waiting for physical address");
      cecWaitPhys();
    }
    try { cecUi.last = String(call("Ag_HDMI_getCECMs", [])); } catch (e) { cecUi.last = ""; }
    cecUi.last8FAt = 0;
    cecUi.same8FReplies = 0;
    cecUi.otherPa = "";
    if (cecUi.timer) { clearInterval(cecUi.timer); }
    cecUi.timer = setInterval(cecPoll, 25);
    log("cec: started name=HDFR phys=" + cecUi.phys + " set=" + setr + " init=" + init +
      " active=" + cecUi.active + " last=" + cecUi.last);
  }

  function cecStop() {
    if (cecUi.timer) { clearInterval(cecUi.timer); cecUi.timer = null; }
    if (cecUi.physTimer) { clearTimeout(cecUi.physTimer); cecUi.physTimer = null; }
    cecUi.pendingRoute = "";
    if (cecUi.started) { log("cec: poll stopped"); }
    cecUi.started = false;
    cecUi.ready = false;
    cecUi.active = false;
  }

  function cecPoll() {
    if (!cecUi.ready || !p) { return; }
    var s;
    try { s = String(call("Ag_HDMI_getCECMs", [])); } catch (e) { return; }
    if (!s || s === "-1" || s.indexOf("throw:") === 0) { return; }
    var now = Date.now();
    var same = (s === cecUi.last);
    if (same) {
      // getCECMs does not clear its slot, so a repeated identical query (only
      // 8F in practice) needs a time-based repeat window. Cap repeats so a
      // stale 8F left in the slot doesn't make us chatter on the CEC bus.
      if (!(s.toUpperCase() === "8F" && now - (cecUi.last8FAt || 0) >= 2000 &&
            (cecUi.same8FReplies || 0) < 3)) { return; }
    } else {
      cecUi.last = s;
      cecUi.same8FReplies = 0;
      cecUi.frames++;
      cecUi.recent.push({ t: now, s: s });
      if (cecUi.recent.length > 24) { cecUi.recent.shift(); }
    }
    var u = s.toUpperCase();
    if ((u.length >= 6 && (u.slice(0, 2) === "80" || u.slice(0, 2) === "82")) || u === "8F") {
      // Topology can reassign our physical address while running (amp input
      // move/renegotiation); refresh before interpreting routing frames.
      cecRefreshPhys();
      u = s.toUpperCase();
    }
    if (u.length >= 10 && u.slice(0, 2) === "80") {
      // Routing Change: 80 <oldPA> <newPA>. The amp reports its input switch
      // here; claim Active Source when it lands on us, release when it leaves.
      var oldPa = u.slice(2, 6), newPa = u.slice(6, 10);
      log("cec: routing change " + oldPa + " -> " + newPa + " (active=" + cecUi.active + ")");
      if (newPa === cecUi.phys) {
        cecUi.active = true;
        cecUi.otherPa = "";
        log("cec: routed to us");
        cecClaimActive("routing");
        return;
      }
      if (cecUi.active || oldPa === cecUi.phys) {
        cecUi.active = false;
        cecUi.otherPa = newPa;
        var rel = "skipped";
        if (cecUi.phys) {
          cecSendSimple("9D" + cecUi.phys, "inactive source", 3);
        } else {
          log("cec: routed away -> no phys, cannot send Inactive Source");
        }
        return;
      }
      if (!cecUi.phys) {
        cecUi.pendingRoute = newPa;
        log("cec: routing change " + oldPa + " -> " + newPa + " (phys unknown; pending)");
        cecWaitPhys();
        return;
      }
      cecUi.active = false;
      return;
    }
    if (u.length >= 6 && u.slice(0, 2) === "82") {
      // Active Source from another device (or TV 0000): stop considering
      // ourselves the active source, but don't echo our own broadcast.
      var asPa = u.slice(2, 6);
      if (asPa !== cecUi.phys) {
        if (cecUi.active || cecUi.otherPa !== asPa) {
          log("cec: other active source " + asPa + (cecUi.active ? " (was " + cecUi.phys + ")" : ""));
        }
        cecUi.active = false;
        cecUi.otherPa = asPa;
      }
      return;
    }
    if (u === "446D") {
      // TV's User Control Power On Function: it has just woken / powered on.
      // Only re-claim Active Source if the amp routing still selects us, so
      // we don't steal the TV input from another device.
      if (cecUi.active && cecUi.phys) {
        log("cec: power on function -> active source");
        cecClaimActive("power on");
      } else {
        log("cec: power on function ignored (not active)");
      }
      return;
    }
    if (u.length === 2 && u === "8F") {
      // Give Device Power Status: the vendor CEC callback handles 46/8C/83 but
      // ignores 8F. If the TV gets no Report Power Status it eventually treats
      // the box as off and stops routing its remote keys. Answer "on" (0x90 00).
      var pr = "skipped";
      if (typeof p.Ag_HDMI_sendCECMs === "function") {
        cecUi.powerReplies++;
        if (!same) { cecUi.same8FReplies = 0; }
        cecUi.last8FAt = now;
        cecSendSimple("9000", "give power status", 2);
        if (same) { cecUi.same8FReplies = (cecUi.same8FReplies || 0) + 1; }
        return;
      }
      if (!same) { cecUi.same8FReplies = 0; }
      cecUi.last8FAt = now;
      log("cec: give power status -> no send API");
      if (same) { cecUi.same8FReplies = (cecUi.same8FReplies || 0) + 1; }
      return;
    }
    cecHandleUserControl(u);
  }

  function cecHandleUserControl(u) {
    if (u.length >= 4 && u.slice(0, 2) === "44") {
      var op = u.slice(2, 4);
      var k = CEC_KEYMAP[op];
      if (typeof k === "number") {
        cecUi.keys++;
        log("cec: key " + u + " -> " + op);
        if (mode !== "boot" && mode !== "error") { handle(k); }
        return k;
      } else {
        log("cec: unmapped " + u);
      }
    }
    return -1;
  }

  function cecEnsure() {
    if (daemon && daemon.cec) {
      if (!cecUi.started) { cecStart(); }
    } else if (cecUi.started) {
      cecStop();
    }
  }

  function handle(kc) {
    if (mode === "boot") {
      if (kc === K.MENU) { openMenu(); }
      return;
    }
    if (mode === "error") {
      if (kc === K.MENU) { openMenu(); }
      return;
    }
    if (mode === "pvrwipe") { return; }
    if (mode === "weak") {
      if (kc >= 48 && kc <= 57) {
        weakSig.active = false; weakHide(); mode = "live";
        addDigit(kc - 48); return;
      }
      if (kc === K.OK) { tune(weakSig.lcn, "retry"); return; }
      if (kc === K.BACK || kc === K.EXIT) {
        if (lastLcn) { tune(lastLcn, "back"); }
        return;
      }
      if (kc === K.CHUP) { step(1); return; }
      if (kc === K.CHDOWN) { step(-1); return; }
      if (kc === K.MENU) { weakSuspend(); openMenu(); return; }
      if (kc === K.GUIDE) { weakSuspend(); openGuide(); return; }
      if (kc === K.APPS) { weakSuspend(); openRecs(); return; }
      if (kc === K.INFO) { log("weak: info disabled"); return; }
      return;
    }
    if (mode === "info") {
      if (kc === K.INFO) {
        if (infoUi.view) { closeInfo(); log("info: close via INFO"); return; }
        infoUi.view = 1;
        infoUi.note = "";
        var ib = infoUi.data && infoUi.data.bridge;
        infoUi.audioSel = ib && ib.audioCur >= 0 ? ib.audioCur : 0;
        renderInfo();
        infoArmTimer();
        log("info: view=1 (INFO closes)");
        return;
      }
      if (kc === K.DOWN && !infoUi.view) { closeInfo(); return; }
      if (ts.active && ts.mode !== "off" && (kc === K.LEFT || kc === K.RIGHT)) {
        tsSeekBy(kc === K.LEFT ? -30 : 30);
        return;
      }
      if (ts.mode === "paused") {
        if ((kc === K.PLAY || kc === K.OK) && !infoUi.view) {
          closeInfo(); tsTogglePause(); return;
        }
        if (kc === K.PLAY) { closeInfo(); tsTogglePause(); return; }
        if (kc === K.STOP) { closeInfo(); tsSync(); return; }
      }
      if (infoUi.view && (kc === K.UP || kc === K.DOWN)) {
        var ab = infoUi.data && infoUi.data.bridge;
        var an = ab ? ab.audioN : -1;
        if (an > 1) {
          if (infoUi.audioSel < 0 || infoUi.audioSel >= an) {
            infoUi.audioSel = ab.audioCur >= 0 ? ab.audioCur : 0;
          }
          infoUi.audioSel = (infoUi.audioSel + (kc === K.UP ? -1 : 1) + an) % an;
          infoUi.note = "";
          renderInfo();
          infoArmTimer();
          log("info: audio sel #" + (infoUi.audioSel + 1));
        }
        return;
      }
      if (infoUi.view && kc === K.OK) {
        infoApplyAudio(infoUi.audioSel);
        return;
      }
      if (kc === K.BACK || kc === K.EXIT) { closeInfo(); return; }
      if (kc === K.MENU) { closeInfo(); openMenu(); return; }
      if (kc === K.GUIDE) { closeInfo(); openGuide(); return; }
      if (kc === K.APPS) { closeInfo(); openRecs(); return; }
      return;
    }
    if (mode === "pinfo") {
      if (kc === K.INFO) {
        if (infoUi.view) { closeInfo(); log("pinfo: close via INFO"); return; }
        infoUi.view = 1;
        renderPlayInfo();
        infoArmTimer();
        log("pinfo: view=1 (INFO closes)");
        return;
      }
      if (kc === K.BACK || kc === K.EXIT) { closeInfo(); return; }
      if (kc === K.DOWN) { closeInfo(); microOpen(); return; }
      if (kc === K.PLAY || kc === K.OK) { pbTogglePause(); return; }
      if (kc === K.LEFT) { pbSeekBy(-30); return; }
      if (kc === K.RIGHT) { pbSeekBy(30); return; }
      if (kc === K.STOP) { closeInfo(); finishPlayback("key"); return; }
      if (kc === K.MENU) { closeInfo(); finishPlayback("menu", "menu"); return; }
      return;
    }
    if (mode === "play") {
      if (microUi.open) {
        if (kc === K.LEFT) { microMove(-1); return; }
        if (kc === K.RIGHT) { microMove(1); return; }
        if (kc === K.OK) { pbMicroActivate(); return; }
        if (kc === K.DOWN || kc === K.UP) { microClose(); return; }
        if (kc === K.BACK || kc === K.EXIT) { microClose(); return; }
        if (kc === K.STOP) { microClose(); finishPlayback("key"); return; }
        if (kc === K.MENU) { microClose(); finishPlayback("menu", "menu"); return; }
        if (kc === K.GUIDE) { microClose(); finishPlayback("micro", "guide"); return; }
        if (kc === K.APPS) { microClose(); finishPlayback("micro", "recs"); return; }
        if (kc === K.INFO) { microClose(); openPlayInfo(); return; }
        if (kc === K.PLAY) { pbTogglePause(); return; }
        return;
      }
      if (pb.restoring || pb.starting) { return; }
      if (kc === K.INFO) { openPlayInfo(); return; }
      if (kc === K.PLAY || kc === K.OK) { pbTogglePause(); return; }
      if (kc === K.LEFT) { pbSeekBy(-30); return; }
      if (kc === K.RIGHT) { pbSeekBy(30); return; }
      if (kc === K.DOWN) { microToggle(); return; }
      if (kc === K.STOP) { finishPlayback("key"); return; }
      if (kc === K.BACK || kc === K.EXIT) {
        if (pb.mode === "paused") { hideTsOsd(); log("play: back while paused -> exit"); }
        finishPlayback("key");
        return;
      }
      if (kc === K.MENU) { finishPlayback("menu", "menu"); return; }
      return;
    }
    if (mode === "rconfirm") {
      var cf = recUi.confirm;
      if (kc === K.LEFT || kc === K.RIGHT) {
        if (cf) { cf.sel = cf.sel === 0 ? 1 : 0; renderConfirm(); }
        return;
      }
      if (kc === K.OK) { closeConfirm(!!(cf && cf.sel === 0)); return; }
      if (kc === K.BACK || kc === K.EXIT) { closeConfirm(false); return; }
      if (kc === K.APPS || kc === K.MENU) {
        var cprev = recUi.confirmPrev;
        closeConfirm(false);
        if (cprev === "menu") { return; }
        $("rdetail").className = "hidden"; recUi.popRec = null;
        closeRecs(kc === K.MENU);
        if (kc === K.MENU) { openMenu(); }
        return;
      }
      return;
    }
    if (mode === "sdetail") {
      var sacts = schedUi.popActions || [];
      if (kc === K.LEFT && sacts.length) { schedUi.popAct = (schedUi.popAct - 1 + sacts.length) % sacts.length; renderSchedDetail(); return; }
      if (kc === K.RIGHT && sacts.length) { schedUi.popAct = (schedUi.popAct + 1) % sacts.length; renderSchedDetail(); return; }
      if (kc === K.OK) { schedDetailAction(); return; }
      if (kc === K.BACK || kc === K.EXIT) { closeSchedDetail(); return; }
      if (kc === K.APPS) { $("rdetail").className = "hidden"; schedUi.popItem = null; closeScheduler(); return; }
      if (kc === K.MENU) { $("rdetail").className = "hidden"; schedUi.popItem = null; closeRecs(true); openMenu(); return; }
      return;
    }
    if (mode === "rdetail") {
      var acts = recUi.popActions || [];
      if (kc === K.LEFT && acts.length) { recUi.popAct = (recUi.popAct - 1 + acts.length) % acts.length; renderRecDetail(); return; }
      if (kc === K.RIGHT && acts.length) { recUi.popAct = (recUi.popAct + 1) % acts.length; renderRecDetail(); return; }
      if (kc === K.OK) { recDetailAction(); return; }
      if (kc === K.BACK || kc === K.EXIT) { closeRecDetail(); return; }
      if (kc === K.APPS) { closeRecDetail(); openScheduler(); return; }
      if (kc === K.MENU) { $("rdetail").className = "hidden"; recUi.popRec = null; closeRecs(true); openMenu(); return; }
      return;
    }
    if (mode === "sched") {
      if (kc === K.BLUE) { schedOptCycleKey("sort"); return; }
      if (kc === K.GREEN) { schedOptCycleKey("view"); return; }
      if (kc === K.RED) { schedOptCycleKey("filter"); return; }
      if (kc === K.YELLOW) { return; }
      if (schedUi.focus === "opts") {
        var snopt = schedOptDefs().length + 1;
        if (kc === K.LEFT) { schedUi.opt = (schedUi.opt + snopt - 1) % snopt; renderScheduler(); log("sched: opt focus " + schedUi.opt); return; }
        if (kc === K.RIGHT) { schedUi.opt = (schedUi.opt + 1) % snopt; renderScheduler(); log("sched: opt focus " + schedUi.opt); return; }
        if (kc === K.OK) {
          if (schedUi.opt >= schedOptDefs().length) { closeScheduler(); }
          else { schedOptCycle(); }
          return;
        }
        if (kc === K.DOWN || kc === K.BACK || kc === K.EXIT) { schedUi.focus = "list"; renderScheduler(); log("sched: focus list"); return; }
        if (kc === K.APPS) { closeScheduler(); return; }
        if (kc === K.MENU) { closeRecs(true); openMenu(); return; }
        return;
      }
      if (kc === K.CHUP) { schedPage(-1); return; }
      if (kc === K.CHDOWN) { schedPage(1); return; }
      var sgrid = (schedUi.view === "grid");
      if (kc === K.UP) {
        if (sgrid && schedUi.sel < schedGridCols()) {
          schedUi.focus = "opts"; schedUi.opt = 0; renderScheduler(); log("sched: focus opts"); return;
        }
        if (!sgrid && schedUi.sel === 0) {
          schedUi.focus = "opts"; schedUi.opt = 0; renderScheduler(); log("sched: focus opts"); return;
        }
        if (sgrid) { schedGridMove(0, -1); } else { schedMove(-1); }
        return;
      }
      if (kc === K.DOWN) { if (sgrid) { schedGridMove(0, 1); } else { schedMove(1); } return; }
      if (kc === K.LEFT) { if (sgrid) { schedGridMove(-1, 0); } return; }
      if (kc === K.RIGHT) { if (sgrid) { schedGridMove(1, 0); } return; }
      if (kc === K.OK) { openSchedDetail(schedUi.rows[schedUi.sel], "browse"); return; }
      if (kc === K.BACK || kc === K.EXIT) { closeScheduler(); return; }
      if (kc === K.APPS) { closeScheduler(); return; }
      if (kc === K.MENU) { closeRecs(true); openMenu(); return; }
      return;
    }
    if (mode === "recs") {
      if (kc === K.BLUE) { recOptCycleKey("sort"); return; }
      if (kc === K.YELLOW) { recOptCycleKey("group"); return; }
      if (kc === K.GREEN) { recOptCycleKey("view"); return; }
      if (kc === K.RED) { recOptCycleKey("filter"); return; }
      if (recUi.focus === "opts") {
        var nopt = recOptDefs().length + 1;
        if (kc === K.LEFT) { recUi.opt = (recUi.opt + nopt - 1) % nopt; renderRecOpts(); renderRecFoot(); recBodySig = recBodySignature(); log("recs: opt focus " + recUi.opt); return; }
        if (kc === K.RIGHT) { recUi.opt = (recUi.opt + 1) % nopt; renderRecOpts(); renderRecFoot(); recBodySig = recBodySignature(); log("recs: opt focus " + recUi.opt); return; }
        if (kc === K.OK) { if (recUi.opt >= recOptDefs().length) { openScheduler(); } else { recOptCycle(); } return; }
        if (kc === K.DOWN || kc === K.BACK || kc === K.EXIT) { recUi.focus = "list"; renderRecOpts(); renderRecFoot(); recBodySig = recBodySignature(); log("recs: focus list"); return; }
        if (kc === K.APPS) { openScheduler(); return; }
        if (kc === K.MENU) { closeRecs(true); openMenu(); return; }
        return;
      }
      if (recUi.viewMode === "show") {
        if (recUi.showFocus === "actions") {
          var sg = recShowGroup();
          if (kc === K.LEFT || kc === K.RIGHT) { recUi.showAct = recUi.showAct === 0 ? 1 : 0; renderRecs(); return; }
          if (kc === K.OK) {
            if (!sg) { return; }
            if (recUi.showAct === 0) { showMarkAllPlayed(sg); } else { showDeleteAll(sg); }
            return;
          }
          if (kc === K.DOWN) { recUi.showFocus = "episodes"; renderRecs(); return; }
          if (kc === K.BACK || kc === K.EXIT) { recUi.showFocus = "episodes"; renderRecs(); return; }
          if (kc === K.APPS) { openScheduler(); return; }
          if (kc === K.MENU) { closeRecs(true); openMenu(); return; }
          return;
        }
        if (kc === K.UP) {
          if (recUi.showSel === 0) { recUi.showFocus = "actions"; recUi.showAct = 0; renderRecs(); log("recs: show actions"); return; }
          showMove(-1); return;
        }
        if (kc === K.DOWN) { showMove(1); return; }
        if (kc === K.CHUP) { showPage(-1); return; }
        if (kc === K.CHDOWN) { showPage(1); return; }
        if (kc === K.OK) { openRecDetail(recUi.showEps[recUi.showSel], "show"); return; }
        if (kc === K.BACK || kc === K.EXIT) { closeShowPage(); return; }
        if (kc === K.APPS) { openScheduler(); return; }
        if (kc === K.MENU) { closeRecs(true); openMenu(); return; }
        return;
      }
      var grid = (recUi.view === "grid");
      if (kc === K.UP) {
        if (grid && recUi.sel < recsGridCols()) {
          recUi.focus = "opts"; recUi.opt = 0; renderRecOpts(); renderRecFoot(); recBodySig = recBodySignature(); log("recs: focus opts"); return;
        }
        if (!grid && recUi.sel === 0) {
          recUi.focus = "opts"; recUi.opt = 0; renderRecOpts(); renderRecFoot(); recBodySig = recBodySignature(); log("recs: focus opts"); return;
        }
        if (grid) { recsGridMove(0, -1); } else { recsMove(-1); }
        return;
      }
      if (kc === K.DOWN) { if (grid) { recsGridMove(0, 1); } else { recsMove(1); } return; }
      if (kc === K.LEFT) { if (grid) { recsGridMove(-1, 0); } return; }
      if (kc === K.RIGHT) { if (grid) { recsGridMove(1, 0); } return; }
      if (kc === K.CHUP) { recsPage(-1); return; }
      if (kc === K.CHDOWN) { recsPage(1); return; }
      if (kc === K.OK) { recsOpenSelected(); return; }
      if (kc === K.BACK || kc === K.EXIT) { closeRecs(); return; }
      if (kc === K.APPS) { openScheduler(); return; }
      if (kc === K.MENU) { closeRecs(true); openMenu(); return; }
      return;
    }
    if (mode === "jfinfo") { jfInfoKey(kc); return; }
    if (mode === "jfplay") { jfPlayKey(kc); return; }
    if (mode === "jf") {
      var jfFr = jfCurFrame();
      if (jfFr && jfFr.kind === "movie") {
        if (kc === K.LEFT) { jfMovieFocusMove(-1); return; }
        if (kc === K.RIGHT) { jfMovieFocusMove(1); return; }
        if (kc === K.UP) { jfMovieAudioMove(-1); return; }
        if (kc === K.DOWN) { jfMovieAudioMove(1); return; }
        if (kc === K.OK) { jfMoviePressSelected(); return; }
        if (kc === K.PLAY || kc === K.GREEN) { jfMovieAction("play"); return; }
        if (kc === K.YELLOW) { jfMovieAction("resume"); return; }
        if (kc === K.RED) { jfMovieAction("played"); return; }
        if (kc === K.BLUE) { jfMovieAction("fav"); return; }
        if (kc === K.BACK || kc === K.EXIT) { jfBack(); return; }
        if (kc === K.MENU) { closeJellyfin(true); openMenu(); return; }
        if (kc === K.GUIDE) { closeJellyfin(true); openGuide(); return; }
        if (kc === K.APPS) { closeJellyfin(true); openRecs(); return; }
        return;
      }
      if (jfFr && jfFr.kind === "show") {
        if (kc === K.MENU) { closeJellyfin(true); openMenu(); return; }
        if (kc === K.GUIDE) { closeJellyfin(true); openGuide(); return; }
        if (kc === K.APPS) { closeJellyfin(true); openRecs(); return; }
        if (jfUi.showFocus === "next" && jfFr.nextup) {
          if (kc === K.LEFT) { jfShowBtnMove(-1); return; }
          if (kc === K.RIGHT) { jfShowBtnMove(1); return; }
          if (kc === K.OK) { jfShowActivate(); return; }
          if (kc === K.DOWN) { jfUi.showFocus = "seasons"; renderJf(); return; }
          if (kc === K.PLAY || kc === K.GREEN) { jfEpDoAction(jfFr.nextup, "play"); return; }
          if (kc === K.YELLOW) { jfEpDoAction(jfFr.nextup, "resume"); return; }
          if (kc === K.RED) { jfEpDoAction(jfFr.nextup, "played"); return; }
          if (kc === K.BLUE) { jfEpDoAction(jfFr.nextup, "fav"); return; }
          if (kc === K.BACK || kc === K.EXIT) { jfBack(); return; }
          return;
        }
        if (kc === K.CHUP) { jfShowMove(-5); return; }
        if (kc === K.CHDOWN) { jfShowMove(5); return; }
        if (kc === K.UP) {
          if (jfFr.nextup) { jfUi.showFocus = "next"; jfUi.btn = 0; renderJf(); return; }
          jfShowMove(-1); return;
        }
        if (kc === K.LEFT) { jfShowMove(-1); return; }
        if (kc === K.RIGHT || kc === K.DOWN) { jfShowMove(1); return; }
        if (kc === K.OK) { jfShowActivate(); return; }
        if (kc === K.BACK || kc === K.EXIT) { jfBack(); return; }
        return;
      }
      if (jfFr && jfFr.kind === "episodes") {
        if (kc === K.CHUP) { jfEpPage(-1); return; }
        if (kc === K.CHDOWN) { jfEpPage(1); return; }
        if (kc === K.UP) { jfEpMove(-1); return; }
        if (kc === K.DOWN) { jfEpMove(1); return; }
        if (kc === K.LEFT) { jfEpFocusMove(-1); return; }
        if (kc === K.RIGHT) { jfEpFocusMove(1); return; }
        if (kc === K.OK) { jfEpPressSelected(); return; }
        if (kc === K.PLAY) { var epP = jfEpSelected(); if (epP) { jfEpPlay(epP, false); } return; }
        if (kc === K.GREEN) { var epG = jfEpSelected(); if (epG) { jfEpPlay(epG, false); } return; }
        if (kc === K.YELLOW) { var epY = jfEpSelected(); if (epY) { jfEpPlay(epY, true); } return; }
        if (kc === K.RED) { var epR = jfEpSelected(); if (epR) { jfEpTogglePlayed(epR); } return; }
        if (kc === K.BLUE) { var epB = jfEpSelected(); if (epB) { jfEpToggleFavourite(epB); } return; }
        if (kc === K.BACK || kc === K.EXIT) { jfBack(); return; }
        if (kc === K.MENU) { closeJellyfin(true); openMenu(); return; }
        if (kc === K.GUIDE) { closeJellyfin(true); openGuide(); return; }
        if (kc === K.APPS) { closeJellyfin(true); openRecs(); return; }
        return;
      }
      if (jfUi.focus === "opts" && jfOptionsEnabled()) {
        if (kc === K.UP) { jfOptMove(-1); return; }
        if (kc === K.DOWN) { jfOptMove(1); return; }
        if (kc === K.OK) { jfOptCycle(); return; }
        if (kc === K.RIGHT || kc === K.BACK || kc === K.EXIT) {
          jfUi.focus = "list";
          jfUi.opt = 0;
          renderJf();
          return;
        }
        if (kc === K.MENU) { jfUi.focus = "list"; closeJellyfin(true); openMenu(); return; }
        if (kc === K.GUIDE) { jfUi.focus = "list"; closeJellyfin(true); openGuide(); return; }
        if (kc === K.APPS) { jfUi.focus = "list"; closeJellyfin(true); openRecs(); return; }
        return;
      }
      if (kc === K.LEFT) {
        if (jfOptionsEnabled() && (jfListView() || (jfUi.sel % jfGridCols()) === 0)) {
          jfUi.focus = "opts";
          jfUi.opt = 0;
          renderJf();
          return;
        }
        jfMove(-1, 0);
        return;
      }
      if (kc === K.RIGHT) { jfMove(1, 0); return; }
      if (kc === K.UP) { jfMove(0, -1); return; }
      if (kc === K.DOWN) { jfMove(0, 1); return; }
      if (kc === K.CHUP) { jfPage(-1); return; }
      if (kc === K.CHDOWN) { jfPage(1); return; }
      if (kc === K.OK) { jfActivate(); return; }
      if (kc === K.BACK || kc === K.EXIT) { jfBack(); return; }
      if (kc === K.MENU) { closeJellyfin(true); openMenu(); return; }
      if (kc === K.GUIDE) { closeJellyfin(true); openGuide(); return; }
      if (kc === K.APPS) { closeJellyfin(true); openRecs(); return; }
      return;
    }
    if (mode === "guide") {
      if (kc === K.UP) { guideMoveRow(-1); return; }
      if (kc === K.DOWN) { guideMoveRow(1); return; }
      if (kc === K.CHUP) { guideMoveRow(-G_VIS); return; }
      if (kc === K.CHDOWN) { guideMoveRow(G_VIS); return; }
      if (kc === K.LEFT) { guideScroll(-1); return; }
      if (kc === K.RIGHT) { guideScroll(1); return; }
      if (kc === K.OK) { openProgPop(); return; }
      if (kc === K.BACK || kc === K.EXIT || kc === K.GUIDE) { closeGuide(); return; }
      if (kc === K.MENU) { closeGuide(true); openMenu(); return; }
      return;
    }
    if (mode === "gpop") {
      var gn = (gd.acts && gd.acts.length) ? gd.acts.length : 3;
      if (kc === K.UP || kc === K.LEFT) { gd.act = (gd.act - 1 + gn) % gn; gd.note = ""; renderProgPop(); return; }
      if (kc === K.DOWN || kc === K.RIGHT) { gd.act = (gd.act + 1) % gn; gd.note = ""; renderProgPop(); return; }
      if (kc === K.OK) { activateProgPop(); return; }
      if (kc === K.BACK || kc === K.EXIT) { closeProgPop(); return; }
      if (kc === K.GUIDE) { closeGuide(); return; }
      if (kc === K.MENU) { closeGuide(true); openMenu(); return; }
      return;
    }
    if (mode === "confirm") {
      if (kc === K.OK) { hideMsg(); startScan(); }
      else if (kc === K.BACK || kc === K.EXIT) { hideMsg(); mode = "live"; }
      return;
    }
    if (mode === "scan") { return; }        // ignore input while scanning

    if (mode === "chpick") {
      if (kc === K.LEFT) { cpMove(-1); return; }
      if (kc === K.RIGHT) { cpMove(1); return; }
      if (kc === K.UP) { cpClose(); openInfo(); return; }
      if (kc === K.DOWN) { cpClose(); return; }
      if (kc === K.OK) { cpTune(); return; }
      if (kc === K.BACK || kc === K.EXIT) { cpClose(); return; }
      if (kc === K.MENU) { cpClose(true); openMenu(); return; }
      return;
    }

    if (mode === "netedit") {
      var E = NET_EDIT;
      if (!E) { return; }   /* still reading the file */
      if (kc === K.BACK || kc === K.EXIT || kc === K.MENU) {
        if (E.editing) { E.editing = false; renderNetEditor(); return; }
        hideModal(); mode = "net"; showModal("Network", ""); renderNetwork(); return;
      }
      if (E.editing) {
        if (kc === K.LEFT) { netStepOctet(-1); return; }
        if (kc === K.RIGHT) { netStepOctet(1); return; }
        if (kc === K.UP) { netAdjust(1); return; }
        if (kc === K.DOWN) { netAdjust(-1); return; }
        if (kc === K.CHUP) { netAdjust(10); return; }
        if (kc === K.CHDOWN) { netAdjust(-10); return; }
        if (kc === K.OK) { E.editing = false; renderNetEditor(); return; }
        return;
      }
      if (kc === K.UP || kc === K.CHUP) { netMoveField(-1); return; }
      if (kc === K.DOWN || kc === K.CHDOWN) { netMoveField(1); return; }
      if (kc === K.OK) {
        if (NET_FIELD_ORDER[E.field] === "save") { netSave(); return; }
        E.editing = true; E.octet = 0; renderNetEditor(); return;
      }
      return;
    }

    if (mode === "net") {
      if (kc === K.BACK || kc === K.EXIT || kc === K.MENU) { hideModal(); mode = "menu"; buildMenu(); return; }
      if (kc === K.UP || kc === K.CHUP) { netSel = (netSel - 1 + NET_MODES.length) % NET_MODES.length; renderNetwork(); return; }
      if (kc === K.DOWN || kc === K.CHDOWN) { netSel = (netSel + 1) % NET_MODES.length; renderNetwork(); return; }
      if (kc === K.OK) { pickNetwork(); return; }
      return;
    }

    if (mode === "limit") {
      if (kc === K.BACK || kc === K.EXIT || kc === K.MENU) { hideModal(); mode = "menu"; buildMenu(); return; }
      if (kc === K.UP || kc === K.CHUP) { limitSel = (limitSel - 1 + streamLimits.length) % streamLimits.length; renderLimit(); return; }
      if (kc === K.DOWN || kc === K.CHDOWN) { limitSel = (limitSel + 1) % streamLimits.length; renderLimit(); return; }
      if (kc === K.OK) { pickLimit(); return; }
      return;
    }

    if (mode === "guidesrc") {
      if (kc === K.BACK || kc === K.EXIT || kc === K.MENU) { hideModal(); mode = "menu"; buildMenu(); return; }
      if (kc === K.UP || kc === K.CHUP) { guideSrcSel = (guideSrcSel - 1 + guideSources.length) % guideSources.length; renderGuideSource(); return; }
      if (kc === K.DOWN || kc === K.CHDOWN) { guideSrcSel = (guideSrcSel + 1) % guideSources.length; renderGuideSource(); return; }
      if (kc === K.OK) { pickGuideSource(); return; }
      return;
    }

    if (mode === "tslen") {
      if (kc === K.BACK || kc === K.EXIT || kc === K.MENU) { hideModal(); mode = "menu"; buildMenu(); return; }
      if (kc === K.UP || kc === K.CHUP) { tsLenSel = (tsLenSel - 1 + tsLens.length) % tsLens.length; renderTsLen(); return; }
      if (kc === K.DOWN || kc === K.CHDOWN) { tsLenSel = (tsLenSel + 1) % tsLens.length; renderTsLen(); return; }
      if (kc === K.OK) { pickTsLen(); return; }
      return;
    }

    if (mode === "weaksig") {
      if (kc === K.BACK || kc === K.EXIT || kc === K.MENU) { hideModal(); mode = "menu"; buildMenu(); return; }
      if (kc === K.UP || kc === K.CHUP) { weakSel = (weakSel - 1 + weakThresholds.length) % weakThresholds.length; renderWeakThreshold(); return; }
      if (kc === K.DOWN || kc === K.CHDOWN) { weakSel = (weakSel + 1) % weakThresholds.length; renderWeakThreshold(); return; }
      if (kc === K.OK) { pickWeakThreshold(); return; }
      return;
    }

    if (mode === "weather") {
      if (kc === K.BACK || kc === K.EXIT || kc === K.MENU || kc === K.OK || kc === K.INFO) {
        hideModal();
        mode = weatherUi.prev || "live";
      }
      return;
    }

    if (mode === "weatherloc") {
      if (kc === K.BACK || kc === K.EXIT || kc === K.MENU) { hideModal(); mode = "menu"; buildMenu(); return; }
      if (kc === K.UP || kc === K.CHUP) { weatherLocSel = (weatherLocSel - 1 + weatherLocChoices.length) % weatherLocChoices.length; renderWeatherLocation(); return; }
      if (kc === K.DOWN || kc === K.CHDOWN) { weatherLocSel = (weatherLocSel + 1) % weatherLocChoices.length; renderWeatherLocation(); return; }
      if (kc === K.OK) { pickWeatherLocation(); return; }
      return;
    }

    if (mode === "recpre" || mode === "recpost") {
      if (kc === K.BACK || kc === K.EXIT || kc === K.MENU) { hideModal(); mode = "menu"; buildMenu(); return; }
      if (kc === K.UP || kc === K.CHUP) { padSel = (padSel - 1 + recPads.length) % recPads.length; renderPad(); return; }
      if (kc === K.DOWN || kc === K.CHDOWN) { padSel = (padSel + 1) % recPads.length; renderPad(); return; }
      if (kc === K.OK) { pickPad(); return; }
      return;
    }

    if (mode === "picker") {
      if (kc === K.BACK || kc === K.EXIT || kc === K.MENU) { hideModal(); mode = "menu"; buildMenu(); return; }
      if (!cities.length) { loadCities(); return; }
      if (kc === K.UP || kc === K.CHUP) { citySel = (citySel - 1 + cities.length) % cities.length; renderPicker(); return; }
      if (kc === K.DOWN || kc === K.CHDOWN) { citySel = (citySel + 1) % cities.length; renderPicker(); return; }
      if (kc === K.OK) { pickCity(); return; }
      return;
    }

    if (mode === "display") {
      var dm = displayModes();
      if (kc === K.BACK || kc === K.EXIT || kc === K.MENU) { hideModal(); mode = "menu"; buildMenu(); return; }
      if (kc === K.UP || kc === K.CHUP || kc === K.LEFT) { displaySel = (displaySel - 1 + dm.length) % dm.length; renderDisplay(); return; }
      if (kc === K.DOWN || kc === K.CHDOWN || kc === K.RIGHT) { displaySel = (displaySel + 1) % dm.length; renderDisplay(); return; }
      if (kc === K.OK) { pickDisplay(); return; }
      return;
    }

    if (mode === "dispconfirm") {
      if (!dispConfirm) { mode = "menu"; hideModal(); buildMenu(); return; }
      if (kc === K.UP || kc === K.DOWN || kc === K.LEFT || kc === K.RIGHT || kc === K.CHUP || kc === K.CHDOWN) {
        dispConfirm.sel = dispConfirm.sel === 0 ? 1 : 0;
        renderDisplayConfirm();
        return;
      }
      if (kc === K.OK) { closeDisplayConfirm(dispConfirm.sel === 0, "user"); return; }
      if (kc === K.BACK || kc === K.EXIT || kc === K.MENU) { closeDisplayConfirm(false, "back"); return; }
      return;
    }

    if (mode === "ipop") {
      if (kc === K.UP || kc === K.LEFT) { iptvPopMove(-1); return; }
      if (kc === K.DOWN || kc === K.RIGHT) { iptvPopMove(1); return; }
      if (kc === K.OK) { activateIptvPop(); return; }
      if (kc === K.BACK || kc === K.EXIT) { closeIptvPop(false); return; }
      if (kc === K.MENU) { closeIptvPop(true); closeIPTV(); openMenu(); return; }
      if (kc === K.GUIDE) { closeIptvPop(true); closeIPTV(); openGuide(); return; }
      if (kc === K.APPS) { closeIptvPop(true); closeIPTV(); openRecs(); return; }
      return;
    }

    if (mode === "iptv") {
      if (iptvUi.focus === "opts" && iptvUi.view === "channels") {
        var inopt = iptvOptDefs().length;
        if (kc === K.BLUE) { iptvOptCycleKey("sort"); return; }
        if (kc === K.GREEN) { iptvOptCycleKey("layout"); return; }
        if (kc === K.RED) { iptvOptCycleKey("filter"); return; }
        if (kc === K.LEFT) { iptvUi.opt = (iptvUi.opt + inopt - 1) % inopt; renderIptvOpts(); renderIptvFoot(); log("iptv: opt focus " + iptvUi.opt); return; }
        if (kc === K.RIGHT) { iptvUi.opt = (iptvUi.opt + 1) % inopt; renderIptvOpts(); renderIptvFoot(); log("iptv: opt focus " + iptvUi.opt); return; }
        if (kc === K.OK) { iptvOptCycle(); return; }
        if (kc === K.DOWN || kc === K.BACK || kc === K.EXIT) { iptvUi.focus = "list"; renderIptvOpts(); renderIptvFoot(); log("iptv: focus list"); return; }
        if (kc === K.APPS) { closeIPTV(); openRecs(); return; }
        if (kc === K.GUIDE) { if (!iptvOpenGuideIfAvailable("iptv")) { closeIPTV(); openGuide(); } return; }
        if (kc === K.MENU) { closeIPTV(); openMenu(); return; }
        return;
      }
      if (iptvUi.view === "playlists") {
        if (kc === K.UP) { iptvMove(-1); return; }
        if (kc === K.DOWN) { iptvMove(1); return; }
        if (kc === K.CHUP) { iptvMove(-IPTV_VIS); return; }
        if (kc === K.CHDOWN) { iptvMove(IPTV_VIS); return; }
        if (kc === K.OK) { iptvOpenSelected(); return; }
        if (kc === K.BACK || kc === K.EXIT) { closeIPTV(); return; }
        if (kc === K.MENU) { closeIPTV(); openMenu(); return; }
        if (kc === K.GUIDE) { if (!iptvOpenGuideIfAvailable("iptv")) { closeIPTV(); openGuide(); } return; }
        if (kc === K.APPS) { closeIPTV(); openRecs(); return; }
        return;
      }
      if (kc === K.BLUE) { iptvOptCycleKey("sort"); return; }
      if (kc === K.GREEN) { iptvOptCycleKey("layout"); return; }
      if (kc === K.RED) { iptvOptCycleKey("filter"); return; }
      if (iptvUi.current && iptvUi.current.error && !iptvUi.channels.length) {
        if (kc === K.OK) { iptvRetryCurrent(); return; }
        if (kc === K.BACK || kc === K.EXIT) { iptvBack(); return; }
        if (kc === K.MENU) { closeIPTV(); openMenu(); return; }
        if (kc === K.GUIDE) { if (!iptvOpenGuideIfAvailable("iptv")) { closeIPTV(); openGuide(); } return; }
        if (kc === K.APPS) { closeIPTV(); openRecs(); return; }
        return;
      }
      var igrid = (iptvUi.layout === "grid");
      if (kc === K.UP) {
        if (igrid && iptvUi.sel < iptvGridCols() && iptvUi.rows.length) {
          iptvUi.focus = "opts"; iptvUi.opt = 0;
          renderIptvOpts(); renderIptvFoot();
          log("iptv: focus opts");
          return;
        }
        if (!igrid && iptvUi.sel === 0 && iptvUi.rows.length) {
          iptvUi.focus = "opts"; iptvUi.opt = 0;
          renderIptvOpts(); renderIptvFoot();
          log("iptv: focus opts");
          return;
        }
        if (igrid) { iptvGridMove(0, -1); } else { iptvMove(-1); }
        return;
      }
      if (kc === K.DOWN) { if (igrid) { iptvGridMove(0, 1); } else { iptvMove(1); } return; }
      if (kc === K.LEFT) { if (igrid) { iptvGridMove(-1, 0); } return; }
      if (kc === K.RIGHT) { if (igrid) { iptvGridMove(1, 0); } return; }
      if (kc === K.CHUP) { if (igrid) { iptvGridMove(0, -iptvGridRows()); } else { iptvMove(-IPTV_VIS); } return; }
      if (kc === K.CHDOWN) { if (igrid) { iptvGridMove(0, iptvGridRows()); } else { iptvMove(IPTV_VIS); } return; }
      if (kc === K.OK) { iptvOpenSelected(); return; }
      if (kc === K.BACK || kc === K.EXIT) { iptvBack(); return; }
      if (kc === K.MENU) { closeIPTV(); openMenu(); return; }
      if (kc === K.GUIDE) { if (!iptvOpenGuideIfAvailable("iptv")) { closeIPTV(); openGuide(); } return; }
      if (kc === K.APPS) { closeIPTV(); openRecs(); return; }
      return;
    }

    if (mode === "iptvchpick") {
      if (kc === K.LEFT) { iptvCpMove(-1); return; }
      if (kc === K.RIGHT) { iptvCpMove(1); return; }
      if (kc === K.UP) { iptvCpClose(); openIptvInfo(); return; }
      if (kc === K.DOWN || kc === K.BACK || kc === K.EXIT) { iptvCpClose(); return; }
      if (kc === K.OK) { iptvCpSelect(); return; }
      if (kc === K.MENU) { iptvCpClose(); iptvStop(true, "menu"); return; }
      return;
    }

    if (mode === "iptvwait" || mode === "iptvrestore") { return; }

    if (mode === "iptvinfo") {
      if (kc === K.INFO) {
        if (infoUi.view) { closeInfo(); log("iptvinfo: close via INFO"); return; }
        infoUi.view = 1;
        renderIptvInfo();
        infoArmTimer();
        log("iptvinfo: view=1 (INFO closes)");
        return;
      }
      if (kc === K.BACK || kc === K.EXIT) { closeInfo(); return; }
      if (kc === K.DOWN) { closeInfo(); return; }
      if (kc === K.LEFT) { iptvSeekBy(-30); infoArmTimer(); return; }
      if (kc === K.RIGHT) { iptvSeekBy(30); infoArmTimer(); return; }
      if (kc === K.OK) {
        if (iptvUi.paused) { closeInfo(); iptvTogglePause(); }
        else { closeInfo(); }
        return;
      }
      if (kc === K.PLAY) {
        if (iptvUi.paused) { closeInfo(); iptvTogglePause(); }
        else { closeInfo(); }
        return;
      }
      if (kc === K.STOP) { closeInfo(); iptvStop(true, "page"); return; }
      if (kc === K.MENU) { closeInfo(); iptvStop(true, "menu"); return; }
      return;
    }

    if (mode === "iptvplay") {
      if (microUi.open) {
        if (kc === K.LEFT) { microMove(-1); return; }
        if (kc === K.RIGHT) { microMove(1); return; }
        if (kc === K.OK) { iptvMicroActivate(); return; }
        if (kc === K.DOWN || kc === K.UP) { microClose(); return; }
        if (kc === K.BACK || kc === K.EXIT) { microClose(); return; }
        if (kc === K.STOP) { microClose(); iptvStop(true, "page"); return; }
        if (kc === K.MENU) { microClose(); iptvStop(true, "menu"); return; }
        if (kc === K.GUIDE) { microClose(); if (!iptvOpenGuideIfAvailable("iptvplay")) { iptvStop(true, "guide"); } return; }
        if (kc === K.APPS) { microClose(); iptvStop(true, "recs"); return; }
        if (kc === K.INFO) { microClose(); openIptvInfo(); return; }
        if (kc === K.PLAY) { if (iptvPauseAvailable(iptvUi.ch)) { iptvTogglePause(); } return; }
        return;
      }
      if (kc === K.BACK || kc === K.EXIT || kc === K.STOP) { iptvStop(true, "page"); return; }
      if (kc === K.MENU) { iptvStop(true, "menu"); return; }
      if (kc === K.INFO) { openIptvInfo(); return; }
      if (kc === K.OK) { iptvTogglePause(); return; }
      if (kc === K.PLAY) { if (iptvPauseAvailable(iptvUi.ch)) { iptvTogglePause(); } return; }
      if (kc === K.LEFT) { iptvSeekBy(-30); if (mode === "iptvplay") { openIptvInfo(); } return; }
      if (kc === K.RIGHT) { iptvSeekBy(30); if (mode === "iptvplay") { openIptvInfo(); } return; }
      if (kc === K.UP) { iptvCpOpen(); return; }
      if (kc === K.DOWN) { microToggle(); return; }
      if (kc === K.CHUP) { iptvSwitch(-1); return; }
      if (kc === K.CHDOWN) { iptvSwitch(1); return; }
      if (kc === K.GUIDE) { if (!iptvOpenGuideIfAvailable("iptvplay")) { iptvStop(true, "guide"); } return; }
      return;
    }

    if (mode === "menu") {
      if (kc === K.GUIDE) { openGuide(); return; }
      if (kc === K.APPS) { openRecs(); return; }
      if (kc === K.BACK || kc === K.EXIT || kc === K.MENU) { closeMenu(); return; }
      if (kc === K.LEFT) { tabIdx = (tabIdx - 1 + TABS.length) % TABS.length; menuSel = 0; buildMenu(); if (tabIdx === TABS.length - 1) { fetchOldPvr(); } return; }
      if (kc === K.RIGHT) { tabIdx = (tabIdx + 1) % TABS.length; menuSel = 0; buildMenu(); if (tabIdx === TABS.length - 1) { fetchOldPvr(); } return; }
      var items = buildMenu();
      if (!items.length) { return; }
      if (kc === K.UP) { menuSel = (menuSel - 1 + items.length) % items.length; buildMenu(); return; }
      if (kc === K.DOWN) { menuSel = (menuSel + 1) % items.length; buildMenu(); return; }
      if (kc === K.OK) { items[menuSel].act(); return; }
      return;
    }

    /* live */
    if (microUi.open) {
      if (kc === K.LEFT) { microMove(-1); return; }
      if (kc === K.RIGHT) { microMove(1); return; }
      if (kc === K.OK) { microActivate(); return; }
      if (kc === K.DOWN || kc === K.UP) { microClose(); return; }
      if (kc === K.BACK || kc === K.EXIT) { microClose(); return; }
      if (kc === K.MENU) { microClose(); openMenu(); return; }
      if (kc === K.GUIDE) { microClose(); clearDigits(); hideOsd(); openGuide(); return; }
      if (kc === K.APPS) { microClose(); openRecs(); return; }
      if (kc === K.INFO) { microClose(); openInfo(); return; }
      if (kc === K.PLAY) { tsTogglePause(); return; }
      return;
    }
    if (kc >= 48 && kc <= 57) { addDigit(kc - 48); return; }
    if (kc === K.REC) { liveRecKey(); return; }
    if (kc === K.APPS) { openRecs(); return; }
    if (kc === K.GUIDE) { clearDigits(); hideOsd(); openGuide(); return; }
    if (kc === K.INFO) { clearDigits(); hideOsd(); openInfo(); return; }
    if (kc === K.MENU) {
      if (digits) { commitDigits(); return; }
      openMenu();
      return;
    }
    if (kc === K.OK) {
      if (digits) { commitDigits(); return; }
      hideOsd();
      tsTogglePause();
      return;
    }
    if (kc === K.UP) {
      if (digits) { commitDigits(); return; }
      openChPick();
      return;
    }
    if (kc === K.CHUP) { if (digits) { commitDigits(); return; } step(1); return; }
    if (kc === K.CHDOWN) { if (digits) { commitDigits(); return; } step(-1); return; }
    if (kc === K.DOWN) {
      if (digits) { clearDigits(); hideOsd(); }
      microToggle();
      return;
    }
    if (kc === K.PLAY) {
      if (digits) { clearDigits(); hideOsd(); }
      tsTogglePause();
      return;
    }
    if (kc === K.STOP) { tsSync(); return; }
    if (kc === K.LEFT) { tsSeekBy(-30); return; }
    if (kc === K.RIGHT) { tsSeekBy(30); return; }
    if (kc === K.BACK) {
      if (digits) { clearDigits(); hideOsd(); return; }
      swapLast();
      return;
    }
  }

  /* BACK on live TV swaps between the current channel and the one viewed
     before it. Fresh boot (no previous channel) does nothing. */
  function swapLast() {
    if (!lastLcn) { return; }
    var cur = channels[idx] ? channels[idx].lcn : 0;
    if (lastLcn === cur) { return; }
    for (var i = 0; i < channels.length; i++) {
      if (channels[i].lcn === lastLcn) {
        log("swap: " + cur + " -> " + lastLcn);
        tune(lastLcn, "back");
        return;
      }
    }
    lastLcn = 0;
  }

  /* ---------- boot ----------------------------------------------------- */

  function fetchState() {
    var x = new XMLHttpRequest();
    x.open("GET", "/api/state?t=" + new Date().getTime(), true);
    x.timeout = 4000;
    x.onreadystatechange = function () {
      if (x.readyState !== 4 || x.status !== 200) { return; }
      try { daemon = JSON.parse(x.responseText); } catch (e) { return; }
      // The daemon forgets what the box is tuned to whenever it restarts, and
      // the page only reports on a tune, so re-assert it while it reads empty
      // and we are actually showing live TV. Without this the menu says "none"
      // until the viewer next changes channel.
      if (!daemon.viewing_lcn || !daemon.viewing_lcn.lcn) {
        // Report whatever the vendor player is last known to be tuned to, even
        // while the menu is up: the player keeps showing that channel.
        if (channels[idx] && channels[idx].lcn) { reportViewing(channels[idx]); }
      }
      if (mode === "menu") { buildMenu(); }
      if (mode === "netedit") { renderNetEditor(); }
      if (mode === "net") { renderNetwork(); }
      if (mode === "limit") { renderLimit(); }
      if (mode === "tslen") { renderTsLen(); }
      if (mode === "recpre" || mode === "recpost") { renderPad(); }
      if (mode === "weaksig") { renderWeakThreshold(); }
      if (!lastWeatherLocSet || daemon.weather_location !== lastWeatherLoc) {
        lastWeatherLocSet = true;
        lastWeatherLoc = daemon.weather_location || "";
        weatherRefresh();
      }
      cecEnsure();
    };
    x.send();
  }

  function boot() {
    fitStage();
    if (G_NATIVE) {
      try {
        document.body.className = (document.body.className ? document.body.className + " " : "") + "native-guide";
        document.body.appendChild($("guide"));
        document.body.appendChild($("gpop"));
      } catch (e) { }
    }
    try { window.addEventListener("resize", fitStage, false); } catch (e) { }
    osdEl = $("osd");
    osdCh = $("osd-ch");
    osdName = $("osd-name");
    menuEl = $("menu");
    menuBody = $("menu-body");
    menuTabs = $("menu-tabs");
    menuDev = $("menu-dev");
    menuLive = $("menu-live");
    menuFoot = $("menu-foot");
    modalEl = $("modal");
    modalTitle = $("modal-title");
    modalList = $("modal-list");
    modalHint = $("modal-hint");
    msgEl = $("msg");
    tsEl = $("tsosd");
    tsTitle = $("ts-title");
    tsFill = $("ts-fill");
    tsCount = $("ts-count");
    tsLive = $("ts-live");

    try {
      /* One listener only: a second one on document delivered most keydowns a
         second time (sometimes hundreds of ms later). */
      window.addEventListener("keydown", onKey, true);
    } catch (e) { }

    fetchState();
    setInterval(fetchState, 10000);
    setInterval(weatherRefresh, 600000);
    setInterval(pollCommands, 500);
    pollGuide();
    setInterval(pollGuide, 15000);
    loadCities();
    /* Re-post the channel list now and then: the daemon keeps it on disk, but a
       daemon restart must not leave /lineup.json empty until the next boot. */
    setInterval(function () { if (channels.length) { postChannels(); } }, 60000);

    var A = player();
    if (!A) {
      mode = "error";
      showMsg("HDFetchRun: no AVPlayer", "the browser page loaded without the native bridge");
      log("boot: no AVPlayer");
      /* Desktop review aid: a browser has no native bridge, so /ui/?menu=1 draws
         the menu without a remote. The box never takes this path. */
      if (/[?&]menu=1/.test(location.search)) { mode = "live"; openMenu(); }
      /* Same idea for the popups: useful when talking someone through the menu. */
      if (/[?&]picker=city/.test(location.search)) { openCityPicker(); }
      if (/[?&]picker=limit/.test(location.search)) { openLimitPicker(); }
      if (/[?&]picker=net/.test(location.search)) { openNetwork(); }
      if (/[?&]editor=net/.test(location.search)) { setTimeout(openNetEditor, 800); }
      return;
    }
    try { p = new A(); } catch (e) {
      mode = "error";
      showMsg("HDFetchRun: AVPlayer failed", String(e));
      return;
    }

    /* The SUI's initTuner(): without this the tuner refuses to play. */
    var initR = call("Ag_dvb_init", [1]);
    var winR = call("Ag_video_setWindow", [0, 0, screen.width, screen.height]);
    log("boot: init=" + initR + " setWindow(" + screen.width + "x" + screen.height + ")=" + winR);
    try { bootApplyDisplay(); } catch (e3) { }
    setTimeout(cecEnsure, 1500);

    var n = readChannels();
    if (!n) {
      /* Do not assume a scan has ever been done. */
      log("boot: no channels, scanning");
      startScan();
    } else {
      mode = "live";
      tune(channels[0].lcn, "boot");
    }
  }

  boot();
})();
