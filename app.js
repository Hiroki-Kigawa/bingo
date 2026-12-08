'use strict';

/* ===== 設定値 ===== */
const STORAGE_KEY = 'bingo-state-v1';
const NUM_MIN = 1;                 // 入力できる最小値
const NUM_MAX = 99;                // 入力できる最大値
const DEFAULT_RANGE = { min: 1, max: 75 };
const SPIN_INTERVAL_MS = 60;       // 回転中に数字を切り替える間隔
const DECEL_STEPS = 12;            // 減速しながら止まるまでの切り替え回数
const DECEL_EXTRA_MS = 260;        // 減速の最後の1コマで追加される待ち時間
const PHOTO_DB_NAME = 'bingo-photos';
const PHOTO_STORE = 'photos';      // キー：番号、値：写真の Blob
const PHOTO_MAX_EDGE = 1600;       // 保存時に縮小する写真の長辺の最大ピクセル数
const PHOTO_THUMB_EDGE = 400;      // 回転中に表示する小さい写真の長辺の最大ピクセル数
const PHOTO_SPIN_INTERVAL_MS = 300; // 回転中に写真を切り替える間隔（点滅を抑えるため数字よりゆっくり）

/* ===== 状態 =====
 * game: 進行中のゲーム { min, max, drawn: 出た順の番号 } または null
 * sound: 効果音のオン・オフ
 */
let state = loadState();
let phase = 'idle';                // 'idle' | 'spinning' | 'stopping'
let spinTimer = null;
let decelTimer = null;
let photoNumbers = new Set();      // 写真が登録されている番号
let photoUnavailable = false;      // この端末で写真を保存できない（IndexedDB が使えない）
let photoURL = null;               // 表示中の写真の Object URL
let photoToken = 0;                // 写真の読み込み待ちの間に表示が切り替わったかの判定用
const thumbURLs = new Map();       // 番号 → 回転中に表示する小さい写真の Object URL
let spinPhotoTimer = null;

const $ = (id) => document.getElementById(id);
const el = {
  topView: $('top-view'),
  gameView: $('game-view'),
  form: $('range-form'),
  minInput: $('min-input'),
  maxInput: $('max-input'),
  rangeError: $('range-error'),
  resumeBtn: $('resume-btn'),
  resumeInfo: $('resume-info'),
  backBtn: $('back-btn'),
  soundBtn: $('sound-btn'),
  roulette: $('roulette'),
  rouletteNumber: $('roulette-number'),
  remaining: $('remaining'),
  spinBtn: $('spin-btn'),
  history: $('history'),
  historyEmpty: $('history-empty'),
  drawnCount: $('drawn-count'),
  photoSummary: $('photo-summary'),
  photoInput: $('photo-input'),
  photoStatus: $('photo-status'),
  photoClearBtn: $('photo-clear-btn'),
  rouletteArea: $('roulette-area'),
  photoSlot: $('photo-slot'),
  photoCard: $('photo-card'),
  photoImg: $('photo-img'),
  photoPlaceholder: $('photo-placeholder'),
  photoOverlay: $('photo-overlay'),
  photoOverlayImg: $('photo-overlay-img'),
  photoSpin: $('photo-spin'),
  photoSpinImg: $('photo-spin-img'),
};

/* ===== 保存・読み込み ===== */
function loadState() {
  const fallback = { game: null, sound: true };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const data = JSON.parse(raw);
    return {
      game: isValidGame(data.game) ? data.game : null,
      sound: data.sound !== false,
    };
  } catch {
    return fallback;
  }
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // 保存できない環境（プライベートモード等）でも、ゲーム自体は続けられる
  }
}

function isValidGame(g) {
  return g && Number.isInteger(g.min) && Number.isInteger(g.max) &&
    g.min >= NUM_MIN && g.max <= NUM_MAX && g.min <= g.max &&
    Array.isArray(g.drawn) && g.drawn.every((n) => Number.isInteger(n) && n >= g.min && n <= g.max);
}

/* ===== 抽選 ===== */
// 0 以上 n 未満の整数を偏りなく返す（暗号論的乱数＋棄却法）
function randomInt(n) {
  const limit = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  do {
    crypto.getRandomValues(buf);
  } while (buf[0] >= limit);
  return buf[0] % n;
}

// まだ出ていない番号の一覧
function remainingNumbers() {
  const { min, max, drawn } = state.game;
  const used = new Set(drawn);
  const list = [];
  for (let n = min; n <= max; n++) {
    if (!used.has(n)) list.push(n);
  }
  return list;
}

