/* ═══════════════════════════════════════════════════════
   Petale Store — localStorage 영속화 계층
   card.type: 'basic' | 'cloze' | 'occlusion'
   ═══════════════════════════════════════════════════════ */

const Store = (() => {
  const KEY = "petale.v1";        // 덱·카드·설정 (작음)
  const MEDIA_KEY = "petale.media"; // 이미지 dataURL 모음 (큼, 변경 시에만 기록)
  const MIRROR_KEY = "petale.v1.mirror"; // 동기 백업(앱이 IDB 커밋 전에 닫혀도 복구)

  let state = null;
  let onSaveCb = null;   // 저장 직후 훅 (클라우드 동기화용)
  let quotaCb = null;    // 저장 용량 초과 알림
  let writeTimer = null; // 디바운스 기록 타이머
  let firstDirtyAt = 0;  // 이번 디바운스 묶음에서 첫 변경 시각 (연속 저장 시 flush 기아 방지)
  let mediaDirty = true; // media가 마지막 기록 이후 바뀌었는지

  /* ── IndexedDB 키-값 저장 (localStorage보다 용량이 훨씬 큼) ── */
  const DB_NAME = "petale", DB_STORE = "kv";
  let dbPromise = null;
  function idb() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbPromise;
  }
  async function idbGet(key) {
    const db = await idb();
    return new Promise((resolve, reject) => {
      const r = db.transaction(DB_STORE, "readonly").objectStore(DB_STORE).get(key);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  async function idbSet(key, val) {
    const db = await idb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, "readwrite");
      tx.objectStore(DB_STORE).put(val, key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("abort"));
    });
  }

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function todayKey(ts = Date.now()) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  const DEFAULT_SETTINGS = { lang: "ko", theme: "pearl", appearance: "auto", tts: true, ttsVoice: "", bunny: "oatmeal-ivory", repBadge: true, cardBunny: true, autoStar: false, autoStarCount: 5, autoStarReset: false, reminders: false, reminderTime: "09:00", cloudSync: false, steps: SRS.defaultSteps() };

  // 첫 실행 시 빈 상태로 시작한다 (예시 덱을 자동으로 만들지 않음).
  function seed() {
    const now = Date.now();
    return {
      decks: [],
      cards: [],
      docs: [],    // { id, name, html, css, subject, created } — 빈칸(cloze) 리더용 문서
      media: {},   // { mediaId: dataURL }
      reviews: {}, // { "YYYY-MM-DD": count }
      newLog: {},  // { "deckId|YYYY-MM-DD": 오늘 시작한 새 카드 수 }
      folders: [],
      plans: [],   // 학습 플랜/마감 — { id, name, date:"YYYY-MM-DD", deckIds:[], created }
      reviewPlans: [], // 망각곡선 복습 — { id, deckId, start:"YYYY-MM-DD", intervals:[1,3,7,14,30], done:[offset], end:null, graduated:false, created }
      ratingCounts: { 0: 0, 1: 0, 2: 0, 3: 0 },
      settings: { ...DEFAULT_SETTINGS },
      updatedAt: now, // 마지막 변경 시각 — 클라우드 동기화 충돌 판정용
      notesHtmlV: 1,  // 신규 설치는 이미 HTML 메모 포맷 — 평문 이전 마이그레이션 대상 아님
      tombstones: {}, // { id: 삭제시각 } — 삭제를 기기 간에 전파(합집합 병합이 삭제를 못 지우던 문제 해결)
    };
  }

  // 임의 데이터를 정규화한 state 객체로 (서버 pull·JSON 가져오기 공용)
  function normalize(data) {
    const s = {
      decks: Array.isArray(data.decks) ? data.decks : [],
      cards: Array.isArray(data.cards) ? data.cards : [],
      docs: Array.isArray(data.docs) ? data.docs : [],
      media: data.media || {},
      reviews: data.reviews || {},
      newLog: data.newLog || {},
      folders: data.folders || [],
      plans: Array.isArray(data.plans) ? data.plans : [],
      reviewPlans: Array.isArray(data.reviewPlans) ? data.reviewPlans : [],
      ratingCounts: data.ratingCounts || { 0: 0, 1: 0, 2: 0, 3: 0 },
      settings: { ...DEFAULT_SETTINGS, ...(data.settings || {}) },
      updatedAt: data.updatedAt || Date.now(),
      notesHtmlV: data.notesHtmlV || 0, // 메모 서식(HTML) 이전 버전 플래그
      tombstones: (data.tombstones && typeof data.tombstones === "object") ? { ...data.tombstones } : {},
    };
    // 삭제 기록은 아주 오래된 것만 정리(1년) — 그보다 최근이면 아직 못 받은 기기가 있을 수 있어 유지
    { const cutoff = Date.now() - 365 * 86400000;
      for (const id of Object.keys(s.tombstones)) { if (!(Number(s.tombstones[id]) > cutoff)) delete s.tombstones[id]; }
      // 삭제된 id는 로컬 데이터에서도 제거(병합 외 경로로 들어온 경우까지 확실히)
      const dead = s.tombstones;
      if (Object.keys(dead).length) {
        s.decks = s.decks.filter(d => dead[d.id] == null);
        s.folders = s.folders.filter(f => dead[f.id] == null);
        s.docs = s.docs.filter(d => dead[d.id] == null);
        s.plans = s.plans.filter(p => dead[p.id] == null);
        s.reviewPlans = s.reviewPlans.filter(p => dead[p.id] == null && dead[p.deckId] == null);
        s.cards = s.cards.filter(c => dead[c.deckId] == null && (dead[c.id] == null || Number(c.mtime) > dead[c.id]));
      }
    }
    const escHTML = x => String(x).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    // 메모를 평문 → HTML로 1회 이전(서식 지원 전 메모는 escape + 줄바꿈 <br> 변환). HTML 메모와 섞이지 않게 플래그로 가드.
    if (s.notesHtmlV < 1) {
      s.cards.forEach(c => { if (c.notes) c.notes = escHTML(c.notes).replace(/\n/g, "<br>"); });
      s.notesHtmlV = 1;
    }
    // 예전에 'noir'(다크) 테마를 직접 고른 사용자는 다크 모드로 이전한다
    if (s.settings.theme === "noir") {
      if (!(data.settings && data.settings.appearance)) s.settings.appearance = "dark";
      s.settings.theme = "pearl";
    }
    s.cards.forEach(c => {
      c.type ??= "basic";
      c.views ??= (c.reps || 0) + (c.lapses || 0); // 반복 횟수 뱃지 — 기존 카드는 대략 시드
      // 메모 이미지: 단일(noteImageId) → 배열(noteImageIds)로 통일. 첫 장은 noteImageId로도 남겨 구버전 호환.
      if (!Array.isArray(c.noteImageIds)) c.noteImageIds = c.noteImageId ? [c.noteImageId] : [];
      c.noteImageIds = c.noteImageIds.filter(Boolean);
      c.noteImageId = c.noteImageIds[0] || null;
      // 선택(객관식/체크리스트) 카드: options를 { t: 보기, c: 정답여부 } 형태로 정규화
      if (c.type === "select") {
        const raw = Array.isArray(c.options) ? c.options : [];
        c.options = raw
          .map(o => ({ t: String(o && o.t != null ? o.t : (o && o.text != null ? o.text : "")), c: !!(o && (o.c ?? o.correct)) }))
          .filter(o => o.t.trim());
        // 틀린 보기 자동 채우기(같은 덱 다른 카드에서 랜덤) 설정
        c.autoWrong = !!c.autoWrong;
        let n = Math.round(Number(c.autoWrongN));
        if (!Number.isFinite(n) || n < 0) n = c.autoWrong ? 4 : 0;
        c.autoWrongN = Math.min(10, n);
      }
      // 시퀀스(순서 맞추기) 형식 폐지 — 기존 카드는 기본 Q&A로 변환(제목=앞면, 순서=뒷면 번호목록)
      if (c.type === "sequence") {
        const items = Array.isArray(c.seq) ? c.seq.map(x => String(x)) : [];
        const esc = x => String(x).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        if (items.length) {
          const list = "<ol>" + items.map(x => `<li>${esc(x)}</li>`).join("") + "</ol>";
          c.back = c.back ? `${c.back}<br>${list}` : list;
        }
        c.type = "basic";
        delete c.seq;
      }
    });
    s.decks.forEach(d => { d.newPerDay ??= 20; });
    repairDuplicateDecks(s); // 동기화로 생긴 '같은 이름 중복 덱' 복구(내용 보존)
    mergeReviewPlansByDeck(s); // 한 덱에 복습 플랜이 여러 개면 하나로(완료 상태 합침)
    return s;
  }

  // 카드 내용 서명 — 같은 카드인지 판단용(id가 아닌 내용 기준)
  function cardSig(c) {
    return `${c.type || "basic"}\u0000${c.front || ""}\u0000${c.back || ""}\u0000${c.clozeIndex ?? ""}\u0000${c.imageId || ""}`;
  }
  // 더 많이 학습한(= 더 최신 진도) 카드를 고른다
  function cardScore(c) { return (c.views || 0) + (c.reps || 0) + (c.lapses || 0) + (c.interval || 0); }

  // 동기화(id 합집합 병합)로 같은 덱이 두 벌로 갈라진 경우를 복구한다.
  //  - 같은 '이름 + 폴더'이고 내용이 겹치는(= 복제가 확실한) 덱만 하나로 합친다.
  //  - 카드 내용은 절대 잃지 않는다: 동일 내용 카드는 더 많이 학습한 쪽을 남기고, 고유 카드는 그대로 옮긴다.
  //  - 복습/학습 플랜의 deckId도 canonical로 재지정하고, 같은 덱의 복습 플랜은 done을 합쳐 하나로.
  // normalize에서 매번 호출 — 중복이 없으면 아무것도 바꾸지 않는다(멱등).
  function repairDuplicateDecks(s) {
    if (!Array.isArray(s.decks) || s.decks.length < 2) return s;
    const cardsByDeck = new Map();
    for (const c of s.cards) { (cardsByDeck.get(c.deckId) || cardsByDeck.set(c.deckId, []).get(c.deckId)).push(c); }
    const sigsOf = (id) => new Set((cardsByDeck.get(id) || []).map(cardSig));

    const groups = new Map();
    for (const d of s.decks) {
      const key = (d.name || "").trim() + "\u0000" + (d.folderId || "");
      (groups.get(key) || groups.set(key, []).get(key)).push(d);
    }
    const remap = new Map();      // 중복 덱 id -> canonical 덱 id
    const removeDeck = new Set();
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const activity = d => (cardsByDeck.get(d.id) || []).reduce((n, c) => n + cardScore(c), 0);
      group.sort((a, b) => activity(b) - activity(a) || (b.created || 0) - (a.created || 0));
      const canon = group[0];
      const canonSigs = sigsOf(canon.id);
      for (let i = 1; i < group.length; i++) {
        const dup = group[i];
        const dupCards = cardsByDeck.get(dup.id) || [];
        const overlaps = dupCards.some(c => canonSigs.has(cardSig(c)));
        // 복제가 확실할 때만 합친다(내용 겹침 또는 빈 덱). 그 외엔 그대로 둔다.
        if (dupCards.length === 0 || overlaps) {
          remap.set(dup.id, canon.id); removeDeck.add(dup.id);
          dupCards.forEach(c => canonSigs.add(cardSig(c))); // 체인 중복까지 흡수
        }
      }
    }
    if (!remap.size) return s;

    const canonIds = new Set(remap.values());
    const out = [];
    const sigIdx = new Map(); // canonId -> Map(sig -> out 인덱스)
    for (const c of s.cards) {
      c.deckId = remap.get(c.deckId) || c.deckId;
      if (!canonIds.has(c.deckId)) { out.push(c); continue; }
      let m = sigIdx.get(c.deckId); if (!m) { m = new Map(); sigIdx.set(c.deckId, m); }
      const k = cardSig(c);
      if (!m.has(k)) { m.set(k, out.length); out.push(c); }
      else { const i = m.get(k); if (cardScore(c) > cardScore(out[i])) out[i] = c; } // 더 학습한 카드 유지
    }
    s.cards = out;
    s.decks = s.decks.filter(d => !removeDeck.has(d.id));

    (s.plans || []).forEach(p => { if (Array.isArray(p.deckIds)) p.deckIds = [...new Set(p.deckIds.map(id => remap.get(id) || id))]; });
    (s.reviewPlans || []).forEach(p => { if (remap.has(p.deckId)) p.deckId = remap.get(p.deckId); });
    return s;
  }

  // 한 덱에 복습 플랜이 여러 개면 하나로 합친다(두 기기에서 각각 만든 경우 대비).
  // 완료 체크(done)·실제 완료일(doneAt)은 모두 합쳐 어느 쪽도 잃지 않는다. normalize에서 항상 실행.
  function mergeReviewPlansByDeck(s) {
    if (!Array.isArray(s.reviewPlans) || s.reviewPlans.length < 2) return s;
    const byDeck = new Map();
    for (const p of s.reviewPlans) {
      if (!p || !p.deckId) continue;
      const ex = byDeck.get(p.deckId);
      if (!ex) { byDeck.set(p.deckId, p); continue; }
      ex.done = [...new Set([...(ex.done || []), ...(p.done || [])])].sort((a, b) => a - b);
      const doneAt = { ...(p.doneAt || {}), ...(ex.doneAt || {}) };
      for (const k of Object.keys(p.doneAt || {})) {
        const da = (ex.doneAt || {})[k], db = p.doneAt[k];
        if (da && db) doneAt[k] = da < db ? da : db;
      }
      ex.doneAt = doneAt;
      if (p.start && (!ex.start || p.start < ex.start)) ex.start = p.start;
      ex.graduated = !!(ex.graduated && p.graduated);
    }
    s.reviewPlans = [...byDeck.values()];
    return s;
  }

  // 비동기 로드: IndexedDB → (없으면) localStorage 마이그레이션 → (없으면) seed
  async function load() {
    try {
      let rest = await idbGet(KEY);
      let media = await idbGet(MEDIA_KEY);
      if (!rest) {
        // 구버전 localStorage 데이터 1회 이관
        const raw = localStorage.getItem(KEY);
        if (raw) {
          const d = JSON.parse(raw);
          rest = d; media = d.media;
        }
      }
      // 동기 백업 복구: 앱이 IDB 커밋 전에 닫혔다면 미러가 더 최신일 수 있다.
      try {
        const mraw = localStorage.getItem(MIRROR_KEY);
        if (mraw) {
          const mirror = JSON.parse(mraw);
          if (mirror && (!rest || (mirror.updatedAt || 0) > (rest.updatedAt || 0))) {
            rest = { ...mirror, media: (rest && rest.media) || media };
            mediaDirty = true; // 미러엔 media가 없으니 기존 media 유지해 다시 기록
          }
        }
      } catch { /* 미러 손상 무시 */ }
      if (rest) {
        state = normalize({ ...rest, media: media || rest.media || {} });
        mediaDirty = true;      // 첫 flush 때 media도 기록(이관 완료)
        await flush();
        try { localStorage.removeItem(KEY); } catch { /* 용량 회수 */ }
        return state;
      }
    } catch (e) { /* 손상/미지원 시 새로 시작 */ }
    state = seed();
    mediaDirty = true;
    await flush();
    return state;
  }

  // 실제 IndexedDB 기록: state(작음)는 항상, media(큼)는 변경 시에만.
  async function flush() {
    if (writeTimer) { clearTimeout(writeTimer); writeTimer = null; }
    firstDirtyAt = 0;
    try {
      const { media, ...rest } = state;
      await idbSet(KEY, rest);
      if (mediaDirty) { await idbSet(MEDIA_KEY, media); mediaDirty = false; }
      // IDB에 안전히 기록됐으니 동기 백업은 더 필요 없다.
      try { localStorage.removeItem(MIRROR_KEY); } catch { /* 무시 */ }
      return true;
    } catch (e) {
      if (quotaCb) quotaCb(e);
      return false;
    }
  }

  // 동기 백업: 작은 state(미디어 제외)만 localStorage에 즉시 기록.
  // IDB write는 비동기라 앱이 바로 닫히면 커밋 전 유실될 수 있어 — 이 경로는 동기라 즉시 영속된다.
  function writeMirror() {
    try {
      const { media, ...rest } = state;
      localStorage.setItem(MIRROR_KEY, JSON.stringify(rest));
    } catch { /* 용량 초과 등 — IDB가 주 저장소이므로 무시 */ }
  }

  // touch=true(기본): 변경 시각 갱신 + 동기화 훅 호출.
  // touch=false: 서버에서 받은 데이터를 반영할 때 — 시각을 건드리지 않고 훅도 안 쏜다.
  // 기록은 디바운스로 비동기 처리(대용량 이미지 저장이 UI를 막지 않음). 낙관적으로 true 반환.
  function save(opts = {}) {
    const touch = opts.touch !== false;
    if (touch) state.updatedAt = Date.now();
    const now = Date.now();
    if (!firstDirtyAt) firstDirtyAt = now;
    // 연속 저장(빠른 평가/편집)으로 flush가 계속 밀리지 않게 — 1초 넘게 밀렸으면 지금 기록.
    if (now - firstDirtyAt >= 1000) { flush(); }
    else { clearTimeout(writeTimer); writeTimer = setTimeout(() => { flush(); }, 250); }
    if (touch && onSaveCb) { try { onSaveCb(); } catch { /* 동기화 실패가 앱을 막지 않게 */ } }
    return true;
  }

  // 즉시 저장(디바운스 무시) — 학습 중 카드 한 장 평가할 때마다 바로 기록해 유실을 없앤다.
  // 동기 미러(즉시 영속) + IDB flush. 동기화 훅(dirty 표시)도 호출해 서버로도 바로 반영되게.
  function saveNow(opts = {}) {
    const touch = opts.touch !== false;
    if (touch) state.updatedAt = Date.now();
    writeMirror();                 // 동기 — 지금 당장 크래시해도 이 카드까지 남는다
    const p = flush();             // 비동기 IDB 기록(주 저장소)
    if (touch && onSaveCb) { try { onSaveCb(); } catch { /* 무시 */ } }
    return p;
  }

  // 탭을 닫거나 숨길 때: 먼저 동기 백업(확실), 이어서 IDB flush(대기 중일 때).
  if (typeof window !== "undefined") {
    const flushNow = () => { writeMirror(); if (writeTimer) flush(); };
    window.addEventListener("visibilitychange", () => { if (document.hidden) flushNow(); });
    window.addEventListener("pagehide", flushNow);
  }

  // 저장 훅 등록/해제 (로그인 시 클라우드 푸시 예약, 로그아웃 시 해제)
  function setOnSave(fn) { onSaveCb = fn; }
  // 저장 용량 초과 알림 등록
  function setQuotaHandler(fn) { quotaCb = fn; }

  // 서버 컬렉션을 로컬로 반영 (pull). updatedAt은 서버 값 유지, 훅 미발동.
  // 이미지는 서버에 없으므로(기기 로컬 보관) 로컬 media를 유지한다.
  function replaceState(data) {
    const localMedia = (state && state.media) || {};
    const media = (data.media && Object.keys(data.media).length) ? data.media : localMedia;
    state = normalize({ ...data, media });
    mediaDirty = true;
    save({ touch: false });
  }

  // 새 계정 로그인 시 이전 사용자 데이터가 섞이지 않도록 초기 상태로 리셋
  function reset() {
    state = seed();
    mediaDirty = true;
    save({ touch: false });
    return state;
  }

  /* ── settings ── */
  function setSetting(key, value) {
    state.settings[key] = value;
    save();
  }
  // 학습 단계(새 카드 '다시'/'어려움', 복습 실패 간격) 저장 + SRS 엔진에 즉시 반영
  function setSteps(partial) {
    state.settings.steps = { ...(state.settings.steps || SRS.defaultSteps()), ...partial };
    SRS.setSteps(state.settings.steps);
    save();
  }

  /* ── decks ── */
  function addDeck(name, desc, newPerDay = 20) {
    const deck = { id: uid(), name, desc, newPerDay, created: Date.now() };
    state.decks.push(deck);
    save();
    return deck;
  }
  function updateDeck(id, name, desc, newPerDay) {
    const d = state.decks.find(x => x.id === id);
    if (d) {
      d.name = name; d.desc = desc;
      if (newPerDay != null) d.newPerDay = newPerDay;
      save();
    }
  }
  // 삭제 기록 — 지운 id를 tombstones에 남겨 다른 기기에도 '삭제'가 전파되게 한다.
  function tomb(ids) {
    if (!state.tombstones) state.tombstones = {};
    const now = Date.now();
    for (const id of (Array.isArray(ids) ? ids : [ids])) if (id) state.tombstones[id] = now;
  }
  function deleteDeck(id) {
    tomb([id, ...state.cards.filter(c => c.deckId === id).map(c => c.id)]);
    state.decks = state.decks.filter(d => d.id !== id);
    state.cards = state.cards.filter(c => c.deckId !== id);
    gcMedia();
    save();
  }
  // 여러 덱을 한 번에 삭제(다중 선택용) — save()를 한 번만 호출한다.
  function deleteDecks(ids) {
    const kill = new Set(ids);
    tomb([...kill, ...state.cards.filter(c => kill.has(c.deckId)).map(c => c.id)]);
    state.decks = state.decks.filter(d => !kill.has(d.id));
    state.cards = state.cards.filter(c => !kill.has(c.deckId));
    gcMedia();
    save();
  }
  function getDeck(id) { return state.decks.find(d => d.id === id); }

  // 이름/설명/한도 외의 필드(폴더, 공유 상태 등)를 부분 갱신
  function patchDeck(id, patch) {
    const d = state.decks.find(x => x.id === id);
    if (d) { Object.assign(d, patch); save(); }
  }

  /* ── folders ── */
  function addFolder(name, icon, color, parentId, pattern) {
    const folder = { id: uid(), name, icon, color, pattern: pattern || "cream-dots", parentId: parentId || null };
    state.folders.push(folder);
    save();
    return folder;
  }
  function updateFolder(id, patch) {
    const f = state.folders.find(x => x.id === id);
    if (!f) return;
    // 순환 방지: 자기 자신이나 자기 하위 폴더를 상위로 지정할 수 없음
    if ("parentId" in patch) {
      const pid = patch.parentId || null;
      if (pid === id || (pid && isDescendantFolder(pid, id))) delete patch.parentId;
    }
    Object.assign(f, patch);
    save();
  }
  function deleteFolder(id) {
    const gone = state.folders.find(f => f.id === id);
    const up = gone ? (gone.parentId || null) : null;
    tomb(id);
    state.folders = state.folders.filter(f => f.id !== id);
    // 하위 폴더·덱은 삭제된 폴더의 상위로 끌어올린다(사라지지 않게)
    state.folders.forEach(f => { if (f.parentId === id) f.parentId = up; });
    state.decks.forEach(d => { if (d.folderId === id) d.folderId = up; });
    save();
  }
  function getFolder(id) { return state.folders.find(f => f.id === id); }
  // maybeId 가 ancestorId 의 하위(자손) 폴더인가?
  function isDescendantFolder(maybeId, ancestorId) {
    let cur = state.folders.find(f => f.id === maybeId);
    const seen = new Set();
    while (cur && cur.parentId && !seen.has(cur.id)) {
      if (cur.parentId === ancestorId) return true;
      seen.add(cur.id);
      cur = state.folders.find(f => f.id === cur.parentId);
    }
    return false;
  }
  function childFolders(parentId) {
    return state.folders.filter(f => (f.parentId || null) === (parentId || null));
  }

  /* ── media ── */
  function addMedia(dataURL) {
    const id = uid();
    state.media[id] = dataURL;
    mediaDirty = true;
    return id;
  }
  function getMedia(id) { return state.media[id]; }
  // 다른 기기에서 받은 이미지를 로컬에 넣는다 (동기화 하강). 시각/훅 건드리지 않음.
  function putMedia(id, dataURL) {
    if (!id || !dataURL || state.media[id]) return;
    state.media[id] = dataURL;
    mediaDirty = true;
    save({ touch: false });
  }
  // 카드가 참조하는 모든 미디어 id
  const cardMediaIds = c => [c.imageId, c.frontImageId, c.backImageId, c.noteImageId, ...(Array.isArray(c.noteImageIds) ? c.noteImageIds : [])];
  // 문서가 참조하는 미디어 id(PDF 문서의 pdfId)
  const docMediaIds = () => state.docs.map(d => d && d.pdfId);
  function allMediaIds() {
    return [...state.cards.flatMap(cardMediaIds), ...docMediaIds()].filter(Boolean);
  }
  function referencedMedia() {
    return [...new Set(allMediaIds())];
  }
  function gcMedia() {
    const used = new Set(allMediaIds());
    for (const id of Object.keys(state.media)) {
      if (!used.has(id)) { delete state.media[id]; mediaDirty = true; }
    }
  }

  /* ── cards ── */
  function addCard(deckId, fields) {
    const card = {
      id: uid(),
      deckId,
      type: "basic",
      created: Date.now(),
      mtime: Date.now(),
      ...fields,
      ...SRS.newCardState(),
    };
    state.cards.push(card);
    const ok = save();
    return ok ? card : null;
  }
  function updateCard(id, fields) {
    const c = state.cards.find(x => x.id === id);
    if (c) { Object.assign(c, fields); if (!("mtime" in fields)) c.mtime = Date.now(); save(); }
  }
  function deleteCard(id) {
    tomb(id);
    state.cards = state.cards.filter(c => c.id !== id);
    gcMedia();
    save();
  }
  // 여러 카드를 한 번에 삭제(다중 선택용) — save()를 한 번만 호출한다.
  function deleteCards(ids) {
    const kill = new Set(ids);
    tomb([...kill]);
    state.cards = state.cards.filter(c => !kill.has(c.id));
    gcMedia();
    save();
  }
  function cardsOf(deckId) { return state.cards.filter(c => c.deckId === deckId); }

  /* ── 섹션(덱 안의 장·챕터) ──
     카드의 section 필드(문자열)로 묶는다. 별도 저장 구조 없이 카드에서 모은 뒤
     자연 정렬(숫자 인식)로 돌려준다 → "1" < "1-1" < "1-2" < "1-10" < "2" 처럼
     번호 매긴 장이 올바른 순서로 보인다. */
  // 장(섹션)을 '처음 등장한 순서(= 추가/가져온 순서)'로 돌려준다. 알파벳 정렬하지 않는다.
  // 기존 장에 카드를 더 넣어도 그 장의 위치는 유지되고(첫 카드 기준), 새 장은 맨 뒤로 간다.
  function sectionsOf(deckId) {
    const firstSeen = new Map();
    for (const c of state.cards) {
      if (c.deckId !== deckId) continue;
      const s = (c.section || "").trim();
      if (!s) continue;
      const t = c.created || 0;
      const prev = firstSeen.get(s);
      if (prev == null || t < prev) firstSeen.set(s, t);
    }
    return [...firstSeen.keys()].sort((a, b) =>
      (firstSeen.get(a) - firstSeen.get(b)) ||
      a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
  }
  // cloze/occlusion은 같은 노트에서 나온 형제 카드가 함께 묶이도록 섹션을 형제 전체에 반영
  function noteSiblings(card) {
    if (!card) return [];
    if (card.type === "cloze" && card.clozeNoteId)
      return state.cards.filter(c => c.type === "cloze" && c.clozeNoteId === card.clozeNoteId);
    if (card.type === "occlusion" && card.occNoteId)
      return state.cards.filter(c => c.type === "occlusion" && c.occNoteId === card.occNoteId);
    return [card];
  }
  function setSection(cardId, section) {
    const base = state.cards.find(c => c.id === cardId);
    if (!base) return;
    const val = (section || "").trim();
    const now = Date.now();
    noteSiblings(base).forEach(c => { c.section = val; c.mtime = now; });
    save();
  }

  /* ── 문서(빈칸 리더) ── */
  function addDoc(name, html, css, subject) {
    const doc = { id: uid(), name: name || "문서", html: html || "", css: css || "", subject: subject || "", created: Date.now() };
    state.docs.push(doc);
    save();
    return doc;
  }
  // PDF 문서: 본문 대신 pdfId(미디어)로 원본 PDF를 가리킨다. 리더는 pdfId가 있으면 PDF로 렌더.
  function addPdfDoc(name, pdfId, subject) {
    const doc = { id: uid(), name: name || "PDF", html: "", css: "", subject: subject || "", created: Date.now(), pdfId };
    state.docs.push(doc);
    save();
    return doc;
  }
  function updateDoc(id, patch) {
    const d = state.docs.find(x => x.id === id);
    if (d) { Object.assign(d, patch); save(); }
  }
  // 공유로 받은 문서들을 추가 — 이름+과목이 같은 문서가 이미 있으면 건너뛴다. 추가된 개수 반환.
  function importSharedDocs(docs) {
    if (!Array.isArray(docs)) return 0;
    const now = Date.now();
    const key = d => `${(d.name || "").trim()}\u0000${(d.subject || "").trim()}`;
    const have = new Set(state.docs.map(key));
    let added = 0;
    docs.forEach((d, i) => {
      if (!d || typeof d.html !== "string") return;
      if (have.has(key(d))) return;
      have.add(key(d));
      state.docs.push({ id: uid() + i.toString(36), name: d.name || "문서", html: d.html || "", css: d.css || "", subject: d.subject || "", created: now + i });
      added++;
    });
    if (added) save();
    return added;
  }
  function deleteDoc(id) {
    tomb(id);
    state.docs = state.docs.filter(d => d.id !== id);
    gcMedia(); // PDF 문서였다면 원본 미디어도 회수
    save();
  }
  function getDoc(id) { return state.docs.find(d => d.id === id); }

  // 선택한 카드들을 다른 덱으로 이동(학습 일정·내용은 그대로 유지)
  function moveCards(ids, targetDeckId) {
    if (!getDeck(targetDeckId)) return;
    const set = new Set(ids);
    state.cards.forEach(c => { if (set.has(c.id)) c.deckId = targetDeckId; });
    save();
  }

  // 대량 추가(가져오기): [{type, front, back, imageId, rects, hideIndex, clozeIndex}, …]
  function bulkAddCards(deckId, rows) {
    const now = Date.now();
    rows.forEach((row, i) => {
      state.cards.push({
        id: uid() + i.toString(36),
        deckId,
        type: "basic",
        created: now,
        mtime: now,
        ...row,
        ...SRS.newCardState(),
      });
    });
    return save();
  }

  // 이미지 가리기 동기화: 같은 이미지에서 나온 형제 카드들에 마스크 위치·이미지·모드·라벨을
  // 함께 반영한다(각 카드의 타깃 hideIndex/hideGroup은 유지). 마스크 위치/범위 수정이 모든 카드에 적용됨.
  function syncOcclusionSiblings(cardId, fields) {
    const base = state.cards.find(c => c.id === cardId);
    if (!base) return;
    let noteId = base.occNoteId;
    let siblings;
    if (noteId) {
      // 같은 노트에서 나온 카드들
      siblings = state.cards.filter(c => c.type === "occlusion" && c.occNoteId === noteId);
    } else {
      // 레거시(노트 id 없음): 같은 이미지 id 또는 같은 이미지 내용을 형제로 보고 새 노트 id 부여
      noteId = uid();
      const baseImg = state.media[base.imageId];
      siblings = state.cards.filter(c => c.type === "occlusion" &&
        (c.id === base.id || c.imageId === base.imageId || (baseImg && state.media[c.imageId] === baseImg)));
    }
    const rectCount = (fields.rects || base.rects || []).length;
    const now = Date.now();
    siblings.forEach(c => {
      c.mtime = now;
      if (fields.imageId != null) c.imageId = fields.imageId; // 이미지 교체 시 형제도 통일
      if (fields.rects) c.rects = fields.rects.map(r => ({ ...r }));
      if (fields.occMode != null) c.occMode = fields.occMode;
      if (fields.front != null) c.front = fields.front;
      ["cardScale", "fontScale", "imageScale"].forEach(k => { if (fields[k] != null) c[k] = fields[k]; });
      c.occNoteId = noteId; // 이후 편집부터는 노트 id로 확실히 묶임
      // 인덱스 타깃이면 마스크 수가 줄었을 때 범위를 벗어나지 않게 보정
      if (c.hideGroup == null && typeof c.hideIndex === "number" && rectCount > 0) {
        c.hideIndex = Math.min(c.hideIndex, rectCount - 1);
      }
    });
    save();
  }

  // cloze 노트 동기화: 한 노트에서 나온 형제 카드들(같은 clozeNoteId, 없으면 같은 덱·같은 front)의
  // 본문·메모·배율을 함께 갱신하고, 빈칸 번호 추가·삭제까지 반영한다. 남는 카드의 학습 일정은 유지.
  function syncClozeSiblings(cardId, newFront, indices, content = {}) {
    const base = state.cards.find(c => c.id === cardId);
    if (!base) return;
    let noteId = base.clozeNoteId;
    let siblings;
    if (noteId) {
      siblings = state.cards.filter(c => c.type === "cloze" && c.clozeNoteId === noteId);
    } else {
      // 레거시(식별자 없는 기존 카드): 같은 덱에서 같은 본문을 쓰는 cloze 카드를 형제로 보고 새 식별자 부여
      noteId = uid();
      siblings = state.cards.filter(c => c.type === "cloze" && c.deckId === base.deckId && c.front === base.front);
    }
    const wanted = new Set(indices);
    const byIdx = new Map();
    siblings.forEach(c => byIdx.set(c.clozeIndex, c));
    // 남는 빈칸: 기존 형제는 내용만 갱신(일정 유지), 새 빈칸은 새 카드로 추가
    const nowC = Date.now();
    indices.forEach(idx => {
      const ex = byIdx.get(idx);
      if (ex) Object.assign(ex, { front: newFront, clozeNoteId: noteId, ...content, mtime: nowC });
      else state.cards.push({
        id: uid(), deckId: base.deckId, type: "cloze", front: newFront, back: "",
        clozeIndex: idx, clozeNoteId: noteId, created: nowC, mtime: nowC, ...content, ...SRS.newCardState(),
      });
    });
    // 사라진 빈칸 번호의 형제 삭제
    const kill = new Set(siblings.filter(c => !wanted.has(c.clozeIndex)).map(c => c.id));
    if (kill.size) { tomb([...kill]); state.cards = state.cards.filter(c => !kill.has(c.id)); }
    gcMedia();
    save();
  }

  // 카드 형식 변환(기본 ↔ 빈칸). 가능한 한 학습 일정(복습 횟수·간격·예정일)을 유지한다.
  //  - 기본 → 빈칸: 기존 카드를 첫 빈칸으로 그대로 변환(일정 유지), 추가 빈칸은 새 카드.
  //  - 빈칸 → 기본: 같은 노트의 형제 빈칸 카드는 지우고 한 장으로 합침(기존 카드 일정 유지).
  function convertCardType(cardId, newType, payload = {}) {
    const base = state.cards.find(c => c.id === cardId);
    if (!base) return;
    const now = Date.now();
    if (newType === "cloze") {
      const { front, indices = [1] } = payload;
      const content = {};
      ["notes", "noteImageId", "noteImageIds", "section", "cardScale", "imageScale"].forEach(k => { if (k in payload) content[k] = payload[k]; });
      const noteId = base.clozeNoteId || uid();
      const sorted = [...new Set(indices)].sort((a, b) => a - b);
      Object.assign(base, { type: "cloze", front, back: "", clozeIndex: sorted[0], clozeNoteId: noteId, mtime: now, ...content });
      delete base.backImageId; delete base.frontImageId; // 빈칸 카드엔 앞/뒷면 이미지 없음
      for (let i = 1; i < sorted.length; i++) {
        state.cards.push({ id: uid(), deckId: base.deckId, type: "cloze", front, back: "", clozeIndex: sorted[i], clozeNoteId: noteId, created: now, mtime: now, ...content, ...SRS.newCardState() });
      }
    } else { // basic
      const { front, back } = payload;
      const sibs = noteSiblings(base).filter(c => c.id !== base.id);
      if (sibs.length) { const kill = new Set(sibs.map(c => c.id)); tomb([...kill]); state.cards = state.cards.filter(c => !kill.has(c.id)); }
      Object.assign(base, { type: "basic", front, back: back || "", mtime: now });
      ["notes", "noteImageId", "noteImageIds", "backImageId", "frontImageId", "section", "cardScale", "imageScale"].forEach(k => { if (k in payload) base[k] = payload[k]; });
      delete base.clozeIndex; delete base.clozeNoteId;
    }
    gcMedia();
    save();
  }

  // 덱의 카드를 통째로 교체(공유 덱 업데이트 받기용). 학습 일정은 새로 시작.
  function replaceDeckCards(deckId, rows) {
    tomb(state.cards.filter(c => c.deckId === deckId).map(c => c.id));
    state.cards = state.cards.filter(c => c.deckId !== deckId);
    const now = Date.now();
    rows.forEach((row, i) => {
      state.cards.push({
        id: uid() + i.toString(36),
        deckId,
        type: "basic",
        created: now + i,
        ...row,
        ...SRS.newCardState(),
      });
    });
    gcMedia();
    return save();
  }

  // 스마트 병합(공유 덱 업데이트 받기): 같은 카드는 내용·소제목만 갱신하고 복습 진도(ef/interval/due 등)는
  // 그대로 둔다. 매칭은 sourceCardId(안정적 공유 id) 우선, 없으면 내용으로. 새 카드는 추가, 원본에서
  // 사라진(= sourceCardId가 있는데 이번 목록에 없는) 카드는 제거. 사용자가 직접 넣은 카드(sourceCardId 없음)는 유지.
  function mergeDeckCards(deckId, rows) {
    const local = state.cards.filter(c => c.deckId === deckId);
    // 안정적 공유 id로 매칭: 받은 카드는 sourceCardId, 내가 만든 원본은 자기 id가 곧 공유 id.
    const bySid = new Map();
    local.forEach(c => { const key = c.sourceCardId || c.id; if (key) bySid.set(String(key), c); });
    const contentKey = c => {
      const f = String(c.front || "").trim();
      if (c.type === "cloze") return `c|${f}|${c.clozeIndex ?? ""}`;
      if (c.type === "occlusion") return `o|${f}|${c.hideIndex ?? ""}`;
      if (c.type === "sequence") return `s|${f}|${(c.seq || []).length}`;
      return `b|${f}|${String(c.back || "").trim()}`;
    };
    const byContent = new Map();
    local.forEach(c => { const k = contentKey(c); (byContent.get(k) || byContent.set(k, []).get(k)).push(c); });

    // 내용 필드만 갱신(학습 상태·id·deckId·플래그는 보존)
    const CONTENT = ["type", "front", "back", "clozeIndex", "seq", "rects", "hideIndex", "occMode", "imageId", "frontImageId", "backImageId"];
    const same = (a, b) => a === b || (a == null && b == null) || JSON.stringify(a) === JSON.stringify(b);
    const used = new Set();
    const now = Date.now();
    let added = 0, updated = 0, localNewer = 0;

    rows.forEach((row, i) => {
      if (!row || typeof row !== "object") return;
      const rsid = row.sourceCardId ? String(row.sourceCardId) : null;
      let m = (rsid && bySid.get(rsid)) || null;
      let matchedBySid = !!m;
      if (m && used.has(m)) { m = null; matchedBySid = false; }
      if (!m) { const arr = byContent.get(contentKey(row)) || []; m = arr.find(c => !used.has(c)) || null; }
      if (m) {
        used.add(m);
        // 최신본 우선(last-writer-wins): 서버본이 내 로컬 수정보다 최신일 때만 내용 갱신.
        // 내 쪽이 더 최신이면 그대로 두고(아래에서 서버로 다시 올림) 로컬 수정이 사라지지 않게 한다.
        const rmt = Number(row.mtime) || 0, lmt = Number(m.mtime) || 0;
        if (rmt >= lmt) {
          let changed = false;
          CONTENT.forEach(k => { if (k in row && !same(m[k], row[k])) { m[k] = row[k]; changed = true; } });
          const newSec = row.section || "";
          if ((m.section || "") !== newSec) { m.section = newSec; changed = true; }
          if (rmt > lmt) m.mtime = rmt;
          if (changed) updated++;
        } else {
          localNewer++; // 로컬이 더 최신 → 푸시 필요
        }
        // 내용으로 매칭된 로컬 전용 카드를 공유 id에 바인딩(다음부터 id로 매칭).
        // 내 원본 카드(자기 id로 매칭된 것)는 건드리지 않아 삭제 보호를 유지한다.
        if (rsid && !matchedBySid && !m.sourceCardId) m.sourceCardId = rsid;
      } else {
        const nc = { id: uid() + i.toString(36), deckId, type: "basic", created: now + i, mtime: now, ...row, ...SRS.newCardState() };
        state.cards.push(nc);
        used.add(nc); // 새로 추가한 카드도 보존 대상
        added++;
      }
    });

    // 남은 로컬 카드: 원본에서 온(sourceCardId 있는) 것인데 이번에 안 나왔으면 제거, 직접 추가한 건 유지
    let removed = 0;
    state.cards = state.cards.filter(c => {
      if (c.deckId !== deckId || used.has(c)) return true;
      if (c.sourceCardId) { removed++; return false; }
      return true;
    });

    // 서버에 아직 없는 로컬 카드 수(= 내가 올려야 할 분량) 집계
    const serverSids = new Set();
    rows.forEach(r => { if (r && r.sourceCardId) serverSids.add(String(r.sourceCardId)); });
    let localOnly = 0;
    state.cards.forEach(c => {
      if (c.deckId !== deckId) return;
      if (!serverSids.has(String(c.sourceCardId || c.id))) localOnly++;
    });

    gcMedia();
    save();
    return { added, updated, removed, localNewer, localOnly };
  }

  // 평가 적용. 실행 취소용 스냅샷을 반환한다.
  function applyReview(cardId, rating) {
    const c = state.cards.find(x => x.id === cardId);
    if (!c) return null;
    const prev = { ef: c.ef, interval: c.interval, reps: c.reps, lapses: c.lapses, due: c.due, againCount: c.againCount || 0, views: c.views || 0, roundViews: c.roundViews || 0, starred: c.starred, autoStarred: c.autoStarred, lastRating: (c.lastRating ?? null) };
    const wasNew = SRS.isNew(c);
    Object.assign(c, SRS.schedule(c, rating, Date.now(), true)); // 실제 저장: 복습 부담 분산(fuzz) 적용
    if (rating === 0) c.againCount = (c.againCount || 0) + 1; // '다시' 누적 횟수 (자주 틀린 카드 찾기용)
    c.lastRating = rating; // 직전에 누른 평가(다시/어려움/보통/쉬움) — 다음 복습 때 카드에 표시
    c.views = (c.views || 0) + 1;            // 총 복습 횟수(동기화·통계용 — 초기화하지 않음)
    c.roundViews = (c.roundViews || 0) + 1;  // 이번 라운드 복습 횟수(뱃지·자동별표용 — 라운드 끝에 초기화)
    // 자동 별표: 이번 라운드에 정해진 횟수만큼 복습하면 별표 (한 번만 — 수동 해제하면 다시 안 붙음)
    let autoStarred = false;
    const asN = state.settings.autoStar ? Number(state.settings.autoStarCount) || 0 : 0;
    if (asN > 0 && !c.starred && !c.autoStarred && (c.roundViews || 0) >= asN) {
      c.starred = true; c.autoStarred = true; autoStarred = true;
    }
    const key = todayKey();
    state.reviews[key] = (state.reviews[key] || 0) + 1;
    state.ratingCounts[rating] = (state.ratingCounts[rating] || 0) + 1;
    if (wasNew) {
      const nk = `${c.deckId}|${key}`;
      state.newLog[nk] = (state.newLog[nk] || 0) + 1;
    }
    save();
    return { cardId, deckId: c.deckId, prev, rating, wasNew, autoStarred };
  }

  // applyReview의 반환값으로 마지막 평가를 되돌린다
  function undoReview(entry) {
    const c = state.cards.find(x => x.id === entry.cardId);
    if (!c) return;
    Object.assign(c, entry.prev);
    const key = todayKey();
    if (state.reviews[key] > 0) state.reviews[key]--;
    if (state.ratingCounts[entry.rating] > 0) state.ratingCounts[entry.rating]--;
    if (entry.wasNew) {
      const nk = `${entry.deckId}|${key}`;
      if (state.newLog[nk] > 0) state.newLog[nk]--;
    }
    save();
  }

  function newIntroducedToday(deckId) {
    return state.newLog[`${deckId}|${todayKey()}`] || 0;
  }

  // 라운드(세트 학습) 완료 시: 이번 라운드 카드 횟수(roundViews)를 초기화하고,
  // clearAutoStars가 참이면 자동으로 붙은 별표를 해제한다. 수동 별표·총 복습 횟수(views)는 건드리지 않는다.
  function finishRound(deckIds, clearAutoStars) {
    const inSet = (Array.isArray(deckIds) && deckIds.length) ? new Set(deckIds) : null;
    let changed = false;
    for (const c of state.cards) {
      if (inSet && !inSet.has(c.deckId)) continue;
      if (c.roundViews) { c.roundViews = 0; changed = true; }
      if (clearAutoStars && c.autoStarred) { c.starred = false; c.autoStarred = false; changed = true; }
    }
    if (changed) save();
    return changed;
  }

  // 덱 학습 초기화: 모든 카드를 새 카드 상태로 되돌린다 (예약된 복습 일정도 모두 초기화)
  function resetDeckSchedule(deckId) {
    let n = 0;
    for (const c of state.cards) {
      if (c.deckId !== deckId) continue;
      Object.assign(c, SRS.newCardState());
      c.suspended = false;
      n++;
    }
    // 오늘 새 카드 도입 기록도 지워 다시 새 카드로 취급되게 한다
    for (const k of Object.keys(state.newLog)) {
      if (k.startsWith(deckId + "|")) delete state.newLog[k];
    }
    save();
    return n;
  }

  // 복습 중단(모든 덱): 앞으로의 복습을 전부 멈춘다 = 모든 카드를 suspended 처리.
  // 이 기능으로 멈춘 카드만 pausedAll로 표시해, 재개 때 '사용자가 직접 중단한 카드'는 건드리지 않는다.
  function reviewsPaused() { return !!state.settings.reviewsPaused; }
  function pauseAllReviews() {
    const now = Date.now(); let n = 0;
    for (const c of state.cards) {
      if (c.suspended) continue;            // 이미 중단된(수동 포함) 카드는 그대로 둔다
      c.suspended = true; c.pausedAll = true; c.mtime = now; n++;
    }
    state.settings.reviewsPaused = true;
    save();
    return n;
  }
  function resumeAllReviews() {
    const now = Date.now(); let n = 0;
    for (const c of state.cards) {
      if (c.pausedAll) { c.suspended = false; delete c.pausedAll; c.mtime = now; n++; }
    }
    state.settings.reviewsPaused = false;
    save();
    return n;
  }

  // 덱을 이미지까지 담은 파일용 번들로 내보낸다 (친구에게 파일로 전달 → 가져오기)
  function exportDeckBundle(deckId) {
    const deck = getDeck(deckId);
    if (!deck) return null;
    const cards = cardsOf(deckId).map(c => {
      const { id, deckId: _d, ...rest } = c; // 로컬 id·deckId는 제외
      return rest;
    });
    const media = {};
    for (const c of cards) {
      const ids = [c.imageId, c.frontImageId, c.backImageId, c.noteImageId, ...(Array.isArray(c.noteImageIds) ? c.noteImageIds : [])];
      for (const mid of ids) {
        if (mid && state.media[mid] && !media[mid]) media[mid] = state.media[mid];
      }
    }
    return { petale: "deck", v: 1, name: deck.name, desc: deck.desc || "", cards, media };
  }

  // 덱 번들 가져오기: 미디어 id를 새로 매핑해 카드 이미지가 깨지지 않게 복원한다
  // targetDeckId 를 주면 그 덱에 카드를 추가(병합)하고, 없으면 번들 이름으로 새 덱을 만든다.
  // 여러 덱을 한 파일로 — 각 덱을 단일 번들로 담는다. (가져오기는 각각 새 덱으로 복원)
  function exportDecksBundle(ids) {
    const decks = (ids || []).map(id => exportDeckBundle(id)).filter(Boolean);
    return { petale: "decks", v: 1, decks };
  }

  function importDeckBundle(bundle, targetDeckId = null) {
    // 여러 덱 묶음: 각 덱을 새 덱으로 복원(열려 있는 덱으로 합치지 않음)
    if (bundle && bundle.petale === "decks" && Array.isArray(bundle.decks)) {
      let count = 0, deckCount = 0;
      for (const b of bundle.decks) {
        try { const r = importDeckBundle(b, null); count += r.count; deckCount++; } catch { /* 개별 실패는 건너뜀 */ }
      }
      save();
      return { multi: true, count, deckCount };
    }
    if (!bundle || bundle.petale !== "deck" || !Array.isArray(bundle.cards)) throw new Error("bad_file");
    const idMap = {};
    for (const [oldId, dataURL] of Object.entries(bundle.media || {})) {
      if (typeof dataURL === "string" && dataURL.startsWith("data:")) idMap[oldId] = addMedia(dataURL);
    }
    const now = Date.now();
    const deck = targetDeckId ? getDeck(targetDeckId) : null;
    if (targetDeckId && !deck) throw new Error("bad_file");
    if (!deck) return importIntoNewDeck(bundle, idMap, now);
    let count = 0;
    bundle.cards.forEach((c, i) => {
      if (!c || typeof c !== "object") return;
      const card = { ...c, id: uid() + i.toString(36), deckId: deck.id, created: now + i, ...SRS.newCardState() };
      for (const key of ["imageId", "frontImageId", "backImageId", "noteImageId"]) {
        if (card[key]) card[key] = idMap[card[key]] || null;
      }
      if (Array.isArray(card.noteImageIds)) card.noteImageIds = card.noteImageIds.map(id => idMap[id]).filter(Boolean);
      state.cards.push(card);
      count++;
    });
    save();
    return { deck, count };
  }

  function importIntoNewDeck(bundle, idMap, now) {
    const deck = addDeck((bundle.name || "덱").slice(0, 60), (bundle.desc || "").slice(0, 200));
    let count = 0;
    bundle.cards.forEach((c, i) => {
      if (!c || typeof c !== "object") return;
      const card = { ...c, id: uid() + i.toString(36), deckId: deck.id, created: now + i, ...SRS.newCardState() };
      for (const key of ["imageId", "frontImageId", "backImageId", "noteImageId"]) {
        if (card[key]) card[key] = idMap[card[key]] || null;
      }
      if (Array.isArray(card.noteImageIds)) card.noteImageIds = card.noteImageIds.map(id => idMap[id]).filter(Boolean);
      state.cards.push(card);
      count++;
    });
    save();
    return { deck, count };
  }

  /* ── 학습 플랜 (마감/자동 분배) ── */
  function addPlan({ name, date, deckIds, dailyNew }) {
    const plan = { id: uid(), name: (name || "").slice(0, 60), date, deckIds: Array.isArray(deckIds) ? deckIds.slice() : [], dailyNew: Math.max(0, Number(dailyNew) || 0), created: Date.now() };
    state.plans.push(plan);
    save();
    return plan;
  }
  function updatePlan(id, patch) {
    const p = state.plans.find(x => x.id === id);
    if (!p) return;
    if (patch.name != null) p.name = String(patch.name).slice(0, 60);
    if (patch.date != null) p.date = patch.date;
    if (Array.isArray(patch.deckIds)) p.deckIds = patch.deckIds.slice();
    if ("dailyNew" in patch) p.dailyNew = Math.max(0, Number(patch.dailyNew) || 0);
    if ("completed" in patch) p.completed = !!patch.completed;
    save();
  }
  function deletePlan(id) { tomb(id); state.plans = state.plans.filter(p => p.id !== id); save(); }
  function getPlan(id) { return state.plans.find(p => p.id === id); }

  /* ── 망각곡선 복습 플래너 ── */
  const cleanIntervals = (arr) => {
    const a = (Array.isArray(arr) ? arr : []).map(Number).filter(n => Number.isFinite(n) && n >= 0);
    return [...new Set(a)].sort((x, y) => x - y);
  };
  function addReviewPlan({ deckId, start, intervals, end }) {
    const iv = cleanIntervals(intervals);
    const plan = {
      id: uid(), deckId,
      start: start || todayKey(),
      intervals: iv.length ? iv : [1, 3, 7, 14, 30],
      done: [], end: end || null, graduated: false, created: Date.now(),
    };
    state.reviewPlans.push(plan);
    save();
    return plan;
  }
  function updateReviewPlan(id, patch) {
    const p = state.reviewPlans.find(x => x.id === id);
    if (!p) return;
    if (patch.deckId != null) p.deckId = patch.deckId;
    if (patch.start != null) p.start = patch.start;
    if ("intervals" in patch) { const iv = cleanIntervals(patch.intervals); if (iv.length) p.intervals = iv; }
    if ("end" in patch) p.end = patch.end || null;
    if ("graduated" in patch) p.graduated = !!patch.graduated;
    if (Array.isArray(patch.done)) p.done = [...new Set(patch.done.map(Number))];
    if ("doneAt" in patch) p.doneAt = patch.doneAt || {}; // 체크포인트별 실제 복습일(밀림 재조정용)
    save();
  }
  function deleteReviewPlan(id) { tomb(id); state.reviewPlans = state.reviewPlans.filter(p => p.id !== id); save(); }
  function getReviewPlan(id) { return state.reviewPlans.find(p => p.id === id); }

  const startOfDay = (ts) => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const planDateTs = (dateStr) => { const d = new Date(String(dateStr) + "T00:00:00"); return isNaN(d) ? NaN : d.getTime(); };

  // 플랜 통계 — 복습(dueToday) / 새 학습(todayNew)을 나눠서 계산.
  // 하루 새 카드는 plan.dailyNew로 직접 정하거나(>0), 비우면 남은 날에 자동 분배.
  function planStats(plan, now = Date.now()) {
    const deckSet = new Set(plan.deckIds || []);
    const cards = state.cards.filter(c => deckSet.has(c.deckId) && !c.suspended);
    const total = cards.length;
    const learned = cards.filter(c => (c.views || 0) > 0).length;   // 한 번이라도 본 카드
    const newCards = total - learned;                               // 아직 한 번도 안 본(남은) 새 카드
    const dueToday = cards.filter(c => (c.views || 0) > 0 && c.due <= now).length; // 지금 복습 예정
    const today = startOfDay(now);
    const examTs = planDateTs(plan.date);
    const daysLeft = isNaN(examTs) ? null : Math.round((examTs - today) / SRS.DAY); // 0 = 오늘, 음수 = 지남
    const studyDays = daysLeft == null ? 1 : Math.max(1, daysLeft + 1); // 오늘~시험일 포함
    // 오늘 이미 시작한 새 카드(플랜 덱 합) — 하루 목표에서 차감
    const key = todayKey(now);
    const introducedToday = (plan.deckIds || []).reduce((a, id) => a + (state.newLog[`${id}|${key}`] || 0), 0);
    const startNew = newCards + introducedToday;                    // 오늘 시작 시점의 남은 새 카드
    const targetNew = (plan.dailyNew && plan.dailyNew > 0)
      ? plan.dailyNew                                               // 사용자가 직접 지정한 하루 새 카드
      : (startNew > 0 ? Math.ceil(startNew / studyDays) : 0);       // 자동 분배
    const todayNew = Math.max(0, Math.min(targetNew - introducedToday, newCards));
    const progress = total ? learned / total : 0;
    return { total, newCards, learned, dueToday, daysLeft, perDay: targetNew, targetNew, todayNew, todayTotal: todayNew + dueToday, progress, examTs };
  }

  // 타임라인 — 오늘부터 시험일까지 각 날의 새 카드 배정량(난이도 한눈에)
  function planTimeline(plan, now = Date.now()) {
    const st = planStats(plan, now);
    const out = [];
    if (st.daysLeft == null) return out;
    const days = Math.max(1, st.daysLeft) + 1; // 오늘..시험일 (지났으면 오늘 1칸)
    const fixed = plan.dailyNew && plan.dailyNew > 0 ? plan.dailyNew : 0;
    let remaining = st.newCards;
    for (let i = 0; i < days; i++) {
      const left = days - i;
      const take = remaining <= 0 ? 0 : (fixed ? Math.min(fixed, remaining) : Math.ceil(remaining / left));
      remaining -= take;
      out.push({ offset: i, ts: startOfDay(now) + i * SRS.DAY, newCount: take, isExam: i === Math.max(0, st.daysLeft) });
    }
    return out;
  }

  /* ── stats ── */
  function deckCounts(deckId, now = Date.now()) {
    const cards = cardsOf(deckId);
    const active = cards.filter(c => !c.suspended);
    return {
      total: cards.length,
      neu: active.filter(SRS.isNew).length,
      due: active.filter(c => !SRS.isNew(c) && SRS.isDue(c, now)).length,
    };
  }

  // 향후 days일 동안 예정된 복습 수 (오늘 = 밀린 카드 포함)
  function forecast(days = 7, now = Date.now()) {
    const endOfToday = new Date(now);
    endOfToday.setHours(23, 59, 59, 999);
    const out = new Array(days).fill(0);
    for (const c of state.cards) {
      if (SRS.isNew(c)) continue;
      const diff = c.due - endOfToday.getTime();
      const idx = diff <= 0 ? 0 : Math.ceil(diff / SRS.DAY);
      if (idx < days) out[idx]++;
    }
    return out;
  }

  // 정착률: '다시'가 아닌 평가의 비율
  function retention() {
    const rc = state.ratingCounts;
    const total = (rc[0] || 0) + (rc[1] || 0) + (rc[2] || 0) + (rc[3] || 0);
    if (!total) return null;
    return Math.round(((total - (rc[0] || 0)) / total) * 100);
  }

  function exportDeckCSV(deckId) {
    const esc = (s) => `"${String(s).replaceAll('"', '""')}"`;
    const rows = cardsOf(deckId)
      .filter(c => c.type !== "occlusion")
      .map(c => `${esc(c.front)},${esc(c.type === "cloze" ? `cloze c${c.clozeIndex}` : c.back)}`);
    return "front,back\n" + rows.join("\n");
  }

  function streak(now = Date.now()) {
    let n = 0;
    let t = now;
    // 오늘 학습이 없어도 어제까지 이어졌으면 유지된 것으로 본다
    if (!state.reviews[todayKey(t)]) t -= SRS.DAY;
    while (state.reviews[todayKey(t)]) { n++; t -= SRS.DAY; }
    return n;
  }

  /* ── import / export ── */
  function exportJSON() {
    return JSON.stringify(state, null, 2);
  }
  function importJSON(text) {
    const data = JSON.parse(text);
    if (!Array.isArray(data.decks) || !Array.isArray(data.cards)) {
      throw new Error("bad_file");
    }
    state = normalize(data);
    save();
  }

  return {
    load, save, saveNow, flush, todayKey, uid,
    setOnSave, setQuotaHandler, replaceState, reset,
    setSetting, setSteps,
    addDeck, updateDeck, deleteDeck, deleteDecks, getDeck, patchDeck,
    addFolder, updateFolder, deleteFolder, getFolder, childFolders, isDescendantFolder,
    addPlan, updatePlan, deletePlan, getPlan, planStats, planTimeline,
    addReviewPlan, updateReviewPlan, deleteReviewPlan, getReviewPlan,
    addMedia, getMedia, putMedia, referencedMedia, gcMedia,
    addCard, updateCard, deleteCard, deleteCards, cardsOf, moveCards, bulkAddCards, syncClozeSiblings, syncOcclusionSiblings, convertCardType, replaceDeckCards, mergeDeckCards,
    sectionsOf, setSection,
    addDoc, addPdfDoc, updateDoc, deleteDoc, getDoc, importSharedDocs,
    applyReview, undoReview, newIntroducedToday, finishRound,
    resetDeckSchedule, reviewsPaused, pauseAllReviews, resumeAllReviews, exportDeckBundle, exportDecksBundle, importDeckBundle,
    deckCounts, streak, forecast, retention, exportDeckCSV,
    exportJSON, importJSON,
    get state() { return state; },
    get settings() { return state.settings; },
  };
})();
