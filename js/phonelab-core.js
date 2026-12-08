/*!
 * phonelab-core.js ― スマホのセンサで行動認識（第11回）の「前処理・特徴量・モデル推論」
 *
 * ノートブック phone_activity_training.ipynb の
 *   手順①（等間隔化）→ 手順②（ローパスフィルタ）→ 手順③（窓）→ 手順④（特徴量）
 * と「同じ計算」を、ブラウザの中でリアルタイムに行います。
 *
 * 学習のときと認識のときで前処理がずれると、モデルは正しく動きません。
 * ノートブックの特徴量の計算を変えたら、このファイルも同じように変えてください（逆も同じ）。
 * 設定（サンプリング周波数・窓の長さ・フィルタの係数・特徴量のグループなど）は model.json に入っているので、
 * 設定を変えるだけならこのファイルを触る必要はありません。
 *
 * センサの値（ブラウザの DeviceMotionEvent。スマホに固定した座標軸）
 *   ax, ay, az : 重力を含む加速度 [m/s²]（x = 画面の右、y = 画面の上、z = 画面から手前）
 *                画面を上にして机に置くと az ≈ +9.8、縦に立てると ay ≈ +9.8（iPhone は符号を反転してそろえてある）
 *   gx, gy, gz : 各軸まわりの回転の速さ（角速度）[deg/s]
 *
 * ブラウザでは window.PhoneLab、Node.js では require() で使えます。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PhoneLab = factory();
}(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const CHANNELS = ["ax", "ay", "az", "gx", "gy", "gz"];

  // 特徴量のグループと統計量（並び順はノートブックと同じにすること）
  const GROUP_ORDER = ["acc", "acc_norm", "gyro", "gyro_norm", "tilt", "freq"];
  const STAT_ORDER = ["mean", "std", "min", "max"];
  const FREQ_SIGNALS = ["acc_norm", "gyro_norm"];

  const DEFAULT_CONFIG = {
    fs: 50,             // 等間隔にそろえるサンプリング周波数 [Hz]
    win_sec: 1.0,       // 窓の長さ [秒]
    hop_sec: 0.5,       // 窓のずらし幅 [秒]（学習用。認識では 0.1 秒ごとに最新の窓で予測する）
    max_gap_ms: 100,    // これ以下のすき間（センサの値が来なかった時間）は前後から直線で補間する [ms]
    filter: { type: "none", b: [1], a: [1], zi: [] },   // ローパスフィルタの係数（ノートブックが書き込む）
    groups: ["acc", "acc_norm", "gyro", "gyro_norm", "freq"],
    stats: ["mean", "std", "min", "max"],
  };

  // ---------------------------------------------------------------------------
  // 設定
  // ---------------------------------------------------------------------------
  // IIR フィルタの初期値（scipy.signal.lfilter_zi と同じ：入力が一定のときの定常状態）
  function lfilterZi(b, a) {
    const n = b.length;
    if (n <= 1) return [];
    // (I - A) zi = b[1:] - a[1:] * b[0]   （A はコンパニオン行列の転置）
    const m = n - 1;
    const M = [];
    for (let i = 0; i < m; i++) {
      const row = new Array(m).fill(0);
      row[i] = 1;
      M.push(row);
    }
    for (let i = 0; i < m; i++) M[i][0] += a[i + 1];
    for (let i = 0; i < m - 1; i++) M[i][i + 1] -= 1;
    const B = [];
    for (let i = 0; i < m; i++) B.push(b[i + 1] - a[i + 1] * b[0]);
    // ガウスの消去法（部分ピボット選択）
    for (let c = 0; c < m; c++) {
      let p = c;
      for (let r = c + 1; r < m; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      [M[c], M[p]] = [M[p], M[c]];
      [B[c], B[p]] = [B[p], B[c]];
      for (let r = c + 1; r < m; r++) {
        const f = M[r][c] / M[c][c];
        for (let k = c; k < m; k++) M[r][k] -= f * M[c][k];
        B[r] -= f * B[c];
      }
    }
    const zi = new Array(m).fill(0);
    for (let r = m - 1; r >= 0; r--) {
      let s = B[r];
      for (let k = r + 1; k < m; k++) s -= M[r][k] * zi[k];
      zi[r] = s / M[r][r];
    }
    return zi;
  }

  function normalizeFilter(f) {
    const src = f || {};
    let b = Array.from(src.b || [1], Number);
    let a = Array.from(src.a || [1], Number);
    const n = Math.max(a.length, b.length);
    while (b.length < n) b.push(0);
    while (a.length < n) a.push(0);
    const a0 = a[0];
    if (a0 !== 1) { b = b.map((v) => v / a0); a = a.map((v) => v / a0); }
    const zi = Array.isArray(src.zi) && src.zi.length === n - 1 ? src.zi.map(Number) : lfilterZi(b, a);
    return Object.assign({}, src, { b: b, a: a, zi: zi });
  }

  function normalizeConfig(cfg) {
    const c = Object.assign({}, DEFAULT_CONFIG, cfg || {});
    c.fs = Number(c.fs);
    c.win_sec = Number(c.win_sec);
    c.hop_sec = Number(c.hop_sec);
    c.max_gap_ms = Number(c.max_gap_ms);
    c.filter = normalizeFilter(c.filter);
    c.groups = Array.from(c.groups);
    c.stats = Array.from(c.stats);
    return c;
  }

  function windowLength(cfg) {
    return Math.round(cfg.win_sec * cfg.fs);
  }

  // ---------------------------------------------------------------------------
  // 特徴量の名前
  // ---------------------------------------------------------------------------
  function signalNames(group) {
    switch (group) {
      case "acc": return ["acc_x", "acc_y", "acc_z"];
      case "acc_norm": return ["acc_norm"];
      case "gyro": return ["gyro_x", "gyro_y", "gyro_z"];
      case "gyro_norm": return ["gyro_norm"];
      case "tilt": return ["tilt_x", "tilt_y", "tilt_z"];
      default: return [];
    }
  }

  function featureNames(config) {
    const cfg = normalizeConfig(config);
    const names = [];
    for (const g of GROUP_ORDER) {
      if (!cfg.groups.includes(g)) continue;
      if (g === "freq") {
        for (const s of FREQ_SIGNALS) names.push(`${s}__peak_hz`, `${s}__peak_amp`);
        continue;
      }
      for (const sig of signalNames(g)) {
        for (const st of STAT_ORDER) if (cfg.stats.includes(st)) names.push(`${sig}__${st}`);
      }
    }
    return names;
  }

  // ---------------------------------------------------------------------------
  // 手順② フィルタ（scipy.signal.lfilter と同じ計算。前向きに1回だけかける＝リアルタイムでも使える）
  // ---------------------------------------------------------------------------
  class IIRFilter {
    constructor(filter) {
      const f = normalizeFilter(filter);
      this.b = Float64Array.from(f.b);
      this.a = Float64Array.from(f.a);
      this.zi = Float64Array.from(f.zi);
      this.z = null;
    }

    reset() { this.z = null; }

    step(x) {
      const b = this.b, a = this.a, n = b.length;
      if (n === 1) return x * b[0];
      if (this.z === null) {            // ひと続きの最初のサンプル：その値が続いていたとみなして始める
        this.z = new Float64Array(n - 1);
        for (let i = 0; i < n - 1; i++) this.z[i] = this.zi[i] * x;
      }
      const z = this.z;
      const y = z[0] + b[0] * x;
      for (let i = 0; i < n - 2; i++) z[i] = z[i + 1] + x * b[i + 1] - y * a[i + 1];
      z[n - 2] = x * b[n - 1] - y * a[n - 1];
      return y;
    }
  }

  // ---------------------------------------------------------------------------
  // 手順①②③（リアルタイム版）
  //   センサの値を1つずつ受け取り、
  //   ・等間隔（fs Hz）の時刻に直線補間で値を作る（すき間が max_gap_ms 以下なら補間、それより長ければ欠損）
  //   ・ローパスフィルタをかける（欠損のあとは、フィルタを最初からやり直す）
  //   ・直近 T サンプル（= 1つの窓）をためておく
  //   ノートブックの resample() → apply_filter() と同じ結果になる。
  // ---------------------------------------------------------------------------
  class StreamPreprocessor {
    constructor(config) {
      this.cfg = normalizeConfig(config);
      this.step = 1000 / this.cfg.fs;
      this.T = windowLength(this.cfg);
      this.filters = CHANNELS.map(() => new IIRFilter(this.cfg.filter));
      this.reset();
    }

    reset() {
      this.t0 = null;          // 等間隔の時刻の起点（最初のサンプルの時刻）
      this.k = 0;              // 次に作る等間隔サンプルの番号
      this.lastT = -Infinity;  // 最後に受け取ったサンプルの時刻
      this.last = null;        // 最後の（欠損でない）サンプル {t, v}
      this.win = [];           // フィルタ後のサンプル（直近 T 個。欠損は null）
      for (const f of this.filters) f.reset();
    }

    // t: 時刻 [ms]、v: [ax, ay, az, gx, gy, gz]（値が来なかったときは null）
    // 戻り値: 新しくできた等間隔のサンプル [{k, t, raw, v}]（raw = 補間した値、v = フィルタ後。欠損は null）
    push(t, v) {
      const out = [];
      if (this.t0 === null) this.t0 = t;
      if (!(t > this.lastT)) return out;   // 時刻が同じ・戻ったサンプルは使わない
      this.lastT = t;
      if (!v || v.length < 6) return out;
      for (let i = 0; i < 6; i++) if (!Number.isFinite(v[i])) return out;
      for (;;) {
        const g = this.t0 + this.k * this.step;   // 次の等間隔の時刻
        if (g > t) break;
        let x = null;
        if (g === t) {
          x = Float64Array.from(v.slice(0, 6));
        } else if (this.last !== null && t - this.last.t <= this.cfg.max_gap_ms) {
          const ta = this.last.t;
          const va = this.last.v;
          const w = (g - ta) / (t - ta);
          x = new Float64Array(6);
          for (let i = 0; i < 6; i++) x[i] = va[i] + w * (v[i] - va[i]);
        }
        this._emit(x, g, out);
        this.k++;
      }
      this.last = { t: t, v: Float64Array.from(v.slice(0, 6)) };
      return out;
    }

    _emit(x, g, out) {
      let y = null;
      if (x === null) {
        for (const f of this.filters) f.reset();
      } else {
        y = new Float64Array(6);
        for (let i = 0; i < 6; i++) y[i] = this.filters[i].step(x[i]);
      }
      this.win.push(y);
      if (this.win.length > this.T) this.win.shift();
      out.push({ k: this.k, t: g, raw: x, v: y });
    }

    // 直近の窓（T 個のサンプル）。まだたまっていない、または欠損を含むときは null
    window() {
      if (this.win.length < this.T) return null;
      for (const y of this.win) if (y === null) return null;
      return this.win.slice();
    }

    // 最後にセンサの値が来てからの時間 [ms]
    msSinceData(now) {
      return this.last ? now - this.last.t : Infinity;
    }
  }

  // ---------------------------------------------------------------------------
  // 手順④ 特徴量抽出：1つの窓（T 個の Float64Array(6)）→ 特徴量のベクトル
  // ---------------------------------------------------------------------------
  const RAD2DEG = 180 / Math.PI;

  function windowSignals(win) {
    const T = win.length;
    const sig = {};
    const make = (name) => (sig[name] = new Float64Array(T));
    const ax = make("acc_x"), ay = make("acc_y"), az = make("acc_z"), an = make("acc_norm");
    const gx = make("gyro_x"), gy = make("gyro_y"), gz = make("gyro_z"), gn = make("gyro_norm");
    const tx = make("tilt_x"), ty = make("tilt_y"), tz = make("tilt_z");
    for (let t = 0; t < T; t++) {
      const v = win[t];
      ax[t] = v[0]; ay[t] = v[1]; az[t] = v[2];
      gx[t] = v[3]; gy[t] = v[4]; gz[t] = v[5];
      // 大きさ（ノルム）：スマホの向きに関係なく「どれだけ強く動いたか」
      const n = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
      an[t] = n;
      gn[t] = Math.sqrt(v[3] * v[3] + v[4] * v[4] + v[5] * v[5]);
      // 傾き：各軸と重力（加速度の向き）のなす角 [度]。0° = その軸が真上か真下、90° = 水平
      if (n > 1e-9) {
        tx[t] = Math.acos(Math.min(1, Math.abs(v[0]) / n)) * RAD2DEG;
        ty[t] = Math.acos(Math.min(1, Math.abs(v[1]) / n)) * RAD2DEG;
        tz[t] = Math.acos(Math.min(1, Math.abs(v[2]) / n)) * RAD2DEG;
      } else {
        tx[t] = 90; ty[t] = 90; tz[t] = 90;
      }
    }
    return sig;
  }

  function stat(name, s) {
    const n = s.length;
    if (name === "mean") {
      let a = 0;
      for (let i = 0; i < n; i++) a += s[i];
      return a / n;
    }
    if (name === "std") {
      let a = 0;
      for (let i = 0; i < n; i++) a += s[i];
      const m = a / n;
      let v = 0;
      for (let i = 0; i < n; i++) v += (s[i] - m) * (s[i] - m);
      return Math.sqrt(v / n);
    }
    if (name === "min") {
      let a = Infinity;
      for (let i = 0; i < n; i++) if (s[i] < a) a = s[i];
      return a;
    }
    if (name === "max") {
      let a = -Infinity;
      for (let i = 0; i < n; i++) if (s[i] > a) a = s[i];
      return a;
    }
    throw new Error("unknown stat: " + name);
  }

  // くり返しの速さ：平均を引いた信号の振幅スペクトル（DFT）の山の位置 [Hz] と高さ
  function peakFrequency(s, fs) {
    const T = s.length;
    let m = 0;
    for (let i = 0; i < T; i++) m += s[i];
    m /= T;
    let best = -1, bestK = 0;
    for (let k = 1; k <= Math.floor(T / 2); k++) {
      let re = 0, im = 0;
      for (let t = 0; t < T; t++) {
        const z = s[t] - m;
        const a = (2 * Math.PI * k * t) / T;
        re += z * Math.cos(a);
        im -= z * Math.sin(a);
      }
      const mag = Math.sqrt(re * re + im * im);
      if (mag > best) { best = mag; bestK = k; }
    }
    if (bestK === 0 || best < 1e-9) return [0, 0];
    return [bestK * fs / T, 2 * best / T];
  }

  function extractFeatures(win, config) {
    const cfg = normalizeConfig(config);
    const sig = windowSignals(win);
    const out = [];
    for (const g of GROUP_ORDER) {
      if (!cfg.groups.includes(g)) continue;
      if (g === "freq") {
        for (const s of FREQ_SIGNALS) out.push(...peakFrequency(sig[s], cfg.fs));
        continue;
      }
      for (const name of signalNames(g)) {
        for (const st of STAT_ORDER) if (cfg.stats.includes(st)) out.push(stat(st, sig[name]));
      }
    }
    return Float64Array.from(out);
  }

  // ---------------------------------------------------------------------------
  // モデル推論：ノートブックで書き出した model.json を読み込んで予測する
  //   対応：ロジスティック回帰 / 線形判別分析 / ナイーブベイズ / k近傍法 / SVM /
  //         決定木 / ランダムフォレスト / エクストラツリー / 勾配ブースティング / MLP
  // ---------------------------------------------------------------------------
  function softmax(z) {
    let m = -Infinity;
    for (const v of z) if (v > m) m = v;
    const e = z.map((v) => Math.exp(v - m));
    let s = 0;
    for (const v of e) s += v;
    return e.map((v) => v / s);
  }
  function sigmoid(z) { return 1 / (1 + Math.exp(-z)); }
  function argmax(a) {
    let bi = 0;
    for (let i = 1; i < a.length; i++) if (a[i] > a[bi]) bi = i;
    return bi;
  }
  function dot(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * b[i];
    return s;
  }

  function treeLeaf(tree, x) {
    const L = tree.left, R = tree.right, F = tree.feature, TH = tree.threshold;
    let n = 0;
    // scikit-learn の木は入力を float32 にしてから比べるので、ここでもそうする
    while (L[n] !== -1) n = Math.fround(x[F[n]]) <= TH[n] ? L[n] : R[n];
    return n;
  }

  function applyStep(step, v) {
    switch (step.type) {
      case "select":
        return Float64Array.from(step.indices, (i) => v[i]);
      case "standard_scaler": {
        const out = new Float64Array(v.length);
        for (let i = 0; i < v.length; i++) {
          let a = v[i];
          if (step.mean) a -= step.mean[i];
          if (step.scale) a /= step.scale[i];
          out[i] = a;
        }
        return out;
      }
      case "minmax_scaler": {
        const out = new Float64Array(v.length);
        for (let i = 0; i < v.length; i++) out[i] = v[i] * step.scale[i] + step.min[i];
        return out;
      }
      case "pca": {
        const c = new Float64Array(v.length);
        for (let i = 0; i < v.length; i++) c[i] = v[i] - step.mean[i];
        const out = new Float64Array(step.components.length);
        for (let k = 0; k < step.components.length; k++) {
          out[k] = dot(c, step.components[k]);
          if (step.whiten) out[k] /= Math.sqrt(step.explained_variance[k]);
        }
        return out;
      }
      default:
        throw new Error("model.json の前処理に未対応のものがあります: " + step.type);
    }
  }

  class ModelRunner {
    constructor(json) {
      if (!json || json.format !== "phonelab-model") {
        throw new Error("このファイルは、ノートブック（phone_activity_training.ipynb）で書き出した model.json ではないようです。");
      }
      this.json = json;
      this.classes = json.classes.map(String);
      this.config = normalizeConfig(json.config);
      this.featureNames = json.feature_names;
      this.steps = json.pipeline || [];
      this.model = json.model;
      this.type = json.model.type;
      const known = ["linear", "gaussian_nb", "knn", "svc", "trees", "gbdt", "mlp"];
      if (!known.includes(this.type)) throw new Error("未対応のモデルです: " + this.type);
      if (this.type === "svc") {
        // クラスごとのサポートベクトルの範囲
        const ns = this.model.n_support;
        this._svStart = [0];
        for (let i = 0; i < ns.length; i++) this._svStart.push(this._svStart[i] + ns[i]);
      }
    }

    // 学習時と認識時で特徴量の並びが同じか確かめる
    checkFeatureNames() {
      const mine = featureNames(this.config);
      const theirs = this.featureNames;
      if (mine.length !== theirs.length) {
        return { ok: false, message: `特徴量の数が違います（model.json: ${theirs.length}個、このアプリ: ${mine.length}個）` };
      }
      for (let i = 0; i < mine.length; i++) {
        if (mine[i] !== theirs[i]) {
          return { ok: false, message: `特徴量の並びが違います（${i + 1}番目: model.json「${theirs[i]}」、このアプリ「${mine[i]}」）` };
        }
      }
      return { ok: true, message: `特徴量 ${mine.length}個：一致` };
    }

    transform(x) {
      let v = Float64Array.from(x);
      for (const st of this.steps) v = applyStep(st, v);
      return v;
    }

    _kernel(a, b) {
      const m = this.model;
      if (m.kernel === "linear") return dot(a, b);
      if (m.kernel === "rbf") {
        let s = 0;
        for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; s += d * d; }
        return Math.exp(-m.gamma * s);
      }
      if (m.kernel === "poly") return Math.pow(m.gamma * dot(a, b) + m.coef0, m.degree);
      if (m.kernel === "sigmoid") return Math.tanh(m.gamma * dot(a, b) + m.coef0);
      throw new Error("未対応のカーネルです: " + m.kernel);
    }

    // 戻り値: { proba（各クラスの確率またはスコア）, index, label, kind: "proba"|"score", decision? }
    predict(x) {
      const v = this.transform(x);
      const m = this.model;
      const K = this.classes.length;
      let proba, index, decision = null, kind = "proba";

      switch (this.type) {
        case "linear": {
          const z = m.coef.map((w, k) => dot(w, v) + m.intercept[k]);
          if (m.mode === "binary") { const p1 = sigmoid(z[0]); proba = [1 - p1, p1]; }
          else if (m.mode === "ovr") { const s = z.map(sigmoid); const t = s.reduce((a, b) => a + b, 0); proba = s.map((a) => a / t); }
          else proba = softmax(z);
          break;
        }
        case "gaussian_nb": {
          const jll = m.theta.map((theta, k) => {
            let a = 0, b = 0;
            for (let i = 0; i < v.length; i++) {
              a += Math.log(2 * Math.PI * m.var[k][i]);
              const d = v[i] - theta[i];
              b += (d * d) / m.var[k][i];
            }
            return Math.log(m.class_prior[k]) - 0.5 * a - 0.5 * b;
          });
          proba = softmax(jll);
          break;
        }
        case "knn": {
          const d = m.X.map((row, i) => {
            let s = 0;
            for (let j = 0; j < v.length; j++) { const e = v[j] - row[j]; s += e * e; }
            return [Math.sqrt(s), i];
          });
          d.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
          const nb = d.slice(0, m.k);
          proba = new Array(K).fill(0);
          if (m.weights === "distance") {
            const zero = nb.filter((e) => e[0] === 0);
            const use = zero.length > 0 ? zero.map((e) => [1, e[1]]) : nb.map((e) => [1 / e[0], e[1]]);
            for (const [w, i] of use) proba[m.y[i]] += w;
          } else {
            for (const [, i] of nb) proba[m.y[i]] += 1;
          }
          const tot = proba.reduce((a, b) => a + b, 0);
          proba = proba.map((a) => a / tot);
          break;
        }
        case "svc": {
          // libsvm と同じ「1対1」の判定を全ペアで行う
          const kv = m.support_vectors.map((sv) => this._kernel(sv, v));
          const st = this._svStart;
          const dec = [];
          for (let i = 0; i < K; i++) {
            for (let j = i + 1; j < K; j++) {
              let s = 0;
              for (let p = st[i]; p < st[i + 1]; p++) s += m.dual_coef[j - 1][p] * kv[p];
              for (let p = st[j]; p < st[j + 1]; p++) s += m.dual_coef[i][p] * kv[p];
              dec.push(s + m.intercept[dec.length]);
            }
          }
          kind = "score";
          if (K === 2) {
            decision = [-dec[0]];                       // scikit-learn の decision_function と同じ向き
            index = dec[0] > 0 ? 0 : 1;
            proba = [sigmoid(dec[0]), sigmoid(-dec[0])];
          } else {
            // scikit-learn の _ovr_decision_function と同じ（票数 + 確信度）
            const votes = new Array(K).fill(0);
            const conf = new Array(K).fill(0);
            let p = 0;
            for (let i = 0; i < K; i++) {
              for (let j = i + 1; j < K; j++) {
                conf[i] += dec[p];
                conf[j] -= dec[p];
                if (dec[p] >= 0) votes[i] += 1; else votes[j] += 1;
                p++;
              }
            }
            decision = votes.map((vt, k) => vt + conf[k] / (3 * (Math.abs(conf[k]) + 1)));
            proba = softmax(decision);
          }
          break;
        }
        case "trees": {
          proba = new Array(K).fill(0);
          for (const tree of m.trees) {
            const val = tree.value[treeLeaf(tree, v)];
            for (let k = 0; k < K; k++) proba[k] += val[k];
          }
          proba = proba.map((a) => a / m.trees.length);
          break;
        }
        case "gbdt": {
          const raw = Float64Array.from(m.init);
          for (const stage of m.trees) {
            for (let k = 0; k < stage.length; k++) raw[k] += m.learning_rate * stage[k].value[treeLeaf(stage[k], v)];
          }
          decision = Array.from(raw);
          if (raw.length === 1) { const p1 = sigmoid(raw[0]); proba = [1 - p1, p1]; }
          else proba = softmax(Array.from(raw));
          break;
        }
        case "mlp": {
          let a = Array.from(v);
          const L = m.coefs.length;
          for (let l = 0; l < L; l++) {
            const W = m.coefs[l], b = m.intercepts[l];
            const nOut = b.length;
            const z = new Array(nOut);
            for (let o = 0; o < nOut; o++) {
              let s = 0;
              for (let i = 0; i < a.length; i++) s += a[i] * W[i][o];
              z[o] = s + b[o];
            }
            if (l < L - 1) {
              if (m.activation === "relu") a = z.map((t) => (t > 0 ? t : 0));
              else if (m.activation === "tanh") a = z.map(Math.tanh);
              else if (m.activation === "logistic") a = z.map(sigmoid);
              else a = z;
            } else a = z;
          }
          if (m.out_activation === "softmax") proba = softmax(a);
          else { const p1 = sigmoid(a[0]); proba = [1 - p1, p1]; }
          break;
        }
        default:
          throw new Error("未対応のモデルです: " + this.type);
      }
      if (index === undefined) index = argmax(proba);
      return { proba: proba, index: index, label: this.classes[index], kind: kind, decision: decision };
    }

    // model.json に入っている「答え合わせ用のデータ」で、Python と同じ結果になるか確かめる
    selfTest() {
      const st = this.json.selftest;
      if (!st || !st.X || st.X.length === 0) return { ok: true, message: "チェック用データなし" };
      let maxDiff = 0, predMismatch = 0;
      for (let r = 0; r < st.X.length; r++) {
        const res = this.predict(st.X[r]);
        if (st.proba) {
          for (let k = 0; k < res.proba.length; k++) maxDiff = Math.max(maxDiff, Math.abs(res.proba[k] - st.proba[r][k]));
        }
        if (st.decision && res.decision) {
          const ref = Array.isArray(st.decision[r]) ? st.decision[r] : [st.decision[r]];
          for (let k = 0; k < ref.length; k++) maxDiff = Math.max(maxDiff, Math.abs(res.decision[k] - ref[k]));
        }
        if (st.pred && String(st.pred[r]) !== res.label) {
          // 確率がほぼ同点のときは、どちらを選んでもよいので数えない
          const sorted = Array.from(res.proba).sort((a, b) => b - a);
          if (sorted.length < 2 || sorted[0] - sorted[1] > 1e-9) predMismatch++;
        }
      }
      // 距離で重みを付ける k近傍法は、距離の計算方法の違いで確率がわずかにずれることがある
      const tol = this.type === "knn" && this.model.weights === "distance" ? 1e-4 : 1e-6;
      const ok = maxDiff < tol && predMismatch === 0;
      return {
        ok: ok,
        maxDiff: maxDiff,
        predMismatch: predMismatch,
        message: ok
          ? `Python と同じ予測になりました（${st.X.length}件で確認）`
          : `Python と予測が一致しません（最大の差 ${maxDiff.toExponential(2)}、予測の不一致 ${predMismatch}件）`,
      };
    }
  }

  // ---------------------------------------------------------------------------
  // CSV（collect.html が書き出す形式）の読み込み
  // ---------------------------------------------------------------------------
  function parseCSV(text) {
    const lines = text.replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.length > 0);
    const header = lines[0].split(",").map((h) => h.trim());
    const rows = new Array(lines.length - 1);
    for (let i = 1; i < lines.length; i++) rows[i - 1] = lines[i].split(",");
    return { header, rows };
  }

  // ---------------------------------------------------------------------------
  // 動作確認用の「にせのセンサ」（パソコンで試すとき用。各ページの URL に ?sim=1 を付けると使える）
  //   ズボンの前ポケットに、画面を外に向け、上を上にして入れたスマホを想定して、
  //   重力の向き（太ももの角度）・足の振り・着地の衝撃をそれらしく合成する。本物のデータではありません。
  // ---------------------------------------------------------------------------
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  class Simulator {
    // opts: { seed, flip（true ならスマホの上下が逆）, speed（動きの速さの倍率）, strength（動きの大きさの倍率）}
    constructor(opts) {
      const o = Object.assign({ seed: 1, flip: false, speed: 1, strength: 1 }, opts || {});
      this.rand = mulberry32(o.seed);
      this.flip = !!o.flip;
      this.speed = o.speed;
      this.strength = o.strength;
      this.drift = [0, 0, 0];      // 「なし」（ポケットに出し入れ）のときのゆっくりした動き
      this.lastT = null;
      this.phase = this.rand() * 10;
    }

    gauss() {
      let u = 0, v = 0;
      while (u === 0) u = this.rand();
      while (v === 0) v = this.rand();
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    }

    // activity: "stand" | "sit" | "walk" | "run" | その他（なし）、tSec: 時刻 [秒]
    // 戻り値: [ax, ay, az, gx, gy, gz]（m/s², deg/s）
    sample(activity, tSec) {
      const G = 9.81, D2R = Math.PI / 180;
      const dt = this.lastT === null ? 0.016 : Math.max(0.001, tSec - this.lastT);
      this.lastT = tSec;
      const t = tSec + this.phase;
      const s = this.strength;
      let theta = 0, dtheta = 0;              // 太ももの前への角度 [度]、その変化の速さ [度/秒]
      let lin = [0, 0, 0];                    // 体の動きによる加速度（スマホの軸で）[m/s²]
      let rot = [0, 0, 0];                    // y, z 軸まわりの小さな回転 [deg/s]
      let noiseA = 0.06, noiseG = 0.8;
      const stepKick = (f, amp, width) => {   // 着地の衝撃（1歩ごとの山）
        const ph = (t * 2 * f) % 1;
        return amp * Math.exp(-0.5 * Math.pow((ph - 0.1) / width, 2));
      };
      if (activity === "stand") {
        theta = 4 + 1.0 * Math.sin(2 * Math.PI * 0.25 * t);
        dtheta = 1.0 * 2 * Math.PI * 0.25 * Math.cos(2 * Math.PI * 0.25 * t);
      } else if (activity === "sit") {
        theta = 78 + 1.5 * Math.sin(2 * Math.PI * 0.2 * t);
        dtheta = 1.5 * 2 * Math.PI * 0.2 * Math.cos(2 * Math.PI * 0.2 * t);
      } else if (activity === "walk") {
        const f = 0.95 * this.speed, A = 24 * s;
        theta = 10 + A * Math.sin(2 * Math.PI * f * t);
        dtheta = A * 2 * Math.PI * f * Math.cos(2 * Math.PI * f * t);
        const up = 2.2 * s * Math.sin(4 * Math.PI * f * t + 0.6) + stepKick(f, 3.5 * s, 0.05);
        lin = [0.7 * s * Math.sin(2 * Math.PI * f * t + 1.0), up, 1.4 * s * Math.sin(2 * Math.PI * f * t)];
        rot = [18 * s * Math.sin(2 * Math.PI * f * t + 0.4), 12 * s * Math.sin(4 * Math.PI * f * t)];
        noiseA = 0.25; noiseG = 3;
      } else if (activity === "run") {
        const f = 1.42 * this.speed, A = 42 * s;
        theta = 22 + A * Math.sin(2 * Math.PI * f * t);
        dtheta = A * 2 * Math.PI * f * Math.cos(2 * Math.PI * f * t);
        const up = 6.5 * s * Math.sin(4 * Math.PI * f * t + 0.6) + stepKick(f, 11 * s, 0.045);
        lin = [1.6 * s * Math.sin(2 * Math.PI * f * t + 1.0), up, 3.5 * s * Math.sin(2 * Math.PI * f * t)];
        rot = [45 * s * Math.sin(2 * Math.PI * f * t + 0.4), 30 * s * Math.sin(4 * Math.PI * f * t)];
        noiseA = 0.6; noiseG = 8;
      } else {
        // なし：ポケットに出し入れしたり、向きを変えたりしている（ゆっくり不規則に動く）
        const rate0 = -0.6 * this.drift[0] + 2.5 * this.gauss();
        this.drift[0] += rate0 * dt;
        for (let i = 1; i < 3; i++) this.drift[i] += (-0.6 * this.drift[i] + 2.5 * this.gauss()) * dt;
        theta = 40 + 35 * Math.sin(this.drift[0]);
        dtheta = 35 * Math.cos(this.drift[0]) * rate0;
        lin = [1.5 * this.drift[1], 1.5 * this.drift[2], 1.0 * this.drift[0]];
        rot = [60 * this.drift[1], 60 * this.drift[2]];
        noiseA = 0.4; noiseG = 10;
      }
      const th = theta * D2R;
      let ax = lin[0] + noiseA * this.gauss();
      let ay = G * Math.cos(th) + lin[1] + noiseA * this.gauss();
      let az = G * Math.sin(th) + lin[2] + noiseA * this.gauss();
      let gx = -dtheta + noiseG * this.gauss();
      let gy = rot[0] + noiseG * this.gauss();
      let gz = rot[1] + noiseG * this.gauss();
      if (this.flip) {                         // スマホの上下を逆に入れた（x 軸まわりに 180° 回した）
        ay = -ay; az = -az; gy = -gy; gz = -gz;
      }
      return [ax, ay, az, gx, gy, gz];
    }
  }

  return {
    CHANNELS, GROUP_ORDER, STAT_ORDER, FREQ_SIGNALS, DEFAULT_CONFIG,
    normalizeConfig, normalizeFilter, lfilterZi, windowLength, signalNames, featureNames,
    IIRFilter, StreamPreprocessor, windowSignals, extractFeatures, peakFrequency, stat,
    ModelRunner, parseCSV, softmax,
    Simulator, mulberry32,
  };
}));