/* ===== 写真の保存（IndexedDB。この端末のブラウザ内だけに保存し、送信はしない） ===== */
let photoDBPromise = null;

function openPhotoDB() {
  photoDBPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(PHOTO_DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(PHOTO_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return photoDBPromise;
}

// 1回分の読み書きを実行し、完了したら結果を返す
async function photoRequest(mode, makeRequest) {
  const db = await openPhotoDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PHOTO_STORE, mode);
    const req = makeRequest(tx.objectStore(PHOTO_STORE));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function loadPhotoIndex() {
  const keys = await photoRequest('readonly', (store) => store.getAllKeys());
  photoNumbers = new Set(keys);
}

const getPhoto = (n) => photoRequest('readonly', (store) => store.get(n));
const putPhoto = (n, blob) => photoRequest('readwrite', (store) => store.put(blob, n));
const clearPhotos = () => photoRequest('readwrite', (store) => store.clear());

// ファイル名の先頭の数字を番号として読み取る（例：「12.jpg」「012_tanaka.png」→ 12）。対象外なら null
function numberFromFileName(name) {
  const half = name.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  const m = half.match(/^(\d+)/);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= NUM_MIN && n <= NUM_MAX ? n : null;
}

// 写真を長辺 maxEdge 以下の JPEG に縮小する（保存容量の節約と、回転中に使う小さい写真の作成に使う）
async function shrinkPhoto(file, maxEdge = PHOTO_MAX_EDGE) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('画像を開けませんでした'));
      img.src = url;
    });
    const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';                 // 透過 PNG の透明部分を白にする
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('変換に失敗しました'))), 'image/jpeg', 0.85);
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

/* ===== 効果音（Web Audio API で合成） ===== */
let audioCtx = null;
let noiseBuffer = null;

function getAudio() {
  if (!state.sound) return null;
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    audioCtx = new AC();
  }
  if (audioCtx.state === 'suspended') audioCtx.resume();
  return audioCtx;
}

// ドラムロールの1打（短いノイズ）
function playTick() {
  const ctx = getAudio();
  if (!ctx) return;
  if (!noiseBuffer) {
    noiseBuffer = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 0.08), ctx.sampleRate);
    const data = noiseBuffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  }
  const t = ctx.currentTime;
  const src = ctx.createBufferSource();
  src.buffer = noiseBuffer;
  const filter = ctx.createBiquadFilter();
  filter.type = 'bandpass';
  filter.frequency.value = 260;
  filter.Q.value = 0.9;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.7, t);
  gain.gain.exponentialRampToValueAtTime(0.001, t + 0.06);
  src.connect(filter).connect(gain).connect(ctx.destination);
  src.start(t);
  src.stop(t + 0.08);
}

// 決定音（ド・ミ・ソ・ドの和音を順に鳴らす）
function playChime() {
  const ctx = getAudio();
  if (!ctx) return;
  const t0 = ctx.currentTime;
  [523.25, 659.25, 783.99, 1046.5].forEach((freq, i) => {
    const t = t0 + i * 0.08;
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.value = freq;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.35, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.9);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.95);
  });
}

/* ===== トップ画面 ===== */
// 全角数字も受け付け、整数に変換する。不正なら null
function parseNumber(value) {
  const half = value.trim().replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  if (!/^\d+$/.test(half)) return null;
  return Number(half);
}

function validateRange() {
  const minRaw = el.minInput.value;
  const maxRaw = el.maxInput.value;
  const min = parseNumber(minRaw);
  const max = parseNumber(maxRaw);
  let error = '';
  let bad = [];

  if (!minRaw.trim() || !maxRaw.trim()) {
    error = '最小と最大の両方を入力してください';
    bad = [!minRaw.trim() && el.minInput, !maxRaw.trim() && el.maxInput];
  } else if (min === null || max === null) {
    error = '整数で入力してください';
    bad = [min === null && el.minInput, max === null && el.maxInput];
  } else if (min < NUM_MIN || min > NUM_MAX || max < NUM_MIN || max > NUM_MAX) {
    error = `${NUM_MIN}〜${NUM_MAX} の範囲で入力してください`;
    bad = [(min < NUM_MIN || min > NUM_MAX) && el.minInput, (max < NUM_MIN || max > NUM_MAX) && el.maxInput];
  } else if (min > max) {
    error = '最小は最大以下の数にしてください';
    bad = [el.minInput, el.maxInput];
  }

  el.rangeError.textContent = error;
  [el.minInput, el.maxInput].forEach((input) => {
    input.setAttribute('aria-invalid', bad.includes(input) ? 'true' : 'false');
  });
  return error ? null : { min, max };
}

