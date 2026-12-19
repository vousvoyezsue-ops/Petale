/* ═══════════════════════════════════════════════════════
   Petale Social — Supabase 기반 친구 · 학습 기록 공유
   테이블: petale_profiles / petale_friendships / petale_daily_stats
   ═══════════════════════════════════════════════════════ */

const Social = (() => {
  // ⚠️ 전용 프로젝트로 옮길 때 이 두 값만 새 프로젝트의 URL·publishable(anon) 키로 교체하세요.
  //    (Supabase 대시보드 → Project Settings → API)
  const SUPABASE_URL = "https://fdlyrqelvnenmsufqwod.supabase.co";
  const SUPABASE_KEY = "sb_publishable_zuUgSnSycBDd1C4mw_94Uw_RW2usHTB";

  let client = null;
  let profile = null; // { id, username }

  function sb() {
    client ??= supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
        // implicit: 토큰이 URL 해시(#)로 돌아온다. 해시는 서버로 안 가고
        // GitHub Pages의 경로 리다이렉트에도 살아남아 ?code=가 유실되는 문제를 피한다.
        flowType: "implicit",
      },
    });
    return client;
  }

  let lastAuthError = null;
  function consumeAuthError() { const e = lastAuthError; lastAuthError = null; return e; }

  // 네트워크/DB 호출이 '에러도 안 나고 무한정 멈추는' 경우를 막는다(서버 과부하/다운 대비).
  // 제한 시간 넘으면 reject → 호출부의 try/catch가 로컬 폴백으로 넘어간다.
  function withTimeout(promise, ms, label) {
    let tid;
    const timeout = new Promise((_, reject) => { tid = setTimeout(() => reject(new Error((label || "op") + "_timeout")), ms); });
    return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(tid));
  }
  function readCachedProfile() {
    try { return JSON.parse(localStorage.getItem("petale.profile") || "null"); } catch { return null; }
  }
  // 클라우드 동기화 On/Off (설정) — 끄면 서버로 올리고/받는 걸 전부 멈추고 순수 로컬로만 쓴다.
  function syncEnabled() { return !(Store.settings && Store.settings.cloudSync === false); }

  async function currentUser() {
    const { data } = await sb().auth.getSession();
    return data.session?.user ?? null;
  }

  function sanitizeUsername(raw) {
    let u = (raw || "").toLowerCase().replace(/[^a-z0-9_]/g, "");
    if (u.length < 3) u = "user_" + Math.random().toString(36).slice(2, 8);
    return u.slice(0, 20);
  }

  // 로그인 직후: 프로필이 없으면 생성.
  // 이메일 가입은 사용자가 고른 username을 쓰고 중복이면 오류를 알린다.
  // 소셜 로그인은 username이 없으니 이메일/이름에서 자동 생성하고 중복 시 접미사로 재시도한다.
  function cacheProfile() {
    try { if (profile) localStorage.setItem("petale.profile", JSON.stringify(profile)); } catch { /* 무시 */ }
  }

  async function ensureProfile() {
    const user = await currentUser();
    if (!user) { profile = null; return null; }

    const { data: existing } = await sb()
      .from("petale_profiles").select("id, username").eq("id", user.id).maybeSingle();
    if (existing) { profile = existing; cacheProfile(); return profile; }

    const chosen = localStorage.getItem("petale.pendingUsername"); // 이메일 가입 시 사용자가 고른 값
    const auto = !chosen;
    let wanted = sanitizeUsername(chosen
      || user.user_metadata?.petale_username
      || user.user_metadata?.name
      || (user.email ? user.email.split("@")[0] : "")
      || "user_" + user.id.slice(0, 8));

    for (let attempt = 0; attempt < 5; attempt++) {
      const { data: created, error } = await sb()
        .from("petale_profiles")
        .insert({ id: user.id, username: wanted })
        .select("id, username")
        .single();
      if (!error) {
        localStorage.removeItem("petale.pendingUsername");
        profile = created;
        cacheProfile();
        return profile;
      }
      if (error.code !== "23505") throw error;
      // 중복: 사용자가 직접 고른 이름이면 알리고, 자동 생성이면 접미사 붙여 재시도
      if (!auto) throw new Error("username_taken");
      wanted = sanitizeUsername(wanted.slice(0, 15) + Math.random().toString(36).slice(2, 5));
    }
    throw new Error("username_taken");
  }

  async function signUp(email, password, username) {
    username = username.trim().toLowerCase();
    if (!/^[a-z0-9_]{3,20}$/.test(username)) throw new Error("bad_username");
    // 세션이 생기기 전(메일 인증 대기)에도 기억해두었다가 첫 로그인 때 사용
    localStorage.setItem("petale.pendingUsername", username);
    const { data, error } = await sb().auth.signUp({
      email, password,
      options: { data: { petale_username: username } },
    });
    if (error) throw error;
    if (data.session) await ensureProfile();
    return { needsConfirm: !data.session };
  }

  async function signIn(email, password) {
    const { error } = await sb().auth.signInWithPassword({ email, password });
    if (error) throw error;
    await ensureProfile();
    await pushStats();
  }

  // 구글 소셜 로그인 — 현재 페이지로 되돌아온다(리다이렉트 방식).
  // 돌아온 뒤 init()/ensureProfile()가 세션을 복원한다.
  async function signInWithGoogle() {
    const redirectTo = location.href.split("#")[0].split("?")[0];
    const { error } = await sb().auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo },
    });
    if (error) throw error;
    // 성공 시 브라우저가 구글로 이동하므로 이 아래는 실행되지 않는다.
  }

  async function signOut() {
    await sb().auth.signOut();
    profile = null;
    try { localStorage.removeItem("petale.profile"); } catch { /* 무시 */ }
  }

  /* ── 컬렉션(덱·카드 전체) 클라우드 동기화 ── */
  const OWNER_KEY = "petale.owner"; // 이 브라우저의 로컬 데이터가 속한 계정
  const DIRTY_KEY = "petale.dirty"; // 서버로 아직 못 올린 로컬 변경이 있는지 (reload·앱종료에도 유지)
  function markDirty() { try { localStorage.setItem(DIRTY_KEY, "1"); } catch { /* 무시 */ } }
  function clearDirty() { try { localStorage.removeItem(DIRTY_KEY); } catch { /* 무시 */ } }
  function isDirty() { try { return localStorage.getItem(DIRTY_KEY) === "1"; } catch { return false; } }

  // 마지막으로 서버와 맞춘 시점(서버 row의 updated_at 문자열). 기기 시계 비교 대신
  // '서버가 그때 이후로 바뀌었는지'만 본다 → 시계 오차에 안 흔들림.
  const SYNCED_KEY = "petale.syncedAt";
  function setSynced(ts) { try { if (ts) localStorage.setItem(SYNCED_KEY, ts); } catch { /* 무시 */ } }
  function getSynced() { try { return localStorage.getItem(SYNCED_KEY); } catch { return null; } }
  function sameTs(a, b) { return !!a && !!b && new Date(a).getTime() === new Date(b).getTime(); }

  let onRemoteUpdate = null; // 다른 기기의 변경을 받아 반영한 뒤 UI 새로고침 콜백
  function setOnRemoteUpdate(fn) { onRemoteUpdate = fn; }

  // 카드 진도 비교 — x가 y보다 더 많이 학습(= 더 앞선 상태)됐으면 true.
  // 복습 횟수(views)가 1차 기준: 공부할수록 단조 증가하므로 '더 공부한 쪽'을 가린다.
  function cardMoreAdvanced(x, y) {
    const vx = x.views || 0, vy = y.views || 0; if (vx !== vy) return vx > vy;
    const rx = x.reps || 0, ry = y.reps || 0; if (rx !== ry) return rx > ry;
    const lx = x.lapses || 0, ly = y.lapses || 0; if (lx !== ly) return lx > ly;
    const ix = x.interval || 0, iy = y.interval || 0; if (ix !== iy) return ix > iy;
    return (Number(x.due) || 0) > (Number(y.due) || 0); // 더 뒤로 밀린(최근 복습) 쪽
  }

  // 충돌(양쪽 모두 바뀜) 시 병합.
  //  - 덱·폴더·문서·플랜: id 합집합(어느 기기의 것도 잃지 않게), 메타는 최신 저장 쪽 우선.
  //  - 카드: 컬렉션 저장 시각이 아니라 '카드별 학습 진도'가 앞선 쪽을 남긴다. 한 기기에서
  //    복습한 결과가 다른 기기의 낡은 저장에 덮이지 않게 하는 핵심.
  //  - 일자별 통계(reviews/newLog/ratingCounts): 더 많이 진행한(큰) 값으로 합친다.
  function mergeCollections(a, b) {
    const base = (a.updatedAt || 0) >= (b.updatedAt || 0) ? a : b;
    const other = base === a ? b : a;
    // 삭제 기록 합치기 — 어느 기기에서 지운 것도 반영되게. (합집합 병합이 삭제를 못 지우던 문제의 핵심 수정)
    const tombstones = {};
    for (const src of [a.tombstones || {}, b.tombstones || {}]) {
      for (const id of Object.keys(src)) tombstones[id] = Math.max(tombstones[id] || 0, Number(src[id]) || 0);
    }
    const dead = id => tombstones[id] != null; // 덱·폴더·문서·플랜: 삭제가 우선
    // 카드: 덱이 지워졌거나 카드가 지워졌으면 제외. 단 삭제 이후 더 최근에 '수정'된 카드는 살린다(편집이 삭제보다 나중).
    const cardDead = c => dead(c.deckId) || (tombstones[c.id] != null && !(Number(c.mtime) > tombstones[c.id]));
    const unionById = (key) => {
      const map = new Map();
      (base[key] || []).forEach(x => { if (x && x.id && !dead(x.id)) map.set(x.id, x); });
      (other[key] || []).forEach(x => { if (x && x.id && !dead(x.id) && !map.has(x.id)) map.set(x.id, x); });
      return [...map.values()];
    };
    const mergeCards = () => {
      const map = new Map();
      (base.cards || []).forEach(c => { if (c && c.id && !cardDead(c)) map.set(c.id, c); });
      (other.cards || []).forEach(c => {
        if (!c || !c.id || cardDead(c)) return;
        const ex = map.get(c.id);
        if (!ex || cardMoreAdvanced(c, ex)) map.set(c.id, c);
      });
      return [...map.values()];
    };
    const maxMerge = (key) => {
      const out = {};
      for (const src of [other[key] || {}, base[key] || {}]) {
        for (const k of Object.keys(src)) out[k] = Math.max(Number(out[k]) || 0, Number(src[k]) || 0);
      }
      return out;
    };
    // 복습 플랜: 같은 플랜(id)이면 완료 체크(done)와 실제 완료일(doneAt)을 양쪽 합쳐
    // 어느 기기에서 체크한 것도 잃지 않게 한다. 메타(간격·종료일)는 base(최신 저장) 우선.
    const mergeReviewPlans = () => {
      const map = new Map();
      const put = (p, isBase) => {
        if (!p || !p.id || dead(p.id) || dead(p.deckId)) return;
        const ex = map.get(p.id);
        if (!ex) { map.set(p.id, { ...p, done: [...(p.done || [])], doneAt: { ...(p.doneAt || {}) } }); return; }
        ex.done = [...new Set([...(ex.done || []), ...(p.done || [])])].sort((x, y) => x - y);
        const doneAt = { ...(p.doneAt || {}), ...(ex.doneAt || {}) };
        for (const k of Object.keys(p.doneAt || {})) {
          const da = (ex.doneAt || {})[k], db = p.doneAt[k];
          if (da && db) doneAt[k] = da < db ? da : db; // 같은 오프셋 두 날짜면 더 이른(실제) 날짜
        }
        ex.doneAt = doneAt;
        ex.graduated = !!(ex.graduated || p.graduated);
        if (p.start && (!ex.start || p.start < ex.start)) ex.start = p.start; // 더 이른 시작
      };
      (base.reviewPlans || []).forEach(p => put(p, true));
      (other.reviewPlans || []).forEach(p => put(p, false));
      return [...map.values()];
    };
    return {
      ...base,
      decks: unionById("decks"),
      cards: mergeCards(),
      folders: unionById("folders"),
      docs: unionById("docs"),
      plans: unionById("plans"),
      reviewPlans: mergeReviewPlans(),
      reviews: maxMerge("reviews"),
      newLog: maxMerge("newLog"),
      ratingCounts: maxMerge("ratingCounts"),
      tombstones,
      updatedAt: Math.max(a.updatedAt || 0, b.updatedAt || 0),
    };
  }

  // 진도/분량 점수 — 병합 결과가 서버보다 '더 가진' 게 있는지 판단용(올릴지 결정).
  function progressScore(d) {
    if (!d) return 0;
    let s = (d.decks ? d.decks.length : 0) + (d.cards ? d.cards.length : 0)
          + (d.folders ? d.folders.length : 0) + (d.reviewPlans ? d.reviewPlans.length : 0);
    for (const c of (d.cards || [])) s += (c.views || 0) + (c.reps || 0) + (c.lapses || 0);
    for (const k in (d.reviews || {})) s += Number(d.reviews[k]) || 0;
    for (const p of (d.reviewPlans || [])) s += (p.done ? p.done.length : 0); // 복습 체크도 진도로
    return s;
  }

  // 화면 갱신 판단용 서명 — 진도뿐 아니라 '편집(mtime)·삭제(tombstone)'까지 바뀌면 값이 달라진다.
  function stateSig(d) {
    if (!d) return 0;
    let s = progressScore(d) + (d.docs ? d.docs.length : 0) + (d.plans ? d.plans.length : 0);
    for (const c of (d.cards || [])) s += (Number(c.mtime) || 0) % 1000000;
    s += Object.keys(d.tombstones || {}).length * 7;
    return s;
  }

  // 가벼운 변경 확인 — 큰 data는 빼고 updated_at만 읽는다(주기적 확인의 Disk IO 절감).
  async function pullMeta() {
    if (!profile) return undefined; // undefined = 확인 실패(네트워크 등)
    const { data, error } = await withTimeout(sb()
      .from("petale_collections")
      .select("updated_at")
      .eq("user_id", profile.id)
      .maybeSingle(), 8000, "pullMeta");
    if (error) throw error;
    return data ? data.updated_at : null; // null = 서버에 아직 행 없음
  }
  async function pullCollection() {
    if (!profile) return null;
    const { data, error } = await withTimeout(sb()
      .from("petale_collections")
      .select("data, updated_at")
      .eq("user_id", profile.id)
      .maybeSingle(), 12000, "pull");
    if (error) throw error;
    return data; // { data, updated_at } | null
  }

  // 실제 업로드 — 자동/수동 공용. (수동 '동기화하기'는 cloudSync가 꺼져 있어도 이걸 직접 쓴다.)
  async function pushCollectionForce() {
    if (!profile) return;
    // 이미지(media)는 서버에 올리지 않는다 — 용량이 크고 기기에만 보관(Anki 방식).
    // 덱·카드·설정 등 텍스트/구조만 동기화한다.
    const { media, ...noMedia } = Store.state;
    const ts = new Date().toISOString();
    const { error } = await withTimeout(sb().from("petale_collections").upsert(
      { user_id: profile.id, data: noMedia, updated_at: ts },
      { onConflict: "user_id" },
    ), 10000, "push");
    if (error) throw error;
    clearDirty();   // 서버 반영 완료 → 더 이상 '안 올린 변경' 아님
    setSynced(ts);  // 방금 올린 시점이 곧 서버 버전
    // 실시간: 열려있는 다른 기기에 '방금 바뀌었다'고 알림 → 즉시 받아가서 병합(퀴즐렛식 라이브)
    try { syncChannel?.send({ type: "broadcast", event: "changed", payload: { ts } }); } catch { /* 베스트에포트 */ }
  }
  // 자동 푸시는 cloudSync(자동 동기화) 켜져 있을 때만.
  async function pushCollection() {
    if (!syncEnabled()) return;
    return pushCollectionForce();
  }

  // 수동 '동기화하기' — 자동 동기화가 꺼져 있어도 지금 한 번 서버와 맞춘다(받기→병합→올리기).
  async function syncNow() {
    if (!profile) return { ok: false, reason: "nologin" };
    let meta;
    try { meta = await pullMeta(); } catch { return { ok: false, reason: "net" }; }
    if (meta === undefined) return { ok: false, reason: "net" };
    let changed = false;
    if (meta != null && !sameTs(meta, getSynced())) {
      let remote;
      try { remote = await pullCollection(); } catch { return { ok: false, reason: "net" }; }
      if (remote && remote.data && Object.keys(remote.data).length) {
        const before = stateSig(Store.state);
        const merged = mergeCollections(Store.state, remote.data);
        Store.replaceState(merged);
        setSynced(remote.updated_at);
        changed = stateSig(merged) !== before;
        if (changed && onRemoteUpdate) { try { onRemoteUpdate(); } catch { /* 무시 */ } }
      }
    }
    // 로컬(또는 병합 결과)을 서버로 올려 양쪽을 맞춘다
    try { await pushCollectionForce(); } catch { return { ok: false, reason: "net" }; }
    try { await syncMediaUp(); } catch { /* 이미지 업로드는 베스트에포트 */ }
    return { ok: true, changed };
  }

  // 변경 후 디바운스 푸시 — 저장 훅에서 호출. 실패해도 앱 흐름을 막지 않는다.
  let pushTimer = null;
  function schedulePush() {
    if (!profile || !syncEnabled()) return;
    markDirty(); // 변경 발생 즉시 기록 — 디바운스 전에 앱이 닫혀도 유실 인지
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      pushCollection().catch(() => {});
      syncMediaUp().catch(() => {}); // 새 이미지도 서버로
    }, 1500);
  }

  // 대기 중인 변경을 지금 즉시 서버로 (앱이 가려지거나 닫힐 때 호출 — 모바일 유실 방지)
  function flushPush() {
    if (!profile || !isDirty() || !syncEnabled()) return Promise.resolve();
    clearTimeout(pushTimer);
    return pushCollection().catch(() => {});
  }

  // 앱이 다시 보일 때(또는 주기 확인·실시간 알림): 서버가 마지막 동기화 이후 바뀌었으면 받아서 반영한다.
  // 먼저 updated_at만 가볍게 확인하고, 바뀌었거나 올릴 게 있을 때만 큰 data를 읽는다(Disk IO 절감).
  async function syncOnVisible() {
    if (!profile || !syncEnabled()) return;
    let meta;
    try { meta = await pullMeta(); } catch { return; }
    if (meta === undefined) return; // 확인 실패
    const serverChanged = meta != null && !sameTs(meta, getSynced());
    if (!serverChanged) { if (isDirty()) await flushPush(); return; } // 서버 그대로면 큰 data를 안 읽는다
    let remote = null;
    try { remote = await pullCollection(); } catch { return; }
    if (!remote || !remote.data || !Object.keys(remote.data).length) {
      if (isDirty()) await flushPush();
      return;
    }
    // 서버를 통째로 덮어쓰지 않고 진도 기준으로 병합한다 — 로컬이 더 많이 공부한 카드가
    // 서버의 낡은 상태에 덮이지 않게. (통째 교체가 기기 간 진도 유실의 원인이었다.)
    const before = stateSig(Store.state);
    const merged = mergeCollections(Store.state, remote.data);
    Store.replaceState(merged);
    setSynced(remote.updated_at);
    // 로컬이 서버보다 더 가진 게 있거나(또는 아직 못 올린 변경·삭제가) 있으면 서버로 올려 수렴시킨다.
    // (pushCollection 성공 시 내부에서 dirty를 지운다 — 실패하면 dirty 유지해 다음에 재시도.)
    if (isDirty() || stateSig(merged) !== stateSig(remote.data)) {
      await pushCollection().catch(() => {});
    }
    // 서버에서 실제로 뭔가 새로 들어왔을 때만 화면 갱신/알림
    if (stateSig(merged) !== before && onRemoteUpdate) { try { onRemoteUpdate(); } catch { /* 무시 */ } }
  }

  /* ── 실시간 라이브 동기화 (Supabase Realtime broadcast + 주기적 pull 백업) ──
     한 기기가 올리면 broadcast로 다른 기기에 즉시 알려 받아가게 하고, 혹시 연결이
     끊길 때를 대비해 열려있는 동안 주기적으로도 서버를 확인한다. 둘 다 syncOnVisible로 수렴. */
  let syncChannel = null, pollTimer = null, remotePullTimer = null;
  function scheduleRemotePull() {
    clearTimeout(remotePullTimer);
    remotePullTimer = setTimeout(() => { syncOnVisible().catch(() => {}); }, 350);
  }
  function startLiveSync() {
    if (!profile || syncChannel || !syncEnabled()) return;
    try {
      syncChannel = sb().channel("petale-sync-" + profile.id);
      syncChannel
        .on("broadcast", { event: "changed" }, (msg) => {
          // 내가 방금 올린 알림이면(= 같은 ts) 무시, 다른 기기 변경이면 받아온다
          if (msg && msg.payload && sameTs(msg.payload.ts, getSynced())) return;
          scheduleRemotePull();
        })
        .subscribe();
    } catch { syncChannel = null; }
    // 백업: 열려있는 동안 60초마다 '가벼운' 확인(updated_at만 읽음). 빠른 반영은 broadcast가 담당.
    clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      syncOnVisible().catch(() => {});
    }, 60000);
  }
  function stopLiveSync() {
    if (syncChannel) { try { sb().removeChannel(syncChannel); } catch { try { syncChannel.unsubscribe(); } catch {} } syncChannel = null; }
    clearInterval(pollTimer); pollTimer = null;
    clearTimeout(remotePullTimer); remotePullTimer = null;
  }

  /* ── 이미지(미디어) 스토리지 동기화 ──
     이미지는 컬렉션 JSON이 아니라 Supabase Storage에 개별 파일로 올린다.
     경로: {소유자id}/{mediaId}. 다른 기기는 카드의 imageId로 내려받는다. */
  const MEDIA_BUCKET = "petale-media";
  let uploaded = null; // 이미 올린 mediaId 집합 (계정별 로컬 캐시)

  function uploadedKey() { return `petale.mediaUp.${profile ? profile.id : "none"}`; }
  function loadUploaded() {
    try { uploaded = new Set(JSON.parse(localStorage.getItem(uploadedKey()) || "[]")); }
    catch { uploaded = new Set(); }
  }
  function saveUploaded() {
    try { localStorage.setItem(uploadedKey(), JSON.stringify([...uploaded])); } catch { /* 무시 */ }
  }

  function dataURLtoBlob(dataURL) {
    const [head, b64] = dataURL.split(",");
    const mime = (head.match(/data:([^;]+)/) || [])[1] || "application/octet-stream";
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }
  function blobToDataURL(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  async function uploadMedia(mediaId, dataURL) {
    try {
      const blob = dataURLtoBlob(dataURL);
      const { error } = await sb().storage.from(MEDIA_BUCKET)
        .upload(`${profile.id}/${mediaId}`, blob, { upsert: true, contentType: blob.type });
      return !error;
    } catch { return false; }
  }
  async function downloadMedia(ownerId, mediaId) {
    try {
      const { data, error } = await sb().storage.from(MEDIA_BUCKET).download(`${ownerId}/${mediaId}`);
      if (error || !data) return null;
      return await blobToDataURL(data);
    } catch { return null; }
  }

  // 로컬에 있으나 아직 안 올라간 이미지 업로드
  async function syncMediaUp() {
    if (!profile) return;
    if (!uploaded) loadUploaded();
    for (const id of Store.referencedMedia()) {
      if (uploaded.has(id)) continue;
      const dataURL = Store.getMedia(id);
      if (!dataURL) continue;
      if (await uploadMedia(id, dataURL)) { uploaded.add(id); saveUploaded(); }
    }
  }

  // 로컬에 없는(다른 기기에서 만든) 이미지 내려받기. 받을 때마다 onUpdate 호출.
  async function syncMediaDown(onUpdate) {
    if (!profile) return;
    let got = 0;
    for (const id of Store.referencedMedia()) {
      if (Store.getMedia(id)) continue;
      const dataURL = await downloadMedia(profile.id, id);
      if (dataURL) { Store.putMedia(id, dataURL); got++; if (onUpdate) onUpdate(); }
    }
    return got;
  }

  // 로그인 후 양방향 미디어 동기화 (백그라운드)
  function syncMedia(onUpdate) {
    if (!profile || !syncEnabled()) return;
    loadUploaded();
    syncMediaUp().catch(() => {});
    syncMediaDown(onUpdate).catch(() => {});
  }

  // 로그인 직후 1회: 서버·로컬 중 최신본을 채택(계정 단위 last-writer-wins).
  // 다른 계정으로 바뀌었으면 이전 사용자 데이터가 새 계정에 섞이지 않게 처리한다.
  async function syncOnLogin() {
    if (!profile || !syncEnabled()) return { pulled: false };
    const localOwner = localStorage.getItem(OWNER_KEY);
    // 이전에 '다른 계정'으로 로그인한 흔적이 있을 때만 남의 데이터로 취급.
    // 로그인 이력이 없으면(null) 로컬은 이 사용자의 게스트 데이터 → 보존/업로드.
    const foreignOwner = !!localOwner && localOwner !== profile.id;
    let remote = null;
    try { remote = await pullCollection(); } catch { return { pulled: false, offline: true }; }

    let pulled = false;
    if (remote && remote.data && Object.keys(remote.data).length) {
      if (foreignOwner) {
        // 다른 계정 → 서버본을 그대로 채택(이전 사용자 데이터와 섞지 않음)
        Store.replaceState(remote.data); clearDirty(); setSynced(remote.updated_at); pulled = true;
      } else {
        // 같은 계정 → 서버를 통째로 덮어쓰지 않고 진도 기준으로 병합한다.
        // 로컬이 더 많이 공부한 카드가 서버의 낡은 상태에 덮이지 않게 하는 핵심.
        const merged = mergeCollections(Store.state, remote.data);
        Store.replaceState(merged);
        setSynced(remote.updated_at);
        // 로컬이 더 가진 게 있으면(또는 못 올린 변경) 올려 수렴. push 성공 시 내부에서 dirty 해제.
        if (isDirty() || progressScore(merged) > progressScore(remote.data)) {
          await pushCollection().catch(() => {});
        }
        pulled = true;
      }
    } else {
      // 서버에 데이터 없음(신규 계정). 다른 계정 데이터가 남아있으면 리셋 후 업로드.
      if (foreignOwner) { Store.reset(); clearDirty(); pulled = true; }
      await pushCollection().catch(() => {}); // 첫 로그인이면 게스트/로컬 데이터를 그대로 업로드
    }
    localStorage.setItem(OWNER_KEY, profile.id);
    return { pulled };
  }

  /* ── 학습 기록 동기화 ── */
  async function pushStats() {
    if (!profile || !syncEnabled()) return;
    const day = Store.todayKey();
    const reviews = Store.state.reviews[day] || 0;
    const streak = Store.streak();
    await sb().from("petale_daily_stats").upsert(
      { user_id: profile.id, day, reviews, streak, updated_at: new Date().toISOString() },
      { onConflict: "user_id,day" },
    );
  }

  // 복습 직후 호출 — 실패해도 앱 흐름을 막지 않는다
  function pushStatsQuiet() {
    if (!profile) return;
    pushStats().catch(() => {});
  }

  /* ── 친구 ── */
  async function sendRequest(username) {
    username = username.trim().toLowerCase();
    if (!profile) throw new Error("not_signed_in");
    if (username === profile.username) throw new Error("self");

    const { data: target } = await sb()
      .from("petale_profiles").select("id, username").eq("username", username).maybeSingle();
    if (!target) throw new Error("not_found");

    const { error } = await sb().from("petale_friendships")
      .insert({ requester: profile.id, addressee: target.id });
    if (error) {
      if (error.code === "23505") throw new Error("already");
      throw error;
    }
  }

  async function respondRequest(id, accept) {
    if (accept) {
      await sb().from("petale_friendships").update({ status: "accepted" }).eq("id", id);
    } else {
      await sb().from("petale_friendships").delete().eq("id", id);
    }
  }

  // 친구 삭제 — 두 사람 사이의 친구 관계 행을 방향 상관없이 지운다
  async function removeFriend(friendId) {
    if (!profile) throw new Error("not_signed_in");
    const { error } = await sb().from("petale_friendships")
      .delete()
      .or(`and(requester.eq.${profile.id},addressee.eq.${friendId}),and(requester.eq.${friendId},addressee.eq.${profile.id})`);
    if (error) throw error;
  }

  // 친구 목록 + 받은 요청 + 각 친구의 오늘 기록
  async function fetchOverview() {
    if (!profile) return null;

    const { data: ships } = await sb()
      .from("petale_friendships")
      .select("id, requester, addressee, status, req:petale_profiles!requester(username), addr:petale_profiles!addressee(username)");

    const incoming = [];
    const friends = [];
    for (const s of ships || []) {
      if (s.status === "pending") {
        if (s.addressee === profile.id) {
          incoming.push({ id: s.id, username: s.req?.username || "?" });
        }
        continue;
      }
      const other = s.requester === profile.id
        ? { id: s.addressee, username: s.addr?.username }
        : { id: s.requester, username: s.req?.username };
      friends.push(other);
    }

    // 친구들의 최신 기록(오늘 + 최근 streak)
    let stats = {};
    if (friends.length) {
      const ids = friends.map(f => f.id);
      const { data: rows } = await sb()
        .from("petale_daily_stats")
        .select("user_id, day, reviews, streak")
        .in("user_id", ids)
        .order("day", { ascending: false });
      for (const r of rows || []) {
        stats[r.user_id] ??= { today: 0, streak: r.streak };
        if (r.day === Store.todayKey()) stats[r.user_id].today = r.reviews;
      }
    }

    return { profile, incoming, friends, stats };
  }

  // 한 친구의 최근 일별 기록(통계 비교용) — { byDay: {day: reviews}, streak }
  async function fetchFriendStats(friendId) {
    if (!profile) return null;
    const { data: rows, error } = await sb()
      .from("petale_daily_stats")
      .select("day, reviews, streak")
      .eq("user_id", friendId)
      .order("day", { ascending: false })
      .limit(60);
    if (error) throw error;
    const byDay = {};
    let streak = 0, first = true;
    for (const r of rows || []) {
      byDay[r.day] = r.reviews;
      if (first) { streak = r.streak || 0; first = false; } // 가장 최근 행의 streak
    }
    return { byDay, streak };
  }

  /* ── 공개 덱 공유/검색 ── */
  const SHARED_MEDIA_BUCKET = "petale-shared-media";

  // 텍스트(기본/빈칸) + 이미지 카드(기본 이미지/이미지 가리기) 모두 payload로 공유한다.
  // 이미지 자체는 Storage에 별도 업로드하고, payload에는 storage 경로만 남긴다.
  function sharablePayload(cards) {
    return cards
      .filter(c => !c.suspended && (c.type === "basic" || c.type === "cloze" || c.type === "occlusion" || c.type === "sequence"))
      .slice(0, 2000);
  }

  function dataURLtoBlob(dataURL) {
    const [head, b64] = dataURL.split(",");
    const mime = /data:(.*?);base64/.exec(head)?.[1] || "image/png";
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }
  function extFromMime(mime) {
    if (mime.includes("png")) return "png";
    if (mime.includes("webp")) return "webp";
    if (mime.includes("gif")) return "gif";
    return "jpg";
  }

  // 덱이 속한 폴더 트리에서 '과목'을 추론한다.
  // 과목 = 루트 폴더 바로 아래의 조상 폴더(예: Physiology>Kristof 의 덱 → Physiology).
  function folderCourseName(deck) {
    const folders = (Store.state && Store.state.folders) || [];
    const byId = new Map(folders.map(f => [f.id, f]));
    let cur = deck.folderId ? byId.get(deck.folderId) : null;
    if (!cur) return "";
    let guard = 0;
    while (cur.parentId && byId.get(cur.parentId) && guard++ < 30) {
      const parent = byId.get(cur.parentId);
      if (!parent.parentId) break; // 부모가 루트 → 지금 cur 이 과목
      cur = parent;
    }
    return String(cur.name || "").trim();
  }

  // 덱 공개(업서트) — visibility: "public" | "friends"
  // 1) 메타데이터만 먼저 업서트해 안정적인 sharedId 확보
  // 2) 카드가 참조하는 이미지들을 {owner}/{sharedId}/{imageId}.ext 경로로 업로드
  // 3) 이미지 경로를 채운 최종 payload로 갱신
  // 카드 payload 빌드(이미지 업로드 포함) — publish/공동편집 push 공용
  // 반환: { cards, docs, subject }  (서버 payload 그대로 쓸 수 있는 형태)
  async function buildDeckPayload(sharedId, deck, cards) {
    const rows = sharablePayload(cards);
    if (!rows.length) throw new Error("no_text_cards");

    const imageIds = new Set();
    for (const c of rows) {
      if (c.type === "occlusion" && c.imageId) imageIds.add(c.imageId);
      if (c.frontImageId) imageIds.add(c.frontImageId);
      if (c.backImageId) imageIds.add(c.backImageId);
    }
    const pathOf = {};
    for (const imageId of imageIds) {
      const dataURL = Store.getMedia(imageId);
      if (!dataURL) continue;
      const blob = dataURLtoBlob(dataURL);
      const path = `${profile.id}/${sharedId}/${imageId}.${extFromMime(blob.type)}`;
      const { error } = await sb().storage.from(SHARED_MEDIA_BUCKET)
        .upload(path, blob, { upsert: true, contentType: blob.type });
      if (!error) pathOf[imageId] = path;
    }

    const finalCards = rows.map(c => {
      const sec = (c.section && String(c.section).trim()) ? { section: String(c.section).trim() } : {};
      // 안정적 카드 식별자: 받은 카드는 원본 공유 id(sourceCardId), 내가 만든 건 내 id.
      // (받은 카드를 다시 올릴 때 id가 바뀌지 않아 상대 쪽에서 '수정'으로 매칭된다)
      const stable = c.sourceCardId || c.id;
      const sid = {};
      if (stable) sid.sid = String(stable);
      if (c.mtime) sid.mtime = c.mtime; // 최신본 판정(last-writer-wins)용
      if (c.type === "cloze") return { type: "cloze", front: c.front, clozeIndex: c.clozeIndex, ...sec, ...sid };
      if (c.type === "occlusion") {
        return {
          type: "occlusion", front: c.front, rects: c.rects, hideIndex: c.hideIndex, occMode: c.occMode,
          imagePath: pathOf[c.imageId] || null, ...sec, ...sid,
        };
      }
      return {
        type: "basic", front: c.front, back: c.back,
        frontImagePath: c.frontImageId ? (pathOf[c.frontImageId] || null) : null,
        backImagePath: c.backImageId ? (pathOf[c.backImageId] || null) : null, ...sec, ...sid,
      };
    });

    const subject = (deck.subject || "").trim() || folderCourseName(deck);
    const docs = subject
      ? Store.state.docs
          .filter(d => (d.subject || "").trim() === subject)
          .slice(0, 50)
          .map(d => ({ name: String(d.name || "").slice(0, 80), html: String(d.html || ""), css: String(d.css || ""), subject }))
      : [];
    return { cards: finalCards, docs, subject };
  }

  // 덱 공개(업서트) — visibility: "public" | "friends"
  async function publishDeck(deck, cards, visibility = "public") {
    if (!profile) throw new Error("not_signed_in");
    const rows = sharablePayload(cards);
    if (!rows.length) throw new Error("no_text_cards");

    const { data: row, error: upErr } = await sb().from("petale_shared_decks")
      .upsert({
        owner: profile.id,
        name: deck.name.slice(0, 60),
        description: (deck.desc || "").slice(0, 200),
        card_count: rows.length,
        visibility,
        payload: { cards: [] }, // 이미지 업로드 후 아래에서 채워 넣음
        updated_at: new Date().toISOString(),
      }, { onConflict: "owner,name" })
      .select("id")
      .single();
    if (upErr) throw upErr;
    const sharedId = row.id;

    const payload = await buildDeckPayload(sharedId, deck, cards);
    const { error: finalErr } = await sb().from("petale_shared_decks")
      .update({ payload, card_count: payload.cards.length, visibility, updated_at: new Date().toISOString() })
      .eq("id", sharedId);
    if (finalErr) throw finalErr;

    return { sharedId, count: payload.cards.length, docCount: payload.docs.length };
  }

  // 공동편집 on/off (주인만) — RLS가 비소유자 변경을 막는다
  async function setDeckCollab(sharedId, on) {
    if (!profile) throw new Error("not_signed_in");
    const { error } = await sb().from("petale_shared_decks")
      .update({ collab: !!on, updated_at: new Date().toISOString() }).eq("id", sharedId);
    if (error) throw error;
    return { collab: !!on };
  }

  // 공동편집 덱 양방향 동기화: 읽기→병합→쓰기(낙관적 락으로 동시수정 충돌 방지).
  // 반환: {ok, added, updated, removed} | {gone} | {notCollab, updatedAt} | {error} | {conflict}
  async function syncCollabDeck(deckId, sharedId) {
    for (let attempt = 0; attempt < 4; attempt++) {
      let sd;
      try { sd = await fetchSharedDeck(sharedId); }
      catch (e) { return (e && e.message === "not_found") ? { gone: true } : { error: true }; }
      if (!sd) return { gone: true };
      if (!sd.collab) return { notCollab: true, updatedAt: sd.updatedAt }; // 공동편집 꺼짐 → 호출부가 일반 pull 처리
      // 1) 서버본을 로컬에 병합(내가 넣은 카드 보존, 진도 유지)
      const mergeRes = Store.mergeDeckCards(deckId, sd.cards);
      if (sd.docs && sd.docs.length) Store.importSharedDocs(sd.docs);
      // 내 쪽에 서버보다 새롭거나 서버에 없는 내용이 없으면 다시 올릴 필요가 없다
      // (불필요한 재발행으로 updated_at이 계속 튀어 서로 무한 재동기화되는 것을 방지)
      if (!mergeRes.localNewer && !mergeRes.localOnly) {
        Store.patchDeck(deckId, { sourceUpdatedAt: sd.updatedAt, collab: true });
        return { ok: true, ...mergeRes };
      }
      // 2) 병합된 로컬을 서버에 다시 쓰기(낙관적 락: 내가 읽은 시점 이후 변경 없을 때만)
      let payload;
      try { payload = await buildDeckPayload(sharedId, Store.getDeck(deckId), Store.cardsOf(deckId)); }
      catch { return { error: true, ...mergeRes }; }
      const newTs = new Date().toISOString();
      const { data: upd, error: uErr } = await sb().from("petale_shared_decks")
        .update({ payload, card_count: payload.cards.length, updated_at: newTs })
        .eq("id", sharedId).eq("updated_at", sd.updatedAt).select("id");
      if (uErr) return { error: true, ...mergeRes };
      if (upd && upd.length) {
        Store.patchDeck(deckId, { sourceUpdatedAt: newTs, collab: true });
        return { ok: true, ...mergeRes };
      }
      // 그 사이 누가 먼저 썼음 → 다시 읽어서 재시도
    }
    return { conflict: true };
  }

  async function unpublishDeck(sharedId) {
    if (!profile) throw new Error("not_signed_in");
    // 업로드된 이미지도 함께 정리(베스트 에포트 — 실패해도 행 삭제는 진행)
    try {
      const prefix = `${profile.id}/${sharedId}`;
      const { data: files } = await sb().storage.from(SHARED_MEDIA_BUCKET).list(prefix);
      if (files?.length) {
        await sb().storage.from(SHARED_MEDIA_BUCKET).remove(files.map(f => `${prefix}/${f.name}`));
      }
    } catch {}
    const { error } = await sb().from("petale_shared_decks").delete().eq("id", sharedId);
    if (error) throw error;
  }

  // 검색 — 로그인 없이 사용 가능(공개 덱만 보임). 빈 검색어면 인기순 상위.
  // ownerIds가 주어지면 그 사용자들(친구)이 공유한 덱만 검색한다.
  async function searchDecks(query, ownerIds) {
    if (Array.isArray(ownerIds) && ownerIds.length === 0) return []; // 친구 없음 → 결과 없음
    const q = query.trim().replaceAll(",", " ");
    const BASE = "id, name, description, card_count, downloads, created_at, owner, visibility, petale_profiles(username)";
    const run = (sel) => {
      let req = sb().from("petale_shared_decks").select(sel)
        .order("downloads", { ascending: false })
        .order("created_at", { ascending: false })
        .limit(30);
      if (q) req = req.or(`name.ilike.%${q}%,description.ilike.%${q}%`);
      if (Array.isArray(ownerIds)) req = req.in("owner", ownerIds);
      return req;
    };
    // 과목(subject)까지 함께 시도 → 실패하면 과목 없이 다시 조회(explore가 깨지지 않게)
    let { data, error } = await run(BASE + ", subject:payload->>subject");
    if (error) ({ data, error } = await run(BASE));
    if (error) throw error;
    return (data || []).map(d => ({
      id: d.id,
      name: d.name,
      description: d.description,
      cardCount: d.card_count,
      downloads: d.downloads,
      author: d.petale_profiles?.username || "?",
      visibility: d.visibility,
      subject: (d.subject || "").trim(),
    }));
  }

  // 공개 덱을 내 컬렉션으로 복사 — 이미지가 있으면 서명된 URL로 받아와 로컬에 저장
  // 발행본을 읽어 로컬 카드 배열로 변환(이미지 포함). 덱은 만들지 않는다.
  async function fetchSharedDeck(sharedId) {
    const { data, error } = await sb().from("petale_shared_decks")
      .select("name, description, payload, updated_at, collab").eq("id", sharedId).single();
    if (error || !data) throw error || new Error("not_found");
    const rawCards = (data.payload?.cards || []).filter(c => c && (c.type === "basic" || c.type === "cloze" || c.type === "occlusion" || c.type === "sequence"));
    if (!rawCards.length) throw new Error("empty");

    // 이 다운로드에서 등장하는 storage 경로들을 한 번씩만 받아서 로컬 imageId로 매핑
    const pathToLocalId = {};
    async function localIdFor(path) {
      if (!path) return null;
      if (pathToLocalId[path]) return pathToLocalId[path];
      try {
        const { data: signed } = await sb().storage.from(SHARED_MEDIA_BUCKET).createSignedUrl(path, 3600);
        if (!signed?.signedUrl) return null;
        const res = await fetch(signed.signedUrl);
        const blob = await res.blob();
        const dataURL = await new Promise((resolve, reject) => {
          const r = new FileReader();
          r.onload = () => resolve(r.result);
          r.onerror = reject;
          r.readAsDataURL(blob);
        });
        const localId = Store.addMedia(dataURL);
        pathToLocalId[path] = localId;
        return localId;
      } catch { return null; }
    }

    const cards = [];
    for (const c of rawCards) {
      const sec = (c.section && String(c.section).trim()) ? { section: String(c.section).trim() } : {};
      const sid = c.sid ? { sourceCardId: String(c.sid) } : {}; // 스마트 업데이트 매칭용(없으면 내용으로 매칭)
      const mt = Number(c.mtime) ? { mtime: Number(c.mtime) } : {}; // 최신본 판정(last-writer-wins)용
      if (c.type === "cloze") {
        cards.push({ type: "cloze", front: c.front, back: "", clozeIndex: Number(c.clozeIndex) || 1, ...sec, ...sid, ...mt });
      } else if (c.type === "sequence") {
        // 시퀀스 형식 폐지 — 받은 레거시 카드는 기본 Q&A로 변환(제목=앞, 순서=뒤 번호목록)
        const items = Array.isArray(c.seq) ? c.seq.map(String) : [];
        const esc = x => String(x).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        const back = items.length ? "<ol>" + items.map(x => `<li>${esc(x)}</li>`).join("") + "</ol>" : "";
        cards.push({ type: "basic", front: String(c.front || ""), back, frontImageId: null, backImageId: null, ...sec, ...sid, ...mt });
      } else if (c.type === "occlusion") {
        const imageId = await localIdFor(c.imagePath);
        if (!imageId) continue; // 이미지 못 받아오면 이 카드는 건너뜀
        cards.push({ type: "occlusion", front: c.front || "", imageId, rects: c.rects || [], hideIndex: c.hideIndex || 0, occMode: c.occMode || "one", ...sec, ...sid, ...mt });
      } else {
        const frontImageId = c.frontImagePath ? await localIdFor(c.frontImagePath) : null;
        const backImageId = c.backImagePath ? await localIdFor(c.backImagePath) : null;
        cards.push({ type: "basic", front: String(c.front || ""), back: String(c.back || ""), frontImageId, backImageId, ...sec, ...sid, ...mt });
      }
    }
    if (!cards.length) throw new Error("empty");
    // 함께 실려 온 과목 문서(있으면)
    const rawDocs = Array.isArray(data.payload?.docs) ? data.payload.docs : [];
    const docs = rawDocs
      .filter(d => d && typeof d.name === "string" && typeof d.html === "string")
      .slice(0, 50)
      .map(d => ({ name: String(d.name).slice(0, 80), html: String(d.html), css: String(d.css || ""), subject: String(d.subject || "").slice(0, 40) }));
    const subject = String(data.payload?.subject || "").slice(0, 40);
    return { name: data.name, description: data.description || "", updatedAt: data.updated_at || null, collab: !!data.collab, cards, docs, subject };
  }

  async function downloadDeck(sharedId) {
    const { name, description, updatedAt, collab, cards, docs, subject } = await fetchSharedDeck(sharedId);
    const deck = Store.addDeck(name.slice(0, 60), description);
    Store.bulkAddCards(deck.id, cards);
    const patch = { sourceId: sharedId, sourceUpdatedAt: updatedAt, collab: !!collab };
    if (subject) patch.subject = subject; // 받은 덱도 같은 과목으로 연결
    Store.patchDeck(deck.id, patch);
    // 함께 온 과목 문서를 내 문서 탭에 추가(이름+과목 중복은 건너뜀)
    const docCount = docs && docs.length ? Store.importSharedDocs(docs) : 0;
    sb().rpc("petale_bump_downloads", { p_deck: sharedId }).then(() => {}, () => {});
    return { deck, count: cards.length, docCount };
  }

  // 받은 덱의 원본이 재발행돼 더 최신인지 확인
  async function checkDeckUpdate(sharedId, sinceUpdatedAt) {
    try {
      const { data, error } = await sb().from("petale_shared_decks")
        .select("updated_at, collab").eq("id", sharedId).maybeSingle();
      if (error || !data) return { hasUpdate: false, gone: !data };
      const upd = data.updated_at || null;
      const hasUpdate = !!upd && (!sinceUpdatedAt || new Date(upd) > new Date(sinceUpdatedAt));
      return { hasUpdate, updatedAt: upd, collab: !!data.collab };
    } catch { return { hasUpdate: false }; }
  }

  // 받은 덱을 원본 최신본으로 스마트 병합 — 같은 카드는 내용·소제목만 갱신하고 복습 진도는 보존,
  // 새 카드는 추가, 원본에서 사라진 카드는 제거한다.
  async function pullDeckUpdate(deckId, sharedId) {
    const { updatedAt, collab, cards } = await fetchSharedDeck(sharedId);
    const res = Store.mergeDeckCards(deckId, cards);
    Store.patchDeck(deckId, { sourceId: sharedId, sourceUpdatedAt: updatedAt, collab: !!collab });
    return { count: cards.length, ...res };
  }

  /* ── 공개한 덱 자동 재발행 ──
     내가 공개한 덱을 수정하면, 디바운스 후 공유본을 자동으로 다시 올린다
     (받는 사람들이 최신본을 받아갈 수 있게). 내용이 안 바뀌었으면 건너뛴다. */
  const SHARED_SIG_PREFIX = "petale.sharedsig.";
  // 진도(복습 상태)는 제외하고 '내용'만으로 서명 → 학습만 해서는 재발행 안 함
  function deckContentSig(deckId) {
    const cards = Store.cardsOf(deckId);
    const s = JSON.stringify(cards.map(c => [
      c.id, c.type, c.front, c.back, c.clozeIndex, c.seq, (c.section || ""),
      c.hideIndex, c.occMode, c.rects, c.frontImageId, c.backImageId, c.imageId,
    ]));
    let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return h.toString(36) + "." + cards.length;
  }
  let resyncTimer = null, resyncing = false;
  function scheduleSharedResync() {
    if (!profile || !syncEnabled()) return;
    clearTimeout(resyncTimer);
    resyncTimer = setTimeout(() => { resyncSharedNow().catch(() => {}); }, 6000);
  }
  async function resyncSharedNow() {
    if (!profile || resyncing) return;
    resyncing = true;
    try {
      // 내가 공개한 덱(sharedId) + 내가 받은 '공동편집' 덱(sourceId & collab) — 둘 다 내 수정을 올려야 함
      const decks = Store.state.decks.filter(d => d.sharedId || (d.sourceId && d.collab));
      for (const deck of decks) {
        const sharedId = deck.sharedId || deck.sourceId;
        let sig; try { sig = deckContentSig(deck.id); } catch { continue; }
        let last = null; try { last = localStorage.getItem(SHARED_SIG_PREFIX + sharedId); } catch { /* 무시 */ }
        if (sig === last) continue; // 내용 변화 없음 → 생략
        try {
          if (deck.collab) {
            await syncCollabDeck(deck.id, sharedId); // 공동편집: 병합+푸시(낙관적 락)
          } else if (deck.sharedId) {
            await publishDeck(deck, Store.cardsOf(deck.id), deck.visibility || "public"); // 주인 일방 발행
          }
          // 병합으로 내용이 바뀌었을 수 있으니 서명은 동기화 후로 다시 계산
          try { localStorage.setItem(SHARED_SIG_PREFIX + sharedId, deckContentSig(deck.id)); } catch { /* 무시 */ }
        } catch { /* 개별 실패는 다음 기회에 */ }
      }
    } finally { resyncing = false; }
  }

  function cleanUrl() {
    try { history.replaceState({}, document.title, location.origin + location.pathname); } catch {}
  }

  // OAuth 리다이렉트 복귀 처리. 실패 원인은 lastAuthError에 담아 게이트에 표시한다.
  // implicit(#access_token) 우선, 혹시 모를 pkce(?code=)도 함께 처리.
  async function settleOAuthRedirect() {
    const params = new URLSearchParams(location.search);
    const hash = new URLSearchParams(location.hash.replace(/^#/, ""));

    const err = params.get("error_description") || params.get("error")
             || hash.get("error_description") || hash.get("error");
    if (err) {
      lastAuthError = decodeURIComponent(err);
      console.error("[Petale auth] provider error:", lastAuthError);
      cleanUrl();
      return;
    }

    const at = hash.get("access_token");
    const code = params.get("code");
    console.log("[Petale auth] redirect check — access_token:", !!at, "code:", !!code);

    if (at) { // implicit 플로우 (기본)
      try {
        const { data, error } = await sb().auth.setSession({
          access_token: at, refresh_token: hash.get("refresh_token") || "",
        });
        if (error) lastAuthError = error.message;
        else if (!data?.session) lastAuthError = "세션을 만들지 못했어요 (setSession)";
      } catch (e) { lastAuthError = e?.message || String(e); }
      if (lastAuthError) console.error("[Petale auth] setSession failed:", lastAuthError);
      cleanUrl();
      return;
    }

    if (code) { // pkce 플로우 (대비)
      try {
        const { data, error } = await sb().auth.exchangeCodeForSession(code);
        if (error) lastAuthError = error.message;
        else if (!data?.session) lastAuthError = "세션을 만들지 못했어요 (code exchange)";
      } catch (e) { lastAuthError = e?.message || String(e); }
      if (lastAuthError) console.error("[Petale auth] code exchange failed:", lastAuthError);
      cleanUrl();
    }
  }

  async function init() {
    try {
      try { await withTimeout(settleOAuthRedirect(), 4000, "oauth"); } catch { /* 리다이렉트 정리 지연은 무시 */ }
      let user = null;
      try {
        user = await withTimeout(currentUser(), 4000, "session");
      } catch (e) {
        // 세션 확인이 지연/실패 — 캐시된 프로필이 있으면 그걸로 로그인 유지(서버 느림/오프라인 대비)
        const cached = readCachedProfile();
        if (cached && cached.id) { profile = cached; console.warn("[Petale auth] session check slow — using cached identity", e); return profile; }
        throw e;
      }
      if (!user) { profile = null; return null; } // 진짜 로그아웃 상태

      // 세션이 유효하면 로그인 유지. 프로필 조회가 느리거나(서버 과부하) 실패해도 캐시/세션으로 버틴다.
      try {
        await withTimeout(ensureProfile(), 4000, "profile");
        if (profile) { try { localStorage.setItem("petale.profile", JSON.stringify(profile)); } catch {} }
      } catch (e) {
        const cached = readCachedProfile();
        profile = (cached && cached.id === user.id)
          ? cached
          : { id: user.id, username: sanitizeUsername(user.email ? user.email.split("@")[0] : "user") };
        console.warn("[Petale auth] profile fetch slow/failed — staying signed in with cached identity", e);
      }
      return profile;
    } catch (e) {
      if (!lastAuthError) lastAuthError = e?.message || String(e);
      console.error("[Petale auth] init failed:", lastAuthError, e);
      return null;
    }
  }

  // 가려질 땐 대기 중인 변경을 즉시 서버로(모바일 유실 방지), 다시 보일 땐 세션 갱신 + 다른 기기 변경 반영
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) { flushPush(); }
      else if (client) { client.auth.getSession().catch(() => {}); syncOnVisible(); }
    });
    window.addEventListener("pagehide", () => { flushPush(); });
  }

  /* ══════════ 스터디룸 (실시간 접속 현황 — presence) ══════════
     DB를 건드리지 않고 Supabase Realtime presence로 '지금 접속/공부 중'을
     공유한다. 각자 { id, username, bunny, studying, since }를 track. */
  let roomChannel = null, roomStudying = false, roomStateCb = null;
  function roomMeta() {
    return {
      id: profile ? profile.id : "guest",
      username: (profile && profile.username) || "익명",
      bunny: (Store.settings && Store.settings.bunny) || "oatmeal-ivory",
      studying: !!roomStudying,
      since: Date.now(),
    };
  }
  function emitRoom() {
    if (!roomStateCb) return;
    let users = [];
    try {
      const st = roomChannel ? roomChannel.presenceState() : {};
      users = Object.values(st).map(arr => arr && arr[0]).filter(Boolean);
    } catch { users = []; }
    roomStateCb(users);
  }
  function setOnRoomState(cb) { roomStateCb = cb; }
  function joinRoom() {
    if (!profile || roomChannel) return;          // 로그인 사용자만, 중복 방지
    try {
      roomChannel = sb().channel("petale-room", { config: { presence: { key: profile.id } } });
      roomChannel
        .on("presence", { event: "sync" }, emitRoom)
        .on("presence", { event: "join" }, emitRoom)
        .on("presence", { event: "leave" }, emitRoom)
        .subscribe(async (status) => {
          if (status === "SUBSCRIBED") { try { await roomChannel.track(roomMeta()); } catch {} emitRoom(); }
        });
    } catch { roomChannel = null; }
  }
  function leaveRoom() {
    if (!roomChannel) return;
    try { roomChannel.untrack?.(); } catch {}
    try { sb().removeChannel(roomChannel); } catch { try { roomChannel.unsubscribe(); } catch {} }
    roomChannel = null;
  }
  function setRoomStudying(on) {
    roomStudying = !!on;
    if (roomChannel) { try { roomChannel.track(roomMeta()); } catch {} }
  }
  function refreshRoomMeta() { if (roomChannel) { try { roomChannel.track(roomMeta()); } catch {} } }
  function roomReady() { return !!profile; }

  return {
    init, signUp, signIn, signInWithGoogle, signOut, consumeAuthError,
    sendRequest, respondRequest, removeFriend, fetchOverview, fetchFriendStats,
    pushStats, pushStatsQuiet,
    syncOnLogin, schedulePush, pushCollection, syncMedia, flushPush, syncOnVisible, setOnRemoteUpdate,
    startLiveSync, stopLiveSync, syncNow,
    publishDeck, unpublishDeck, searchDecks, downloadDeck, checkDeckUpdate, pullDeckUpdate,
    scheduleSharedResync, resyncSharedNow, setDeckCollab, syncCollabDeck,
    joinRoom, leaveRoom, setRoomStudying, refreshRoomMeta, setOnRoomState, roomReady,
    get profile() { return profile; },
  };
})();
