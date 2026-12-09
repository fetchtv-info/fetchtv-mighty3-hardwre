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

  var K = {
    UP: 38, DOWN: 40, LEFT: 37, RIGHT: 39,
    OK: 1073741994, MENU: 1073742338, BACK: 213, EXIT: 203,
    CHUP: 1073741869, CHDOWN: 1073741867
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
  var osdTimer = null;
  var scanState = null;
  var lastKey = 0, lastKeyAt = 0;

  /* ---------- helpers -------------------------------------------------- */

  function $(id) { return document.getElementById(id); }

  function log(msg) {
    try {
      var x = new XMLHttpRequest();
      x.open("GET", "/api/log?msg=" + encodeURIComponent(msg), true);
      x.send();
    } catch (e) { }
  }

  function call(fn, args) {
    try {
      return p[fn].apply(p, args || []);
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

  function tune(lcn, why) {
    call("Ag_dvb_stop", [0]);
    var r = call("Ag_dvb_play", [0, lcn]);
    log("tune lcn=" + lcn + " why=" + why + " r=" + r);
    for (var i = 0; i < channels.length; i++) {
      if (channels[i].lcn === lcn) { idx = i; break; }
    }
    var c = channels[idx] || { lcn: lcn, name: "" };
    if (r === 0 || r === "0") { showOsd("CH " + c.lcn, c.name); reportViewing(c); }
    return r;
  }

  function step(delta) {
    if (!channels.length) { return; }
    idx = (idx + delta + channels.length) % channels.length;
    tune(channels[idx].lcn, "key");
  }

  /* ---------- scan (mirrors Hybroad_Base.dvbAutoScan) ------------------- */

  function startScan() {
    mode = "scan";
    hideOsd();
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
  var TABS = ["Status", "Setup"];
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
          subs.push("lcn " + list[j].lcn + " " + (list[j].name || "") +
            (list[j].n > 1 ? " \u00d7" + list[j].n : ""));
        }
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
      live.appendChild(el("div", "hero", v && v.lcn ? ("lcn " + v.lcn + " \u00b7 " + (v.name || "")) : "nothing tuned"));
      var lsub = el("div", "sub");
      lsub.appendChild(el("small", "", "on the box's own tuner"));
      live.appendChild(lsub);
      cols.appendChild(live);

      var gcard = el("div", "card");
      gcard.appendChild(el("div", "lbl", "Guide"));
      var g1 = el("div", "row");
      g1.appendChild(el("div", "k", "Refreshed"));
      g1.appendChild(el("div", "v", guideSummary()));
      gcard.appendChild(g1);
      if (guide && guide.last_error) {
        var err = String(guide.last_error);
        if (err.length > 70) { err = err.slice(0, 70) + "\u2026"; }
        var g2 = el("div", "row");
        g2.appendChild(el("div", "k", "Last error"));
        g2.appendChild(el("div", "v mono", err));
        gcard.appendChild(g2);
      } else {
        var g3 = el("div", "row");
        g3.appendChild(el("div", "k", "Source"));
        g3.appendChild(el("div", "v", (guide && guide.source) || "xmltv.net"));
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
      var a1 = actionRow("Channel scan", "tune every mux", askScan);
      var a2 = actionRow("Refresh guide", (guide && guide.size ? Math.round(guide.size / 1048576) + " MB download" : "download the EPG"), refreshGuide);
      actcol.appendChild(a1);
      actcol.appendChild(a2);
      ops.appendChild(actcol);
      acts.push(a1, a2);

      var busy = (daemon.pump && daemon.pump.length) || (daemon.slots ? daemon.slots.length : 0);
      var bcard = el("div", "card");
      bcard.appendChild(infoRow("PVR disk", daemon.pvr_free_gb ? (Math.round(daemon.pvr_free_gb) + " GB free" + (daemon.pvr_low ? " \u00b7 low" : "")) : "unknown"));
      bcard.appendChild(infoRow("Channels", (daemon.channels_enabled || 0) + " advertised \u00b7 " + (daemon.channels_total || 0) + " stored"));
      bcard.appendChild(infoRow("Tuners", busy + " of " + (daemon.tuner_count || 3) + " busy"));
      var lr = daemon.last_report;
      bcard.appendChild(infoRow("Last report", lr ? (lr.cmd + " " + (lr.ok ? "ok" : "failed")) : "none yet"));
      if (daemon.debug) {
        bcard.appendChild(el("div", "dbgwarn", "Remote debug enabled \u00b7 telnet on 2323"));
      }
      ops.appendChild(bcard);
      body.appendChild(ops);

    } else {
      body.appendChild(el("div", "lbl", "Network"));
      var netRow = actionRow("Network", netSummary(), openNetwork);
      var ncard = el("div", "card");
      ncard.appendChild(netRow);
      body.appendChild(ncard);

      body.appendChild(el("div", "lbl", "Device"));
      var dcard = el("div", "cols");
      var d1 = el("div", "card");
      d1.appendChild(infoRow("Device ID", daemon.device_id || "?"));
      d1.appendChild(infoRow("Firmware", daemon.version || "?"));
      dcard.appendChild(d1);
      var d2 = el("div", "card");
      d2.appendChild(infoRow("Live path", eng));
      d2.appendChild(infoRow("Boots", String(daemon.boot_count || 0)));
      dcard.appendChild(d2);
      body.appendChild(dcard);

      acts.push(netRow);

      body.appendChild(el("div", "lbl", "Controls"));
      var ctl = el("div", "cols");
      var ccol = el("div", "actcol");
      var c1 = actionRow("Guide city", (guide && guide.city) || "?", openCityPicker);
      var c2 = actionRow("Stream limit", limitLabel(daemon.max_stream_h || 0), openLimitPicker);
      var c3 = actionRow("Debug harness", daemon.debug ? "on \u00b7 applies at next boot" : "off", toggleDebug);
      ccol.appendChild(c1);
      ccol.appendChild(c2);
      ccol.appendChild(c3);
      ctl.appendChild(ccol);

      var gcard2 = el("div", "card");
      gcard2.appendChild(el("div", "lbl", "Guide"));
      gcard2.appendChild(infoRow("City", (guide && guide.city) || "?"));
      gcard2.appendChild(infoRow("Source", (guide && guide.source) || "xmltv.net"));
      gcard2.appendChild(infoRow("Size", guide && guide.size ? Math.round(guide.size / 1048576) + " MB" : "not downloaded"));
      gcard2.appendChild(infoRow("Refreshed", guideSummary()));
      ctl.appendChild(gcard2);
      body.appendChild(ctl);
      acts.push(c1, c2, c3);
    }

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
    mode = "menu";
    tabIdx = 0;
    menuSel = 0;
    hideOsd();
    hideMsg();
    buildMenu();
    menuEl.className = "";
    fetchState();          /* the menu should never show a stale page */
    log("menu open");
  }

  function closeMenu() {
    menuEl.className = "hidden";
    mode = "live";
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

  function guideSummary() {
    if (!guide) return "unknown";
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
  function ensurePvr(cb) {
    var count = num(call("Ag_playBack_rangeFile", [0, 0]));
    if (count >= 0) {
      cb(true, count, num(call("Ag_record_getDiskTotalSize")));
      return;
    }
    log("rec: not initialised, calling Ag_record_init");
    call("Ag_record_init", []);
    var t0 = Date.now();
    (function poll() {
      var c = num(call("Ag_playBack_rangeFile", [0, 0]));
      var disk = num(call("Ag_record_getDiskTotalSize"));
      if (c >= 0 && disk > 0) { cb(true, c, disk); return; }
      if (Date.now() - t0 > 180000) { cb(false, c, disk); return; }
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

  /* ---------- keys ----------------------------------------------------- */

  /* Support hook: lets a remote session read the page's state without a console
     (the box has none). Read-only. */
  window.__hdfr = {
    mode: function () { return mode; },
    tab: function () { return tabIdx; },
    sel: function () { return menuSel; },
    daemon: function () { return daemon; }
  };

  function onKey(e) {
    var kc = (e && (e.keyCode || e.which)) || 0;
    var now = new Date().getTime();
    if (kc === lastKey && now - lastKeyAt < 200) { return; }
    lastKey = kc; lastKeyAt = now;
    handle(kc);
    if (e && e.preventDefault) { e.preventDefault(); }
  }

  function handle(kc) {
    if (mode === "boot") {
      if (kc === K.MENU) { openMenu(); }
      return;
    }
    if (mode === "error") {
      if (kc === K.MENU || kc === K.OK) { openMenu(); }
      return;
    }
    if (mode === "confirm") {
      if (kc === K.OK) { hideMsg(); startScan(); }
      else if (kc === K.BACK || kc === K.EXIT) { hideMsg(); mode = "live"; }
      return;
    }
    if (mode === "scan") { return; }        // ignore input while scanning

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

    if (mode === "picker") {
      if (kc === K.BACK || kc === K.EXIT || kc === K.MENU) { hideModal(); mode = "menu"; buildMenu(); return; }
      if (!cities.length) { loadCities(); return; }
      if (kc === K.UP || kc === K.CHUP) { citySel = (citySel - 1 + cities.length) % cities.length; renderPicker(); return; }
      if (kc === K.DOWN || kc === K.CHDOWN) { citySel = (citySel + 1) % cities.length; renderPicker(); return; }
      if (kc === K.OK) { pickCity(); return; }
      return;
    }

    if (mode === "menu") {
      if (kc === K.BACK || kc === K.EXIT || kc === K.MENU) { closeMenu(); return; }
      if (kc === K.LEFT) { tabIdx = (tabIdx - 1 + TABS.length) % TABS.length; menuSel = 0; buildMenu(); return; }
      if (kc === K.RIGHT) { tabIdx = (tabIdx + 1) % TABS.length; menuSel = 0; buildMenu(); return; }
      var items = buildMenu();
      if (!items.length) { return; }
      if (kc === K.UP) { menuSel = (menuSel - 1 + items.length) % items.length; buildMenu(); return; }
      if (kc === K.DOWN) { menuSel = (menuSel + 1) % items.length; buildMenu(); return; }
      if (kc === K.OK) { items[menuSel].act(); return; }
      return;
    }

    /* live */
    if (kc === K.MENU || kc === K.OK) { openMenu(); return; }
    if (kc === K.UP || kc === K.CHUP) { step(1); return; }
    if (kc === K.DOWN || kc === K.CHDOWN) { step(-1); return; }
    if (kc === K.BACK) { hideOsd(); return; }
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
    };
    x.send();
  }

  function boot() {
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

    try {
      window.addEventListener("keydown", onKey, true);
      document.addEventListener("keydown", onKey, true);
    } catch (e) { }

    fetchState();
    setInterval(fetchState, 10000);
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
