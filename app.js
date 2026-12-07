(() => {
  "use strict";

  /* ========== 設定・保存 ========== */
  const LS_HISTORY = "si_history_v1";
  const LS_SETTINGS = "si_settings_v1";
  const LS_META = "si_qmeta_v1";       // 質問ごとの目標時間・タグ(この端末だけ)
  const LS_CHECKS = "si_checks_v1";    // AI照合の一致率の推移(この端末だけ。音声や文章は保存しない)
  // 利用規約を改定したら、この日付を変える(terms.html の制定日と合わせる)。
  // 変えると、既存ユーザーにも次回ログイン時に再同意が求められます。
  const TERMS_VERSION = "2026-11-30";
  const BUCKET = "question-audio";          // Supabase Storage のバケット名
  const MAX_FILE = 10 * 1024 * 1024;        // 音声ファイルの上限 10MB
  const MAX_QUESTIONS = 100;                // 1人あたりの自作質問の上限(DB側にも同じ制限あり)
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const loadJSON = (key, fallback) => {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  };
  const saveJSON = (key, value) => {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { console.warn("保存に失敗", e); }
  };

  // Supabase(config.js が未設定、または読み込めない場合は null → 端末内保存のみで動作)
  const CFG = window.APP_CONFIG || {};
  const sb = window.supabase && CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY && !CFG.SUPABASE_URL.includes("YOUR_")
    ? window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY)
    : null;

  let noticeTimer;
  function notify(msg) {
    const el = $("#notice");
    el.textContent = msg;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => (el.textContent = ""), 4000);
  }

  const IS_MOBILE = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const state = {
    settings: { timerBase: "end", showTitle: true, recordAnswers: false, source: "default", sttModel: IS_MOBILE ? "Xenova/whisper-base" : "Xenova/whisper-small",
      speed: 1, defaultTarget: 60, weakFocus: false, tagFilter: "", remindTime: "", ...loadJSON(LS_SETTINGS, {}) },
    local: loadJSON(LS_HISTORY, []),   // この端末に保存した記録
    history: [],                       // 画面に表示する記録(ログイン中=アカウント / 未ログイン=端末)
    user: null,
    authReady: false,                  // ログイン状態の確認が終わったか
    userQuestions: [],                 // 自分で追加した質問
    justFinished: false,               // 全質問が終わって、記録ページに移動した直後か
    saving: false,                     // 記録の保存中
    forceTitle: false,                 // 音声が再生できなかった時は、設定に関係なく質問文を表示する
    isAdmin: false,                    // 責任者か
    redemptions: [],                   // 使用済みの招待コード
    scripts: new Map(),                // 原稿(質問id → 文章)
    scriptFor: null,                   // 原稿を編集中の質問
    notices: [],                       // 氏名の一致で届いた、未使用の招待コード
    adminCodes: [],                    // 責任者画面: 招待コード一覧
    adminTargets: [],                  // 責任者画面: 招待コードの送り先
    adminPacks: [],                    // 責任者画面: 質問セット
    packQs: [],                        // 責任者画面: 選んだセットの質問
    adminRows: [],                     // 責任者画面の一覧
    unlocked: false,                   // 音声要素の「再生許可」済みか(iOS対策)
    phase: "idle",          // idle | playing | answering | done
    current: null,
    stack: [],              // 深掘り待ちの質問リストの積み重ね
    askedTop: new Set(),    // 出題済みのトップ階層の質問
    order: [],              // 順番モード用
    seqIndex: 0,
    startTime: 0,
    tick: null,
    token: 0                // 再生のたびに増やし、古い再生の完了通知を無視する
  };

  state.history = state.local;

  /* ========== 質問データ ========== */
  const defaults = () => window.DEFAULT_QUESTIONS.slice();            // 標準の質問(リポジトリ内)
  const getQuestions = () => defaults().concat(state.userQuestions);  // 標準 + 自分の質問
  const bySort = (a, b) => a.sort_order - b.sort_order;
  const childrenOf = (id, pool = getQuestions()) => pool.filter((q) => q.parent_id === id).sort(bySort);
  const flatten = (parentId = null, depth = 0, pool = getQuestions()) =>
    childrenOf(parentId, pool).flatMap((q) => [{ ...q, depth }, ...flatten(q.id, depth + 1, pool)]);

  // 出題に使う質問の集まり。標準の質問と、招待コードの質問は、同時には出題しない。
  //   source = "default"  : 標準の質問 + 自分で追加した質問(招待コードの質問は含めない)
  //   source = コードのID : その招待コードで取り込んだ質問だけ
  function activeSource() {
    const s = state.settings.source;
    return s && s !== "default" && state.userQuestions.some((q) => q.source_code_id === s) ? s : "default";
  }
  function playPool() {
    const src = activeSource();
    const list = src === "default"
      ? defaults().concat(state.userQuestions.filter((q) => !q.imported))
      : state.userQuestions.filter((q) => q.source_code_id === src);
    // タグで絞る: そのタグが付いた質問と、その深掘り質問だけを出題する
    const tag = state.settings.tagFilter;
    if (tag && allTags().includes(tag)) {
      const keep = new Set();
      const add = (id) => { if (keep.has(id)) return; keep.add(id); list.filter((x) => x.parent_id === id).forEach((x) => add(x.id)); };
      list.filter((q) => qTags(q).includes(tag)).forEach((q) => add(q.id));
      list.splice(0, list.length, ...list.filter((q) => keep.has(q.id)));
    }
    const ids = new Set(list.map((q) => q.id));
    // 親が集まりの外にある質問は、トップ階層として扱う
    return list.map((q) => (q.parent_id && !ids.has(q.parent_id) ? { ...q, parent_id: null } : q));
  }

  // 「自分の質問」の表示用。親が標準の質問(または無し)のものがルートになる
  function flattenMine() {
    const mine = state.userQuestions;
    const ids = new Set(mine.map((q) => q.id));
    const defTitle = new Map(defaults().map((q) => [q.id, q.title]));
    const walk = (pid, depth) => mine.filter((q) => q.parent_id === pid).sort(bySort)
      .flatMap((q) => [{ ...q, depth }, ...walk(q.id, depth + 1)]);
    return mine.filter((q) => !ids.has(q.parent_id)).sort(bySort)
      .flatMap((q) => [{ ...q, depth: 0, parentLabel: defTitle.get(q.parent_id) || "" }, ...walk(q.id, 1)]);
  }
  const descendantIds = (id) => state.userQuestions.filter((q) => q.parent_id === id)
    .flatMap((q) => [q.id, ...descendantIds(q.id)]);

  /* ========== 質問ごとの目標時間・タグ / 苦手の判定 / 本番モード ========== */
  const meta = loadJSON(LS_META, {});
  const checks = loadJSON(LS_CHECKS, {});
  // モード(kind)と、出題の順番(order)は、別々に選ぶ
  //   kind  : practice(練習) / exam(本番) / interview(面接試験・AIが深掘り)
  //   order : random(ランダム) / sequential(順番) / pick(質問一覧でチェックした質問)
  (function migrateSettings() {
    const s = state.settings, m = s.mode;               // 以前の「出題モード」の設定を引き継ぐ
    if (!["practice", "exam", "interview"].includes(s.kind)) s.kind = m === "exam" || m === "interview" ? m : "practice";
    if (!["random", "sequential", "pick"].includes(s.order)) s.order = m === "sequential" || m === "pick" ? m : "random";
  })();
  const LS_PICK = "si_pick_v1";           // 「選んだ質問」のチェック(この端末だけ)
  const picks = new Set(loadJSON(LS_PICK, []));
  const savePicks = () => saveJSON(LS_PICK, [...picks]);
  const pickCount = () => getQuestions().filter((q) => picks.has(q.id)).length;
  const isExam = () => state.settings.kind === "exam";
  const isInterview = () => state.settings.kind === "interview";       // 面接試験モード(AIが深掘り)
  const ord = () => state.settings.order;
  const modeKey = () => (state.settings.kind === "practice" ? state.settings.order : state.settings.kind);   // 記録に残す名前
  const isRandomLike = () => !state.seqMode;          // ランダム出題か(1問だけの出題・順番・選んだ質問は、並んだ順に出す)
  const recOn = () => !!state.settings.recordAnswers && !isExam() && !isInterview();     // 本番モード・面接試験モードでは、録音を残さない(聞き返しもしない)
  const needMic = () => recOn() || isInterview();                       // 面接試験モードは、文字に起こすために、一時的に録音する(保存しない)
  const weakOn = () => !!state.settings.weakFocus && !isInterview();
  const speedOf = () => { const v = Number(state.settings.speed); return v >= 0.5 && v <= 2 ? v : 1; };
  const qTarget = (id) => { const t = Number(meta[id]?.target); return t > 0 ? t : Number(state.settings.defaultTarget) || 0; };   // 秒。0 = 目標なし
  const qTags = (q) => [...new Set([...(q.tags || []), ...(meta[q.id]?.tags || [])])];
  const allTags = () => [...new Set(getQuestions().flatMap(qTags))].sort();
  const dayKey = (d) => { const x = new Date(d); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`; };

  // 苦手度(0〜1): 目標より長くかかる質問と、AI照合の一致率が低い質問ほど高い
  function weakScore(id) {
    const rows = state.history.filter((r) => r.question_id === id);
    let w = 0;
    const tg = qTarget(id);
    if (rows.length && tg > 0) {
      const avg = rows.slice(-5).reduce((s, r) => s + r.seconds, 0) / Math.min(5, rows.length);
      w = Math.max(w, Math.min(1, (avg / tg - 1) / 0.5));
    }
    const c = checks[id];
    if (c && c.length) w = Math.max(w, Math.min(1, (90 - c[c.length - 1].pct) / 40));
    return Math.max(0, w);
  }
  // 苦手な質問(深掘りも含む。最大3つ)
  const weakAll = () => playPool().map((q) => ({ q, w: weakScore(q.id) }))
    .filter((x) => x.w >= 0.3).sort((a, b) => b.w - a.w).slice(0, 3).map((x) => x.q);
  // トップ階層の質問の苦手度は、その深掘り質問も含めた中で、いちばん高いもの
  const subtreeWeak = (id, pool) => Math.max(weakScore(id), ...pool.filter((x) => x.parent_id === id).map((x) => subtreeWeak(x.id, pool)), 0);

  /* ========== 出題ロジック ========== */
  function pickRandom() {
    if (state.weakQueue && state.weakQueue.length) return state.weakQueue.shift();   // 苦手な質問の、もう一度の出題
    // 1) 深掘り中なら、その子の中からランダム
    while (state.stack.length && state.stack[state.stack.length - 1].length === 0) state.stack.pop();
    let q;
    if (state.stack.length) {
      const list = state.stack[state.stack.length - 1];
      q = list.splice(Math.floor(Math.random() * list.length), 1)[0];
    } else {
      // 2) 深掘りが終わったらトップ階層からランダム(全部出し終えたら null を返して終了)
      const all = playPool();
      let pool = childrenOf(null, all).filter((t) => !state.askedTop.has(t.id));
      // 苦手な質問を多めに: 一巡したあと、苦手な質問(最大3つ)を、もう一度出す
      if (!pool.length && weakOn() && !state.weakRound) {
        state.weakRound = true;
        state.weakQueue = weakAll();
        return state.weakQueue.shift() || null;
      }
      if (!pool.length) return null;
      if (weakOn() && !state.weakRound) {          // 一巡目は、苦手な質問ほど先に出やすくする
        const ws = pool.map((t) => 1 + 3 * subtreeWeak(t.id, all));
        let r = Math.random() * ws.reduce((s, x) => s + x, 0), i = 0;
        while (i < pool.length - 1 && (r -= ws[i]) > 0) i++;
        q = pool[i];
      } else q = pool[Math.floor(Math.random() * pool.length)];
      state.askedTop.add(q.id);
    }
    // 3) この質問に子がいれば、次はその子たちから出す
    const kids = isInterview() ? [] : childrenOf(q.id, playPool());   // 面接試験モードの深掘りは、AIが作る
    if (kids.length) state.stack.push([...kids]);
    return q;
  }

  function nextQuestion() {
    if (isRandomLike()) return pickRandom();
    return state.order[state.seqIndex++] ?? null;
  }

  // この後に出す質問が、まだ残っているか
  function hasMore() {
    if (!isRandomLike()) return state.seqIndex < state.order.length;
    if (state.stack.some((l) => l.length)) return true;
    if (childrenOf(null, playPool()).some((t) => !state.askedTop.has(t.id))) return true;
    if (state.weakQueue && state.weakQueue.length) return true;
    return weakOn() && !state.weakRound && weakAll().length > 0;
  }

  function resetSession() {
    state.stack = [];
    state.askedTop.clear();
    state.seqMode = !!state.oneShot || ord() !== "random";
    if (state.oneShot) {                                  // 質問一覧の ▶: その質問だけ
      const one = getQuestions().find((x) => x.id === state.oneShot);
      state.order = one ? [{ ...one, depth: 0 }] : [];
      state.oneShot = null;
    } else if (ord() === "pick") state.order = flatten(null, 0, getQuestions()).filter((q) => picks.has(q.id));   // チェックした質問を、一覧の順に
    else if (isInterview()) state.order = childrenOf(null, playPool());                                        // 面接試験の順番出題は、トップ階層の質問だけ(深掘りはAI)
    else state.order = flatten(null, 0, playPool());
    state.seqIndex = 0;
    state.weakRound = false;
    state.weakQueue = [];
    state.examLog = [];
    state.iv = { run: ((state.iv && state.iv.run) || 0) + 1, turn: null, log: [], warned: false };   // 面接試験モードの進行(前の処理は、runの番号で無効にする)
  }

  /* ========== 再生 ========== */
  const audio = new Audio();
  audio.preload = "auto";

  // iOS Safari は、最初のタップの中で音声要素を一度再生しておかないと、後からの自動再生を拒否することがある
  const SILENT_WAV = "data:audio/wav;base64,UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YSADAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgA==";

  // 自作質問の音声は非公開バケットにあるので、再生のたびに期限付きURLを発行する(使い回しあり)
  const urlCache = new Map();
  async function resolveAudioUrl(q) {
    if (q.audio) return q.audio;                       // 標準の質問: リポジトリ内のファイル
    if (!q.audio_path || !sb) return null;
    const bucket = q.audio_bucket || BUCKET;
    const key = bucket + "/" + q.audio_path;
    const hit = urlCache.get(key);
    if (hit && hit.exp > Date.now()) return hit.url;
    const { data, error } = await sb.storage.from(bucket).createSignedUrl(q.audio_path, 3600);
    if (error || !data) { console.warn(error); return null; }
    urlCache.set(key, { url: data.signedUrl, exp: Date.now() + 3000 * 1000 });
    return data.signedUrl;
  }

  function stopAudio() {
    state.token++;
    audio.onended = null;
    audio.onerror = null;
    audio.onplaying = null;
    audio.pause();
    if ("speechSynthesis" in window) speechSynthesis.cancel();
  }

  // MP3 が無い/再生できない時の代替(質問文の読み上げ)
  let speechUnlocked = false;
  // 端末内蔵の日本語の声を優先する(Chrome の「Google 日本語」などネット経由の声は、読み上げが止まることがある)
  const jaVoice = () => {
    try {
      const v = speechSynthesis.getVoices().filter((x) => /^ja/i.test(x.lang));
      return v.find((x) => x.lang === "ja-JP" && x.localService) || v.find((x) => x.localService)
        || v.find((x) => x.lang === "ja-JP") || v[0] || null;
    } catch { return null; }
  };
  const voiceInfo = () => {
    try {
      const v = speechSynthesis.getVoices();
      return `声${v.length}件・日本語${v.filter((x) => /^ja/i.test(x.lang)).length}件`;
    } catch { return "声の情報なし"; }
  };
  let keepUtt = null;   // 読み上げ中のデータを保持する。Chrome は、参照が無くなると、読み上げが途中で止まることがある

  // iPhone の Safari は、ボタンを押した瞬間に一度だけ読み上げを許可しないと、後からの読み上げが無音になる
  function unlockSpeech() {
    if (speechUnlocked || !("speechSynthesis" in window)) return;
    speechUnlocked = true;
    try {
      speechSynthesis.getVoices();                    // 声の一覧の読み込みを始めておく(Chrome は、非同期で読み込む)
      speechSynthesis.onvoiceschanged = () => {};
      const u = new SpeechSynthesisUtterance(" ");
      u.volume = 0;
      u.lang = "ja-JP";
      speechSynthesis.speak(u);
    } catch (e) { console.warn(e); }
  }

  // onSilent: 2.5秒たっても読み上げが始まらない時に呼ばれる(音量・消音スイッチ・日本語音声の案内用)
  function speak(text, done, onSilent) {
    let called = false, started = false, wd, sw;
    const once = () => { if (called) return; called = true; clearTimeout(wd); clearTimeout(sw); done(); };
    // 読み上げが始まらない/終わりの通知が来ない端末でも止まらないよう、時間で打ち切る
    wd = setTimeout(once, Math.max(3000, text.length * 400 + 2000));
    if (!("speechSynthesis" in window)) { if (onSilent) onSilent(); setTimeout(once, 1500); return; }
    try {
      const u = new SpeechSynthesisUtterance(text);
      u.lang = "ja-JP";
      u.volume = 1; u.rate = speedOf(); u.pitch = 1;
      const v = jaVoice();
      if (v) u.voice = v;
      keepUtt = u;
      u.onstart = () => { started = true; };
      u.onend = once;
      u.onerror = once;
      speechSynthesis.cancel();                       // 残っている読み上げを消す。直後の speak は iPhone で無視されることがあるので、少し待つ
      setTimeout(() => {
        try { speechSynthesis.resume(); } catch (e) { /* 非対応の環境では、何もしない */ }   // Chrome で、停止状態から始まることがあるため
        try { speechSynthesis.speak(u); } catch (e) { once(); }
      }, 80);
      sw = setTimeout(() => { if (!started && onSilent) onSilent(); }, 2500);
    } catch (e) { console.warn(e); setTimeout(once, 1500); }
  }

  // iPhone などでは、タップした瞬間に音声の再生を解禁しておく必要がある
  function unlockAll() {
    unlockSpeech();
    if (!state.unlocked) {
      state.unlocked = true;
      audio.src = SILENT_WAV;
      audio.play().catch(() => {});
    }
  }

  function play(q) {
    stopAudio();
    discardAnswerRec();   // 「もう一度聞く」の時は、そこまでの録音を捨てて録り直す
    const token = state.token;
    let fellBack = false, watch = null;
    state.current = q;
    state.forceTitle = false;
    setPhase("playing");

    const finish = () => {
      clearTimeout(watch);
      if (token !== state.token) return;
      setPhase("answering");
      startAnswerRec(token);
      if (state.settings.timerBase === "end") startTimer();
    };
    // 音声を再生できなかった時: 質問文を表示して読み上げ、止まらずに回答へ進む
    const fallback = (why) => {
      if (fellBack || token !== state.token) return;
      fellBack = true;
      clearTimeout(watch);
      console.warn("音声の再生に失敗:", why, audio.error);
      audio.onended = null; audio.onerror = null; audio.onplaying = null;
      state.forceTitle = !isExam();
      if (!isExam()) $("#qtitle").textContent = q.title;
      $("#status").textContent = why ? `音声を再生できませんでした(${why})。質問文を読み上げます…` : "質問文を読み上げています…";
      speak(q.title, finish, () => {
        if (token === state.token && state.phase === "playing") {
          $("#status").textContent = `読み上げが始まりません(${voiceInfo()})。端末の音量・消音スイッチ・日本語の音声を確認してください`;
        }
      });
    };

    resetTimer();
    if (state.settings.timerBase === "start") startTimer();

    unlockAll();
    // 録音する設定なら、マイクの許可が決まってから質問を流す(許可の確認中に質問が始まらないように)
    let micWait = Promise.resolve(true);
    if (needMic()) {
      micWait = ensureMic();
      if (!(ans.stream && ans.stream.active) && !ans.denied) $("#status").textContent = "マイクの許可を待っています…";
    }

    micWait.then(() => {
      if (token !== state.token) return null;
      return resolveAudioUrl(q);
    }).then((url) => {
      if (token !== state.token) return;
      if (!url) { fallback(q.audio || q.audio_path ? "音声のURLを取得できません" : null); return; }   // 音声ファイルが無い質問は、初めから自動音声
      audio.onended = finish;
      audio.onerror = () => fallback("ファイルが無い、または形式に未対応");
      audio.onplaying = () => {
        clearTimeout(watch);
        const d = audio.duration;   // 終了の通知が来ない場合に備えて、長さ+3秒で次へ進む
        try { audio.playbackRate = speedOf(); } catch (_) {}
        if (isFinite(d) && d > 0) watch = setTimeout(finish, (d / speedOf() + 3) * 1000);
      };
      audio.src = url;
      try { audio.defaultPlaybackRate = speedOf(); audio.playbackRate = speedOf(); } catch (_) {}
      watch = setTimeout(() => fallback("読み込みの時間切れ"), 10000);
      audio.play().catch((e) => fallback(e && e.name === "NotAllowedError" ? "再生が許可されませんでした" : "再生を開始できません"));
    }).catch((e) => fallback("音声のURLを取得できません"));
  }

  /* ========== 回答の録音と聞き返し(録音はこの端末のメモリだけ。サーバーには送らない) ========== */
  const ans = { stream: null, micP: null, denied: false, recorder: null, chunks: [], mime: "", startP: null, items: [] };
  const micSupported = () => !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);

  function ensureMic() {
    if (!$("#review")) return Promise.resolve(false);
    if (ans.stream && ans.stream.active) return Promise.resolve(true);
    if (ans.denied) return Promise.resolve(false);
    if (ans.micP) return ans.micP;
    if (!micSupported()) {
      ans.denied = true;
      notify("この環境では録音できないため、録音せずに続けます");
      return Promise.resolve(false);
    }
    ans.micP = navigator.mediaDevices.getUserMedia({ audio: true })
      .then((s) => { ans.stream = s; return true; })
      .catch((err) => {
        console.warn(err);
        ans.denied = true;
        notify("マイクを使えなかったため、録音せずに続けます(ブラウザのマイク許可を確認してください)");
        return false;
      })
      .finally(() => { ans.micP = null; });
    return ans.micP;
  }

  function releaseMic() {
    if (ans.stream) ans.stream.getTracks().forEach((t) => t.stop());   // スマホの録音中表示を消す
    ans.stream = null;
  }

  // 回答の録音を始める(質問の再生が終わって「回答してください」になった時)
  function startAnswerRec(token) {
    discardAnswerRec();
    if (!needMic()) return;
    ans.startP = ensureMic().then((ok) => {
      if (!ok || token !== state.token || state.phase !== "answering") return;
      const mime = pickRecMime();
      const r = new MediaRecorder(ans.stream, mime ? { mimeType: mime } : undefined);
      ans.chunks = []; ans.mime = mime; ans.recorder = r;
      r.ondataavailable = (ev) => { if (ev.data && ev.data.size) ans.chunks.push(ev.data); };
      r.start();
    }).catch((e) => console.warn("録音を開始できません", e));
  }

  // 録音を止めて、音声データ(Blob)を返す。録っていなければ null
  async function stopAnswerRec() {
    try { await ans.startP; } catch (_) {}
    const r = ans.recorder;
    ans.recorder = null;
    if (!r || r.state === "inactive") return null;
    return new Promise((resolve) => {
      let done = false;
      const fin = () => {
        if (done) return; done = true;
        const blob = new Blob(ans.chunks, { type: r.mimeType || ans.mime || "audio/mp4" });
        ans.chunks = [];
        resolve(blob.size ? blob : null);
      };
      r.onstop = fin;
      setTimeout(fin, 2000);
      try { r.stop(); } catch (_) { fin(); }
    });
  }

  // 録音中のものを、保存せずに捨てる
  function discardAnswerRec() {
    const r = ans.recorder;
    ans.recorder = null; ans.startP = null; ans.chunks = [];
    if (r) {
      r.ondataavailable = null; r.onstop = null;
      try { if (r.state !== "inactive") r.stop(); } catch (_) {}
    }
  }

  // 録音データを、すべて消す(再生用のURLも解放する)
  function clearAnswerData() {
    discardAnswerRec();
    releaseMic();
    ans.items.forEach((it) => URL.revokeObjectURL(it.url));
    ans.items = [];
    ans.denied = false;
  }

  const reviewOpen = () => !$("#review").hidden;
  const beforeUnload = (e) => { e.preventDefault(); e.returnValue = ""; };

  function openReview() {
    if (!ans.items.length || !$("#review")) return;
    const list = $("#reviewList");
    list.textContent = "";
    ans.items.forEach((it, i) => {
      const li = document.createElement("li");
      const t = document.createElement("p"); t.className = "rt"; t.textContent = `${i + 1}. ${it.title}`;
      const s = document.createElement("p"); s.className = "rs"; s.textContent = `回答時間 ${fmt(it.seconds)}`;
      const au = document.createElement("audio");
      au.controls = true; au.preload = "metadata"; au.setAttribute("playsinline", ""); au.src = it.url;
      li.append(t, s, au);
      li.append(buildCheckBox(it));
      list.append(li);
    });
    $("#reviewConfirm").hidden = true;
    setReviewInert(false);
    $("#review").hidden = false;
    document.body.style.overflow = "hidden";
    document.querySelector("header.top").inert = true;
    document.querySelector("main").inert = true;
    window.addEventListener("beforeunload", beforeUnload);
    $("#reviewClose").focus();
  }

  const setReviewInert = (v) => { $("#review > .review-box").inert = v; };
  const pauseReviewAudio = () => $("#reviewList").querySelectorAll("audio").forEach((a) => a.pause());

  function closeReviewAndDelete() {
    stt.gen++;                 // 実行中の照合の結果は、捨てる
    if (stt.busy) stopStt();   // 処理も止める
    pauseReviewAudio();
    $("#reviewList").querySelectorAll("audio").forEach((a) => { a.removeAttribute("src"); a.load(); });
    $("#reviewList").textContent = "";
    clearAnswerData();
    $("#review").hidden = true;
    $("#reviewConfirm").hidden = true;
    document.body.style.overflow = "";
    document.querySelector("header.top").inert = false;
    document.querySelector("main").inert = false;
    window.removeEventListener("beforeunload", beforeUnload);
  }

  function bindReviewUI() {
    // 閉じる → 確認を出す(まだ消さない)
    $("#reviewClose").onclick = () => {
      pauseReviewAudio();
      setReviewInert(true);
      $("#reviewConfirm").hidden = false;
      $("#reviewCancel").focus();
    };
    // キャンセル → 消さずに、聞き返しの画面へ戻る
    $("#reviewCancel").onclick = () => {
      $("#reviewConfirm").hidden = true;
      setReviewInert(false);
      $("#reviewClose").focus();
    };
    // 削除して閉じる → ここで初めて削除して閉じる
    $("#reviewDelete").onclick = closeReviewAndDelete;
    // 1つ再生したら、ほかは止める
    $("#reviewList").addEventListener("play", (e) => {
      $("#reviewList").querySelectorAll("audio").forEach((a) => { if (a !== e.target) a.pause(); });
    }, true);
    // Esc では閉じない。Tab キーの移動は、前面の画面の中だけにする
    document.addEventListener("keydown", (e) => {
      if (!reviewOpen()) return;
      if (e.key === "Escape") { e.preventDefault(); return; }
      if (e.key !== "Tab") return;
      const root = $("#reviewConfirm").hidden ? $("#review > .review-box") : $("#reviewConfirm");
      const f = [...root.querySelectorAll("button, audio[controls]")].filter((x) => !x.disabled);
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (!root.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
      else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
  }

  /* ========== 原稿(アカウントに保存) ========== */
  async function loadScripts() {
    state.scripts = new Map();
    if (state.user && sb) {
      const { data, error } = await sb.from("question_scripts").select("question_id,script").limit(300);
      if (error) console.warn(error);
      else (data || []).forEach((r) => state.scripts.set(r.question_id, r.script));
    }
    renderList();
  }

  function openScript(qid) {
    const q = getQuestions().find((x) => x.id === qid);
    if (!q || !$("#scriptDlg")) return;
    state.scriptFor = qid;
    $("#scriptTitle").textContent = `原稿: ${q.title}`;
    $("#scriptText").value = state.scripts.get(qid) || "";
    $("#scriptDel").hidden = !state.scripts.has(qid);
    $("#scriptMsg").textContent = "";
    updateScriptCount();
    $("#scriptDlg").hidden = false;
    document.body.style.overflow = "hidden";
    document.querySelector("header.top").inert = true;
    document.querySelector("main").inert = true;
    $("#scriptText").focus();
  }
  function closeScript() {
    $("#scriptDlg").hidden = true;
    state.scriptFor = null;
    if ($("#review").hidden) document.body.style.overflow = "";
    document.querySelector("header.top").inert = false;
    document.querySelector("main").inert = false;
  }
  const updateScriptCount = () => { $("#scriptCount").textContent = `${[...$("#scriptText").value].length} / 3000文字`; };

  function bindScriptUI() {
    if (!$("#scriptDlg")) return;
    $("#scriptText").oninput = updateScriptCount;
    $("#scriptClose").onclick = closeScript;
    $("#scriptDlg").addEventListener("keydown", (e) => { if (e.key === "Escape") closeScript(); });
    $("#scriptSave").onclick = async () => {
      const qid = state.scriptFor, text = $("#scriptText").value.trim();
      if (!qid || !sb || !state.user) return;
      if (!text) { $("#scriptMsg").textContent = "原稿を入力してください。(消す場合は「原稿を削除」)"; return; }
      $("#scriptSave").disabled = true;
      const { error } = await sb.from("question_scripts")
        .upsert({ user_id: state.user.id, question_id: qid, script: text }, { onConflict: "user_id,question_id" });
      $("#scriptSave").disabled = false;
      if (error) { console.warn(error); $("#scriptMsg").textContent = "保存に失敗しました。(Supabaseで step9 のSQLを実行済みか確認してください)"; return; }
      state.scripts.set(qid, text); renderList(); closeScript(); notify("原稿を保存しました");
    };
    $("#scriptDel").onclick = async () => {
      const qid = state.scriptFor;
      if (!qid || !sb || !confirm("この原稿を削除します。よろしいですか?")) return;
      const { error } = await sb.from("question_scripts").delete().eq("question_id", qid);
      if (error) { console.warn(error); $("#scriptMsg").textContent = "削除に失敗しました。"; return; }
      state.scripts.delete(qid); renderList(); closeScript(); notify("原稿を削除しました");
    };
  }

  /* ========== 原稿との照合(AIの文字起こしは、すべてこの端末の中で行う) ========== */
  const stt = { worker: null, handlers: new Map(), seq: 0, model: "", busy: false, gen: 0 };

  // AIの処理は、画面とは別のスレッド(stt-worker.js)で行う。処理中も、画面は固まらない
  function sttWorker() {
    if (stt.worker) return stt.worker;
    const w = new Worker("stt-worker.js", { type: "module" });
    w.onmessage = (e) => { const h = stt.handlers.get(e.data.id); if (h) h(e.data); };
    w.onerror = (e) => {
      console.error("stt-worker のエラー", e);
      const msg = { type: "error", message: (e && e.message) || "AIの処理を開始できませんでした" };
      [...stt.handlers.values()].forEach((h) => h(msg));
    };
    stt.worker = w;
    return w;
  }
  function sttCall(msg, transfer, onProgress) {
    return new Promise((resolve, reject) => {
      const id = ++stt.seq;
      stt.handlers.set(id, (m) => {
        if (m.type === "progress") { if (onProgress) onProgress(m.text); return; }
        stt.handlers.delete(id);
        if (m.type === "error") reject(new Error(m.message)); else resolve(m);
      });
      try { sttWorker().postMessage({ ...msg, id }, transfer || []); } catch (e) { stt.handlers.delete(id); reject(e); }
    });
  }
  function stopStt() {          // 実行中の処理を止め、AIの準備もやり直しにする(ダウンロード済みのモデルは、端末に残る)
    if (stt.worker) stt.worker.terminate();
    stt.worker = null; stt.model = ""; stt.handlers.clear(); stt.busy = false;
  }

  async function loadModel(say) {
    const model = state.settings.sttModel || "Xenova/whisper-small";
    if (stt.worker && stt.model === model) return;
    const key = "si_stt_ready_" + model;
    let ready = false;
    try { ready = localStorage.getItem(key) === "1"; } catch (_) {}
    const size = model.endsWith("small") ? "約250MB" : "約80MB";
    if (!ready && !confirm(`初回は、AIのモデル(${size})をダウンロードします。Wi-Fi での利用をおすすめします。音声はこの端末の外に送られません。続けますか?`)) {
      const e = new Error("cancel"); e.cancel = true; throw e;
    }
    say("AIの処理を始めています…");
    await sttCall({ type: "load", model, lowMem: IS_MOBILE }, [], say);
    stt.model = model;
    try { localStorage.setItem(key, "1"); } catch (_) {}
  }

  async function decode16k(b) {
    const buf = await b.arrayBuffer();
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    const decoded = await new Promise((res, rej) => ctx.decodeAudioData(buf.slice(0), res, rej));
    if (ctx.close) ctx.close();
    const off = new OfflineAudioContext(1, Math.ceil(decoded.duration * 16000), 16000);
    const src = off.createBufferSource(); src.buffer = decoded; src.connect(off.destination); src.start();
    return (await off.startRendering()).getChannelData(0);
  }

  // 音量をそろえ、前後の無音を取り除く(無音が長いと、話していない定型文が出やすいため)
  function preprocessAudio(data) {
    let peak = 0; for (let i = 0; i < data.length; i++) { const v = Math.abs(data[i]); if (v > peak) peak = v; }
    if (peak < 1e-4) return data;
    const gain = Math.min(0.9 / peak, 30), win = 800, rms = [];
    for (let i = 0; i + win <= data.length; i += win) { let s = 0; for (let j = i; j < i + win; j++) s += data[j] * data[j]; rms.push(Math.sqrt(s / win) * gain); }
    const th = 0.02;
    const first = rms.findIndex((v) => v > th); let last = rms.length - 1; while (last > 0 && rms[last] <= th) last--;
    if (first < 0) return data;
    const s0 = Math.max(0, (first - 6) * win), s1 = Math.min(data.length, (last + 7) * win);
    const out = new Float32Array(s1 - s0);
    for (let i = 0; i < out.length; i++) out[i] = Math.max(-1, Math.min(1, data[s0 + i] * gain));
    return out;
  }

  const OUTRO = /(ご視聴|チャンネル登録|次回の動画|また次回|お会いしましょう|ありがとうございました|おやすみなさい|字幕)/;
  const nk = (s) => String(s || "").normalize("NFKC").toLowerCase().replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60))
    .replace(/[\s、。,.!?「」『』()・…\-〜~]/g, "");
  function cleanOutro(chunks, script) {
    const keep = chunks.slice(), sn = nk(script);
    while (keep.length > 1) {
      const tx = (keep[keep.length - 1].text || "").trim();
      if (OUTRO.test(tx) && !sn.includes(nk(tx))) keep.pop(); else break;
    }
    return keep.map((c) => c.text).join("").trim();
  }

  // 原稿と、聞き取った文章の比較。
  //   ・漢字だけの違い(例: 専攻/先行)は、黄色で表示し、減点しない
  //   ・ひらがな・カタカナ・英数字の違いや、言い落としは、赤で表示し、減点する
  // 漢字として扱うのは、「漢字だけが連続して合わなかった部分」。かなを含む部分(文の言い落としなど)は、すべて赤にする
  const isKanji = (c) => /[\u3400-\u9FFF\uF900-\uFAFF々〆]/.test(c);
  function compareChars(script, spoken) {
    const chars = [...String(script)], sp = [...String(spoken || "")];
    const keepOf = (arr) => arr.map((c) => { const n = nk(c); return n.length ? n : null; });   // 句読点・空白は、比べない
    const keep = keepOf(chars), keepS = keepOf(sp);
    const a = [...keep.filter(Boolean).join("")], b = [...keepS.filter(Boolean).join("")];
    const n = a.length, m = b.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    const hitA = new Array(n).fill(false), hitB = new Array(m).fill(false);
    let i = 0, j = 0;
    while (i < n && j < m) { if (a[i] === b[j]) { hitA[i] = true; hitB[j] = true; i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) i++; else j++; }

    // 合わなかった文字を、「間(直前までに合った文字の数)」ごとにまとめる。
    // 原稿側と聞き取り側の両方に、漢字だけの合わない部分があるとき(=漢字の書き間違い)だけ、黄色・減点なし。
    // 片方にしかない部分(抜け・付け足し)や、かなを含む部分は、赤・減点。
    const gapsOf = (norm, hit) => { let c = 0; return norm.map((_, x) => (hit[x] ? (c++, -1) : c)); };
    const gA = gapsOf(a, hitA), gB = gapsOf(b, hitB);
    const gapA = new Map(), gapB = new Map();
    gA.forEach((g, x) => { if (g >= 0) (gapA.get(g) || gapA.set(g, []).get(g)).push(a[x]); });
    gB.forEach((g, x) => { if (g >= 0) (gapB.get(g) || gapB.set(g, []).get(g)).push(b[x]); });
    const gapKind = new Map();
    new Set([...gapA.keys(), ...gapB.keys()]).forEach((g) => {
      const x = gapA.get(g) || [], y = gapB.get(g) || [];
      const subst = x.length && y.length && x.length <= 6 && y.length <= 6 && x.every(isKanji) && y.every(isKanji);
      gapKind.set(g, subst ? "kanji" : "red");
    });
    const markOf = (arr, kp, g) => {
      const out = []; let k = 0;
      arr.forEach((c, idx) => {
        if (kp[idx] === null) { out.push("skip"); return; }
        const w = [...kp[idx]].length; let m = "ok";
        for (let t = 0; t < w; t++) if (g[k + t] >= 0) { const kd = gapKind.get(g[k + t]); if (m !== "red") m = kd; }
        k += w; out.push(m);
      });
      return out;
    };
    const paint = (arr, mark) => arr.map((c, idx) => (mark[idx] === "red" ? `<span class="miss">${esc(c)}</span>` : mark[idx] === "kanji" ? `<span class="warn">${esc(c)}</span>` : esc(c))).join("");
    const mark = markOf(chars, keep, gA);
    const markS = markOf(sp, keepS, gB);
    const cnt = (mk, v) => mk.filter((x) => x === v).length;
    const total = mark.filter((x) => x !== "skip").length;
    const red = cnt(mark, "red"), yellow = cnt(mark, "kanji");
    const extra = cnt(markS, "red"), extraYellow = cnt(markS, "kanji");
    return {
      pct: total ? Math.max(0, Math.round(((total - red) / (total + extra)) * 100)) : 0,
      red, yellow, extra, extraYellow, total,
      html: paint(chars, mark), heardHtml: paint(sp, markS),
    };
  }

  function buildCheckBox(it) {
    const box = document.createElement("div"); box.className = "chk";
    const script = state.scripts.get(it.qid);
    if (!script) {
      const p = document.createElement("p"); p.className = "rmsg";
      p.textContent = "原稿が未登録です。(質問一覧の「原稿」から登録すると、照合できます)";
      box.append(p); return box;
    }
    const btn = document.createElement("button"); btn.type = "button"; btn.className = "ghost chk-btn";
    btn.textContent = "原稿と照合する(AIで文字起こし・ベータ版)";
    const msg = document.createElement("p"); msg.className = "rmsg";
    const res = document.createElement("div");
    btn.onclick = () => runCheck(it, script, btn, msg, res);
    box.append(btn, msg, res);
    if (it.result) res.innerHTML = it.result;
    return box;
  }

  async function runCheck(it, script, btn, msg, res) {
    if (stt.busy) { msg.textContent = "ほかの照合を実行中です。終わってから押してください。"; return; }
    const gen = stt.gen;
    const alive = () => gen === stt.gen;
    // いま何をしているかと、その経過時間を表示する(止まって見える時に、どこで待っているか分かるように)
    let stage = "", stageAt = Date.now();
    const render = () => {
      if (!alive() || !stage) return;
      const s = Math.round((Date.now() - stageAt) / 1000);
      msg.textContent = `${stage}(経過 ${s}秒)` + (s >= 40 ? " — 時間がかかっています。端末が重い場合は、設定でAIの大きさを base に変えると速くなります" : "");
    };
    const say = (t) => { if (t !== stage && !/ダウンロード中/.test(t)) stageAt = Date.now(); stage = t; render(); };
    const ticker = setInterval(() => { if (!alive()) clearInterval(ticker); else render(); }, 1000);
    stt.busy = true;
    document.querySelectorAll("#reviewList .chk-btn").forEach((b) => (b.disabled = true));
    res.textContent = "";
    try {
      await loadModel(say);
      say("音声を読み込んでいます…");
      const data = preprocessAudio(await decode16k(it.blob));
      say("文字に起こしています…(端末によっては、数十秒かかります)");
      await new Promise((r) => setTimeout(r, 30));
      const out = await sttCall({ type: "run", audio: data }, [data.buffer]);
      if (IS_MOBILE) stt.model = "";   // スマホでは、処理後にAIをメモリから外すため、次回は読み直す
      const chunks = out.chunks && out.chunks.length ? out.chunks : [{ text: out.text || "" }];
      const text = cleanOutro(chunks, script);
      const cmp = compareChars(script, text);
      if (!alive()) return;
      try { const c = (checks[it.qid] = checks[it.qid] || []); c.push({ t: Date.now(), pct: cmp.pct }); if (c.length > 30) c.splice(0, c.length - 30); saveJSON(LS_CHECKS, checks); } catch (_) {}   // 一致率だけを、この端末に残す
      it.result = `
        <p class="score">原稿との一致: ${cmp.pct}% <span class="beta">ベータ版</span></p>
        <p class="rmsg beta-note">⚠ この機能はベータ版です。AIの文字起こしは完全ではなく、正しく話していても聞き間違えられることがあります。結果は目安として、聞き返しの音声と合わせて確認してください。</p>
        <p class="out-label">原稿(<span class="warn">黄色</span>=漢字の書き間違い・減点なし${cmp.yellow ? `(${cmp.yellow}文字)` : ""} / <span class="miss">赤</span>=ひらがな・カタカナ・英数字の違いや言い落とし・減点${cmp.red ? `(${cmp.red}文字)` : ""})</p><div class="out">${cmp.html}</div>
        <p class="out-label">AIが聞き取った文章(<span class="miss">赤</span>=付け足し・減点${cmp.extra ? `(${cmp.extra}文字)` : ""} / <span class="warn">黄色</span>=漢字の書き間違い)</p><div class="out">${text ? cmp.heardHtml : "(認識できませんでした)"}</div>
        <p class="rmsg">ひらがなとカタカナの書き分けと、全角・半角、英字の大文字小文字の違いは、同じ文字として比べています。聞き取りの誤りもあるため、目安として見てください。</p>`;
      res.innerHTML = it.result; msg.textContent = "";
    } catch (e) {
      if (!alive()) return;
      if (e.cancel) msg.textContent = "キャンセルしました。";
      else { console.error(e); msg.textContent = "照合に失敗しました: " + (e.message || e); }
    } finally {
      clearInterval(ticker);
      stt.busy = false;
      document.querySelectorAll("#reviewList .chk-btn").forEach((b) => (b.disabled = false));
    }
  }

  /* ========== タイマー ========== */
  const fmtT = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;   // 目標時間の表示用(例 1:00)
  const fmt = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;
  function updateTimer() {
    const sec = (performance.now() - state.startTime) / 1000;
    $("#timer").textContent = fmt(sec);
    const tg = state.current && state.phase === "answering" ? qTarget(state.current.id) : 0;
    const over = tg > 0 && sec > tg;
    $("#timer").classList.toggle("over", over);
    if (over && !state.overNotified) {
      state.overNotified = true;
      if (isExam()) { $("#status").textContent = "制限時間です。回答をまとめてください"; try { navigator.vibrate && navigator.vibrate(200); } catch (_) {} }
    }
  }
  function startTimer() {
    clearInterval(state.tick);
    state.startTime = performance.now();
    state.overNotified = false;
    state.tick = setInterval(updateTimer, 100);
    updateTimer();
  }
  function resetTimer() {
    clearInterval(state.tick);
    state.startTime = 0;
    $("#timer").textContent = "0:00.0";
    $("#timer").classList.remove("over");
  }
  // 計測中なら経過秒を返し、計測していなければ null
  function stopTimer() {
    clearInterval(state.tick);
    const sec = state.startTime ? (performance.now() - state.startTime) / 1000 : null;
    state.startTime = 0;
    return sec;
  }

  /* ========== 画面の状態 ========== */
  function setPhase(phase) {
    state.phase = phase;
    const q = state.current;
    const status = $("#status");
    const next = $("#nextBtn");
    const title = $("#qtitle");

    title.textContent = q && !isExam() && (state.settings.showTitle || state.forceTitle) && phase !== "done" ? q.title : "";
    $("#replayBtn").hidden = isExam() || !(q && (phase === "playing" || phase === "answering"));
    next.classList.toggle("next", phase === "answered");
    next.disabled = phase === "thinking";
    $("#endBtn").hidden = phase !== "answered";
    $("#replayBtn").hidden = $("#replayBtn").hidden || phase === "thinking";   // 途中で切り上げて、記録と聞き返しへ進む

    if (phase === "idle") {
      status.textContent = ord() === "pick"
        ? (pickCount() ? `選んだ質問(${pickCount()}問)を、順に出題します。スタートを押してください` : "「質問一覧」で、出題する質問にチェックしてください")
        : "スタートを押すと最初の質問が流れます";
      next.textContent = ord() === "pick" && !pickCount() ? "質問を選ぶ" : "スタート";
    } else if (phase === "playing") {
      status.textContent = "質問を再生中…";
      next.textContent = "スキップして次へ";
    } else if (phase === "thinking") {
      status.textContent = state.ivStatus || "聞き取っています…";
      next.textContent = "お待ちください…";
    } else if (phase === "answering") {
      status.textContent = "回答してください";
      next.textContent = "回答終了";
    } else if (phase === "answered") {
      status.textContent = "回答時間を記録しました";
      next.textContent = "次の質問へ";
    } else if (phase === "done") {
      status.textContent = "すべての質問が終了しました";
      next.textContent = "もう一度はじめる";
    }
  }

  function switchTab(name) {
    // 未ログイン・未同意の間は、アカウント画面しか開けない
    if (document.body.classList.contains("locked") && name !== "account") name = "account";
    if (name === "admin" && !state.isAdmin) name = "account";
    if (name !== "history") state.justFinished = false;
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
    document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${name}`));
    if (name === "history") renderHistory();
    if (name === "admin") loadAdmin();
  }

  /* ========== ボタン操作 ========== */
  function advance() {
    ivCommitTurn();
    const q = nextQuestion();
    if (q && isInterview()) state.iv.turn = { main: q, n: ivFollowCount(), done: 0, turns: [], used: [], committed: false };
    if (!q) {
      // 開始時に質問が無い場合は、その場で終了表示。出題の途中で尽きた場合は、記録ページへ移る
      if (state.phase === "idle" || state.phase === "done") {
        stopAudio(); resetTimer();
        state.current = null;
        setPhase("done");
      } else {
        finishSession();
      }
      return;
    }
    play(q);
  }

  // 全ての質問が終わった: 練習画面を「終了」にして、記録ページへ移動する
  function finishSession() {
    stopAudio(); resetTimer();
    state.current = null;
    state.justFinished = true;
    const L = state.examLog || [];
    state.examSummary = isExam() && L.length
      ? `本番モードの結果: ${L.length}問 / 平均 ${fmt(L.reduce((s, x) => s + x.sec, 0) / L.length)} / 目標時間を超えた質問 ${L.filter((x) => x.tg > 0 && x.sec > x.tg).length}問` : "";
    setPhase("done");
    try { switchTab("history"); } catch (e) { console.warn(e); }   // 画面の表示で失敗しても、聞き返しの画面は必ず出す
    discardAnswerRec(); releaseMic();
    ivCommitTurn();
    if (state.iv) state.iv.run++;          // 処理中のものがあれば、無効にする
    openReview();          // 録音があれば、聞き返しの画面を(閉じられない形で)出す
    if (isInterview()) openInterviewSummary();
  }

  async function onNext() {
    if (state.saving) return;
    if (state.phase === "idle" || state.phase === "done") {
      state.justFinished = false;
      clearAnswerData();
      if (needMic()) {
        unlockAll();                       // マイク許可の確認を待つ間に、タップの効力が切れないよう先に解禁
        state.saving = true;
        try {
          if (isInterview() && !(await ivPrepare())) return;     // 同意の確認と、AIの準備(初回は、ダウンロード)
          await ensureMic();
        } finally { state.saving = false; }
      }
      resetSession();
      advance();
      return;
    }
    if (state.phase === "playing") {      // 質問の再生中 → 記録せずスキップ
      advance();
      return;
    }
    if (state.phase === "answering" && isInterview()) { await ivAnswered(stopTimer()); return; }
    if (state.phase === "answering") {    // 回答終了 → 時間を止めて記録(自動では次へ進まない)
      const sec = stopTimer();
      const cur = state.current;
      state.saving = true;
      try {
        const blob = await stopAnswerRec();
        if (blob && cur && sec !== null) {
          ans.items.push({ qid: cur.id, title: cur.title, seconds: sec, blob, url: URL.createObjectURL(blob) });
        }
        if (sec !== null && cur) {
          $("#timer").textContent = fmt(sec);
          if (isExam()) (state.examLog = state.examLog || []).push({ sec, tg: qTarget(cur.id) });
          await saveAnswer(cur, sec);
          try { renderStreak(); } catch (e) { console.warn(e); }
        }
      } finally { state.saving = false; }
      // これが最後の質問だった場合は、保存したあと、自動で記録ページへ移る
      if (!hasMore()) { finishSession(); return; }
      setPhase("answered");
      if (sec !== null && cur) {
        const tg = qTarget(cur.id);
        if (tg > 0) {
          const d = Math.round(sec - tg);
          $("#status").textContent = sec <= tg ? `回答時間を記録しました(目標 ${fmtT(tg)} 以内 ✓)` : `回答時間を記録しました(目標より ${d}秒 オーバー)`;
        }
        $("#timer").classList.toggle("over", tg > 0 && sec > tg);
      }
      return;
    }
    advance();                            // answered → 次の質問へ
  }

  async function saveAnswer(q, seconds) {
    const rec = {
      question_id: q.id,
      title: q.title,
      seconds: Math.round(seconds * 10) / 10,
      mode: modeKey(),
      created_at: new Date().toISOString()
    };
    if (state.user && sb) {
      const { error } = await sb.from("answers").insert(rec);
      if (!error) {
        state.history.push(rec);
        notify("記録をアカウントに保存しました");
        return;
      }
      console.warn("保存に失敗", error);
      notify("通信に失敗したため、この端末に保存しました(アカウントタブから後で移せます)");
      state.local.push(rec);
      saveJSON(LS_HISTORY, state.local);
      renderAccount();
      return;
    }
    state.local.push(rec);
    state.history = state.local;
    saveJSON(LS_HISTORY, state.local);
  }

  /* ========== 質問一覧 ========== */
  const metaChips = (q) => {
    const tg = Number(meta[q.id]?.target) > 0 ? `<span class="tgt">目標 ${fmtT(Number(meta[q.id].target))}</span>` : "";
    const tags = qTags(q).map((t) => `<span class="tag">${esc(t)}</span>`).join("");
    return tg || tags ? `<small class="chips">${tg}${tags}</small>` : "";
  };
  const rowHtml = (q) => `
    <li style="--d:${q.depth}">
      <input type="checkbox" class="pk" data-pk="${esc(q.id)}" ${picks.has(q.id) ? "checked" : ""} aria-label="「${esc(q.title)}」を、選んだ質問に入れる">
      <span class="t">${esc(q.title)}${q.parentLabel ? `<small class="sub">「${esc(q.parentLabel)}」の深掘り</small>` : ""}${metaChips(q)}</span>
      ${q.imported ? '<span class="badge own">限定</span>' : ""}
      <button class="meta" data-meta="${esc(q.id)}" aria-label="目標時間・タグを設定">⚙</button>
      <button class="scr" data-scr="${esc(q.id)}" aria-label="原稿を入力・編集">原稿${state.scripts.has(q.id) ? " ✓" : ""}</button>
      <button class="play" data-id="${esc(q.id)}" aria-label="この質問を出題">▶</button>
      ${q.owner_id && !q.imported ? `<button class="edit" data-edit="${esc(q.id)}" aria-label="この質問を編集">編集</button>` : ""}
      ${q.owner_id ? `<button class="del" data-del="${esc(q.id)}">削除</button>` : ""}
    </li>`;

  function updatePickUI() {
    const n = pickCount();
    if ($("#pickCount")) $("#pickCount").textContent = `選んだ質問: ${n}問`;
    const info = $("#pickInfo");
    if (info) { info.hidden = ord() !== "pick"; $("#pickInfoText").textContent = `選んだ質問: ${n}問(質問一覧でチェックします)`; }
    if (state.phase === "idle" || state.phase === "done") setPhase(state.phase);
  }
  function renderList() {
    renderTagFilter();
    $("#list").innerHTML = flatten(null, 0, defaults()).map(rowHtml).join("");
    const mine = flattenMine();
    $("#myList").innerHTML = mine.length
      ? mine.map(rowHtml).join("")
      : `<li class="empty">まだありません。下のフォームから追加できます。</li>`;
    try { updatePickUI(); } catch (_) {}
  }

  function renderParentOptions() {
    const sel = $("#qParent");
    const keep = sel.value;
    sel.innerHTML = `<option value="">(なし)独立した質問</option>` +
      flatten().map((q) => `<option value="${esc(q.id)}">${"　".repeat(q.depth)}${esc(q.title)}</option>`).join("");
    sel.value = [...sel.options].some((o) => o.value === keep) ? keep : "";
  }

  const listMsg = (t) => { $("#addMsg").textContent = t; };

  // 自分の質問をSupabaseから読み込む
  async function refreshQuestions() {
    if (!(state.user && sb)) {
      state.userQuestions = [];
    } else {
      const { data, error } = await sb.from("user_questions")
        .select("id,user_id,title,audio_path,audio_bucket,parent_id,source_code_id,created_at")
        .order("created_at", { ascending: true })
        .limit(MAX_QUESTIONS);
      if (error) {
        console.warn(error);
        listMsg("自分の質問の読み込みに失敗しました。(Supabaseで step4・step6 のSQLを実行済みか確認してください)");
        state.userQuestions = [];
      } else {
        const known = new Set([...defaults().map((q) => q.id), ...data.map((r) => r.id)]);
        state.userQuestions = data.map((r, i) => ({
          id: r.id, title: r.title, audio: null, audio_path: r.audio_path,
          audio_bucket: r.audio_bucket, imported: r.audio_bucket === "pack-audio", source_code_id: r.source_code_id || null,
          parent_id: r.parent_id && known.has(r.parent_id) ? r.parent_id : null, // 親が見つからなければトップ階層に
          sort_order: 1000 + i, owner_id: r.user_id
        }));
      }
    }
    renderList();
    renderParentOptions();
    renderSourceOptions();
  }

  const MIME_BY_EXT = { mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", webm: "audio/webm", aac: "audio/aac" };

  async function addQuestion(e) {
    e.preventDefault();
    if (!sb || !state.user) return;
    const title = $("#qTitle").value.trim();
    const parent = $("#qParent").value || null;
    const recorded = rec.blob;                                  // 録音があれば、そちらを優先
    const file = recorded ? null : $("#qFile").files[0];
    const source = recorded || file;

    let ext, contentType;
    if (recorded) {
      contentType = recorded.type.split(";")[0] || "audio/webm";   // "audio/webm;codecs=opus" → "audio/webm"
      ext = contentType.includes("mp4") ? "m4a" : contentType.includes("ogg") ? "ogg" : "webm";
    } else if (file) {
      ext = ((file.name.split(".").pop() || "mp3").toLowerCase().replace(/[^a-z0-9]/g, "")) || "mp3";
      if (!(file.type.startsWith("audio/") || MIME_BY_EXT[ext])) return listMsg("音声ファイル(MP3など)を選んでください。");
      contentType = file.type.startsWith("audio/") ? file.type : MIME_BY_EXT[ext];
    }

    if (!title) return listMsg("質問文を入力してください。");
    if (source && source.size > MAX_FILE) return listMsg("ファイルが大きすぎます(10MBまで)。");
    if (state.userQuestions.length >= MAX_QUESTIONS) return listMsg(`追加できる質問は${MAX_QUESTIONS}件までです。`);

    const btn = $("#addBtn");
    btn.disabled = true;
    listMsg("アップロード中…");
    try {
      let path = null;                    // 音声がない質問は、質問文が自動音声で読み上げられる
      if (source) {
        const uid = crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2);
        path = `${state.user.id}/${uid}.${ext}`;
        const up = await sb.storage.from(BUCKET).upload(path, source, { contentType, upsert: false });
        if (up.error) { console.warn(up.error); return listMsg(`アップロードに失敗しました: ${up.error.message}`); }
      }

      const ins = await sb.from("user_questions").insert({ title, audio_path: path, parent_id: parent });
      if (ins.error) {
        console.warn(ins.error);
        if (path) await sb.storage.from(BUCKET).remove([path]); // 登録に失敗したら、アップロードしたファイルも消す
        return listMsg(`登録に失敗しました: ${ins.error.message}`);
      }
      $("#addForm").reset();
      discardRecording();
      listMsg("質問を追加しました。");
      await refreshQuestions();
    } finally {
      btn.disabled = false;
    }
  }

  async function deleteQuestion(id) {
    const q = state.userQuestions.find((x) => x.id === id);
    if (!q || !sb) return;
    const ids = [id, ...descendantIds(id)];
    const n = ids.length - 1;
    const text = n ? `「${q.title}」と、その深掘り質問${n}件を削除します。よろしいですか?` : `「${q.title}」を削除します。よろしいですか?`;
    if (!confirm(text)) return;
    const paths = state.userQuestions.filter((x) => ids.includes(x.id) && x.audio_bucket !== "pack-audio" && x.audio_path).map((x) => x.audio_path);
    const { error } = await sb.from("user_questions").delete().in("id", ids);
    if (error) { listMsg(`削除に失敗しました: ${error.message}`); return; }
    sb.from("question_scripts").delete().in("question_id", ids).then(() => {}, () => {});   // 原稿も消す(失敗しても続行)
    ids.forEach((x) => state.scripts.delete(x));
    const hadMeta = ids.filter((x) => meta[x]);
    if (hadMeta.length) { hadMeta.forEach((x) => delete meta[x]); saveJSON(LS_META, meta); sb.from("question_meta").delete().in("question_id", hadMeta).then(() => {}, () => {}); }
    if (paths.length) {   // 招待コード由来の質問は、共有の音声なので Storage からは消さない
      const rm = await sb.storage.from(BUCKET).remove(paths);
      if (rm.error) console.warn(rm.error);
    }
    listMsg("削除しました。");
    await refreshQuestions();
  }

  /* ========== 記録 ========== */
  function renderHistory() {
    $("#doneNote").hidden = !state.justFinished;
    $("#doneNote").textContent = "すべての質問が終了しました。お疲れさまでした。今回の回答時間は、下の「最近の記録」に残っています。" + (state.justFinished && state.examSummary ? "\n" + state.examSummary : "");
    try { renderStreak(); } catch (e) { console.warn(e); }
    try { renderCharts(); } catch (e) { console.warn(e); }
    $("#historySource").textContent = state.user
      ? "保存先: アカウント(どの端末からでも見られます)"
      : "保存先: この端末のみ(ログインすると、アカウントに保存できます)";
    const h = state.history;
    if (!h.length) {
      $("#stats").innerHTML = `<li class="empty">まだ記録がありません。練習すると回答時間がここに残ります。</li>`;
      $("#recent").innerHTML = "";
      return;
    }
    const agg = new Map();
    h.forEach((r) => {
      const a = agg.get(r.question_id) || { title: r.title, n: 0, sum: 0, tg: qTarget(r.question_id) };
      a.n++; a.sum += r.seconds;
      agg.set(r.question_id, a);
    });
    $("#stats").innerHTML = [...agg.values()].map((a) =>
      `<li><span class="t">${esc(a.title)}</span><span class="num${a.tg > 0 && a.sum / a.n > a.tg ? " over" : ""}">平均 ${fmt(a.sum / a.n)}(${a.n}回)${a.tg > 0 ? `<small>目標 ${fmtT(a.tg)}</small>` : ""}</span></li>`).join("");
    $("#recent").innerHTML = h.slice(-30).reverse().map((r) => {
      const d = new Date(r.created_at);
      const when = `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
      const tg = qTarget(r.question_id);
      return `<li><span class="t">${esc(r.title)}</span><span class="num${tg > 0 && r.seconds > tg ? " over" : tg > 0 ? " ok" : ""}">${fmt(r.seconds)}<small>${when}</small></span></li>`;
    }).join("");
  }

  /* ========== マイク録音 ========== */
  const REC_MAX_SEC = 180; // 録音の最大時間(秒)
  const rec = { recorder: null, stream: null, chunks: [], blob: null, url: null, startAt: 0, tick: null };

  // 再生できる範囲が広い mp4(AAC)を優先し、無ければ webm / ogg
  const pickRecMime = () => ["audio/mp4", "audio/mp4;codecs=mp4a.40.2", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"]
    .find((t) => MediaRecorder.isTypeSupported(t)) || "";

  function renderRecUI(mode) { // idle | recording | done
    $("#recStart").hidden = mode !== "idle";
    $("#recStopWrap").hidden = mode !== "recording";
    $("#recDone").hidden = mode !== "done";
    if (mode !== "recording") $("#recTime").textContent = "0:00.0";
  }

  async function startRecording() {
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      return listMsg("この環境では録音できません。https のページ(公開後のURL)か、PC の localhost で開いてください。");
    }
    discardRecording();
    // 練習中の質問が再生されていたら止める(スピーカーの音を拾わないように)
    if (state.phase === "playing" || state.phase === "answering") {
      stopAudio(); resetTimer(); state.current = null; setPhase("idle");
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      console.warn(err);
      return listMsg("マイクを使えませんでした。ブラウザのマイク許可を確認してください。");
    }
    const mime = pickRecMime();
    const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    rec.stream = stream; rec.recorder = recorder; rec.chunks = [];

    recorder.ondataavailable = (ev) => { if (ev.data.size) rec.chunks.push(ev.data); };
    recorder.onstop = () => {
      clearInterval(rec.tick);
      stream.getTracks().forEach((t) => t.stop()); // マイクを解放する(スマホの録音中表示を消す)
      rec.blob = new Blob(rec.chunks, { type: recorder.mimeType || mime || "audio/webm" });
      rec.url = URL.createObjectURL(rec.blob);
      $("#recPreview").src = rec.url;
      renderRecUI("done");
    };
    recorder.start();
    rec.startAt = performance.now();
    rec.tick = setInterval(() => {
      const sec = (performance.now() - rec.startAt) / 1000;
      $("#recTime").textContent = fmt(sec);
      if (sec >= REC_MAX_SEC) stopRecording();
    }, 200);
    $("#qFile").value = "";   // ファイル選択と録音は、どちらか一方
    listMsg("");
    renderRecUI("recording");
  }

  function stopRecording() {
    if (rec.recorder && rec.recorder.state === "recording") rec.recorder.stop();
  }

  function discardRecording() {
    if (rec.recorder && rec.recorder.state === "recording") {
      rec.recorder.onstop = null;
      rec.recorder.stop();
      rec.stream?.getTracks().forEach((t) => t.stop());
    }
    clearInterval(rec.tick);
    if (rec.url) URL.revokeObjectURL(rec.url);
    rec.blob = null; rec.url = null; rec.chunks = [];
    $("#recPreview").removeAttribute("src");
    renderRecUI("idle");
  }

  /* ========== 招待コードの履歴・責任者画面 ========== */
  function fmtDate(iso, withTime = false) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (isNaN(d)) return "—";
    const date = `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
    return withTime ? `${date} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}` : date;
  }

  // 「出題する質問」の選択肢(標準 / 取り込んだ招待コードごと)
  function renderSourceOptions() {
    const sel = $("#source");
    if (!sel) return;
    const packs = new Map();
    state.userQuestions.forEach((q) => { if (q.source_code_id) packs.set(q.source_code_id, 0); });
    state.redemptions.forEach((r) => { if (packs.has(r.code_id)) packs.set(r.code_id, r.pack_name); });
    let n = 0;
    sel.innerHTML = `<option value="default">標準の質問(自分で追加した質問を含む)</option>` +
      [...packs].map(([id, name]) => `<option value="${esc(id)}">${esc(name || "招待コードの質問 " + (++n))}(招待コード)</option>`).join("");
    sel.value = activeSource();
    sel.closest("label").hidden = packs.size === 0;   // 招待コードを使っていなければ、選択欄は出さない
  }

  async function loadRedemptions() {
    if (!(state.user && sb)) { state.redemptions = []; renderRedemptions(); return; }
    const { data, error } = await sb.from("invite_redemptions")
      .select("code_id,pack_name,question_count,created_at").order("created_at", { ascending: false });
    if (error) console.warn(error);
    state.redemptions = error ? [] : data;
    renderRedemptions();
    renderSourceOptions();
  }

  function renderRedemptions() {
    $("#redeemedList").innerHTML = state.redemptions.length
      ? state.redemptions.map((r) => `
        <li><span class="t">${esc(r.pack_name)}<small class="sub">${r.question_count}件の質問</small></span>
        <span class="num">${fmtDate(r.created_at)}</span></li>`).join("")
      : `<li class="empty">まだ使用していません。</li>`;
  }

  // 責任者かどうかを確認する(責任者でなければ「責任者」タブは出ない)
  async function refreshAdmin() {
    state.isAdmin = false; state.adminChecked = false;
    if (state.user && sb) {
      const { data, error } = await sb.rpc("is_admin");
      state.isAdmin = !error && data === true;
    }
    state.adminChecked = true;
    renderAccount();
  }

  async function loadAdmin() {
    if (!(sb && state.isAdmin)) return;
    $("#adminMsg").textContent = "読み込み中…";
    const { data, error } = await sb.rpc("admin_user_overview");
    if (error) { console.warn(error); $("#adminMsg").textContent = "読み込みに失敗しました。"; return; }
    state.adminRows = data || [];
    $("#adminMsg").textContent = "";
    renderAdmin();
    await loadTargets();
    await loadPacks();
    renderMaintAdmin(); renderAnnAdmin();
  }

  /* ----- 質問セット・音声ファイル・招待コードの管理(責任者) ----- */
  const PACK_BUCKET = "pack-audio";
  const PACK_ERR = { duplicate_code: "このコードはすでにあります。別のコードにしてください。", bad_code: "コードは、英数字・ハイフン・アンダーバーの4〜64文字にしてください。", forbidden: "責任者だけが操作できます。" };
  const packMsg = (t) => { $("#packMsg").textContent = t; };
  const rpcErr = (e) => PACK_ERR[(e.message || "").replace(/^.*?(duplicate_code|bad_code|forbidden).*$/, "$1")] || "操作に失敗しました。(Supabaseで step8 のSQLを実行済みか確認してください)";

  async function loadPacks() {
    if (!(sb && state.isAdmin) || !$("#packSel")) return;
    const { data, error } = await sb.rpc("admin_list_packs");
    if (error) { console.warn(error); packMsg("質問セットの読み込みに失敗しました。(Supabaseで step8 のSQLを実行済みか確認してください)"); return; }
    state.adminPacks = data || [];
    const sel = $("#packSel"), keep = sel.value;
    sel.innerHTML = state.adminPacks.length
      ? state.adminPacks.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}(${p.question_count}問)</option>`).join("")
      : `<option value="">まだ質問セットがありません</option>`;
    if (keep && state.adminPacks.some((p) => p.id === keep)) sel.value = keep;
    await loadPackBody();
  }

  async function loadPackBody() {
    const id = $("#packSel").value;
    $("#packBody").hidden = !id;
    if (!id) return;
    const { data, error } = await sb.rpc("admin_list_pack_questions", { p_pack: id });
    if (error) { console.warn(error); packMsg("質問の読み込みに失敗しました。"); return; }
    state.packQs = data || [];
    renderPackBody();
  }

  function renderPackBody() {
    const id = $("#packSel").value;
    // 招待コード
    const codes = state.adminCodes.filter((c) => c.pack_id === id);
    $("#packCodes").innerHTML = codes.length ? codes.map((c) => `
      <li><p class="aemail"><code>${esc(c.code)}</code>${c.active ? "" : "(停止中)"}</p>
        <dl class="adl"><dt>使用</dt><dd>${c.used}人${c.max_uses ? ` / 上限${c.max_uses}人` : "(上限なし)"}</dd>
        <dt>期限</dt><dd>${c.expires_at ? fmtDate(c.expires_at) : "なし"}</dd></dl>
        <button type="button" class="ghost" data-code-toggle="${esc(c.id)}" data-active="${c.active ? "1" : "0"}">${c.active ? "このコードを停止する" : "このコードを再開する"}</button></li>`).join("")
      : `<li class="empty">このセットの招待コードは、まだありません。</li>`;

    // 質問(親子の順に並べる)
    const qs = state.packQs, byParent = new Map();
    qs.forEach((q) => { const k = q.parent_pack_id || ""; (byParent.get(k) || byParent.set(k, []).get(k)).push(q); });
    const defTitle = new Map(defaults().map((d) => [d.id, d.title]));
    const rows = [];
    const walk = (pid, depth) => (byParent.get(pid) || []).forEach((q) => { rows.push({ q, depth }); walk(q.id, depth + 1); });
    walk("", 0);
    $("#packQs").innerHTML = rows.length ? rows.map(({ q, depth }) => `
      <li style="margin-left:${Math.min(depth, 4) * 12}px">
        <p class="aemail">${esc(q.title)}${q.audio_path ? '<span class="badge-ok">音声あり</span>' : '<span class="badge-tts">自動音声</span>'}</p>
        ${q.parent_default_id ? `<p class="tgt-status">標準の質問「${esc(defTitle.get(q.parent_default_id) || q.parent_default_id)}」の深掘り</p>` : ""}
        <button type="button" class="ghost del" data-pq-del="${esc(q.id)}">削除</button></li>`).join("")
      : `<li class="empty">このセットには、まだ質問がありません。</li>`;

    // 深掘りの元(親)の選択肢
    $("#pqParent").innerHTML = `<option value="">なし(最初に出る質問)</option>` +
      (rows.length ? `<optgroup label="このセットの質問">${rows.map(({ q, depth }) => `<option value="p:${esc(q.id)}">${"　".repeat(depth)}${esc(q.title)}</option>`).join("")}</optgroup>` : "") +
      `<optgroup label="標準の質問">${defaults().map((d) => `<option value="d:${esc(d.id)}">${esc(d.title)}</option>`).join("")}</optgroup>`;
  }

  const randomCode = () => {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789", buf = new Uint8Array(8);
    crypto.getRandomValues(buf);
    const s = [...buf].map((b) => chars[b % chars.length]).join("");
    return s.slice(0, 4) + "-" + s.slice(4);
  };

  function bindPackUI() {
    $("#packSel").onchange = loadPackBody;
    $("#packCreateBtn").onclick = async () => {
      const name = $("#packName").value.trim();
      if (!name) { packMsg("セットの名前を入力してください。"); return; }
      const { data, error } = await sb.rpc("admin_create_pack", { p_name: name, p_description: $("#packDesc").value.trim() });
      if (error) { console.warn(error); packMsg(rpcErr(error)); return; }
      $("#packName").value = ""; $("#packDesc").value = "";
      packMsg(`「${name}」を作りました。質問と招待コードを追加してください。`);
      await loadPacks();
      $("#packSel").value = data; await loadPackBody();
    };

    $("#codeGen").onclick = () => { $("#codeText").value = randomCode(); };
    $("#codeForm").onsubmit = async (e) => {
      e.preventDefault();
      const max = $("#codeMax").value ? parseInt($("#codeMax").value, 10) : null;
      const exp = $("#codeExp").value ? new Date($("#codeExp").value + "T23:59:59+09:00").toISOString() : null;
      const { error } = await sb.rpc("admin_create_code", { p_pack: $("#packSel").value, p_code: $("#codeText").value.trim(), p_max_uses: max, p_expires: exp });
      if (error) { console.warn(error); packMsg(rpcErr(error)); return; }
      packMsg(`招待コード「${$("#codeText").value.trim()}」を発行しました。`);
      $("#codeForm").reset();
      await loadTargets(); renderPackBody();
    };
    $("#packCodes").onclick = async (e) => {
      const b = e.target.closest("button[data-code-toggle]");
      if (!b) return;
      const { error } = await sb.rpc("admin_set_code_active", { p_id: b.dataset.codeToggle, p_active: b.dataset.active !== "1" });
      if (error) { packMsg(rpcErr(error)); return; }
      await loadTargets(); renderPackBody();
    };

    $("#pqForm").onsubmit = async (e) => {
      e.preventDefault();
      const pack = $("#packSel").value, title = $("#pqTitle").value.trim();
      if (!pack || !title) return;
      const file = $("#pqFile").files[0];
      let path = null;
      if (file) {
        const ext = (file.name.split(".").pop() || "").toLowerCase();
        if (!MIME_BY_EXT[ext]) { packMsg("音声ファイルは mp3 / m4a / wav / ogg / aac / webm にしてください。"); return; }
        if (file.size > MAX_FILE) { packMsg("ファイルが大きすぎます(10MBまで)。"); return; }
        const uid = crypto.randomUUID ? crypto.randomUUID() : Date.now() + "-" + Math.random().toString(36).slice(2);
        path = `${pack}/${uid}.${ext}`;
      }
      const pv = $("#pqParent").value;
      const maxSort = state.packQs.reduce((m, q) => Math.max(m, q.sort_order), 0);
      const btn = $("#pqBtn"); btn.disabled = true; packMsg("追加しています…");
      try {
        if (file) {
          const up = await sb.storage.from(PACK_BUCKET).upload(path, file, { contentType: MIME_BY_EXT[path.split(".").pop()], upsert: false });
          if (up.error) { console.warn(up.error); packMsg("音声のアップロードに失敗しました。"); return; }
        }
        const { error } = await sb.rpc("admin_add_pack_question", {
          p_pack: pack, p_title: title, p_audio_path: path,
          p_parent_pack: pv.startsWith("p:") ? pv.slice(2) : null,
          p_parent_default: pv.startsWith("d:") ? pv.slice(2) : null,
          p_sort: maxSort + 10
        });
        if (error) {
          console.warn(error);
          if (path) await sb.storage.from(PACK_BUCKET).remove([path]);   // 登録に失敗したら、アップロードした音声も消す
          packMsg(rpcErr(error)); return;
        }
        $("#pqForm").reset();
        packMsg(`「${title}」を追加しました。${file ? "" : "(音声なし: 自動音声で読み上げられます)"}コードを使用済みの人には、次のログイン時に届きます。`);
        await loadPacks();
      } finally { btn.disabled = false; }
    };

    $("#packQs").onclick = async (e) => {
      const b = e.target.closest("button[data-pq-del]");
      if (!b) return;
      if (!confirm("この質問(と、その深掘り質問)を、セットから削除します。すでに届いた人の「自分の質問」からも消えます。よろしいですか?")) return;
      const { data, error } = await sb.rpc("admin_delete_pack_question", { p_id: b.dataset.pqDel });
      if (error) { console.warn(error); packMsg(rpcErr(error)); return; }
      if (data && data.length) await sb.storage.from(PACK_BUCKET).remove(data);
      packMsg("削除しました。");
      await loadPacks();
    };
  }

  /* ----- 招待コードの送り先(責任者) ----- */
  async function loadTargets() {
    if (!(sb && state.isAdmin)) return;
    const [c, t] = await Promise.all([sb.rpc("admin_list_codes"), sb.rpc("admin_list_targets")]);
    if (c.error || t.error) {
      console.warn(c.error || t.error);
      $("#tgtMsg").textContent = "送り先の読み込みに失敗しました。(Supabaseで step7 のSQLを実行済みか確認してください)";
      return;
    }
    state.adminCodes = c.data || [];
    state.adminTargets = t.data || [];
    const sel = $("#tgtCode"), keep = sel.value;
    sel.innerHTML = state.adminCodes.length
      ? state.adminCodes.map((x) => `<option value="${esc(x.id)}">${esc(x.code)} — ${esc(x.pack_name)}${x.active ? "" : "(停止中)"}</option>`).join("")
      : `<option value="">招待コードがありません(先にSQLで作成してください)</option>`;
    if (keep) sel.value = keep;
    renderTargets();
  }

  function renderTargets() {
    $("#tgtList").innerHTML = state.adminTargets.length ? state.adminTargets.map((t) => {
      const status = !t.matched_at ? "未登録(一致するアカウントなし)"
        : t.redeemed ? `使用済み(${esc(t.matched_email || "")})`
        : t.seen_at ? `通知を確認済み(${esc(t.matched_email || "")}・${fmtDate(t.matched_at)})`
        : `一致して通知中(${esc(t.matched_email || "")}・${fmtDate(t.matched_at)})`;
      return `<li>
        <p class="aemail">${esc(t.family_kanji)} ${esc(t.given_kanji)}<small class="sub">${esc(t.family_kana)} ${esc(t.given_kana)}</small></p>
        <dl class="adl"><dt>招待コード</dt><dd>${esc(t.code)}(${esc(t.pack_name)})</dd>
        <dt>状態</dt><dd class="tgt-status">${status}</dd></dl>
        <button type="button" class="ghost del" data-tgt="${esc(t.id)}">この送り先を削除</button></li>`;
    }).join("") : `<li class="empty">まだ送り先がありません。</li>`;
  }

  async function addTargets(rows) {
    const code_id = $("#tgtCode").value;
    if (!code_id) { $("#tgtMsg").textContent = "送る招待コードを選んでください。"; return false; }
    const { data, error } = await sb.rpc("admin_add_targets", { p_rows: rows.map((r) => ({ ...r, code_id })) });
    if (error) { console.warn(error); $("#tgtMsg").textContent = "追加に失敗しました。"; return false; }
    const skipped = rows.length - data;
    $("#tgtMsg").textContent = `${data}件を追加しました。${skipped ? `(同じ氏名・同じコードの${skipped}件は、すでにあるため追加しませんでした)` : ""}`;
    await loadTargets();
    return true;
  }

  function bindTargetUI() {
    $("#tgtForm").onsubmit = async (e) => {
      e.preventDefault();
      const nm = parseName($("#tgtFamKanji").value, $("#tgtGivKanji").value, $("#tgtFamKana").value, $("#tgtGivKana").value);
      if (nm.error) { $("#tgtMsg").textContent = nm.error; return; }
      if (await addTargets([nm.data])) $("#tgtForm").querySelectorAll(".namegrid input").forEach((i) => (i.value = ""));
    };
    $("#tgtCsvBtn").onclick = async () => {
      const lines = $("#tgtCsv").value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const rows = [], errs = [];
      lines.forEach((l, i) => {
        const p = l.split(/[,、\t]/);
        const nm = p.length === 4 ? parseName(...p) : { error: "「姓,名,セイ,メイ」の4項目にしてください。" };
        if (nm.error) errs.push(`${i + 1}行目: ${nm.error}`); else rows.push(nm.data);
      });
      if (errs.length) { $("#tgtMsg").textContent = errs.slice(0, 3).join(" / ") + (errs.length > 3 ? ` ほか${errs.length - 3}件` : "") + " — 修正してもう一度押してください。"; return; }
      if (!rows.length) { $("#tgtMsg").textContent = "追加する行がありません。"; return; }
      if (await addTargets(rows)) $("#tgtCsv").value = "";
    };
    $("#tgtList").onclick = async (e) => {
      const b = e.target.closest("button[data-tgt]");
      if (!b || !confirm("この送り先を削除します。よろしいですか?(すでに通知済みの人の表示も消えます)")) return;
      const { error } = await sb.rpc("admin_delete_target", { p_id: b.dataset.tgt });
      $("#tgtMsg").textContent = error ? "削除に失敗しました。" : "削除しました。";
      await loadTargets();
    };
  }

  function renderAdmin() {
    const rows = state.adminRows;
    const now = Date.now(), week = 7 * 86400 * 1000;
    const within = (iso) => iso && now - new Date(iso).getTime() < week;
    $("#adminSummary").innerHTML = [
      ["登録アカウント", rows.length],
      ["7日以内にログイン", rows.filter((r) => within(r.last_login_at)).length],
      ["7日以内に練習", rows.filter((r) => within(r.last_answer_at)).length],
      ["回答の合計回数", rows.reduce((sum, r) => sum + Number(r.answer_count), 0)]
    ].map(([k, v]) => `<div class="stat"><b>${v}</b><span>${k}</span></div>`).join("");

    const q = $("#adminSearch").value.trim().toLowerCase();
    const list = rows.filter((r) => !q || (r.account_email || "").toLowerCase().includes(q)
      || (r.full_name || "").includes(q) || (r.full_name_kana || "").includes(q));
    $("#adminList").innerHTML = list.length ? list.map((r) => `
      <li>
        <p class="aemail">${esc(r.account_email || "(メールなし)")}</p>
        <dl class="adl">
          <dt>お名前</dt><dd>${r.full_name ? `${esc(r.full_name)}(${esc(r.full_name_kana || "")})` : "未登録"}</dd>
          <dt>登録日</dt><dd>${fmtDate(r.joined_at)}</dd>
          <dt>最終ログイン</dt><dd>${fmtDate(r.last_login_at, true)}</dd>
          <dt>規約への同意</dt><dd>${r.terms_version ? `済(版 ${esc(r.terms_version)})` : "未同意"}</dd>
          <dt>回答回数</dt><dd>${r.answer_count}回${r.avg_seconds != null ? `(平均 ${fmt(Number(r.avg_seconds))})` : ""}</dd>
          <dt>最後の練習</dt><dd>${fmtDate(r.last_answer_at, true)}</dd>
          <dt>自分の質問</dt><dd>${r.own_questions}件</dd>
          <dt>招待コード</dt><dd>${r.packs_used ? esc(r.packs_used) : "なし"}</dd>
        </dl>
      </li>`).join("") : `<li class="empty">該当するアカウントがありません。</li>`;
  }

  /* ========== 氏名(漢字 + カタカナ) ========== */
  const normText = (s) => String(s || "").normalize("NFKC").replace(/\s+/g, "");
  const toKatakana = (s) => normText(s).replace(/[\u3041-\u3096]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
  const KANJI_OK = /^[\u3400-\u9FFF\uF900-\uFAFF々〆ヶぁ-んァ-ヶー]{1,20}$/;
  const KANA_OK = /^[ァ-ヶー]{1,30}$/;
  // 4つの入力を検査して、保存する形に整える。問題があれば error を返す
  function parseName(fk, gk, fkana, gkana) {
    const d = { family_kanji: normText(fk), given_kanji: normText(gk), family_kana: toKatakana(fkana), given_kana: toKatakana(gkana) };
    if (!d.family_kanji || !d.given_kanji) return { error: "姓と名を、漢字で入力してください。" };
    if (!KANJI_OK.test(d.family_kanji) || !KANJI_OK.test(d.given_kanji)) return { error: "姓・名は、漢字(20文字以内)で入力してください。" };
    if (!d.family_kana || !d.given_kana) return { error: "セイとメイを、カタカナで入力してください。" };
    if (!KANA_OK.test(d.family_kana) || !KANA_OK.test(d.given_kana)) return { error: "セイ・メイは、カタカナで入力してください。" };
    return { data: d };
  }

  /* ========== 氏名が一致した人への、招待コードの通知 ========== */
  async function loadNotices() {
    state.notices = [];
    if (state.user && sb) {
      try {
        await sb.rpc("claim_name_invites");   // 氏名が送り先と一致していれば、ここでひもづく(ログインのたびに確認)
        const { data, error } = await sb.rpc("my_invite_notices");
        if (error) console.warn(error); else state.notices = data || [];
      } catch (e) { console.warn(e); }
    }
    renderNotices();
  }

  function renderNotices() {
    const unseen = state.notices.filter((n) => !n.seen_at);
    const box = $("#inviteNotice");
    if (!box || !$("#sentBox")) return;     // index.html が古い場合でも止まらないように
    box.hidden = !unseen.length;
    box.innerHTML = unseen.map((n) => `
      <p>招待コードが届きました:「${esc(n.pack_name)}」</p>
      <div class="row"><code>${esc(n.code)}</code>
        <button type="button" class="primary" data-act="use" data-code="${esc(n.code)}">設定で使う</button>
        <button type="button" class="ghost" data-act="later">あとで</button></div>`).join("");
    $("#sentBox").hidden = !state.notices.length;
    $("#sentCodes").innerHTML = state.notices.map((n) => `
      <li><span class="t">「${esc(n.pack_name)}」</span><code>${esc(n.code)}</code>
        <button type="button" class="ghost" data-act="use" data-code="${esc(n.code)}">入力欄に入れる</button></li>`).join("");
  }

  async function markNoticesSeen() {
    state.notices.forEach((n) => { n.seen_at = n.seen_at || new Date().toISOString(); });
    renderNotices();
    if (sb) { try { await sb.rpc("mark_invite_notices_seen"); } catch (e) { console.warn(e); } }
  }

  function onNoticeClick(e) {
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    if (btn.dataset.act === "use") {
      switchTab("account");
      $("#inviteCode").value = btn.dataset.code;
      $("#inviteCode").scrollIntoView({ block: "center" });
      $("#inviteCode").focus();
    }
    markNoticesSeen();
  }

  /* ========== ログイン(Supabase) ========== */
  function authError(err) {
    const m = err.message || "";
    if (m.includes("Invalid login credentials")) return "メールアドレスまたはパスワードが違います。";
    if (m.includes("already registered")) return "このメールアドレスは登録済みです。ログインしてください。";
    if (m.includes("Email not confirmed")) return "確認メールのリンクを開いてから、ログインしてください。";
    if (m.includes("at least 6")) return "パスワードは6文字以上にしてください。";
    if (m.toLowerCase().includes("rate limit")) return "短時間に試行しすぎです。少し待ってからやり直してください。";
    if (m.includes("different from the old")) return "現在と同じパスワードは使えません。";
    if (/weak|pwned|easy to guess/i.test(m)) return "このパスワードは推測されやすいため使えません。別のものにしてください。";
    return `エラー: ${m}`;
  }

  const hasAgreed = (u) => u?.user_metadata?.terms_version === TERMS_VERSION;

  // ログイン状態に応じて画面を切り替える(ログイン+規約同意済みの時だけ、アプリ本体を開ける)
  function renderAccount() {
    const ready = !sb || state.authReady;
    const agreed = !!state.user && hasAgreed(state.user);
    const locked = !agreed;

    $("#accountLoading").hidden = ready;
    $("#accountSetup").hidden = !!sb;
    $("#accountOut").hidden = !ready || !sb || !!state.user;
    $("#accountConsent").hidden = !ready || !state.user || agreed;
    $("#accountIn").hidden = !ready || !agreed;
    document.querySelector('.tab[data-tab="admin"]').hidden = !(agreed && state.isAdmin);

    if (agreed) {
      $("#accountEmail").textContent = state.user.email;
      const m = state.user.user_metadata || {};
      if ($("#accountName")) $("#accountName").textContent = m.family_kanji
        ? `${m.family_kanji} ${m.given_kanji}(${m.family_kana} ${m.given_kana})` : "未登録";
      $("#accountCreated").textContent = fmtDate(state.user.created_at);
      const md = state.user.user_metadata || {};
      $("#accountTerms").textContent = md.terms_accepted_at
        ? `${fmtDate(md.terms_accepted_at)} に同意(版 ${md.terms_version})` : "同意済み";
      const n = state.local.length;
      $("#migrateBtn").hidden = n === 0;
      $("#migrateBtn").textContent = `この端末の記録 ${n}件をアカウントに移す`;
    }

    const wasLocked = document.body.classList.contains("locked");
    document.body.classList.toggle("locked", locked);
    if (locked) {
      // ログアウト時などは、再生・計測を止めて初期状態に戻す
      stopAudio(); resetTimer();
      discardRecording();
      clearAnswerData();
      state.current = null;
      setPhase("idle");
      switchTab("account");
    } else if (wasLocked) {
      switchTab("practice");
    }
    if (!locked) maybeTutorial();
    applyMaintenance();
  }

  /* ========== 初回ログイン時の使い方ガイド ========== */
  const TUTORIAL = [
    { tab: "practice", title: "ようこそ", body: "「セルフ面接練習」は、面接の質問を音声で聞き、声に出して答える練習ができるアプリです。ここから、使い方を1分ほどで説明します。" },
    { tab: "practice", title: "練習する", body: "「練習」画面で、モード(練習・本番・面接試験)と、出題の順番(ランダム・順番・選んだ質問)を、別々に選べます。スタートを押すと、質問が音声で流れます。質問を聞いたら、声に出して答えてください。「選んだ質問」は、質問一覧でチェックした質問を、すべて出題します。" },
    { tab: "practice", title: "目標時間・苦手・本番モード", body: "質問ごとに目標時間を決めると、超えたときにタイマーが色づきます(質問一覧の ⚙ から設定)。「苦手な質問を多めに出す」をオンにすると、時間が長い質問や、照合の一致率が低い質問を、もう一度出します。モードの「本番モード」は、質問文を隠し、聞き返しなしで、制限時間つきで練習します。" },
    { tab: "list", title: "質問一覧と原稿", body: "「質問一覧」では、自分の質問を追加できます。各質問の「原稿」ボタンから、暗記したい回答の文章を登録できます。原稿はあなたのアカウントにだけ保存されます。" },
    { tab: "account", title: "回答を録音して聞き返す", body: "「設定」で録音をオンにすると、回答が録音され、終了後にまとめて聞き返せます。録音はこの端末のメモリにだけ置かれ、聞き返し画面を閉じると削除されます。" },
    { tab: "account", title: "AIで暗記を確認(ベータ版)", body: "原稿を登録した質問は、聞き返し画面で「原稿と照合する」を押すと、AIが録音を文字にして、原稿と比べます。音声は端末の外へ送られません。AIは完全ではなく、聞き間違いもあるため、結果は目安です。スマホでは、base の利用をおすすめします。" },
    { tab: "practice", title: "面接試験モード(ベータ版)", body: "モードの「面接試験モード」では、回答をAIが聞き取り、内容に合わせた深掘りの質問をします。深掘りの回数は、ランダムです。音声は端末の外へ出ませんが、文字に起こした「文章」は、外部のAIへ送られます。録音の保存や聞き返しはありません。" },
    { tab: "account", title: "招待コード", body: "招待コードをお持ちの方は、「設定」から入力すると、追加の質問を受け取れます。招待コードの質問は、標準の質問とは別に出題されます。" },
    { tab: "history", title: "記録", body: "回答にかかった時間は、「記録」画面に残ります。練習のたびに見直して、回答の長さを整えてください。" },
  ];
  const tut = { i: 0, shown: false };
  function tutorialSeen() {
    const u = state.user; if (!u) return true;
    if (u.user_metadata?.tutorial_done) return true;
    try { return localStorage.getItem("si_tut_" + u.id) === "1"; } catch (_) { return false; }
  }
  function maybeTutorial() {
    if (tut.shown || !state.user || !$("#tutorial") || tutorialSeen()) return;
    tut.shown = true; openTutorial(0);
  }
  function openTutorial(i) {
    tut.i = i; const s = TUTORIAL[i], last = i === TUTORIAL.length - 1;
    $("#tutorial").hidden = false;
    $("#tutStep").textContent = `${i + 1} / ${TUTORIAL.length}`;
    $("#tutTitle").textContent = s.title; $("#tutBody").textContent = s.body;
    $("#tutBack").hidden = i === 0; $("#tutSkip").hidden = last;
    $("#tutNext").textContent = last ? "はじめる" : "次へ";
    $("#tutDots").innerHTML = TUTORIAL.map((_, k) => `<span class="${k === i ? "on" : ""}"></span>`).join("");
    switchTab(s.tab);
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("tut-hl", t.dataset.tab === s.tab));
    $("#tutNext").focus();
  }
  async function closeTutorial(markDone) {
    $("#tutorial").hidden = true;
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("tut-hl"));
    switchTab("practice");
    if (!markDone || !state.user) return;
    try { localStorage.setItem("si_tut_" + state.user.id, "1"); } catch (_) {}
    try { await sb.auth.updateUser({ data: { tutorial_done: true } }); } catch (e) { console.warn(e); }
  }
  function bindTutorialUI() {
    if (!$("#tutorial")) return;
    $("#tutNext").onclick = () => { if (tut.i >= TUTORIAL.length - 1) closeTutorial(true); else openTutorial(tut.i + 1); };
    $("#tutBack").onclick = () => { if (tut.i > 0) openTutorial(tut.i - 1); };
    $("#tutSkip").onclick = () => closeTutorial(true);
    if ($("#tutReopen")) $("#tutReopen").onclick = () => openTutorial(0);
  }

  // 表示する記録を、ログイン状態に合わせて読み込み直す
  // 使用済みの招待コードのセットに、あとから追加された質問を受け取る
  async function syncPacks() {
    if (!(state.user && sb)) return;
    try {
      const { data, error } = await sb.rpc("sync_my_packs");
      if (error) { console.warn(error); return; }
      if (data?.added) notify(`招待コードのセットに追加された質問${data.added}件を、「自分の質問」に追加しました`);
      else if (data?.pending) notify(`質問の上限(${MAX_QUESTIONS}件)のため、追加された質問${data.pending}件を受け取れていません。不要な質問を削除してください`);
    } catch (e) { console.warn(e); }
  }

  async function refreshHistory() {
    await syncPacks();
    await refreshQuestions();
    await loadScripts();
    await loadMeta();
    await Promise.all([refreshAdmin(), loadRedemptions()]);
    await loadNotices();
    await loadAnnouncements();
    if (state.user && sb) {
      const { data, error } = await sb.from("answers")
        .select("question_id,title,seconds,created_at")
        .order("created_at", { ascending: true })
        .limit(1000);
      if (error) { console.warn(error); notify("記録の読み込みに失敗しました"); state.history = []; }
      else state.history = data.map((r) => ({ ...r, seconds: Number(r.seconds) }));
    } else {
      state.history = state.local;
    }
    renderHistory();
    renderAccount();
  }

  async function initAuth() {
    renderAccount();
    if (!sb) return;
    loadStatus(); startStatusPolling();
    try {
      const { data } = await sb.auth.getSession();
      state.user = data.session?.user ?? null;
    } catch (e) {
      console.warn(e);
    }
    state.authReady = true;
    sb.auth.onAuthStateChange((_event, session) => {
      const u = session?.user ?? null;
      const sameUser = (u?.id ?? null) === (state.user?.id ?? null);
      state.user = u;
      // コールバック内で直接 Supabase を呼ばない
      setTimeout(sameUser ? renderAccount : refreshHistory, 0);
    });
    await refreshHistory();
  }

  function bindAuthUI() {
    const msg = (t) => { $("#authMsg").textContent = t; };
    const creds = () => ({ email: $("#email").value.trim(), password: $("#password").value });

    $("#authForm").onsubmit = async (e) => {
      e.preventDefault();
      if (!sb) return;
      msg("ログインしています…");
      const { error } = await sb.auth.signInWithPassword(creds());
      msg(error ? authError(error) : "ログインしました。");
      if (!error) $("#password").value = "";
    };

    $("#signupBtn").onclick = async () => {
      if (!sb) return;
      const { email, password } = creds();
      if (!$("#agree").checked) { msg("新規登録には、利用規約への同意が必要です。"); return; }
      if (!email || password.length < 6) { msg("メールアドレスと、6文字以上のパスワードを入力してください。"); return; }
      const nm = parseName($("#famKanji").value, $("#givKanji").value, $("#famKana").value, $("#givKana").value);
      if (nm.error) { msg(nm.error); return; }
      msg("登録しています…");
      const { data, error } = await sb.auth.signUp({
        email, password,
        options: {
          emailRedirectTo: location.origin + location.pathname,
          data: { ...nm.data, terms_version: TERMS_VERSION, terms_accepted_at: new Date().toISOString() }
        }
      });
      if (error) msg(authError(error));
      else if (data.session) msg("登録しました。ログインしています。");
      else msg("確認メールを送信しました。メール内のリンクを開いてから、ログインしてください。");
    };

    $("#agree").onchange = (e) => { $("#signupBtn").disabled = !e.target.checked; };

    // 規約に未同意のユーザー(規約追加前に登録した人・規約改定後)の同意画面
    $("#consentAgree").onchange = (e) => { $("#consentBtn").disabled = !e.target.checked; };
    $("#consentBtn").onclick = async () => {
      if (!sb || !$("#consentAgree").checked) return;
      const { data, error } = await sb.auth.updateUser({
        data: { terms_version: TERMS_VERSION, terms_accepted_at: new Date().toISOString() }
      });
      if (error) { msg("同意の記録に失敗しました。通信状況を確認してください。"); return; }
      state.user = data.user;
      msg("利用規約への同意を記録しました。");
      await refreshHistory();
    };
    $("#consentLogout").onclick = async () => { await sb.auth.signOut(); };

    // パスワード変更(現在のパスワードで本人確認してから変更する)
    $("#pwForm").onsubmit = async (e) => {
      e.preventDefault();
      const pm = (t) => { $("#pwMsg").textContent = t; };
      if (!sb || !state.user) return;
      const cur = $("#pwCur").value, n1 = $("#pwNew").value, n2 = $("#pwNew2").value;
      if (n1.length < 6) return pm("新しいパスワードは6文字以上にしてください。");
      if (n1 !== n2) return pm("新しいパスワード(確認)が一致しません。");
      if (n1 === cur) return pm("現在と同じパスワードは使えません。");
      const btn = $("#pwBtn");
      btn.disabled = true;
      try {
        pm("確認しています…");
        const chk = await sb.auth.signInWithPassword({ email: state.user.email, password: cur });
        if (chk.error) return pm("現在のパスワードが違います。");
        const { error } = await sb.auth.updateUser({ password: n1 });
        if (error) return pm(authError(error));
        $("#pwForm").reset();
        pm("パスワードを変更しました。");
      } finally {
        btn.disabled = false;
      }
    };

    // 招待コードの使用
    const INVITE_ERR = {
      invalid_code: "招待コードが正しくないか、無効になっています。",
      already_redeemed: "このコードは、このアカウントですでに使用済みです。",
      code_exhausted: "このコードは、利用できる人数の上限に達しました。",
      empty_pack: "このコードには、まだ質問が登録されていません。",
      too_many_attempts: "失敗が続いたため、しばらく入力できません。10分ほど待ってからやり直してください。",
      not_authenticated: "ログインし直してください。"
    };
    if ($("#inviteNotice")) $("#inviteNotice").onclick = onNoticeClick;
    if ($("#sentCodes")) $("#sentCodes").onclick = onNoticeClick;
    $("#inviteForm").onsubmit = async (e) => {
      e.preventDefault();
      const im = (t) => { $("#inviteMsg").textContent = t; };
      if (!sb || !state.user) return;
      const code = $("#inviteCode").value.trim();
      if (!code) return im("招待コードを入力してください。");
      if (!confirm("この招待コードを使用します。\n同じコードは、このアカウントでは二度と使えません。よろしいですか?")) return;
      const btn = $("#inviteBtn");
      btn.disabled = true;
      im("確認しています…");
      try {
        const { data, error } = await sb.rpc("redeem_invite_code", { p_code: code });
        if (error) {
          console.warn(error);
          return im("通信に失敗しました。(Supabaseで step6 のSQLを実行済みか確認してください)");
        }
        if (!data?.ok) {
          if (data?.error === "limit") {
            return im(`質問の上限(${data.max}件)を超えるため取り込めません。このセットは${data.needed}件で、あと${data.remaining}件まで追加できます。不要な自作質問を削除してから、もう一度お試しください。`);
          }
          return im(INVITE_ERR[data?.error] || "招待コードを使用できませんでした。");
        }
        $("#inviteForm").reset();
        im(`「${data.pack_name}」の質問${data.count}件を追加しました。「質問一覧」の「自分の質問」から使えます。`);
        await refreshQuestions();
        await loadRedemptions();
        await loadNotices();     // 使ったコードは、届いているコードの一覧から消える
      } finally {
        btn.disabled = false;
      }
    };

    $("#logoutBtn").onclick = async () => {
      await sb.auth.signOut();
      msg("ログアウトしました。");
    };

    $("#migrateBtn").onclick = async () => {
      if (!sb || !state.user || !state.local.length) return;
      const rows = state.local.map((r) => ({
        question_id: r.question_id, title: r.title, seconds: r.seconds,
        mode: r.mode ?? null, created_at: r.created_at
      }));
      const { error } = await sb.from("answers").insert(rows);
      if (error) { msg("移行に失敗しました。通信状況を確認してください。"); return; }
      state.local = [];
      saveJSON(LS_HISTORY, []);
      msg(`${rows.length}件の記録をアカウントに移しました。`);
      await refreshHistory();
    };
  }

  /* ========== 面接試験モード: 回答を聞き取り、AIがアドリブで深掘りする ==========
   * ・回答の音声は、この端末の中で文字に起こし、すぐ捨てる(録音の保存・聞き返しはしない)
   * ・外部のAIに送るのは、文字起こしの「文章」だけ(音声は送らない)
   * ・1つの質問につき、深掘りの回数は、ランダム(0〜2回) */
  const IV_FALLBACK = ["具体的なエピソードを、教えていただけますか?", "そのとき、どのような工夫をしましたか?", "なぜ、そのように考えたのですか?", "その経験から、何を学びましたか?", "もう少し詳しく、教えていただけますか?"];
  const ivFollowCount = () => { const r = Math.random(); return r < 0.35 ? 0 : r < 0.8 ? 1 : 2; };
  const ivSay = (t) => { state.ivStatus = t; if (state.phase === "thinking") $("#status").textContent = t; };
  const aiConsentKey = () => "si_ai_consent_" + (state.user ? state.user.id : "x");

  // 開始前: 外部AIへの文章の送信に、同意してもらう。AIモデル(文字起こし)を、先に読み込んでおく
  async function ivPrepare() {
    if (!(sb && state.user)) { notify("面接試験モードは、ログインして使います"); return false; }
    let ok = false; try { ok = localStorage.getItem(aiConsentKey()) === "1"; } catch (_) {}
    if (!ok) {
      if (!confirm("面接試験モードでは、あなたの回答を、この端末の中で文字に起こしたあと、その「文章」を、深掘り質問を作るために、外部のAIサービス(Anthropic)へ送信します。音声は、端末の外へ出ません。送信した文章は、運営者のサーバーには保存されません。\n\n続けますか?")) return false;
      try { localStorage.setItem(aiConsentKey(), "1"); } catch (_) {}
    }
    try {
      state.ivStatus = "文字起こしのAIを準備しています…"; $("#status").textContent = state.ivStatus;
      await loadModel((t) => { $("#status").textContent = t; });
    } catch (e) {
      if (e.cancel) { notify("AIの準備をキャンセルしました"); setPhase(state.phase); return false; }
      console.warn(e); notify("AIの準備に失敗しました: " + (e.message || e)); setPhase(state.phase); return false;
    }
    setPhase(state.phase);
    return true;
  }

  // 録音データを、文字にする(終わったら、音声データは残らない)
  async function ivTranscribe(blob, say) {
    if (!blob) return "";
    stt.busy = true;
    try {
      await loadModel(say);
      say("回答を文字に起こしています…");
      const data = preprocessAudio(await decode16k(blob));
      await new Promise((r) => setTimeout(r, 30));
      const out = await sttCall({ type: "run", audio: data }, [data.buffer]);
      if (IS_MOBILE) stt.model = "";
      const chunks = out.chunks && out.chunks.length ? out.chunks : [{ text: out.text || "" }];
      return cleanOutro(chunks, "").trim();
    } finally { stt.busy = false; }
  }

  // 深掘りの質問を、AIに作ってもらう。失敗しても止まらないよう、定型の質問に切り替える
  async function ivAsk(turn) {
    const last = turn.turns[turn.turns.length - 1];
    const fallback = () => {
      const left = IV_FALLBACK.filter((x) => !turn.used.includes(x));
      return (left.length ? left : IV_FALLBACK)[Math.floor(Math.random() * (left.length || IV_FALLBACK.length))];
    };
    try {
      const body = { question: turn.main.title, answer: last.a, history: turn.turns.slice(0, -1).map((t) => ({ q: t.q, a: t.a })) };
      if (turn.turns.length > 1) body.current_question = last.q;
      const res = await Promise.race([sb.functions.invoke("interview-followup", { body }), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 25000))]);
      if (res.error) {
        let reason = "";
        try { reason = (await res.error.context.json()).error; } catch (_) {}
        const msg = { limit: "今日のAIの利用回数の上限に達したため、定型の深掘りに切り替えます", disabled: "AIの深掘りは、現在停止中のため、定型の深掘りに切り替えます", maintenance: "メンテナンス中のため、定型の深掘りに切り替えます" }[reason];
        throw Object.assign(new Error(reason || "error"), { userMsg: msg });
      }
      if (res.data && res.data.skip) return null;        // 回答に沿った質問が作れない(無関係・聞き取り不良など)ときは、深掘りしない
      const q = res.data && res.data.question;
      if (!q) throw new Error("empty");
      return q;
    } catch (e) {
      console.warn("AIの深掘り:", e);
      if (!state.iv.warned) { state.iv.warned = true; notify(e.userMsg || "AIの深掘りを作れなかったため、定型の質問に切り替えます(Supabaseの設定を確認してください)"); }
      return fallback();
    }
  }

  function ivCommitTurn() {
    const t = state.iv && state.iv.turn;
    if (!t) return;
    if (t.turns.length) state.iv.log.push({ title: t.main.title, turns: t.turns });
    state.iv.turn = null;
  }

  // 「回答終了」を押した後の流れ: 録音を止める → 文字にする → (深掘りがあれば)AIが質問する → 次の回答へ
  async function ivAnswered(sec) {
    const iv = state.iv, run = iv.run, cur = state.current, turn = iv.turn;
    if (!turn || !cur) return;
    state.saving = true;
    let text = "";
    try {
      const blob = await stopAnswerRec();
      if (turn.turns.length === 0 && sec !== null) {                    // 回答時間は、最初の回答だけを記録する
        $("#timer").textContent = fmt(sec);
        await saveAnswer(turn.main, sec);
        try { renderStreak(); } catch (e) { console.warn(e); }
      }
      setPhase("thinking"); ivSay("回答を聞き取っています…");
      try { text = await ivTranscribe(blob, ivSay); }
      catch (e) { if (!e.cancel) { console.warn(e); notify("聞き取りに失敗しました: " + (e.message || e)); } }
      if (run !== state.iv.run) return;
      const usable = text.replace(/\s/g, "").length >= 6;
      turn.turns.push({ q: cur.title, a: text, sec: sec === null ? null : Math.round(sec) });
      if (turn.done < turn.n && usable) {
        ivSay("深掘りの質問を考えています…");
        const fq = await ivAsk(turn);
        if (run !== state.iv.run) return;
        if (fq) {
          turn.done++; turn.used.push(fq);
          play({ id: `ai:${run}:${turn.main.id}:${turn.done}`, title: fq, synthetic: true });
          return;
        }
        // fq が null: 回答に沿った質問が作れないので、この質問は、ここで終える
      }
      if (!usable) notify("うまく聞き取れませんでした。声の大きさや、マイクの位置を確認してください");
    } finally { state.saving = false; }
    ivCommitTurn();                                                      // この質問は、ここまで
    if (!hasMore()) { finishSession(); return; }
    setPhase("answered");
  }

  function openInterviewSummary() {
    const log = (state.iv && state.iv.log) || [];
    if (!log.length || !$("#ivDlg")) return;
    $("#ivList").innerHTML = log.map((m, i) => `<li><strong>${i + 1}. ${esc(m.title)}</strong>` + m.turns.map((t, k) =>
      `<div class="iv-turn"><span class="iv-q">${k === 0 ? "質問" : "深掘り"}: ${esc(t.q)}</span><span class="iv-a">${t.a ? esc(t.a) : "(聞き取れませんでした)"}</span>${t.sec != null ? `<small>回答時間 ${fmtT(t.sec)}</small>` : ""}</div>`).join("") + `</li>`).join("");
    $("#ivDlg").hidden = false;
  }
  function ivPlainText() {
    return ((state.iv && state.iv.log) || []).map((m, i) => `${i + 1}. ${m.title}\n` + m.turns.map((t, k) => `  ${k === 0 ? "質問" : "深掘り"}: ${t.q}\n  回答: ${t.a || "(聞き取れませんでした)"}`).join("\n")).join("\n\n");
  }
  function bindInterviewUI() {
    if (!$("#ivDlg")) return;
    $("#ivClose").onclick = () => { $("#ivDlg").hidden = true; $("#ivList").innerHTML = ""; if (state.iv) state.iv.log = []; };
    $("#ivCopy").onclick = async () => { try { await navigator.clipboard.writeText(ivPlainText()); notify("コピーしました"); } catch (_) { notify("コピーできませんでした"); } };
  }

  /* ========== アプリとしてインストール(PWA) ========== */
  let deferredInstall = null;
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferredInstall = e; renderInstall(); });
  window.addEventListener("appinstalled", () => { deferredInstall = null; renderInstall(); });
  function renderInstall() {
    const btn = $("#installBtn"), hint = $("#installHint"); if (!btn) return;
    const standalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone;
    btn.hidden = !deferredInstall || standalone;
    const ua = navigator.userAgent, ios = /iPhone|iPad|iPod/.test(ua);
    hint.textContent = standalone ? "アプリとして開いています。"
      : deferredInstall ? "インストールすると、デスクトップやスタートメニューから、アプリとして開けます。"
      : ios ? "iPhone / iPad は、Safari の共有ボタンから「ホーム画面に追加」を選んでください。"
      : "パソコンの Chrome / Edge では、アドレスバーの右側のインストールのアイコン、またはメニューの「アプリとしてインストール」から、インストールできます。(Safari や Firefox のパソコン版は、非対応です)";
  }
  function bindInstallUI() {
    if (!$("#installBtn")) return;
    $("#installBtn").onclick = async () => {
      if (!deferredInstall) return;
      deferredInstall.prompt();
      try { await deferredInstall.userChoice; } catch (_) {}
      deferredInstall = null; renderInstall();
    };
    renderInstall();
  }

  /* ========== Excelの問答集から、質問と原稿をまとめて取り込む ========== */
  const xl = { items: [] };
  const xlMsg = (t) => { $("#xlMsg").textContent = t; };
  // 取り込む内容の判定: 同じ質問文・同じ親の「自分の質問」があれば、原稿だけを更新する。なければ、質問を新しく作る
  function xlPlan() {
    const rows = [...document.querySelectorAll("#xlList li")];
    const ids = new Map(), plan = [];
    xl.items.forEach((it, i) => {
      const li = rows[i], on = li.querySelector("input[type=checkbox]").checked;
      const title = li.querySelector("input[type=text]").value.trim().slice(0, 200);
      const parentId = it.parent >= 0 ? ids.get(it.parent) ?? null : null;
      const exist = title ? state.userQuestions.find((q) => !q.imported && q.title === title && (q.parent_id || null) === (parentId || null)) : null;
      const id = exist ? exist.id : (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
      ids.set(i, on ? id : null);
      const same = exist && state.scripts.get(exist.id) === it.script;
      plan.push({ i, on: on && !!title, title, id, parentId, isNew: !exist, same: !!same, script: it.script });
    });
    return plan;
  }
  function xlRefresh() {
    const plan = xlPlan();
    document.querySelectorAll("#xlList li").forEach((li, i) => {
      const p = plan[i];
      li.querySelector(".xl-st").textContent = !p.on ? "取り込まない" : p.isNew ? "新規" : p.same ? "変更なし" : "原稿を更新";
      li.classList.toggle("off", !p.on);
    });
    const act = plan.filter((p) => p.on && !(p.same));
    const newQ = act.filter((p) => p.isNew).length;
    const newS = act.filter((p) => !state.scripts.has(p.id)).length;
    const roomQ = MAX_QUESTIONS - state.userQuestions.length, roomS = 200 - state.scripts.size;
    const over = newQ > roomQ ? `追加できる質問は、あと${roomQ}件です。` : newS > roomS ? `保存できる原稿は、あと${roomS}件です。` : "";
    $("#xlSummary").textContent = `質問を${newQ}件追加し、原稿を${act.length}件保存します。${over ? " " + over : ""}`;
    $("#xlGo").disabled = !act.length || !!over;
  }
  async function xlRead(file) {
    xlMsg(""); $("#xlPreview").hidden = true;
    if (!file) return;
    if (!/\.xlsx$/i.test(file.name)) return xlMsg("Excelファイル(.xlsx)を選んでください。");
    if (file.size > 10 * 1024 * 1024) return xlMsg("ファイルが大きすぎます(10MBまで)。");
    xlMsg("読み込んでいます…");
    try {
      const sheets = await XlsxImport.readXlsx(await file.arrayBuffer());
      xl.items = XlsxImport.parseQA(sheets);
    } catch (e) {
      console.warn(e);
      return xlMsg(e.message === "unsupported" ? "このブラウザでは、Excelを読み込めません。新しいバージョンのブラウザ(iPhoneなら iOS 16.4 以降)でお試しください。" : "ファイルを読み込めませんでした。問答集のExcelファイル(.xlsx)か確認してください。");
    }
    if (!xl.items.length) return xlMsg("質問と回答が見つかりませんでした。書式(B列に質問と回答、C列に文字数の数式)を確認してください。");
    $("#xlList").innerHTML = xl.items.map((it) => `<li>
      <label class="xl-row"><input type="checkbox" checked aria-label="取り込む">
        <span class="xl-main">${it.parent >= 0 ? '<span class="xl-ind">└</span>' : ""}<input type="text" maxlength="200" value="${esc(it.title)}" aria-label="質問文"></span>
        <span class="xl-st"></span></label>
      <small class="xl-sc">原稿 ${it.script.length}字: ${esc(it.script.slice(0, 40))}${it.script.length > 40 ? "…" : ""}</small></li>`).join("");
    $("#xlPreview").hidden = false;
    xlMsg(`${xl.items.length}件の質問と原稿が見つかりました。内容を確認して、「取り込む」を押してください。`);
    xlRefresh();
  }
  async function xlImport() {
    if (!sb || !state.user) return;
    const plan = xlPlan().filter((p) => p.on && !p.same);
    if (!plan.length) return;
    const btn = $("#xlGo"); btn.disabled = true; xlMsg("取り込んでいます…");
    try {
      const base = Date.now();
      const qRows = plan.filter((p) => p.isNew).map((p, k) => ({ id: p.id, title: p.title, audio_path: null, parent_id: p.parentId, created_at: new Date(base + k).toISOString() }));
      if (qRows.length) {
        const ins = await sb.from("user_questions").insert(qRows);
        if (ins.error) { console.warn(ins.error); return xlMsg(`質問の追加に失敗しました: ${ins.error.message}`); }
      }
      const sc = await sb.from("question_scripts").upsert(plan.map((p) => ({ question_id: p.id, script: p.script })), { onConflict: "user_id,question_id" });
      if (sc.error) {
        console.warn(sc.error);
        await refreshQuestions();
        return xlMsg(`質問は追加しましたが、原稿の保存に失敗しました: ${sc.error.message}`);
      }
      plan.forEach((p) => state.scripts.set(p.id, p.script));
      $("#xlPreview").hidden = true; $("#xlFile").value = ""; xl.items = [];
      xlMsg(`取り込みました。質問を${qRows.length}件追加し、原稿を${plan.length}件保存しました。`);
      await refreshQuestions();
    } finally { btn.disabled = false; }
  }
  function bindXlUI() {
    if (!$("#xlFile")) return;
    $("#xlFile").onchange = (e) => xlRead(e.target.files[0]);
    $("#xlList").addEventListener("input", xlRefresh);
    $("#xlList").addEventListener("change", xlRefresh);
    $("#xlAll").onclick = () => { const boxes = [...document.querySelectorAll("#xlList input[type=checkbox]")]; const on = boxes.some((b) => !b.checked); boxes.forEach((b) => { b.checked = on; }); xlRefresh(); };
    $("#xlGo").onclick = xlImport;
  }

  /* ========== 自分の質問の編集(質問文・親の質問・音声の差し替え) ========== */
  const edit = { id: null, rec: null, stream: null, chunks: [], blob: null, tick: null, url: null };
  const EDIT_ERR = { not_found: "質問が見つかりません。", not_editable: "招待コードの質問は、編集できません。", bad_title: "質問文は1〜200文字で入力してください。", bad_parent: "その質問は、親にできません(自分自身か、自分の深掘り質問です)。", bad_audio: "音声ファイルの保存先が正しくありません。", maintenance: "ただいまメンテナンス中です。" };
  const editMsg = (t) => { $("#editMsg").textContent = t; };
  function editRecReset() {
    clearInterval(edit.tick); edit.blob = null;
    try { if (edit.rec && edit.rec.state !== "inactive") { edit.rec.onstop = null; edit.rec.stop(); } } catch (_) {}
    if (edit.stream) { edit.stream.getTracks().forEach((t) => t.stop()); edit.stream = null; }
    if (edit.url) { URL.revokeObjectURL(edit.url); edit.url = null; }
    edit.rec = null; edit.chunks = [];
    if ($("#editRecStart")) { $("#editRecStart").hidden = false; $("#editRecStop").hidden = true; $("#editRecDone").hidden = true; }
  }
  function openEdit(id) {
    const q = state.userQuestions.find((x) => x.id === id);
    if (!q || q.imported || !$("#editDlg")) return;
    edit.id = id; editRecReset(); editMsg("");
    $("#editTitle").value = q.title;
    const banned = new Set([id, ...descendantIds(id)]);
    $("#editParent").innerHTML = `<option value="">(なし)独立した質問</option>` +
      flatten().filter((x) => !banned.has(x.id)).map((x) => `<option value="${esc(x.id)}">${"　".repeat(x.depth)}${esc(x.title)}</option>`).join("");
    $("#editParent").value = q.parent_id && [...$("#editParent").options].some((o) => o.value === q.parent_id) ? q.parent_id : "";
    $("#editFile").value = "";
    $("#editRemove").checked = false; $("#editRemoveWrap").hidden = !q.audio_path;
    $("#editDlg").hidden = false; $("#editTitle").focus();
  }
  function closeEdit() { editRecReset(); edit.id = null; $("#editDlg").hidden = true; }
  async function saveEdit() {
    const q = state.userQuestions.find((x) => x.id === edit.id);
    if (!q || !sb || !state.user) return;
    const title = $("#editTitle").value.trim();
    if (!title) return editMsg("質問文を入力してください。");
    const file = edit.blob ? null : $("#editFile").files[0];
    const source = edit.blob || file;
    const removeAudio = !source && $("#editRemove").checked;
    let path = null, ext, contentType;
    if (source) {
      if (edit.blob) {
        contentType = edit.blob.type.split(";")[0] || "audio/webm";
        ext = contentType.includes("mp4") ? "m4a" : contentType.includes("ogg") ? "ogg" : "webm";
      } else {
        ext = ((file.name.split(".").pop() || "mp3").toLowerCase().replace(/[^a-z0-9]/g, "")) || "mp3";
        if (!(file.type.startsWith("audio/") || MIME_BY_EXT[ext])) return editMsg("音声ファイル(MP3など)を選んでください。");
        contentType = file.type.startsWith("audio/") ? file.type : MIME_BY_EXT[ext];
      }
      if (source.size > MAX_FILE) return editMsg("ファイルが大きすぎます(10MBまで)。");
    }
    const btn = $("#editSave"); btn.disabled = true; editMsg("保存しています…");
    try {
      if (source) {
        const uid = crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2);
        path = `${state.user.id}/${uid}.${ext}`;
        const up = await sb.storage.from(BUCKET).upload(path, source, { contentType, upsert: false });
        if (up.error) { console.warn(up.error); path = null; return editMsg(`アップロードに失敗しました: ${up.error.message}`); }
      }
      const { data, error } = await sb.rpc("update_my_question", { p_id: q.id, p_title: title, p_parent: $("#editParent").value || null, p_audio_path: path, p_remove_audio: removeAudio });
      if (error) {
        console.warn(error);
        if (path) await sb.storage.from(BUCKET).remove([path]);       // 失敗したら、アップロードしたファイルも消す
        const key = Object.keys(EDIT_ERR).find((k) => (error.message || "").includes(k));
        return editMsg(key ? EDIT_ERR[key] : "保存に失敗しました。(Supabaseで step11 のSQLを実行済みか確認してください)");
      }
      if (data) { const rm = await sb.storage.from(BUCKET).remove([data]); if (rm.error) console.warn(rm.error); }   // 差し替え前の音声を消す
      closeEdit();
      listMsg("質問を更新しました。");
      await refreshQuestions();
    } finally { btn.disabled = false; }
  }
  function bindEditUI() {
    if (!$("#editDlg")) return;
    $("#editClose").onclick = closeEdit;
    $("#editSave").onclick = saveEdit;
    $("#editFile").onchange = () => { if ($("#editFile").files[0]) { editRecReset(); $("#editRemove").checked = false; } };
    $("#editRecStart").onclick = async () => {
      if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) return editMsg("この環境では録音できません。");
      editRecReset(); $("#editFile").value = "";
      try { edit.stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch (e) { return editMsg("マイクを使えませんでした。ブラウザのマイク許可を確認してください。"); }
      const mime = pickRecMime();
      edit.rec = new MediaRecorder(edit.stream, mime ? { mimeType: mime } : undefined);
      edit.chunks = [];
      edit.rec.ondataavailable = (ev) => { if (ev.data && ev.data.size) edit.chunks.push(ev.data); };
      edit.rec.onstop = () => {
        clearInterval(edit.tick);
        edit.blob = new Blob(edit.chunks, { type: edit.rec.mimeType || mime || "audio/webm" });
        if (edit.stream) edit.stream.getTracks().forEach((t) => t.stop()); edit.stream = null;
        edit.url = URL.createObjectURL(edit.blob); $("#editPreview").src = edit.url;
        $("#editRecStop").hidden = true; $("#editRecDone").hidden = false;
      };
      edit.rec.start();
      $("#editRecStart").hidden = true; $("#editRecStop").hidden = false;
      const t0 = Date.now();
      edit.tick = setInterval(() => { const s = (Date.now() - t0) / 1000; $("#editRecTime").textContent = fmt(s); if (s >= REC_MAX_SEC) $("#editRecStop").click(); }, 100);
    };
    $("#editRecStop").onclick = () => { try { edit.rec.stop(); } catch (_) {} };
    $("#editRecRedo").onclick = editRecReset;
  }

  /* ========== 目標時間・タグを、アカウントに保存して引き継ぐ ========== */
  const LS_META_OWNER = "si_qmeta_owner";   // 端末の設定が、誰のものか(別のアカウントに引き継がれないように)
  async function syncMeta(qid) {
    if (!(sb && state.user)) return;
    const m = meta[qid];
    const { error } = m
      ? await sb.from("question_meta").upsert({ question_id: qid, target_seconds: m.target || null, tags: m.tags || [] }, { onConflict: "user_id,question_id" })
      : await sb.from("question_meta").delete().eq("question_id", qid);
    if (error) { console.warn(error); notify("アカウントへの保存に失敗しました(この端末には保存済みです)。Supabaseで step11 のSQLを実行済みか確認してください"); }
  }
  async function loadMeta() {
    if (!(sb && state.user)) return;
    let data, error;
    try { ({ data, error } = await sb.from("question_meta").select("question_id,target_seconds,tags").limit(1000)); } catch (e) { error = e; }
    if (error) { console.warn(error); return; }          // 表が無い(step11 未実行)場合は、この端末の設定のまま使う
    const uid = state.user.id, syncedKey = "si_qmeta_synced_" + uid;
    let owner = null, synced = false;
    try { owner = localStorage.getItem(LS_META_OWNER); synced = localStorage.getItem(syncedKey) === "1"; } catch (_) {}
    const server = {};
    (data || []).forEach((r) => {
      const m = {}; if (r.target_seconds > 0) m.target = r.target_seconds; if (r.tags && r.tags.length) m.tags = r.tags;
      if (Object.keys(m).length) server[r.question_id] = m;
    });
    const local = owner && owner !== uid ? {} : { ...meta };     // 別のアカウントの設定は、引き継がない
    if (!synced) {                                              // 初めて: この端末の設定のうち、アカウントに無いものを送る
      const rows = Object.keys(local).filter((id) => !server[id]).map((id) => ({ question_id: id, target_seconds: local[id].target || null, tags: local[id].tags || [] }));
      let ok = true;
      if (rows.length) { const r = await sb.from("question_meta").upsert(rows, { onConflict: "user_id,question_id" }); if (r.error) { console.warn(r.error); ok = false; } }
      if (ok) { rows.forEach((r) => { server[r.question_id] = local[r.question_id]; }); try { localStorage.setItem(syncedKey, "1"); } catch (_) {} }
      else Object.assign(server, local, server);
    }
    Object.keys(meta).forEach((k) => delete meta[k]);
    Object.assign(meta, server);
    saveJSON(LS_META, meta);
    try { localStorage.setItem(LS_META_OWNER, uid); } catch (_) {}
    renderList(); renderTagFilter(); renderHistory();
  }

  /* ========== 目標時間・タグの設定 ========== */
  function openMeta(qid) {
    const q = getQuestions().find((x) => x.id === qid); if (!q || !$("#metaDlg")) return;
    state.metaFor = qid;
    $("#metaTitle").textContent = q.title;
    $("#metaTarget").value = Number(meta[qid]?.target) > 0 ? meta[qid].target : "";
    $("#metaTarget").placeholder = state.settings.defaultTarget > 0 ? `指定なし(既定の ${state.settings.defaultTarget} 秒)` : "指定なし";
    $("#metaTags").value = (meta[qid]?.tags || []).join("、");
    $("#metaTagList").innerHTML = allTags().map((t) => `<option value="${esc(t)}">`).join("");
    $("#metaMsg").textContent = "";
    $("#metaDlg").hidden = false;
    $("#metaTarget").focus();
  }
  function bindMetaUI() {
    if (!$("#metaDlg")) return;
    $("#metaClose").onclick = () => { $("#metaDlg").hidden = true; state.metaFor = null; };
    $("#metaSave").onclick = () => {
      const qid = state.metaFor; if (!qid) return;
      const raw = $("#metaTarget").value.trim();
      const t = raw === "" ? 0 : Math.round(Number(raw));
      if (!(t >= 0 && t <= 600)) { $("#metaMsg").textContent = "目標時間は、0〜600秒で入力してください。(空欄=指定なし)"; return; }
      const tags = [...new Set($("#metaTags").value.split(/[,、，\s]+/).map((s) => s.trim().slice(0, 12)).filter(Boolean))].slice(0, 5);
      const m = {}; if (t > 0) m.target = t; if (tags.length) m.tags = tags;
      if (Object.keys(m).length) meta[qid] = m; else delete meta[qid];
      saveJSON(LS_META, meta);
      syncMeta(qid);
      $("#metaDlg").hidden = true; state.metaFor = null;
      renderList(); renderTagFilter(); renderHistory();
      notify("目標時間・タグを保存しました");
    };
  }
  // 出題するタグの選択欄(タグが1つも無ければ、出さない)
  function renderTagFilter() {
    const sel = $("#tagFilter"); if (!sel) return;
    const tags = allTags();
    if (state.settings.tagFilter && !tags.includes(state.settings.tagFilter)) state.settings.tagFilter = "";
    sel.innerHTML = `<option value="">すべて</option>` + tags.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join("");
    sel.value = state.settings.tagFilter;
    sel.closest("label").hidden = tags.length === 0;
  }

  /* ========== 連続日数・成長グラフ・リマインド ========== */
  function streakInfo() {
    const days = new Set(state.history.map((r) => dayKey(r.created_at)));
    const d = new Date(); let n = 0;
    if (!days.has(dayKey(d))) d.setDate(d.getDate() - 1);     // 今日まだ練習していなくても、昨日まで続いていれば途切れない
    while (days.has(dayKey(d))) { n++; d.setDate(d.getDate() - 1); }
    return { streak: n, total: days.size, today: days.has(dayKey(new Date())) };
  }
  function renderStreak() {
    const { streak, total, today } = streakInfo();
    const html = streak > 0
      ? `<strong>🔥 ${streak}日連続</strong><span>${today ? "今日の練習は完了" : "今日はまだです。続きを記録しましょう"}(練習した日 通算 ${total}日)</span>`
      : `<strong>練習を始めましょう</strong><span>練習した日が連続すると、ここに日数が表示されます</span>`;
    ["#streakBar", "#streakBar2"].forEach((s) => { if ($(s)) $(s).innerHTML = html; });
    renderRemind();
  }
  function renderRemind() {
    const bar = $("#remindBar"); if (!bar) return;
    const t = state.settings.remindTime; let show = false;
    if (t && state.user) {
      const now = new Date(), [h, m] = t.split(":").map(Number);
      let off = ""; try { off = localStorage.getItem("si_remind_off") || ""; } catch (_) {}
      show = now.getHours() * 60 + now.getMinutes() >= h * 60 + m && !streakInfo().today && off !== dayKey(now);
    }
    bar.hidden = !show;
  }
  function buildIcs(time) {
    const [h, m] = time.split(":").map(Number), n = new Date();
    n.setHours(h, m, 0, 0); if (n < new Date()) n.setDate(n.getDate() + 1);
    const p2 = (x) => String(x).padStart(2, "0");
    const loc = (d) => `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}T${p2(d.getHours())}${p2(d.getMinutes())}00`;
    const url = /^https?:/.test(location.href) ? location.href.split("#")[0] : "";
    return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//self-interview//JP", "CALSCALE:GREGORIAN", "BEGIN:VEVENT",
      `UID:self-interview-reminder-${time.replace(":", "")}@self-interview`, `DTSTAMP:${new Date().toISOString().replace(/[-:]|\.\d+/g, "")}`,
      `DTSTART:${loc(n)}`, "DURATION:PT15M", "RRULE:FREQ=DAILY", "SUMMARY:セルフ面接練習", "DESCRIPTION:今日の面接練習をしましょう。" + (url ? " " + url : ""),
      ...(url ? [`URL:${url}`] : []), "BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:セルフ面接練習の時間です", "TRIGGER:PT0M", "END:VALARM", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
  }

  const SVG_NS = (w, h, inner, label) => `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label)}" class="chart">${inner}</svg>`;
  function lastDays(n) { const out = []; for (let i = n - 1; i >= 0; i--) { const d = new Date(); d.setDate(d.getDate() - i); out.push(d); } return out; }
  function chartBars(vals, labels, title) {
    const W = 320, H = 130, L = 26, B = 20, T = 8, max = Math.max(1, ...vals), bw = (W - L - 6) / vals.length;
    let s = `<line x1="${L}" y1="${H - B}" x2="${W}" y2="${H - B}" class="ax"/><text x="${L - 4}" y="${T + 8}" class="tx" text-anchor="end">${max}</text><text x="${L - 4}" y="${H - B}" class="tx" text-anchor="end">0</text>`;
    vals.forEach((v, i) => { const h = (v / max) * (H - B - T - 4); s += `<rect x="${(L + i * bw + 2).toFixed(1)}" y="${(H - B - h).toFixed(1)}" width="${(bw - 4).toFixed(1)}" height="${h.toFixed(1)}" rx="2" class="bar"/>`; });
    [0, Math.floor(vals.length / 2), vals.length - 1].forEach((i) => { s += `<text x="${(L + i * bw + bw / 2).toFixed(1)}" y="${H - 5}" class="tx" text-anchor="middle">${labels[i]}</text>`; });
    return SVG_NS(W, H, s, title);
  }
  function chartLine(pts, n, labels, title, opt = {}) {   // pts: [{i, v}]
    const W = 320, H = 130, L = 30, B = 20, T = 8, vmax = opt.max || Math.max(opt.ref || 0, ...pts.map((p) => p.v), 1) * 1.1, vmin = opt.min ?? 0;
    const X = (i) => L + (n <= 1 ? 0 : (i / (n - 1)) * (W - L - 18)), Y = (v) => T + (1 - (v - vmin) / (vmax - vmin)) * (H - B - T);
    let s = `<line x1="${L}" y1="${H - B}" x2="${W}" y2="${H - B}" class="ax"/><text x="${L - 4}" y="${T + 8}" class="tx" text-anchor="end">${opt.fmt ? opt.fmt(vmax) : Math.round(vmax)}</text><text x="${L - 4}" y="${H - B}" class="tx" text-anchor="end">${opt.fmt ? opt.fmt(vmin) : vmin}</text>`;
    if (opt.ref) s += `<line x1="${L}" y1="${Y(opt.ref).toFixed(1)}" x2="${W - 10}" y2="${Y(opt.ref).toFixed(1)}" class="ref"/><text x="${L + 3}" y="${(Y(opt.ref) - 3).toFixed(1)}" class="tx">目標</text>`;
    if (pts.length > 1) s += `<polyline points="${pts.map((p) => `${X(p.i).toFixed(1)},${Y(p.v).toFixed(1)}`).join(" ")}" class="ln"/>`;
    pts.forEach((p) => { s += `<circle cx="${X(p.i).toFixed(1)}" cy="${Y(p.v).toFixed(1)}" r="3" class="dot"/>`; });
    [0, Math.floor((n - 1) / 2), n - 1].forEach((i) => { s += `<text x="${X(i).toFixed(1)}" y="${H - 5}" class="tx" text-anchor="middle">${labels[i]}</text>`; });
    return SVG_NS(W, H, s, title);
  }
  function renderCharts() {
    const box = $("#charts"); if (!box) return;
    const h = state.history;
    if (!h.length) { box.innerHTML = `<p class="empty">練習すると、ここにグラフが表示されます。</p>`; return; }
    const days = lastDays(14), keys = days.map(dayKey), labels = days.map((d) => `${d.getMonth() + 1}/${d.getDate()}`);
    const cnt = keys.map(() => 0), sum = keys.map(() => 0);
    h.forEach((r) => { const i = keys.indexOf(dayKey(r.created_at)); if (i >= 0) { cnt[i]++; sum[i] += r.seconds; } });
    const pts = keys.map((_, i) => (cnt[i] ? { i, v: sum[i] / cnt[i] } : null)).filter(Boolean);
    let html = `<h3>練習した回数(直近14日)</h3>${chartBars(cnt, labels, "練習した回数")}`;
    html += `<h3>回答時間の平均(秒・直近14日)</h3>${pts.length ? chartLine(pts, 14, labels, "回答時間の平均", { ref: Number(state.settings.defaultTarget) || 0 }) : `<p class="empty">この期間の記録がありません。</p>`}`;
    const all = Object.values(checks).flat().sort((a, b) => a.t - b.t).slice(-20);
    if (all.length) {
      const lb = all.map((c) => { const d = new Date(c.t); return `${d.getMonth() + 1}/${d.getDate()}`; });
      html += `<h3>AI照合の一致率(%・直近${all.length}回・ベータ版)</h3>${chartLine(all.map((c, i) => ({ i, v: c.pct })), all.length, lb, "AI照合の一致率", { min: 0, max: 100 })}`;
    }
    box.innerHTML = html;
  }

  /* ========== 運営からのお知らせ / メンテナンス中の利用制限 ========== */
  const LS_ANN_SEEN = "si_ann_seen";
  const annSeen = () => { try { return new Set(JSON.parse(localStorage.getItem(LS_ANN_SEEN) || "[]")); } catch (_) { return new Set(); } };
  const fmtDay = (s) => { const d = new Date(s); return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`; };

  async function loadStatus() {
    if (!sb) return;
    try {
      const { data, error } = await sb.from("app_status").select("maintenance,message").eq("id", 1);
      if (error) { console.warn(error); return; }      // 表が無い(step10 未実行)場合は、制限しない
      const r = data && data[0];
      state.maint = { on: !!r?.maintenance, message: r?.message || "" };
    } catch (e) { console.warn(e); return; }
    try {      // AIの設定は、別に読む(step12 未実行でも、他の機能に影響しないように)
      const { data, error } = await sb.from("app_status").select("ai_enabled,ai_daily_limit").eq("id", 1);
      if (!error && data && data[0]) state.ai = { on: data[0].ai_enabled !== false, limit: data[0].ai_daily_limit ?? 40 };
    } catch (_) {}
    applyMaintenance();
    renderMaintAdmin();
  }

  // メンテナンス中は、責任者以外が使えないようにする(責任者のログイン画面だけは開ける)
  function applyMaintenance() {
    const ov = $("#maintOverlay"); if (!ov) return;
    const m = state.maint || { on: false };
    const blocked = m.on && !(state.user && state.adminChecked && state.isAdmin) && !(state.maintLogin && !state.user);
    const was = !ov.hidden;
    ov.hidden = !blocked;
    document.body.classList.toggle("in-maint", blocked);
    if (blocked) {
      $("#maintMsg").textContent = m.message || "ただいまメンテナンス中です。しばらくしてから、もう一度お試しください。";
      $("#maintLogout").hidden = !state.user;
      $("#maintAdmin").hidden = !!state.user;
      if (!was) { stopAudio(); resetTimer(); discardAnswerRec(); if (state.phase === "playing" || state.phase === "answering") { state.current = null; setPhase("idle"); } }
    }
    renderAnn();
  }

  async function loadAnnouncements() {
    if (!(sb && state.user && hasAgreed(state.user))) { state.anns = []; renderAnn(); return; }
    try {
      const { data, error } = await sb.from("announcements")
        .select("id,title,body,level,published,created_at").order("created_at", { ascending: false }).limit(50);
      if (error) { console.warn(error); return; }
      state.anns = data || [];
    } catch (e) { console.warn(e); return; }
    renderAnn(); renderAnnAdmin();
  }

  function annCard(x, withBtn) {
    return `<div class="ann ${x.level === "warn" ? "warn" : ""}" data-ann="${esc(x.id)}">
      <strong>${x.level === "warn" ? "⚠ " : ""}${esc(x.title)}</strong>
      <span class="ann-body">${esc(x.body)}</span>
      <small>${fmtDay(x.created_at)}</small>
      ${withBtn ? `<button class="ghost ann-read" type="button" data-read="${esc(x.id)}">既読にする</button>` : ""}
    </div>`;
  }
  function renderAnn() {
    const seen = annSeen(), list = (state.anns || []).filter((x) => x.published);
    const unread = list.filter((x) => !seen.has(x.id));
    const m = state.maint || { on: false };
    const adminNote = m.on && state.isAdmin ? `<div class="ann warn"><strong>⚠ メンテナンス中です</strong><span class="ann-body">責任者のため、利用できます。一般のユーザーは、利用できません。</span></div>` : "";
    if ($("#annBox")) { $("#annBox").innerHTML = adminNote + unread.slice(0, 3).map((x) => annCard(x, true)).join(""); $("#annBox").hidden = !(adminNote || unread.length); }
    if ($("#annList")) {
      $("#annList").innerHTML = list.length
        ? list.slice(0, 20).map((x) => annCard(x, false).replace("<strong>", `<strong>${seen.has(x.id) ? "" : '<span class="badge own">新着</span> '}`)).join("")
        : `<p class="empty">お知らせはありません。</p>`;
    }
    const tab = document.querySelector('.tab[data-tab="account"]'); if (tab) tab.classList.toggle("dot", unread.length > 0);
  }
  function markAnnRead(id) {
    const s = annSeen(); s.add(id);
    try { localStorage.setItem(LS_ANN_SEEN, JSON.stringify([...s].slice(-200))); } catch (_) {}
    renderAnn();
  }

  // 責任者: メンテナンスの切り替えと、お知らせの投稿・公開・削除
  function renderMaintAdmin() {
    if (!$("#maintOn") || document.activeElement === $("#maintText")) return;
    $("#maintOn").checked = !!state.maint?.on;
    $("#maintText").value = state.maint?.message || "";
    if ($("#aiOn") && document.activeElement !== $("#aiLimit")) { $("#aiOn").checked = !state.ai || state.ai.on; $("#aiLimit").value = state.ai ? state.ai.limit : 40; }
    $("#maintState").textContent = state.maint?.on ? "現在: メンテナンス中(一般のユーザーは利用できません)" : "現在: 通常どおり利用できます";
  }
  function renderAnnAdmin() {
    const ul = $("#adminAnnList"); if (!ul) return;
    ul.innerHTML = (state.anns || []).length
      ? state.anns.map((x) => `<li data-ann="${esc(x.id)}"><span class="t">${x.level === "warn" ? "⚠ " : ""}${esc(x.title)}<small class="sub">${fmtDay(x.created_at)} / ${x.published ? "公開中" : "非公開"}</small></span>
          <button class="ghost" type="button" data-annpub="${esc(x.id)}" data-to="${x.published ? 0 : 1}">${x.published ? "非公開にする" : "公開する"}</button>
          <button class="del" type="button" data-anndel="${esc(x.id)}">削除</button></li>`).join("")
      : `<li class="empty">まだありません。</li>`;
  }
  function bindAnnouncementUI() {
    document.addEventListener("click", (e) => { const b = e.target.closest("button.ann-read"); if (b) markAnnRead(b.dataset.read); });
    if ($("#maintAdmin")) $("#maintAdmin").onclick = () => { state.maintLogin = true; applyMaintenance(); switchTab("account"); };
    if ($("#maintReload")) $("#maintReload").onclick = async () => { await loadStatus(); if (!$("#maintOverlay").hidden) notify("まだメンテナンス中です"); };
    if ($("#maintLogout")) $("#maintLogout").onclick = async () => { try { await sb.auth.signOut(); } catch (_) {} };
    if (!$("#maintSave")) return;
    const msg = (t) => { $("#annAdminMsg").textContent = t; };
    $("#maintSave").onclick = async () => {
      const on = $("#maintOn").checked;
      if (on && !confirm("メンテナンスを開始します。責任者以外は、利用できなくなります。よろしいですか?")) return;
      const { error } = await sb.rpc("admin_set_maintenance", { p_on: on, p_message: $("#maintText").value.trim() });
      if (error) { console.warn(error); msg("保存に失敗しました。(Supabaseで step10 のSQLを実行済みか確認してください)"); return; }
      msg(on ? "メンテナンスを開始しました。" : "メンテナンスを終了しました。");
      await loadStatus();
    };
    if ($("#aiSave")) $("#aiSave").onclick = async () => {
      const lim = parseInt($("#aiLimit").value, 10);
      if (!(lim >= 0 && lim <= 1000)) { msg("回数は、0〜1000で入力してください。"); return; }
      const { error } = await sb.rpc("admin_set_ai", { p_enabled: $("#aiOn").checked, p_limit: lim });
      if (error) { console.warn(error); msg("保存に失敗しました。(Supabaseで step12 のSQLを実行済みか確認してください)"); return; }
      msg("AIの設定を保存しました。"); await loadStatus();
    };
    $("#annPost").onclick = async () => {
      const title = $("#annTitle").value.trim(); if (!title) { msg("タイトルを入力してください。"); return; }
      const { error } = await sb.rpc("admin_save_announcement", { p_title: title, p_body: $("#annBody").value, p_level: $("#annLevel").value });
      if (error) { console.warn(error); msg("投稿に失敗しました。(Supabaseで step10 のSQLを実行済みか確認してください)"); return; }
      $("#annTitle").value = ""; $("#annBody").value = ""; msg("お知らせを公開しました。");
      await loadAnnouncements();
    };
    $("#adminAnnList").onclick = async (e) => {
      const pub = e.target.closest("[data-annpub]"), del = e.target.closest("[data-anndel]");
      if (pub) {
        const { error } = await sb.rpc("admin_set_announcement_published", { p_id: pub.dataset.annpub, p_published: pub.dataset.to === "1" });
        if (error) { console.warn(error); msg("操作に失敗しました。"); return; }
        await loadAnnouncements();
      } else if (del) {
        if (!confirm("このお知らせを削除します。よろしいですか?")) return;
        const { error } = await sb.rpc("admin_delete_announcement", { p_id: del.dataset.anndel });
        if (error) { console.warn(error); msg("削除に失敗しました。"); return; }
        await loadAnnouncements();
      }
    };
  }
  function startStatusPolling() {
    const tick = () => { if (document.visibilityState === "visible") { loadStatus(); if (state.user) loadAnnouncements(); } };
    setInterval(tick, 60000);
    document.addEventListener("visibilitychange", tick);
  }

  // 目標時間・速度・苦手・タグ・リマインドの設定
  function bindExtraSettings() {
    const save = () => saveJSON(LS_SETTINGS, state.settings);
    const reset = () => { stopAudio(); resetTimer(); clearAnswerData(); state.current = null; setPhase("idle"); };
    const modeHint = () => {
      const h = $("#modeHint"); if (!h) return;
      h.textContent = isInterview()
        ? "面接試験モード(ベータ版): 回答を端末内で文字に起こし、その「文章」を外部のAI(Anthropic)に送って、深掘りの質問をします。録音は保存されず、聞き返しもありません。深掘りの回数は、ランダム(0〜2回)です。PCでの利用をおすすめします。"
        : isExam()
          ? "本番モード: 質問文を隠し、録音・聞き返しはしません。目標時間(なければ設定した既定の時間)を超えると知らせます。"
          : "練習モード: 質問を聞いて答えます。「回答を録音する」をオンにすると、あとで聞き返せます。";
      try { updatePickUI(); } catch (_) {}
    };
    modeHint();
    window.__modeHint = modeHint;
    if ($("#speed")) { $("#speed").value = String(speedOf()); $("#speed").onchange = (e) => { state.settings.speed = Number(e.target.value); save(); try { audio.playbackRate = speedOf(); } catch (_) {} }; }
    if ($("#defaultTarget")) {
      $("#defaultTarget").value = state.settings.defaultTarget || "";
      $("#defaultTarget").onchange = (e) => { const v = Math.round(Number(e.target.value)); state.settings.defaultTarget = v > 0 && v <= 600 ? v : 0; e.target.value = state.settings.defaultTarget || ""; save(); renderList(); renderHistory(); };
    }
    if ($("#weakFocus")) { $("#weakFocus").checked = !!state.settings.weakFocus; $("#weakFocus").onchange = (e) => { state.settings.weakFocus = e.target.checked; save(); }; }
    if ($("#tagFilter")) $("#tagFilter").onchange = (e) => { state.settings.tagFilter = e.target.value; save(); reset(); };
    if ($("#remindTime")) { $("#remindTime").value = state.settings.remindTime || ""; $("#remindTime").onchange = (e) => { state.settings.remindTime = e.target.value; save(); renderRemind(); }; }
    if ($("#icsBtn")) $("#icsBtn").onclick = () => {
      const t = state.settings.remindTime;
      if (!t) { $("#remindMsg").textContent = "先に、リマインドの時刻を選んでください。"; return; }
      const url = URL.createObjectURL(new Blob([buildIcs(t)], { type: "text/calendar;charset=utf-8" }));
      const a = document.createElement("a"); a.href = url; a.download = "self-interview.ics"; document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      $("#remindMsg").textContent = "カレンダーに追加すると、毎日その時刻に、端末が通知します。";
    };
    if ($("#remindClose")) $("#remindClose").onclick = () => { try { localStorage.setItem("si_remind_off", dayKey(new Date())); } catch (_) {} renderRemind(); };
    setInterval(renderRemind, 60000);
    renderTagFilter(); renderStreak();
  }

  /* ========== 初期化 ========== */
  function init() {
    $("#kind").value = state.settings.kind;
    $("#order").value = state.settings.order;
    $("#timerBase").value = state.settings.timerBase;
    $("#showTitle").checked = state.settings.showTitle;

    const onModeChange = () => {
      state.settings.kind = $("#kind").value; state.settings.order = $("#order").value;
      saveJSON(LS_SETTINGS, state.settings); stopAudio(); resetTimer(); clearAnswerData(); state.current = null; setPhase("idle");
      if (window.__modeHint) window.__modeHint();
    };
    $("#kind").onchange = onModeChange; $("#order").onchange = onModeChange;
    if ($("#source")) {
      $("#source").onchange = (e) => {
        state.settings.source = e.target.value; saveJSON(LS_SETTINGS, state.settings);
        stopAudio(); resetTimer(); clearAnswerData(); state.current = null; setPhase("idle");
      };
    }
    $("#timerBase").onchange = (e) => { state.settings.timerBase = e.target.value; saveJSON(LS_SETTINGS, state.settings); };
    // index.html が古いままでも、画面全体が止まらないようにする
    if ($("#recordAnswers") && $("#recHint")) {
    $("#recordAnswers").checked = !!state.settings.recordAnswers;
    $("#recHint").hidden = !state.settings.recordAnswers;
    $("#recordAnswers").onchange = (e) => {
      let on = e.target.checked;
      if (on && !micSupported()) {
        on = false; e.target.checked = false;
        notify("この環境では録音できません。https のページ(公開後のURL)で開いてください");
      }
      state.settings.recordAnswers = on;
      saveJSON(LS_SETTINGS, state.settings);
      $("#recHint").hidden = !on;
      $("#sttModelWrap").hidden = !on;
      if (!on) { discardAnswerRec(); releaseMic(); } else { ans.denied = false; }
    };
    }
    if ($("#sttModel")) {
      $("#sttModel").value = state.settings.sttModel;
      $("#sttModelWrap").hidden = !state.settings.recordAnswers;
      const note = () => { const n = $("#sttModelNote"); if (n) n.hidden = !(IS_MOBILE && /small$/.test($("#sttModel").value)); };
      note();
      $("#sttModel").onchange = (e) => { note(); state.settings.sttModel = e.target.value; saveJSON(LS_SETTINGS, state.settings); stopStt(); };
    }
    bindScriptUI();
    bindTutorialUI();
    bindMetaUI();
    bindEditUI();
    bindXlUI();
    bindInterviewUI();
    bindInstallUI();
    bindExtraSettings();
    bindAnnouncementUI();
    if ($("#review")) bindReviewUI();
    $("#showTitle").onchange = (e) => { state.settings.showTitle = e.target.checked; saveJSON(LS_SETTINGS, state.settings); setPhase(state.phase); };

    $("#endBtn").onclick = () => { if (state.phase === "answered" && !state.saving) finishSession(); };
    $("#nextBtn").onclick = () => {
      if ((state.phase === "idle" || state.phase === "done") && ord() === "pick" && !state.oneShot && !pickCount()) {
        notify("質問一覧で、出題する質問にチェックしてください"); return switchTab("list");
      }
      onNext();
    };
    $("#replayBtn").onclick = () => { if (state.current) play(state.current); };

    document.querySelectorAll(".tab").forEach((t) => (t.onclick = () => switchTab(t.dataset.tab)));

    $("#view-list").onclick = (e) => {
      const del = e.target.closest("button.del");
      if (del) { deleteQuestion(del.dataset.del); return; }
      const scr = e.target.closest("button.scr");
      if (scr) { openScript(scr.dataset.scr); return; }
      const ed = e.target.closest("button.edit");
      if (ed) { openEdit(ed.dataset.edit); return; }
      const mt = e.target.closest("button.meta");
      if (mt) { openMeta(mt.dataset.meta); return; }
      const btn = e.target.closest("button.play");
      if (!btn) return;
      const q = getQuestions().find((x) => x.id === btn.dataset.id);
      if (!q) return;
      if (state.phase !== "idle" && state.phase !== "done") { notify("練習中です。先に、いまの練習を終了してください"); return; }
      state.oneShot = q.id;                    // この質問だけを、いまのモードで出題する
      switchTab("practice");
      onNext();
    };
    $("#view-list").onchange = (e) => {
      const c = e.target.closest("input.pk"); if (!c) return;
      if (c.checked) picks.add(c.dataset.pk); else picks.delete(c.dataset.pk);
      savePicks(); updatePickUI();
    };
    if ($("#pickAll")) $("#pickAll").onclick = () => { document.querySelectorAll("#view-list input.pk").forEach((c) => { c.checked = true; picks.add(c.dataset.pk); }); savePicks(); updatePickUI(); };
    if ($("#pickNone")) $("#pickNone").onclick = () => { document.querySelectorAll("#view-list input.pk").forEach((c) => { c.checked = false; }); picks.clear(); savePicks(); updatePickUI(); };
    if ($("#pickGo")) $("#pickGo").onclick = () => switchTab("list");
    $("#addForm").onsubmit = addQuestion;
    $("#recStart").onclick = startRecording;
    $("#recStop").onclick = stopRecording;
    $("#recRedo").onclick = discardRecording;
    $("#qFile").onchange = () => { if ($("#qFile").files.length) discardRecording(); }; // ファイルを選んだら録音は破棄

    $("#clearHistory").onclick = async () => {
      const where = state.user ? "アカウントに保存された" : "この端末の";
      if (!confirm(`${where}回答時間の記録をすべて削除します。よろしいですか?`)) return;
      if (state.user && sb) {
        const { error } = await sb.from("answers").delete().eq("user_id", state.user.id);
        if (error) { notify("削除に失敗しました"); return; }
        state.history = [];
      } else {
        state.local = [];
        state.history = state.local;
        saveJSON(LS_HISTORY, []);
      }
      renderHistory();
    };

    bindAuthUI();
    $("#adminReload").onclick = loadAdmin;
    if ($("#tgtForm")) bindTargetUI();
    if ($("#packCard")) bindPackUI();
    $("#adminSearch").oninput = renderAdmin;
    renderList();
    renderParentOptions();
    setPhase("idle");
  }

  try { init(); } catch (e) { console.error("init failed", e); }   // 何かで失敗しても、ログイン処理は必ず動かす
  initAuth();
})();
