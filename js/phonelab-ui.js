/*!
 * phonelab-ui.js ― 3つのアプリ（collect / annotate / recognize）で共通に使う部品
 *   ・ラベル（動作）の設定、スマホを入れる場所
 *   ・センサ（DeviceMotionEvent）の許可・読み取り・iPhone と Android の符号の統一
 *   ・画面の自動ロックを防ぐ（Wake Lock）、音・読み上げ・バイブ
 *   ・音声ガイドの手順（プロトコル）、記録の保存（IndexedDB）、ファイルの保存・共有
 *   ・小さなグラフ、長押しボタン など
 */
(function () {
  "use strict";
  const PL = window.PhoneLab;

  // ---------------------------------------------------------------------------
  // ラベル（動作）
  // ---------------------------------------------------------------------------
  const DEFAULT_LABELS = [
    { key: "1", id: "stand", name: "立つ", emoji: "🧍", say: "立ったまま、じっとしてください", now: "立っています" },
    { key: "2", id: "sit", name: "座る", emoji: "🪑", say: "いすに座ってください", now: "座っています" },
    { key: "3", id: "walk", name: "歩く", emoji: "🚶", say: "歩いてください", now: "歩いています" },
    { key: "4", id: "run", name: "走る", emoji: "🏃", say: "走ってください。その場でかけ足でもいいです", now: "走っています" },
  ];
  const NONE_ID = "none";
  const KNOWN_COLORS = { stand: "#0072B2", sit: "#009E73", walk: "#E69F00", run: "#D55E00", none: "#9AA0A6" };
  const EXTRA_COLORS = ["#CC79A7", "#56B4E9", "#8C564B", "#B59F00", "#3D3D3D", "#E377C2", "#17BECF"];
  const STORAGE_KEY = "phonelab.labels.v1";

  function cloneLabels(list) {
    return list.map((l) => ({ key: String(l.key || ""), id: l.id, name: l.name, emoji: l.emoji || "", say: l.say || "", now: l.now || "" }));
  }

  function loadLabels() {
    try {
      const s = localStorage.getItem(STORAGE_KEY);
      if (s) {
        const v = JSON.parse(s);
        if (Array.isArray(v) && v.length > 0 && v.every((l) => l && typeof l.id === "string")) return cloneLabels(v);
      }
    } catch (e) { /* 保存できない環境では初期設定を使う */ }
    return cloneLabels(DEFAULT_LABELS);
  }

  function saveLabels(list) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(list)); } catch (e) { /* 無視 */ }
  }

  function findLabel(id, list) {
    return (list || []).find((x) => x.id === id) || DEFAULT_LABELS.find((x) => x.id === id) || null;
  }
  function labelColor(id) {
    if (KNOWN_COLORS[id]) return KNOWN_COLORS[id];
    let h = 0;
    for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return EXTRA_COLORS[h % EXTRA_COLORS.length];
  }
  function labelName(id, list) {
    if (id === NONE_ID) return "なし";
    const l = findLabel(id, list);
    return l ? l.name : id;
  }
  function labelEmoji(id, list) {
    if (id === NONE_ID) return "…";
    const l = findLabel(id, list);
    return (l && l.emoji) || "🔹";
  }
  function labelSay(id, list) {        // 音声の指示
    const l = findLabel(id, list);
    return (l && l.say) || `「${labelName(id, list)}」をしてください`;
  }
  function labelNow(id, list) {        // 認識結果の読み上げ
    const l = findLabel(id, list);
    return (l && l.now) || labelName(id, list);
  }
  // 表示する順番（初期設定の4つ → そのほか）
  function sortLabelIds(ids, list) {
    const order = (list || DEFAULT_LABELS).map((l) => l.id);
    return Array.from(ids).sort((a, b) => {
      const ia = order.indexOf(a), ib = order.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || String(a).localeCompare(String(b));
    });
  }

  // スマホを入れる場所
  const PLACEMENTS = [
    { id: "pocket_front", name: "ズボンの前ポケット（おすすめ）" },
    { id: "pocket_back", name: "ズボンの後ろポケット" },
    { id: "thigh_band", name: "太ももにバンド等で固定" },
    { id: "jacket", name: "上着のポケット" },
    { id: "hand", name: "手に持つ" },
    { id: "bag", name: "かばん・ポーチ" },
    { id: "other", name: "その他" },
  ];
  function placementName(id) {
    const p = PLACEMENTS.find((x) => x.id === id);
    return p ? p.name.replace("（おすすめ）", "") : id;
  }

  // キーボードのキー → "1" や "a" のような文字（日本語入力がオンでも物理キーで判定する）
  function keyOf(e) {
    if (e.code && /^Key[A-Z]$/.test(e.code)) return e.code.slice(3).toLowerCase();
    if (e.code && /^(Digit|Numpad)[0-9]$/.test(e.code)) return e.code.slice(-1);
    return (e.key || "").length === 1 ? e.key.toLowerCase() : "";
  }
  function isTyping(el) {
    if (!el) return false;
    const tag = (el.tagName || "").toLowerCase();
    return tag === "input" || tag === "textarea" || tag === "select" || el.isContentEditable;
  }
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // ---------------------------------------------------------------------------
  // スマホの種類と、加速度の符号
  //   ブラウザの加速度（重力を含む）は、iPhone（iOS の Safari・Chrome など）と Android で符号が逆。
  //   ここでは Android と同じ「画面を上にして机に置くと az = +9.8」にそろえる。
  // ---------------------------------------------------------------------------
  function isIOS() {
    const ua = navigator.userAgent || "";
    if (/Android/i.test(ua)) return false;
    return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);   // 後ろは iPad
  }
  function deviceName() {
    if (isSim()) return "PC-sim";
    if (isIOS()) return /iPad/.test(navigator.userAgent) || navigator.platform === "MacIntel" ? "iPad" : "iPhone";
    if (/Android/i.test(navigator.userAgent)) return "Android";
    return "other";
  }
  const SIGN_KEY = "phonelab.accSign";
  function accSignSetting() {
    try { return localStorage.getItem(SIGN_KEY) || "auto"; } catch (e) { return "auto"; }
  }
  function setAccSignSetting(v) {
    try { localStorage.setItem(SIGN_KEY, v); } catch (e) { /* 無視 */ }
  }
  function accSign() {
    const s = accSignSetting();
    if (s === "1") return 1;
    if (s === "-1") return -1;
    return isIOS() ? -1 : 1;
  }

  function isSim() {
    try { return new URLSearchParams(location.search).has("sim"); } catch (e) { return false; }
  }

  // ---------------------------------------------------------------------------
  // センサ（本物）
  // ---------------------------------------------------------------------------
  class MotionSensor {
    constructor() {
      this.onSample = null;          // (t[ms], [ax, ay, az, gx, gy, gz], extra) を受け取る関数
      this.running = false;
      this.heading = NaN;            // 方位 [度]（取れるときだけ）
      this.mag = null;               // 地磁気 [µT]（取れるときだけ）
      this.sign = 1;
      this.stats = { count: 0, gyroCount: 0, times: [], last: null, interval: NaN };
      this._onMotion = this._onMotion.bind(this);
      this._onOrient = this._onOrient.bind(this);
      this._onOrientAbs = this._onOrientAbs.bind(this);
      this.magSensor = null;
      this.isSim = false;
    }

    static secure() { return window.isSecureContext !== false; }
    static supported() { return typeof window.DeviceMotionEvent !== "undefined"; }
    static needsPermission() {
      return typeof window.DeviceMotionEvent !== "undefined" && typeof window.DeviceMotionEvent.requestPermission === "function";
    }

    // iPhone では、ボタンを押したときに許可を求める必要がある
    // （ボタンの操作の中で呼ぶ必要があるので、2つの許可をどちらも await の前に呼ぶ）
    async requestPermission() {
      if (!MotionSensor.needsPermission()) return "granted";
      let pm, po = Promise.resolve("granted");
      try { pm = window.DeviceMotionEvent.requestPermission(); } catch (e) { pm = Promise.resolve("error:" + (e && e.message)); }
      try {
        if (window.DeviceOrientationEvent && typeof window.DeviceOrientationEvent.requestPermission === "function") {
          po = window.DeviceOrientationEvent.requestPermission();
        }
      } catch (e) { /* 方位は取れなくてもよい */ }
      const [r] = await Promise.all([
        Promise.resolve(pm).catch((e) => "error:" + (e && e.message)),
        Promise.resolve(po).catch(() => "denied"),
      ]);
      return r;
    }

    start() {
      if (this.running) return;
      this.running = true;
      this.sign = accSign();
      this.stats = { count: 0, gyroCount: 0, times: [], last: null, interval: NaN };
      window.addEventListener("devicemotion", this._onMotion);
      window.addEventListener("deviceorientation", this._onOrient);
      window.addEventListener("deviceorientationabsolute", this._onOrientAbs);
      // 地磁気センサ（Android の Chrome で、設定を変えたときだけ使える。iPhone のブラウザでは使えない）
      try {
        if ("Magnetometer" in window && !this.magSensor) {
          const m = new window.Magnetometer({ frequency: 30 });
          m.addEventListener("reading", () => { this.mag = [m.x, m.y, m.z]; });
          m.addEventListener("error", () => { this.mag = null; });
          m.start();
          this.magSensor = m;
        }
      } catch (e) { this.magSensor = null; }
    }

    stop() {
      this.running = false;
      window.removeEventListener("devicemotion", this._onMotion);
      window.removeEventListener("deviceorientation", this._onOrient);
      window.removeEventListener("deviceorientationabsolute", this._onOrientAbs);
      try { if (this.magSensor) this.magSensor.stop(); } catch (e) { /* 無視 */ }
      this.magSensor = null;
    }

    _onOrient(e) {
      if (typeof e.webkitCompassHeading === "number" && Number.isFinite(e.webkitCompassHeading)) this.heading = e.webkitCompassHeading;
    }
    _onOrientAbs(e) {
      if (e.absolute && typeof e.alpha === "number" && Number.isFinite(e.alpha)) this.heading = (360 - e.alpha) % 360;
    }

    _onMotion(e) {
      const g = e.accelerationIncludingGravity;
      if (!g || g.x === null || g.x === undefined) return;
      let t = e.timeStamp;
      const now = performance.now();
      if (!(t > 0) || Math.abs(t - now) > 5000) t = now;     // 時刻の基準がちがうブラウザでは、受け取った時刻を使う
      const r = e.rotationRate;
      const num = (x) => (typeof x === "number" && Number.isFinite(x) ? x : NaN);
      const s = this.sign;
      // 回転の速さ：alpha = x 軸、beta = y 軸、gamma = z 軸まわり（W3C の仕様と、Chrome・Safari の実装）
      const v = [s * num(g.x), s * num(g.y), s * num(g.z),
        r ? num(r.alpha) : NaN, r ? num(r.beta) : NaN, r ? num(r.gamma) : NaN];
      this._record(t, v, e.interval);
    }

    _record(t, v, interval) {
      const st = this.stats;
      st.count++;
      if (Number.isFinite(v[3])) st.gyroCount++;
      st.times.push(t);
      if (st.times.length > 120) st.times.shift();
      st.last = v;
      if (Number.isFinite(interval)) st.interval = interval;
      if (this.onSample) this.onSample(t, v, { heading: this.heading, mag: this.mag });
    }

    // 直近の1秒あたりのサンプル数 [Hz]
    rate() {
      const ts = this.stats.times;
      if (ts.length < 3) return 0;
      const span = ts[ts.length - 1] - ts[0];
      return span > 0 ? (1000 * (ts.length - 1)) / span : 0;
    }
    hasGyro() { return this.stats.gyroCount > 0; }
  }

  // ---------------------------------------------------------------------------
  // センサ（にせもの）：URL に ?sim=1 を付けたとき。パソコンで動作を確かめる用
  // ---------------------------------------------------------------------------
  class SimSensor extends MotionSensor {
    constructor() {
      super();
      this.isSim = true;
      let seed = 1;
      try { seed = Number(new URLSearchParams(location.search).get("seed")) || ((Date.now() & 0xffff) + 1); } catch (e) { /* 無視 */ }
      this.sim = new PL.Simulator({ seed: seed });
      this.activity = NONE_ID;        // いま合成している動作
      this.timer = null;
      this.t = 0;
      this.heading = 120;
    }
    static needsPermission() { return false; }
    async requestPermission() { return "granted"; }
    start() {
      if (this.running) return;
      this.running = true;
      this.sign = 1;
      this.stats = { count: 0, gyroCount: 0, times: [], last: null, interval: 16.7 };
      this.t = performance.now();
      const tick = () => {
        const now = performance.now();
        // 約 60Hz（少し揺らぐ）で、たまっている分を作る
        while (this.t + 16.7 <= now) {
          this.t += 16.7 + (Math.random() - 0.5) * 3;
          const v = this.sim.sample(this.activity, this.t / 1000);
          this.heading = (this.heading + (Math.random() - 0.5) * 0.4 + 360) % 360;
          this._record(this.t, v, 16.7);
        }
      };
      this.timer = setInterval(tick, 15);
    }
    stop() {
      this.running = false;
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  function createSensor() {
    return isSim() ? new SimSensor() : new MotionSensor();
  }

  // センサが使えないときの説明
  function sensorProblem() {
    if (isSim()) return "";
    if (!MotionSensor.secure()) return "このページは https で開いてください（http ではセンサを使えません）。先生が案内する URL から開き直してください。";
    if (!MotionSensor.supported()) return "このブラウザではモーションセンサを使えません。スマホの Safari（iPhone）か Chrome（Android）で開いてください。";
    return "";
  }

  // ---------------------------------------------------------------------------
  // 画面の自動ロックを防ぐ（ポケットに入れている間に画面が消えると、記録が止まるため）
  // ---------------------------------------------------------------------------
  const WakeLock = {
    lock: null,
    wanted: false,
    supported: () => "wakeLock" in navigator,
    async on() {
      this.wanted = true;
      if (!("wakeLock" in navigator)) return false;
      try {
        this.lock = await navigator.wakeLock.request("screen");
        this.lock.addEventListener("release", () => { this.lock = null; });
        return true;
      } catch (e) {
        this.lock = null;
        return false;
      }
    },
    async off() {
      this.wanted = false;
      try { if (this.lock) await this.lock.release(); } catch (e) { /* 無視 */ }
      this.lock = null;
    },
    active() { return !!this.lock; },
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && WakeLock.wanted && !WakeLock.lock) WakeLock.on();
  });

  // ---------------------------------------------------------------------------
  // 音・読み上げ・バイブ
  // ---------------------------------------------------------------------------
  const Sound = {
    ctx: null,
    speech: true,
    voice: null,
    // ボタンを押したときに呼ぶ（iPhone は、ユーザーの操作の中でないと音が出せない）
    unlock() {
      try {
        if (navigator.audioSession) navigator.audioSession.type = "playback";   // iPhone のマナーモードでも鳴らす
      } catch (e) { /* 無視 */ }
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC && !this.ctx) this.ctx = new AC();
        if (this.ctx && this.ctx.state === "suspended") this.ctx.resume();
      } catch (e) { this.ctx = null; }
      try {
        if (window.speechSynthesis) {
          const u = new SpeechSynthesisUtterance(" ");
          u.volume = 0;
          window.speechSynthesis.speak(u);
          this.pickVoice();
        }
      } catch (e) { /* 無視 */ }
    },
    pickVoice() {
      try {
        const vs = window.speechSynthesis.getVoices();
        this.voice = vs.find((v) => /^ja[-_]JP/i.test(v.lang) && v.localService) || vs.find((v) => /^ja/i.test(v.lang)) || null;
      } catch (e) { this.voice = null; }
    },
    beep(freq, ms, count, gapMs) {
      const n = count || 1;
      const c = this.ctx;
      if (!c) return;
      try {
        const t0 = c.currentTime + 0.02;
        for (let i = 0; i < n; i++) {
          const o = c.createOscillator();
          const g = c.createGain();
          o.type = "sine";
          o.frequency.value = freq || 880;
          const s = t0 + i * ((ms || 150) + (gapMs || 90)) / 1000;
          const e = s + (ms || 150) / 1000;
          g.gain.setValueAtTime(0.0001, s);
          g.gain.exponentialRampToValueAtTime(0.5, s + 0.01);
          g.gain.exponentialRampToValueAtTime(0.0001, e);
          o.connect(g).connect(c.destination);
          o.start(s);
          o.stop(e + 0.02);
        }
      } catch (e) { /* 無視 */ }
    },
    say(text) {
      if (!this.speech || !window.speechSynthesis || !text) return;
      try {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(text);
        u.lang = "ja-JP";
        u.rate = 1.05;
        if (!this.voice) this.pickVoice();
        if (this.voice) u.voice = this.voice;
        window.speechSynthesis.speak(u);
      } catch (e) { /* 無視 */ }
    },
    vibrate(pattern) {
      try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (e) { /* 無視 */ }
    },
  };
  if (window.speechSynthesis && "onvoiceschanged" in window.speechSynthesis) {
    window.speechSynthesis.onvoiceschanged = () => Sound.pickVoice();
  }

  // ---------------------------------------------------------------------------
  // 音声ガイドの手順（プロトコル）
  //   準備（ポケットに入れる）→ 動作1 →（切り替え）→ 動作2 → … → 終わり
  //   準備・切り替え・終わりの時間のラベルは none（学習に使わない）
  // ---------------------------------------------------------------------------
  class Protocol {
    // steps: [{label, sec}]（sec が 0 なら「止めるまで」）
    constructor(steps, opts) {
      const o = Object.assign({ prep: 10, gap: 5, end: 2, rounds: 1 }, opts || {});
      this.opts = o;
      this.phases = [];
      let all = [];
      for (let r = 0; r < Math.max(1, o.rounds); r++) all = all.concat(steps);
      let t = 0;
      const push = (p) => { this.phases.push(p); t = p.end; };
      push({ kind: "prep", label: NONE_ID, start: t, end: t + o.prep, next: all[0] ? all[0].label : NONE_ID });
      all.forEach((s, i) => {
        if (i > 0) push({ kind: "gap", label: NONE_ID, start: t, end: t + o.gap, next: s.label });
        const sec = Number(s.sec) > 0 ? Number(s.sec) : Infinity;
        push({ kind: "act", label: s.label, start: t, end: t + sec, index: i, count: all.length });
      });
      if (Number.isFinite(t)) push({ kind: "end", label: NONE_ID, start: t, end: t + o.end });
      this.total = t;
    }
    phaseAt(sec) {
      for (const p of this.phases) if (sec < p.end) return p;
      return this.phases[this.phases.length - 1];
    }
    labelAt(sec) {
      const p = this.phaseAt(sec);
      return sec >= this.total ? NONE_ID : p.label;
    }
    nextAct(sec) {
      return this.phases.find((p) => p.kind === "act" && p.start > sec) || null;
    }
  }

  // プロトコルに合わせて、音声・音・バイブで知らせる係
  class Guide {
    constructor(protocol, labels) {
      this.p = protocol;
      this.labels = labels;
      this.lastPhase = null;
      this.lastCount = null;
    }
    // 経過時間 sec ごとに呼ぶ
    update(sec) {
      const p = this.p.phaseAt(sec);
      const L = this.labels;
      if (p !== this.lastPhase) {
        this.lastPhase = p;
        this.lastCount = null;
        if (p.kind === "prep") {
          Sound.say(`準備してください。スマホをポケットに入れて、合図を待ってください。最初は、${labelName(p.next, L)}、です。`);
        } else if (p.kind === "gap") {
          Sound.beep(660, 120, 2);
          setTimeout(() => Sound.say(`次は、${labelName(p.next, L)}。${labelSay(p.next, L)}`), 350);
          Sound.vibrate([120, 80, 120]);
        } else if (p.kind === "act") {
          Sound.beep(1046, 350, 1);
          Sound.vibrate(350);
          if (p.index === 0) setTimeout(() => Sound.say(labelSay(p.label, L)), 450);
        } else if (p.kind === "end") {
          Sound.beep(784, 160, 3);
          Sound.vibrate([200, 100, 200, 100, 200]);
          setTimeout(() => Sound.say("終わりです。スマホを取り出してください。"), 700);
        }
      }
      // 動作が始まる3秒前から、カウントダウンの音
      if ((p.kind === "prep" || p.kind === "gap") && Number.isFinite(p.end)) {
        const left = Math.ceil(p.end - sec);
        if (left <= 3 && left >= 1 && left !== this.lastCount) {
          this.lastCount = left;
          Sound.beep(880, 90, 1);
        }
      }
      return p;
    }
  }

  // ---------------------------------------------------------------------------
  // 記録の保存（ブラウザの中＝このスマホの中。IndexedDB）
  // ---------------------------------------------------------------------------
  const Store = {
    db: null,
    mem: new Map(),     // IndexedDB が使えないとき（プライベートブラウズなど）は、ページを開いている間だけ
    async open() {
      if (this.db) return this.db;
      if (!("indexedDB" in window)) return null;
      try {
        this.db = await new Promise((resolve, reject) => {
          const req = indexedDB.open("phonelab", 1);
          req.onupgradeneeded = () => req.result.createObjectStore("recordings", { keyPath: "id" });
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      } catch (e) { this.db = null; }
      return this.db;
    },
    async _tx(mode, fn) {
      const db = await this.open();
      if (!db) return fn(null);
      return new Promise((resolve, reject) => {
        const tx = db.transaction("recordings", mode);
        const st = tx.objectStore("recordings");
        let out;
        Promise.resolve(fn(st)).then((v) => { out = v; });
        tx.oncomplete = () => resolve(out);
        tx.onerror = () => reject(tx.error);
      });
    },
    async put(rec) {
      this.mem.set(rec.id, rec);
      try { await this._tx("readwrite", (st) => st && st.put(rec)); return true; } catch (e) { return false; }
    },
    async all() {
      try {
        const db = await this.open();
        if (db) {
          const list = await new Promise((resolve, reject) => {
            const req = db.transaction("recordings").objectStore("recordings").getAll();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => reject(req.error);
          });
          for (const r of list) this.mem.set(r.id, r);
        }
      } catch (e) { /* メモリの分だけ */ }
      return Array.from(this.mem.values()).sort((a, b) => (a.created < b.created ? 1 : -1));
    },
    async del(id) {
      this.mem.delete(id);
      try { await this._tx("readwrite", (st) => st && st.delete(id)); } catch (e) { /* 無視 */ }
    },
    persistent: () => !!(window.indexedDB),
  };

  // ---------------------------------------------------------------------------
  // ファイルの保存・共有
  // ---------------------------------------------------------------------------
  function download(filename, data, mime) {
    const blob = data instanceof Blob ? data : new Blob([data], { type: mime || "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  function makeFile(name, text, mime) {
    try { return new File([text], name, { type: mime || "text/csv" }); } catch (e) { return null; }
  }
  function canShareFiles(files) {
    try { return !!(navigator.canShare && files.every(Boolean) && navigator.canShare({ files: files })); } catch (e) { return false; }
  }
  // 共有シート（AirDrop・ファイルに保存・LINE・Google ドライブなど）を開く。成功したら true
  async function shareFiles(files, title) {
    if (!canShareFiles(files)) return false;
    try {
      await navigator.share({ files: files, title: title || files.map((f) => f.name).join(", ") });
      return true;
    } catch (e) {
      if (e && e.name === "AbortError") return true;    // ユーザーが閉じた
      return false;
    }
  }

  function stamp(d) {
    const z = (n) => String(n).padStart(2, "0");
    d = d || new Date();
    return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
  }
  function fmtTime(ms) {
    const s = Math.max(0, ms) / 1000;
    const m = Math.floor(s / 60);
    return `${m}:${(s - m * 60).toFixed(1).padStart(4, "0")}`;
  }
  function fmtClock(sec) {
    const s = Math.max(0, Math.floor(sec));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }
  function safeName(s) {
    return String(s || "").trim().replace(/[^A-Za-z0-9_-]+/g, "").slice(0, 24);
  }

  // ---------------------------------------------------------------------------
  // 長押しボタン（ポケットの中で触れて止まらないように）
  // ---------------------------------------------------------------------------
  function holdButton(el, ms, onDone) {
    let timer = null, start = 0, raf = 0;
    const ring = el.querySelector(".hold-progress");
    const reset = () => {
      clearTimeout(timer);
      cancelAnimationFrame(raf);
      timer = null;
      el.classList.remove("holding");
      if (ring) ring.style.setProperty("--p", "0");
    };
    const anim = () => {
      if (!timer) return;
      if (ring) ring.style.setProperty("--p", String(Math.min(1, (performance.now() - start) / ms)));
      raf = requestAnimationFrame(anim);
    };
    el.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      start = performance.now();
      el.classList.add("holding");
      timer = setTimeout(() => { reset(); onDone(); }, ms);
      anim();
    });
    for (const ev of ["pointerup", "pointerleave", "pointercancel"]) el.addEventListener(ev, reset);
    el.addEventListener("contextmenu", (e) => e.preventDefault());
  }

  // ---------------------------------------------------------------------------
  // 小さなグラフ（直近の数秒をスクロール表示）
  // ---------------------------------------------------------------------------
  class LiveChart {
    // series: [{name, color}]、opts: {seconds, min, max, auto}
    constructor(canvas, series, opts) {
      this.c = canvas;
      this.g = canvas.getContext("2d");
      this.series = series;
      this.o = Object.assign({ seconds: 5, min: -20, max: 20, auto: false, unit: "" }, opts || {});
      this.data = [];     // [t, [v...]]
    }
    push(t, vals) {
      this.data.push([t, vals]);
      const t0 = t - this.o.seconds * 1000;
      while (this.data.length && this.data[0][0] < t0) this.data.shift();
    }
    clear() { this.data = []; }
    draw() {
      const c = this.c, g = this.g;
      const dpr = window.devicePixelRatio || 1;
      const W = Math.max(50, c.clientWidth), H = Math.max(40, c.clientHeight);
      if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) {
        c.width = Math.round(W * dpr);
        c.height = Math.round(H * dpr);
      }
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, W, H);
      let lo = this.o.min, hi = this.o.max;
      if (this.o.auto && this.data.length) {
        lo = Infinity; hi = -Infinity;
        for (const [, v] of this.data) for (const x of v) if (Number.isFinite(x)) { lo = Math.min(lo, x); hi = Math.max(hi, x); }
        const pad = Math.max(1, (hi - lo) * 0.1);
        lo -= pad; hi += pad;
      }
      const yOf = (v) => H - 4 - ((v - lo) / (hi - lo)) * (H - 8);
      g.strokeStyle = "#e4e7ec";
      g.lineWidth = 1;
      if (lo < 0 && hi > 0) { g.beginPath(); g.moveTo(0, yOf(0)); g.lineTo(W, yOf(0)); g.stroke(); }
      if (!this.data.length) return;
      const tEnd = this.data[this.data.length - 1][0];
      const xOf = (t) => W - ((tEnd - t) / (this.o.seconds * 1000)) * W;
      this.series.forEach((s, k) => {
        g.strokeStyle = s.color;
        g.lineWidth = 1.5;
        g.beginPath();
        let pen = false;
        for (const [t, v] of this.data) {
          const x = xOf(t), val = v[k];
          if (!Number.isFinite(val)) { pen = false; continue; }
          const y = Math.min(H, Math.max(0, yOf(val)));
          if (pen) g.lineTo(x, y); else { g.moveTo(x, y); pen = true; }
        }
        g.stroke();
      });
      g.font = "11px system-ui, sans-serif";
      g.fillStyle = "#5d6878";
      g.fillText(`${Math.round(hi)}${this.o.unit}`, 4, 11);
      g.fillText(`${Math.round(lo)}${this.o.unit}`, 4, H - 4);
    }
  }

  window.PhoneLabUI = {
    DEFAULT_LABELS, NONE_ID, PLACEMENTS,
    loadLabels, saveLabels, cloneLabels, findLabel, labelColor, labelName, labelEmoji, labelSay, labelNow, sortLabelIds,
    placementName, keyOf, isTyping, esc,
    isIOS, isSim, deviceName, accSign, accSignSetting, setAccSignSetting,
    MotionSensor, SimSensor, createSensor, sensorProblem,
    WakeLock, Sound, Protocol, Guide, Store,
    download, makeFile, canShareFiles, shareFiles, stamp, fmtTime, fmtClock, safeName,
    holdButton, LiveChart,
  };
})();