function renderTop() {
  const range = state.game || DEFAULT_RANGE;
  el.minInput.value = range.min;
  el.maxInput.value = range.max;
  el.rangeError.textContent = '';
  el.minInput.setAttribute('aria-invalid', 'false');
  el.maxInput.setAttribute('aria-invalid', 'false');

  const g = state.game;
  el.resumeBtn.hidden = !g;
  el.resumeInfo.hidden = !g;
  if (g) {
    el.resumeInfo.textContent = `前回のゲーム：${g.min}〜${g.max}（${g.drawn.length}個 出ています）`;
  }
  renderPhotoSettings();
}

function renderPhotoSettings(message = '') {
  if (photoUnavailable) {
    el.photoSummary.textContent = '📷 写真の設定（この端末では使えません）';
    el.photoStatus.textContent = 'このブラウザでは写真を保存できません。プライベートモードの場合は通常モードで開いてください。';
    el.photoInput.disabled = true;
    el.photoClearBtn.hidden = true;
    return;
  }
  const count = photoNumbers.size;
  el.photoSummary.textContent = count ? `📷 写真の設定（${count}枚 読み込み済み）` : '📷 写真の設定（未設定）';
  const list = count
    ? `登録済みの番号：${[...photoNumbers].sort((a, b) => a - b).join('、')}`
    : 'まだ写真はありません';
  el.photoStatus.textContent = message ? `${message}\n${list}` : list;
  el.photoClearBtn.hidden = count === 0;
}

el.photoInput.addEventListener('change', async () => {
  const files = [...el.photoInput.files];
  el.photoInput.value = '';                    // 同じファイルを選び直しても反応するように
  if (files.length === 0) return;

  el.photoInput.disabled = true;
  let saved = 0;
  const skipped = [];
  for (const [i, file] of files.entries()) {
    el.photoStatus.textContent = `読み込み中…（${i + 1} / ${files.length}）`;
    const n = numberFromFileName(file.name);
    if (n === null) {
      skipped.push(file.name);
      continue;
    }
    try {
      await putPhoto(n, await shrinkPhoto(file));
      photoNumbers.add(n);
      saved++;
    } catch {
      skipped.push(file.name);
    }
  }
  el.photoInput.disabled = false;

  let message = `${saved}枚を読み込みました。`;
  if (skipped.length) {
    message += `\n読み込めなかったファイル（ファイル名の先頭が${NUM_MIN}〜${NUM_MAX}の数字でない、または画像を開けない）：${skipped.join('、')}`;
  }
  clearThumbs();                               // 写真が変わったので、回転用の小さい写真は作り直す
  renderPhotoSettings(message);
});

el.photoClearBtn.addEventListener('click', async () => {
  if (!confirm('読み込んだ写真をすべて削除します。よろしいですか？')) return;
  try {
    await clearPhotos();
    photoNumbers.clear();
    clearThumbs();
    renderPhotoSettings('写真をすべて削除しました。');
  } catch {
    renderPhotoSettings('写真を削除できませんでした。');
  }
});

el.form.addEventListener('submit', (e) => {
  e.preventDefault();
  const range = validateRange();
  if (!range) return;
  if (state.game && state.game.drawn.length > 0 &&
      !confirm('前回のゲームの記録は消えます。新しく始めますか？')) {
    return;
  }
  state.game = { min: range.min, max: range.max, drawn: [] };
  saveState();
  goTo('game');
});

el.resumeBtn.addEventListener('click', () => goTo('game'));

/* ===== ゲーム画面 ===== */
function renderSoundBtn() {
  el.soundBtn.textContent = state.sound ? '🔊 音あり' : '🔇 音なし';
  el.soundBtn.setAttribute('aria-pressed', String(state.sound));
}

function renderStatus() {
  const left = remainingNumbers().length;
  const finished = left === 0;
  el.remaining.textContent = finished ? '全部の番号が出ました！' : `残り ${left} 個`;

  el.spinBtn.classList.toggle('is-stop', phase === 'spinning');
  el.spinBtn.textContent = finished ? 'おしまい' : phase === 'spinning' ? 'ストップ' : 'スタート';
  el.spinBtn.disabled = finished || phase === 'stopping';
  el.backBtn.disabled = phase !== 'idle';
}

function addHistoryItem(n, isNew) {
  const li = document.createElement('li');
  li.textContent = n;
  if (isNew) li.classList.add('is-new');
  el.history.appendChild(li);
}

