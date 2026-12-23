// Connects the existing game to the authoritative server. Added to the page by server.js;
// game.html itself is unchanged. Only its networking functions are replaced here.
(function () {
  "use strict";
  const URL_ = window.GAME_SERVER || (location.protocol === "https:" ? "wss://" : "ws://") + location.host;
  const { predict, apply } = window.GameSync;
  let ws = null, base = null, at = 0, paused = false, session = null, retry = 0, timer = 0;
  let sentPtr = "", sentAgain = "", shownY = 0, prevFrame = 0;

  const store = {
    get(code) { try { return sessionStorage.getItem("gm-" + code); } catch (e) { return null; } },
    set(code, v) { try { sessionStorage.setItem("gm-" + code, v); } catch (e) {} }
  };
  const tx = m => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };

  function sendPtr() {
    const key = ptr.x + "," + ptr.y + "," + +ptr.down;
    if (mode !== "guest" || key === sentPtr) return;
    sentPtr = key;
    tx({ t: "ptr", x: ptr.x, y: ptr.y, d: ptr.down });
  }

  // the game calls net.set() 20 times a second; only real changes go out
  const adapter = {
    set(o) {
      sendPtr();
      const id = o && o.in && o.in.again;
      if (id && id !== sentAgain) { sentAgain = id; tx({ t: "again", id }); }
    },
    close() {
      tx({ t: "leave" });
      clearTimeout(timer);
      session = null; base = null;
      if (ws) { ws.onclose = null; ws.close(); ws = null; }
      peerList = [];
    }
  };

  function open(hello) {
    ws = new WebSocket(URL_);
    ws.onopen = () => { retry = 0; tx(hello); };
    ws.onmessage = e => receive(JSON.parse(e.data));
    ws.onerror = () => {};
    ws.onclose = () => {
      paused = true; peerList = [];
      if (!session || retry > 12) return fail("Lost the connection to the game server.");
      timer = setTimeout(() => open({ t: "resume", ...session }), Math.min(5000, 300 * 2 ** retry++));
    };
  }

  function receive(m) {
    if (m.t === "joined") {
      session = { code: m.code, token: m.token };
      store.set(m.code, m.token);
      code = m.code; role = m.role; net = adapter; sentPtr = "";
      if (m.waiting) {
        mode = "wait";
        screen(`<p>Send this code to your opponent. You are the <b>${role === "angel" ? "Angel" : "Devil"}</b>.</p><div id="code"></div><p>Waiting for them to open the game and join…</p><button id="back">Cancel</button>`);
        $("code").textContent = m.code;
        on("back", home);
      }
    } else if (m.t === "s") {
      if (m.full) {
        base = m.full;
        if (mode !== "guest") { mode = "guest"; seq = m.seq; cmds = []; $("menu").hidden = true; }
        sel = -1; shownY = base.y;
      } else if (base) base = apply(predict(base, m.el / 1000), m.d);
      at = lastSeen = performance.now();
    } else if (m.t === "peer") {
      paused = !m.on;
      peerList = m.on ? [{ p: { c: code, role: "host" } }] : [];
    } else if (m.t === "err") fail(m.m);
  }

  host = function (r) {
    leave(); role = r; net = adapter;
    screen(`<p>Connecting…</p><button id="back">Cancel</button>`); on("back", home);
    open({ t: "create", role: r });
  };
  online = async function (c) {
    screen(`<p>Looking for game <b id="jn"></b>…</p><button id="back">Cancel</button>`);
    $("jn").textContent = c; on("back", home);
    mode = "join"; net = adapter;
    const token = store.get(c);
    open(token ? { t: "resume", code: c, token } : { t: "join", code: c });
  };
  act = function (c) {
    if (mode === "guest") tx({ t: "cmd", n: ++seq, c });
    else if (mode === "solo") command(S, c, role);
  };

  // game.html registered its pointer listeners first, so ptr is already current here
  cv.addEventListener("pointermove", () => { if (performance.now() - prevFrame < 100) queueMicrotask(sendPtrThrottled); });
  let lastMove = 0;
  function sendPtrThrottled() { const n = performance.now(); if (n - lastMove >= 33) { lastMove = n; sendPtr(); } }
  cv.addEventListener("pointerdown", sendPtr);
  addEventListener("pointerup", sendPtr);
  addEventListener("pointercancel", sendPtr);

  // rebuild the view every frame from the last server state
  function render(now) {
    const dt = Math.min(0.05, (now - prevFrame) / 1000);
    prevFrame = now;
    if (mode === "guest" && base) {
      const v = predict(base, paused ? 0 : Math.min(1, Math.max(0, now - at) / 1000));
      shownY += (v.y - shownY) * Math.min(1, dt * 25);
      // hold still rather than jitter backwards when a packet is slightly late
      const last = view && view.id === v.id ? view.d : 0;
      view = { ...v, y: shownY, d: v.d < last && last - v.d < 1 ? last : v.d };
      recv = now; // turns off the page's own extrapolation
    }
    requestAnimationFrame(render);
  }
  requestAnimationFrame(render);
})();