function renderHistory() {
  el.history.replaceChildren();
  state.game.drawn.forEach((n) => addHistoryItem(n, false));
  updateHistoryMeta();
}

function updateHistoryMeta() {
  const count = state.game.drawn.length;
  const total = state.game.max - state.game.min + 1;
  el.drawnCount.textContent = `（${count} / ${total}）`;
  el.historyEmpty.hidden = count > 0;
}

/* ----- 写真の表示 ----- */
// 写真を1枚以上読み込んでいるときだけ、円の横（スマホでは下）に写真の枠を出す
function renderPhotoSlot() {
  const usePhotos = photoNumbers.size > 0;
  el.rouletteArea.classList.toggle('has-photos', usePhotos);
  el.photoSlot.hidden = !usePhotos;
}

// 止まったときの写真を片付ける（Object URL もここで解放する）
function clearPhotoCard() {
  closePhotoOverlay();
  el.photoCard.hidden = true;
  el.photoImg.removeAttribute('src');
  if (photoURL) {
    URL.revokeObjectURL(photoURL);
    photoURL = null;
  }
}

// 枠に案内の文字だけを出す
function showPlaceholder(text) {
  el.photoSpin.hidden = true;
  el.photoPlaceholder.textContent = text;
  el.photoPlaceholder.hidden = false;
}

function hidePhoto(text = '写真はここに出ます') {
  photoToken++;
  clearPhotoCard();
  showPlaceholder(text);
}

// 止まった番号の写真を、切り抜かずに全体が見える形で表示する。
// 読み込みが終わるまでは、回転中の写真（同じ番号）をそのまま見せておく
async function showPhoto(n) {
  photoToken++;
  const token = photoToken;
  clearPhotoCard();
  if (!photoNumbers.has(n)) {
    showPlaceholder('この番号の写真はありません');
    return;
  }
  let blob = null;
  try {
    blob = await getPhoto(n);
  } catch {
    // 読み込めなかったときは写真なしとして扱う
  }
  if (token !== photoToken) return;            // 待っている間に次の回転が始まった
  if (!blob) {
    showPlaceholder('この番号の写真はありません');
    return;
  }
  photoURL = URL.createObjectURL(blob);
  el.photoImg.src = photoURL;
  el.photoSpin.hidden = true;
  el.photoPlaceholder.hidden = true;
  el.photoCard.hidden = false;                 // 表示し直すたびに登場アニメーションが再生される
}

/* ----- 回転中の写真 ----- */
// 回転中は大きな写真だと表示が間に合わないため、小さい写真を前もって作っておく
async function prepareThumbs() {
  for (const n of photoNumbers) {
    if (thumbURLs.has(n)) continue;
    try {
      const blob = await getPhoto(n);
      if (!blob) continue;
      const thumb = await shrinkPhoto(blob, PHOTO_THUMB_EDGE);
      if (!photoNumbers.has(n) || thumbURLs.has(n)) continue;   // 作っている間に写真が変わった
      thumbURLs.set(n, URL.createObjectURL(thumb));
    } catch {
      // 作れなかった番号は、回転中は空の枠になる
    }
  }
}

function clearThumbs() {
  thumbURLs.forEach((url) => URL.revokeObjectURL(url));
  thumbURLs.clear();
}

// 点滅に敏感な人への配慮：端末で「視差効果を減らす」が有効なら回転中の写真は出さない
const useSpinPhotos = () =>
  photoNumbers.size > 0 && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// いまルーレットに出ている数字の写真を表示する（写真がなければ枠を空にする）
function updateSpinPhoto() {
  const url = thumbURLs.get(Number(el.rouletteNumber.textContent));
  if (url) {
    el.photoSpinImg.src = url;
    el.photoSpinImg.hidden = false;
  } else {
    el.photoSpinImg.hidden = true;
    el.photoSpinImg.removeAttribute('src');
  }
}

function startSpinPhotos() {
  if (!useSpinPhotos()) return;
  el.photoPlaceholder.hidden = true;
  el.photoSpin.hidden = false;
  updateSpinPhoto();
  spinPhotoTimer = setInterval(updateSpinPhoto, PHOTO_SPIN_INTERVAL_MS);
}

function stopSpinPhotos() {
  clearInterval(spinPhotoTimer);
  spinPhotoTimer = null;
}

function openPhotoOverlay() {
  if (!photoURL) return;
  el.photoOverlayImg.src = photoURL;
  el.photoOverlay.hidden = false;
}

function closePhotoOverlay() {
  el.photoOverlay.hidden = true;
  el.photoOverlayImg.removeAttribute('src');
}

el.photoCard.addEventListener('click', openPhotoOverlay);
el.photoOverlay.addEventListener('click', closePhotoOverlay);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closePhotoOverlay();
});

function renderGame() {
  const last = state.game.drawn[state.game.drawn.length - 1];
  el.rouletteNumber.textContent = last ?? '?';
  el.roulette.classList.remove('spinning', 'decided');
  renderPhotoSlot();
  if (last === undefined) hidePhoto();
  else showPhoto(last);
  prepareThumbs();                             // 待たずに裏で作る（間に合わない番号は空の枠になる）
  renderSoundBtn();
  renderHistory();
  renderStatus();
}

// 回転中の表示用に、残りの番号からランダムに1つ選ぶ（直前と同じ数字はなるべく避ける）
function showRandomNumber(pool) {
  const current = el.rouletteNumber.textContent;
  let n = pool[randomInt(pool.length)];
  if (pool.length > 1 && String(n) === current) {
    n = pool[(pool.indexOf(n) + 1) % pool.length];
  }
  el.rouletteNumber.textContent = n;
}

function startSpin() {
  const pool = remainingNumbers();
  if (pool.length === 0) return;
  phase = 'spinning';
  hidePhoto();
  el.roulette.classList.remove('decided');
  el.roulette.classList.add('spinning');
  spinTimer = setInterval(() => {
    showRandomNumber(pool);
    playTick();
  }, SPIN_INTERVAL_MS);
  startSpinPhotos();
  renderStatus();
}

function stopSpin() {
  clearInterval(spinTimer);
  spinTimer = null;
  phase = 'stopping';
  renderStatus();

  const pool = remainingNumbers();
  const result = pool[randomInt(pool.length)];   // 当選番号はここで確定

  // 少しずつ間隔を広げて減速し、最後のコマで当選番号を表示する
  let step = 0;
  const next = () => {
    step++;
    if (step >= DECEL_STEPS) {
      el.rouletteNumber.textContent = result;
      finishDraw(result);
      return;
    }
    showRandomNumber(pool);
    playTick();
    const progress = step / DECEL_STEPS;
    decelTimer = setTimeout(next, SPIN_INTERVAL_MS + DECEL_EXTRA_MS * progress * progress);
  };
  decelTimer = setTimeout(next, SPIN_INTERVAL_MS);
}

function finishDraw(result) {
  decelTimer = null;
  phase = 'idle';
  state.game.drawn.push(result);
  saveState();

  el.roulette.classList.remove('spinning');
  void el.roulette.offsetWidth;               // アニメーションを毎回再生させる
  el.roulette.classList.add('decided');
  addHistoryItem(result, true);
  updateHistoryMeta();
  renderStatus();
  playChime();
  stopSpinPhotos();
  if (!el.photoSpin.hidden) updateSpinPhoto();  // 大きい写真が出るまで、回転中の写真も当選番号にそろえる
  showPhoto(result);
}

// 画面を離れるときに回転を中断する（結果は記録しない）
function cancelSpin() {
  stopSpinPhotos();
  clearInterval(spinTimer);
  clearTimeout(decelTimer);
  spinTimer = null;
  decelTimer = null;
  phase = 'idle';
}

el.spinBtn.addEventListener('click', () => {
  if (phase === 'idle') startSpin();
  else if (phase === 'spinning') stopSpin();
});

el.soundBtn.addEventListener('click', () => {
  state.sound = !state.sound;
  saveState();
  renderSoundBtn();
});

el.backBtn.addEventListener('click', () => goTo('top'));

/* ===== 画面切り替え（ハッシュで管理し、再読み込みしても同じ画面に戻る） ===== */
function goTo(view) {
  const hash = view === 'game' ? '#/game' : '#/';
  if (location.hash === hash) route();
  else location.hash = hash;
}

function route() {
  cancelSpin();
  const wantsGame = location.hash === '#/game' && state.game;
  el.topView.hidden = !!wantsGame;
  el.gameView.hidden = !wantsGame;
  if (wantsGame) {
    renderGame();
  } else {
    hidePhoto();                               // ゲーム画面を離れたら写真の Object URL を解放する
    renderTop();
  }
  window.scrollTo(0, 0);
}

window.addEventListener('hashchange', route);
// 写真が登録されている番号を読み込んでから、最初の画面を表示する
loadPhotoIndex()
  .catch(() => { photoUnavailable = true; })
  .finally(route);
