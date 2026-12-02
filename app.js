(() => {
  'use strict';

  const API = (window.DH_CONFIG || {}).API_URL;
  const LS = { pw: 'dh_pw', name: 'dh_name', cache: 'dh_cache', mode: 'dh_mode', sort: 'dh_sort', fx: 'dh_fx' };
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];

  // 화면 표시용 자릿수: 달러는 소수점 둘째 자리까지 반올림(증권사 표시와 같게), 원화는 원 단위. 시트에는 원래 값 그대로
  const USD2 = { minimumFractionDigits: 2, maximumFractionDigits: 2 }, KRW0 = { maximumFractionDigits: 0 };
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* 저장 불가 환경 */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* 무시 */ } },
  };
  // 앱을 완전히 닫기 전까지만 기억 (다른 앱 다녀오거나 새 버전으로 새로고침돼도 보던 화면 유지)
  const sess = {
    get(k) { try { return sessionStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { sessionStorage.setItem(k, v); } catch { /* 무시 */ } },
  };
  const sessNum = k => { const v = Number(sess.get(k)); return Number.isFinite(v) ? v : 0; };

  const state = {
    data: null,
    view: ['home', 'record', 'years', 'assets'].includes(sess.get('dh_view')) ? sess.get('dh_view') : 'home',
    app: store.get('dh_app') === 'hh' ? 'hh' : 'inv',   // inv = 투자, hh = 가계부
    loadedAt: 0,
    mode: store.get(LS.mode) || 'weight',
    basis: store.get('dh_basis') === 'cost' ? 'cost' : 'value',
    sort: store.get(LS.sort) || 'cost',
    sortDir: store.get('dh_sortdir') === 'asc' ? 'asc' : 'desc',
    fx: store.get(LS.fx) === '1',
    year: null,
    yPage: sessNum('dh_ypage'), rPage: sessNum('dh_rpage'), hPage: sessNum('dh_hpage'),
    kindSort: store.get('dh_kindsort') || null,
    openKinds: new Set(),
    openMonths: new Set(),
    openTrades: new Set(),
    kindsOpen: false,
    monthsOpen: false,
    cmpMode: store.get('dh_cmpmode') === 'sub' ? 'sub' : 'kind',
    cmpFocus: (() => { try { return JSON.parse(store.get('dh_cmpfocus')) || {}; } catch { return {}; } })(),
    cmpSel: (() => { try { return JSON.parse(store.get('dh_cmpsel')) || { kind: null, sub: null }; } catch { return { kind: null, sub: null }; } })(),
    form: { type: '매수', kind: '', key: '', cashAsset: '' },
  };

  /* ───────────── 숫자 표시 ───────────── */
  const num = v => { const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, '')); return Number.isFinite(n) ? n : 0; };
  const isNum = v => v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v));
  const won = n => `${Math.round(n).toLocaleString('ko-KR')}원`;
  const signWon = n => `${n > 0 ? '+' : ''}${Math.round(n).toLocaleString('ko-KR')}원`;
  const pct = (r, digits = 2) => (r === null || !Number.isFinite(r)) ? '—' : `${r > 0 ? '+' : ''}${(r * 100).toFixed(digits)}%`;
  const cls = r => (!Number.isFinite(r) || Math.abs(r) < 1e-9) ? 'flat' : (r > 0 ? 'up' : 'down');
  function compact(n) {
    const a = Math.abs(n), s = n < 0 ? '-' : '';
    if (a >= 1e8) return `${s}${(a / 1e8).toFixed(a >= 1e9 ? 1 : 2)}억`;
    if (a >= 1e4) return `${s}${Math.round(a / 1e4).toLocaleString('ko-KR')}만`;
    return `${s}${Math.round(a).toLocaleString('ko-KR')}`;
  }
  const compactSigned = v => `${v > 0 ? '+' : ''}${compact(v)}`;
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /* ───────────── 서버 ───────────── */
  // 저장이 겹쳐 잠금 대기가 길어지면(잠금 시간초과) 잠시 뒤 한 번 더 시도
  // 저장 추적: 불러오는 도중에 저장이 있었으면 그 불러온 자료는 버리고 저장이 끝난 뒤 다시 불러옴
  // (불러오기 응답이 저장 전 자료라서, 새로고침 중에 입력한 값이 화면에서 사라지던 문제)
  const writes = { seq: 0, pending: 0, idle: [] };
  const writeDone = () => { if (--writes.pending === 0) { const f = writes.idle.splice(0); f.forEach(fn => { try { fn(); } catch (e) { /* 무시 */ } }); } };
  const staleSince = seq0 => writes.seq !== seq0 || writes.pending > 0;
  const afterWrites = fn => { if (writes.pending > 0) { if (!writes.idle.includes(fn)) writes.idle.push(fn); } else setTimeout(fn, 0); };
  const isNetErr = e => (e && e.blank) || e instanceof TypeError || /Failed to fetch|Load failed|NetworkError|network/i.test(e && e.message || '');
  async function api(action, extra = {}, retry = true) {
    const write = action !== 'data' && action !== 'hh';
    if (write) { writes.seq++; writes.pending++; }
    try { return await api1(action, extra); }
    catch (e) {
      if (retry && write && /잠금|lock|진행 중입니다/i.test(e.message || '')) { await new Promise(r => setTimeout(r, 2500)); return api1(action, extra); }
      // 불러오기만: 인터넷이 잠깐 끊겼으면(앱을 다시 열 때 등) 두 번 더 시도. 저장은 두 번 들어갈 수 있어 다시 보내지 않음
      if (retry && !write && isNetErr(e)) {
        for (const wait of [1500, 3500]) { await new Promise(r => setTimeout(r, wait)); try { return await api1(action, extra); } catch (e2) { if (!isNetErr(e2)) throw e2; } }
        const n = new Error(e.blank ? '서버가 잠시 자료를 보내지 않아 새로 받지 못했습니다' : '인터넷 연결이 불안정해 새로 받지 못했습니다'); n.net = true; throw n;
      }
      throw e;
    } finally { if (write) writeDone(); }
  }
  async function api1(action, extra = {}) {
    const res = await fetch(API, {
      method: 'POST',
      body: JSON.stringify({ action, password: store.get(LS.pw), ...extra }),
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`서버 응답 ${res.status}`);
    const j = await res.json();
    if (!j.ok) { const e = new Error(j.error || '요청 실패'); e.code = j.code; throw e; }
    // 가끔 구글이 요청을 doGet(작동 확인 응답)으로 넘겨 자료 없이 ok만 오는 경우가 있음 → 불러오기는 다시 시도
    if ((action === 'data' && !j.data) || (action === 'hh' && !j.hh)) { const e = new Error('서버 응답에 자료가 없습니다'); e.blank = true; throw e; }
    return j;
  }

  let pendingScroll = null;
  let spinN = 0;
  function spin(on) { spinN = Math.max(0, spinN + (on ? 1 : -1)); $('.topbar').classList.toggle('loading', spinN > 0); }
  function keepTyped() {
    const root = $('#view-record');
    if (!root || root.hidden) return () => {};
    const vals = $$('input, textarea, select', root).filter(i => i.id && i.type !== 'button').map(i => [i.id, i.value]);
    const act = document.activeElement && root.contains(document.activeElement) ? document.activeElement.id : '';
    return () => {
      vals.forEach(([id, v]) => { const i = document.getElementById(id); if (i && root.contains(i) && i.value !== v && v !== '') { i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); } });
      const a = act && document.getElementById(act); if (a) { try { a.focus({ preventScroll: true }); const n = a.value.length; a.setSelectionRange && a.type === 'text' && a.setSelectionRange(n, n); } catch { /* */ } }
    };
  }
  const reloadQuiet = () => load({ quiet: true });
  async function load({ quiet = false } = {}) {
    const btn = $('#refreshBtn');
    btn.classList.add('spin'); spin(true);
    try {
      const seq0 = writes.seq;
      const j = await api('data');
      if (staleSince(seq0)) { afterWrites(reloadQuiet); return; }   // 그사이 저장이 있었음 → 저장 끝난 뒤 다시
      state.data = prepare(j.data); state.loadedAt = Date.now();
      store.set(LS.cache, JSON.stringify(j.data));
      if (state.app === 'hh') { pendingScroll = null; render(); if (window.HH) window.HH.invUpdated(); return; }
      // 기록 화면에서 입력 중이면 새로 받은 자료로 다시 그려도 적던 값은 그대로 (자동 새로고침 때 숫자가 사라지던 문제)
      const typed = keepTyped();
      const y = pendingScroll ?? window.scrollY; pendingScroll = null; render(); typed(); requestAnimationFrame(() => window.scrollTo({ top: y }));
      if (!quiet) toast('최신 데이터로 갱신했습니다');
    } catch (e) {
      if (e.code === 'auth') { logout('비밀번호가 바뀌었거나 틀렸습니다. 다시 입력하십시오.'); return; }
      toast(state.data ? (e.net ? `${e.message}. 저장된 화면을 보여 줍니다` : `새로고침 실패: ${e.message}`) : `불러오기 실패: ${e.message}`, !(e.net && state.data));
      if (!state.data) $('#view-home').innerHTML = `<div class="card"><p class="empty">데이터를 불러오지 못했습니다.<br>${esc(e.message)}<br><br>인터넷 연결을 확인하고 새로고침을 누르십시오.</p></div>`;
    } finally {
      btn.classList.remove('spin'); spin(false);
    }
  }

  /* ───────────── 데이터 가공 ───────────── */
  function prepare(d) {
    const rate = num(d.rate) || 1400;
    const bad = [];
    const rows = (d.holdings || []).map(h => {
      if (!isNum(h['평가금(원)']) && h['평가금(원)'] !== '') bad.push(`${h['자산']} ${h['세부종목']}`);
      return {
        asset: String(h['자산']).trim(), kind: String(h['종류'] || '').trim(), sub: String(h['세부종목'] || h['자산']).trim(),
        ticker: h['티커'], cur: h['통화'] || 'KRW', qty: num(h['수량']), avg: num(h['평단가']),
        cost: num(h['원금(원)']), price: num(h['현재가']), value: num(h['평가금(원)']), method: String(h['시세방식'] || ''), src: String(h['시세출처'] || ''),
      };
    });

    const byAsset = new Map();
    rows.forEach(r => {
      if (!byAsset.has(r.asset)) byAsset.set(r.asset, { name: r.asset, kind: r.kind, cost: 0, value: 0, rows: [] });
      const a = byAsset.get(r.asset);
      a.cost += r.cost; a.value += r.value; a.rows.push(r);
    });
    const assets = [...byAsset.values()].filter(a => a.value > 0 || a.cost > 0);
    // 금액은 0이지만 종목이 있는 자산 (추가만 해 두고 아직 안 산 종목 등): 보유자산 목록에만 보임
    const extraAssets = [...byAsset.values()].filter(a => !assets.includes(a) && a.rows.some(r => !/예수금/.test(r.sub) && r.kind !== '현금' && !r.method.startsWith('수동')));
    extraAssets.forEach(a => { a.pl = a.value - a.cost; a.ret = a.cost > 0 ? a.pl / a.cost : null; a.weight = 0; });
    const total = assets.reduce((s, a) => ({ cost: s.cost + a.cost, value: s.value + a.value }), { cost: 0, value: 0 });
    assets.forEach(a => {
      a.pl = a.value - a.cost;
      a.ret = a.cost > 0 ? a.pl / a.cost : null;
      a.weight = total.value > 0 ? a.value / total.value : 0;
    });

    const comp = new Map();
    (d.composition || []).forEach(c => {
      comp.set(`${num(c['연도'])}|${String(c['자산']).trim()}`, { kind: String(c['종류']).trim(), base: isNum(c['기준원금(원)']) ? num(c['기준원금(원)']) : null });
    });
    const realized = (d.realized || []).map(r => {
      const date = new Date(r['날짜']);
      const year = num(r['연도']) || date.getFullYear();
      const asset = String(r['자산']).trim();
      const c = comp.get(`${year}|${asset}`);
      return {
        date, year, month: num(r['월']) || date.getMonth() + 1, asset, sub: r['세부종목'], text: withSubName(r['세부종목'], r['내용']),
        amount: num(r['손익(원)']), type: String(r['구분'] || ''), kind: c ? c.kind : (byAsset.get(asset)?.kind || '기타'),
      };
    }).filter(r => !Number.isNaN(r.date.getTime()));
    const years = [...new Set([...(d.composition || []).map(c => num(c['연도'])), ...realized.map(r => r.year)])]
      .filter(Boolean).sort((a, b) => a - b);

    return {
      rate, rows, assets, comp, realized, years, bad, cashLinked: d.cashLinked || ['ISA', 'TQQQ(나예)', 'ETHU', 'QLD', 'SOXL'], cashMap: d.cashMap || null, extraAssets, shells: d.shells || { kinds: [], assets: [] },
      total: { ...total, pl: total.value - total.cost, ret: total.cost > 0 ? (total.value - total.cost) / total.cost : null },
      monthly: d.monthly || [], trades: (d.trades || []).slice().reverse(), index: d.index || null, updatedAt: d.updatedAt,
      household: mergeAuto((d.household || []).map(h => ({
        y: num(h['연도']), m: num(h['월']), nw: num(h['순자산']), inc: num(h['수입(근로·기타)']), exp: num(h['생활 지출']),
        pnl: num(h['투자손익(실현)']), flow: num(h['투자 순투입']), book: num(h['투자 장부잔액']),
        jeonse: isNum(h['전세보증금']) ? num(h['전세보증금']) : null, loan: isNum(h['대출']) ? num(h['대출']) : null,
      })).filter(h => h.y && h.m), d.hhAuto || [], d.monthly || [], realized, total.cost).sort((a, b) => a.y - b.y || a.m - b.m),
    };
  }

  // 2026년 10월부터는 가계부 내역으로 자동 계산한 달로 바꿔 넣음 (2차 ②·③)
  // 순자산 = 생활 자산 + 투자 원금(지난 달 = 월말평가, 이번 달 = 지금 원금), 투자손익 = 그 달 실현손익
  function mergeAuto(rows, auto, monthly, realized, costNow) {
    if (!auto.length) return rows;
    const snap = {};
    monthly.forEach(r => { const k = String(r['월']).replace(/^'/, '').slice(0, 7); snap[k] = (snap[k] || 0) + num(r['원금(원)']); });
    const now = new Date(), curKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const byKey = new Map(rows.map(h => [`${h.y}-${String(h.m).padStart(2, '0')}`, h]));
    auto.forEach(a => {
      const key = `${a.y}-${String(a.m).padStart(2, '0')}`;
      const old = byKey.get(key);
      const cost = key === curKey ? costNow : (snap[key] ?? (old ? old.book : costNow));
      const pnl = realized.filter(r => r.year === a.y && r.month === a.m).reduce((t, r) => t + r.amount, 0);
      byKey.set(key, { y: a.y, m: a.m, nw: Math.round(a.life + cost), inc: a.inc, exp: a.exp, pnl, flow: a.flow, book: Math.round(cost), jeonse: a.jeonse, loan: a.loan, auto: true, savedBook: old && !old.auto ? old.book : null, savedPnl: old && !old.auto ? old.pnl : null, savedFlow: old && !old.auto ? old.flow : null });
    });
    return [...byKey.values()];
  }

  const SUB_ALIASES = { 'NAVER': ['네이버'], 'TQQQ': ['나예 무매'], 'LG에너지솔루션': ['LG엔솔'], '미래에셋증권': ['미래에셋'],
    'KODEX 2차전지산업레버리지': ['2차전지'], 'TIGER 미국나스닥100레버리지(합성)': ['TIGER'] };
  function withSubName(sub, text) {
    const t = String(text || '').trim(), s = String(sub || '').trim();
    if (!s || s.startsWith('(')) return t;
    const names = [s, ...(SUB_ALIASES[s] || [])];
    return names.some(n => t.includes(n)) ? t : `${s} ${t}`;
  }

  /* ───────────── 렌더 ───────────── */
  function render() {
    const D = state.data;
    if (!D) return;
    $('#updated').textContent = D.updatedAt ? `${D.updatedAt.slice(5).replace('-', '/')} 기준 · 환율 ${D.rate.toFixed(1)}원` : '';
    const banner = $('#banner');
    if (D.bad.length) { banner.hidden = false; banner.textContent = `시세를 불러오지 못한 종목이 있습니다: ${D.bad.join(', ')}. 잠시 후 새로고침하십시오.`; }
    else banner.hidden = true;
    renderHome(); renderRecord(); renderYears(); renderAssets();
    if (state.app === 'hh') $$('.view:not(.hh-view)').forEach(v => { v.hidden = true; });
  }

  /* ── 포트폴리오 ── */
  function renderHome() {
    const D = state.data, T = D.total;
    const thisYear = new Date().getFullYear();
    const rzYear = D.realized.filter(r => r.year === thisYear).reduce((s, r) => s + r.amount, 0);
    $('#view-home').innerHTML = `
      <div class="pager-dots" role="tablist" aria-label="포트폴리오 화면">
        <button role="tab" data-p="0" class="on"><i></i>자산 구성</button>
        <button role="tab" data-p="1"><i></i>투자 자산</button>
      </div>
      <div class="pager" id="pager">
      <div class="page">
      <div class="card plan-card">
        <div class="card-head">
          <h2 class="card-title">자산 구성</h2>
          <div class="seg" id="basisSeg" role="group" aria-label="크기 기준">
            <button data-basis="cost" class="${state.basis === 'cost' ? 'on' : ''}">원금</button>
            <button data-basis="value" class="${state.basis === 'value' ? 'on' : ''}">평가금</button>
          </div>
        </div>
        <div class="plan-tools">
          <div class="seg sm" id="modeSeg" role="group" aria-label="색 기준">
            <button data-mode="weight" class="${state.mode === 'weight' ? 'on' : ''}">비중</button>
            <button data-mode="return" class="${state.mode === 'return' ? 'on' : ''}">수익률</button>
          </div>
        </div>
        <div class="plan" id="plan" role="group" aria-label="자산 트리맵"></div>
        <div class="plan-legend">
          <span>크기·비중은 ${state.basis === 'cost' ? '원금' : '평가금'} 기준, 칸을 누르면 자세히</span>
          ${state.mode === 'return'
            ? `<span class="scale" aria-hidden="true">−30%<i style="background:${retColor(-0.3)}"></i><i style="background:${retColor(-0.1)}"></i><i style="background:${retColor(0)}"></i><i style="background:${retColor(0.1)}"></i><i style="background:${retColor(0.3)}"></i>+30%</span>`
            : ''}
        </div>
      </div>
      </div>
      <div class="page">
      <div class="card sum-card">
        <div class="total-label">투자 자산</div>
        <div class="total-value num">${won(T.value)}</div>
        <div class="sum-chips num">
          <button class="mini sum-chip" data-stat="pl"><span>평가손익</span><b class="${cls(T.pl)}">${compactSigned(T.pl)} (${pct(T.ret, 1)})</b></button>
          <button class="mini sum-chip" data-stat="rz"><span>${thisYear}년 실현</span><b class="${cls(rzYear)}">${compactSigned(rzYear)}</b></button>
          <button class="mini sum-chip" data-stat="cost"><span>원금</span><b>${compact(T.cost)}</b></button>
          <button class="mini sum-chip" data-stat="count"><span>자산</span><b>${D.assets.length}개</b></button>
        </div>
      </div>
      ${netWorthMini()}
      </div>
      </div>`;
    $$('#view-home .mini').forEach(b => b.onclick = () => openStat(b.dataset.stat));
    const nw = $('#nwCard'); if (nw) nw.onclick = () => { state.yPage = 2; go('years'); };
    $$('#modeSeg button').forEach(b => b.onclick = () => {
      state.mode = b.dataset.mode; store.set(LS.mode, state.mode); renderHome();
    });
    $$('#basisSeg button').forEach(b => b.onclick = () => {
      state.basis = b.dataset.basis; store.set('dh_basis', state.basis); renderHome();
    });
    drawPlan();
    bindPager();
  }

  // 좌우로 넘기는 화면 (홈, 수익률 탭 공용)
  function setupPager(pager, tabs, { start = 0, onChange } = {}) {
    if (!pager) return { fit: () => {}, align: () => {} };
    const pages = [...pager.children].filter(x => x.classList.contains('page'));
    const idx = () => Math.max(0, Math.min(pages.length - 1, Math.round(pager.scrollLeft / (pager.clientWidth || 1))));
    let last = -1;
    const fit = () => {
      if (!pager.clientWidth) return; // 숨겨진 화면에서는 계산하지 않음
      if (pager.scrollTop) pager.scrollTop = 0;
      const i = idx();
      tabs.forEach((d, j) => { d.classList.toggle('on', j === i); d.setAttribute('aria-selected', String(j === i)); });
      pager.style.height = `${pages[i].offsetHeight}px`;
      if (i !== last) { const first = last < 0; last = i; if (onChange) onChange(i, first); }
    };
    // 스와이프 중 화면이 절반 넘게 넘어가는 순간 바로 표시를 바꿈 (멈출 때까지 기다리지 않음)
    let raf = 0;
    pager.addEventListener('scroll', () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; fit(); }); }, { passive: true });
    tabs.forEach(d => d.onclick = () => pager.scrollTo({ left: Number(d.dataset.p) * pager.clientWidth, behavior: 'smooth' }));
    if ('ResizeObserver' in window) { const ro = new ResizeObserver(() => fit()); pages.forEach(pg => ro.observe(pg)); }
    const align = (i = start) => { if (!pager.clientWidth) return; pager.scrollLeft = i * pager.clientWidth; fit(); };
    requestAnimationFrame(() => align(start));
    return { fit, align };
  }
  let yPagerApi = { fit: () => {}, align: () => {} };
  let homePagerApi = { fit: () => {}, align: () => {} };
  let assetsPagerApi = { fit: () => {}, align: () => {} };
  let recPagerApi = { fit: () => {}, align: () => {} };

  let fitPager = () => {};
  function bindPager() {
    homePagerApi = setupPager($('#pager'), $$('#view-home .pager-dots button'), { start: state.hPage || 0, onChange: i => { state.hPage = i; sess.set('dh_hpage', i); } });
    fitPager = homePagerApi.fit;
  }

  // 홈 '총 자산' 화면: 가계부 기준 순자산 미니 그래프
  function netWorthMini() {
    const D = state.data, H = D.household;
    if (!H || H.length < 2) return '';
    const W = 300, Ht = 70, xs = i => 4 + (W - 8) * i / (H.length - 1);
    const lo = Math.min(...H.map(h => h.nw)), hi = Math.max(...H.map(h => h.nw));
    const ys = v => 6 + (Ht - 12) * (1 - (v - lo) / ((hi - lo) || 1));
    const P = H.map((h, i) => [xs(i), ys(h.nw)]);
    const d = smoothPath(P), last = H.at(-1), first = H[0];
    const ch = last.nw - first.nw;
    return `
      <button class="card nw-card" id="nwCard" aria-label="우리 집 순자산, 수익률 탭에서 자세히">
        <div class="nw-top"><span class="total-label">우리 집 순자산</span><span class="nw-more">성장 보기 ›</span></div>
        <div class="nw-value num">${won(last.nw)}</div>
        <div class="nw-sub num"><span class="${cls(ch)}">${ymLabel(first)}부터 ${compactSigned(ch)}</span><span>평가손익 반영 시 약 ${compact(last.nw + D.total.pl)}원</span></div>
        ${nwComposition(last)}
        <svg class="nw-spark" viewBox="0 0 ${W} ${Ht}" preserveAspectRatio="none" aria-hidden="true">
          <defs><linearGradient id="nwg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" style="stop-color:var(--up);stop-opacity:.3"/><stop offset="1" style="stop-color:var(--up);stop-opacity:0"/></linearGradient></defs>
          <path d="${d}L${P.at(-1)[0]},${Ht}L${P[0][0]},${Ht}Z" fill="url(#nwg)"/>
          <path d="${d}" fill="none" stroke="var(--up)" stroke-width="2.2" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
        </svg>
        <div class="nw-axis num"><span>${ymLabel(first)}</span><span>가계부 기준</span><span>${ymLabel(last)}</span></div>
      </button>`;
  }

  // 순자산 구성: 전세보증금 + 투자(장부) + 예금·현금 − 대출 (예금·현금은 나머지로 계산)
  function nwComposition(last) {
    const D = state.data;
    const ref = D.household.slice().reverse().find(h => h.jeonse !== null && h.loan !== null);
    if (!ref) return `<div class="nwc-empty">기록 탭 → 월 마감에서 전세보증금·대출을 입력하면 구성이 표시됩니다.</div>`;
    // 투자 자산은 위 카드의 원금과 같은 값(앱 원금)을 쓰고, 예금·현금은 나머지로 계산
    const jeonse = ref.jeonse, loan = ref.loan, inv = D.total.cost;
    const cash = last.nw - inv - jeonse + loan;
    const parts = [
      { k: '전세보증금', v: jeonse, c: '#3182F6' },
      { k: '투자 자산', v: inv, c: '#12A15A', sub: '원금' },
      { k: '예금·현금', v: cash, c: '#14B8A6' },
    ];
    const gross = parts.reduce((t, p) => t + p.v, 0);
    const pos = parts.reduce((t, p) => t + Math.max(0, p.v), 0) || 1;
    return `<div class="nwc">
      <div class="nwc-bar" aria-hidden="true">${parts.map(p => `<i style="flex:${Math.max(0, p.v) / pos};background:${p.c}"></i>`).join('')}</div>
      <div class="nwc-rows num">
        ${parts.map(p => `<span class="nwc-row"><span><i style="background:${p.c}"></i>${p.k}${p.sub ? ` <small>${p.sub}</small>` : ''}</span><b>${compact(p.v)}원</b></span>`).join('')}
        <span class="nwc-row total"><span>자산 합계</span><b>${compact(gross)}원</b></span>
        <span class="nwc-row loan"><span><i></i>대출·갚을 돈</span><b class="down">−${compact(loan)}원</b></span>
        <span class="nwc-row net"><span>= 순자산</span><b>${compact(gross - loan)}원</b></span>
      </div>
    </div>`;
  }

  // 홈 요약 칸을 누르면 상세 팝업
  function openStat(type) {
    const D = state.data, T = D.total, y = new Date().getFullYear();
    const row = (name, sub, right, cl = '', w = null, col = 'var(--accent)', attr = '') => `
      <${attr ? 'button' : 'div'} class="stat-row ${attr ? 'tap' : ''}" ${attr}>
        <div class="stat-row-top"><span class="stat-row-name">${esc(name)}</span><b class="num ${cl}">${right}</b></div>
        ${sub ? `<div class="stat-row-sub num">${sub}</div>` : ''}
        ${w !== null ? `<div class="stat-meter" aria-hidden="true"><i style="width:${Math.max(1.5, Math.min(100, w * 100))}%;background:${col}"></i></div>` : ''}
      </${attr ? 'button' : 'div'}>`;
    let hero, list;
    if (type === 'pl') {
      const arr = D.assets.filter(a => a.cost > 0 && Math.abs(a.pl) >= 1).sort((a, b) => a.pl - b.pl);
      const mx = Math.max(...arr.map(a => Math.abs(a.pl)), 1);
      hero = { t: '평가손익', v: signWon(T.pl), s: `원금 ${won(T.cost)} 대비 ${pct(T.ret)}`, c: T.pl >= 0 ? 'gain' : 'loss' };
      list = arr.map(a => row(a.name, `${esc(a.kind)} · ${pct(a.ret, 1)}`, signWon(a.pl), cls(a.pl), Math.abs(a.pl) / mx, a.pl >= 0 ? 'var(--bar-up)' : 'var(--down)', `data-asset="${esc(a.name)}"`)).join('')
        || '<p class="empty">손익이 있는 자산이 없습니다.</p>';
    } else if (type === 'rz') {
      const rz = D.realized.filter(r => r.year === y);
      const sum = rz.reduce((t, r) => t + r.amount, 0);
      const ks = [...groupBy(rz, r => r.kind)].map(([k, l]) => ({ k, amt: l.reduce((t, r) => t + r.amount, 0), n: l.length, g: l.filter(r => r.amount > 0).length, l: l.filter(r => r.amount < 0).length })).sort((a, b) => b.amt - a.amt);
      const mx = Math.max(...ks.map(k => Math.abs(k.amt)), 1);
      const g = rz.filter(r => r.amount > 0), l = rz.filter(r => r.amount < 0);
      hero = { t: `${y}년 실현손익`, v: signWon(sum), c: sum >= 0 ? 'gain' : 'loss',
        s: `<span class="hero-btns"><button class="hero-btn" data-rz="gain">익절 ${g.length}건 ${compactSigned(g.reduce((t, r) => t + r.amount, 0))} ›</button><button class="hero-btn" data-rz="loss">손절 ${l.length}건 ${compactSigned(l.reduce((t, r) => t + r.amount, 0))} ›</button></span>` };
      list = ks.map(k => row(k.k, `익절 ${k.g} · 손절 ${k.l} · 누르면 거래 내역`, signWon(k.amt), cls(k.amt), Math.abs(k.amt) / mx, k.amt >= 0 ? 'var(--bar-up)' : 'var(--down)', `data-rzkind="${esc(k.k)}"`)).join('')
        + `<button class="link-btn" id="goYears">월간·연간 손익 추이 보기 ›</button>`;
    } else if (type === 'cost') {
      const ks = [...groupBy(D.assets, a => a.kind)].map(([k, l]) => ({ k, c: l.reduce((t, a) => t + a.cost, 0), v: l.reduce((t, a) => t + a.value, 0) })).sort((a, b) => b.c - a.c);
      hero = { t: '투자원금', v: won(T.cost), s: `지금 평가금 ${won(T.value)}`, c: 'neutral' };
      list = `<div class="stack" aria-hidden="true">${ks.map((k, i) => `<i style="flex:${k.c};background:${CMP_COLORS[i % CMP_COLORS.length]};opacity:${1 - Math.floor(i / CMP_COLORS.length) * 0.45}"></i>`).join('')}</div>`
        + ks.map((k, i) => row(k.k, `평가 ${compact(k.v)}원`, `${compact(k.c)}원 <small>${(k.c / T.cost * 100).toFixed(1)}%</small>`, '', k.c / T.cost, CMP_COLORS[i % CMP_COLORS.length], `data-kind="${esc(k.k)}"`)).join('');
    } else {
      const ks = [...groupBy(D.assets, a => a.kind)];
      hero = { t: '자산 수', v: `${D.assets.length}개`, s: `${ks.length}개 종류`, c: 'neutral' };
      list = ks.map(([k, l]) => `<div class="stat-group"><div class="stat-group-name">${esc(k)}</div>
        <div class="stat-chips">${l.map(a => `<button class="stat-chip" data-asset="${esc(a.name)}">${esc(a.name)}</button>`).join('')}</div></div>`).join('');
    }
    openSheet(`
      <div class="pop-hero ${hero.c}">
        <div><div class="pop-kind">${hero.t}</div><h2 id="sheetTitle" class="num">${hero.v}</h2><div class="pop-sub num">${hero.s}</div></div>
      </div>
      <div class="pop-list">${list}</div>
      <button class="btn pop-close" data-close>닫기</button>`, 'pop');
    const g = $('#goYears'); if (g) g.onclick = () => { closeSheet(); state.year = y; state.yPage = 1; sess.set('dh_ypage', 1); renderYears(); go('years'); };
    $$('#sheetBody .stat-chip, #sheetBody .stat-row[data-asset]').forEach(b => b.onclick = () => openAsset(b.dataset.asset));
    $$('#sheetBody .stat-row[data-kind]').forEach(b => b.onclick = () => openKind(b.dataset.kind));
    $$('#sheetBody [data-rz]').forEach(b => b.onclick = () => openRzList(b.dataset.rz === 'gain' ? r => r.amount > 0 : r => r.amount < 0, b.dataset.rz === 'gain' ? '익절' : '손절'));
    $$('#sheetBody [data-rzkind]').forEach(b => b.onclick = () => openRzList(r => r.kind === b.dataset.rzkind, b.dataset.rzkind));
  }

  // 실현손익 거래 목록 (올해)
  function openRzList(filter, title) {
    const D = state.data, y = new Date().getFullYear();
    const list = D.realized.filter(r => r.year === y && filter(r)).sort((a, b) => b.date - a.date);
    const sum = list.reduce((t, r) => t + r.amount, 0);
    const bySub = [...groupBy(list, r => String(r.sub || r.asset))].map(([k, l]) => ({ k, amt: l.reduce((t, r) => t + r.amount, 0), n: l.length })).sort((a, b) => b.amt - a.amt);
    openSheet(`
      <div class="pop-hero ${sum >= 0 ? 'gain' : 'loss'}">
        <div><button class="hero-back" id="rzBack">‹ ${y}년 실현손익</button>
          <div class="pop-kind">${esc(title)}</div><h2 id="sheetTitle" class="num">${signWon(sum)}</h2><div class="pop-sub num">${list.length}건</div></div>
      </div>
      <div class="pop-list">
        ${bySub.length > 1 ? `<div class="sub-chips">${bySub.map(x => `<span class="sub-chip num">${esc(x.k)} <b class="${cls(x.amt)}">${compactSigned(x.amt)}</b></span>`).join('')}</div>` : ''}
        ${list.map(r => `<div class="trade"><span>${esc(r.text)}<br><small>${fmtDate(r.date)} · ${esc(r.kind)}</small></span><span class="num ${cls(r.amount)}">${signWon(r.amount)}</span></div>`).join('') || '<p class="empty">거래가 없습니다.</p>'}
      </div>
      <button class="btn pop-close" data-close>닫기</button>`, 'pop');
    $('#rzBack').onclick = () => openStat('rz');
  }

  // 종류별 비교 → 종목 줄: 그해 그 종목의 실현손익 거래 하나하나
  function openRzSub(y, asset, sub) {
    const D = state.data;
    // sub가 비어 있으면 그 자산의 모든 종목
    const list = D.realized.filter(r => r.year === Number(y) && r.asset === asset && (!sub || String(r.sub || r.asset) === sub)).sort((a, b) => b.date - a.date);
    const sum = list.reduce((t, r) => t + r.amount, 0);
    const g = list.filter(r => r.amount > 0), l = list.filter(r => r.amount < 0);
    openSheet(`
      <div class="pop-hero ${sum >= 0 ? 'gain' : 'loss'}">
        <div><div class="pop-kind">${y}년 · ${esc(!sub || asset === sub ? asset : `${asset} · ${sub}`)}</div><h2 id="sheetTitle" class="num">${signWon(sum)}</h2>
          <div class="pop-sub num">${list.length}건${g.length ? ` · 익절 ${g.length}건 ${compactSigned(g.reduce((t, r) => t + r.amount, 0))}` : ''}${l.length ? ` · 손절 ${l.length}건 ${compactSigned(l.reduce((t, r) => t + r.amount, 0))}` : ''}</div></div>
      </div>
      <div class="pop-list">
        ${list.map(r => `<div class="trade"><span>${esc(r.text || r.sub)}<br><small>${fmtDate(r.date)}${r.type ? ` · ${esc(r.type)}` : ''}</small></span><span class="num ${cls(r.amount)}">${signWon(r.amount)}</span></div>`).join('') || '<p class="empty">거래가 없습니다.</p>'}
      </div>
      <button class="btn pop-close" data-close>닫기</button>`, 'pop');
  }

  function drawPlan() {
    const el = $('#plan');
    if (!el || !el.clientWidth) return;
    const D = state.data;
    const W = el.clientWidth;
    const H = Math.round(Math.min(W * 1.32, 640));
    el.style.height = `${H}px`;
    // 크기 기준: 원금 또는 평가금
    const byCost = state.basis === 'cost';
    const sz = a => (byCost ? a.cost : a.value);
    const base = byCost ? D.total.cost : D.total.value;
    const wt = a => (base > 0 ? sz(a) / base : 0);
    const kindItems = [...groupBy(D.assets.filter(a => sz(a) > 0), a => a.kind)]
      .map(([k, list]) => ({ k, list, v: list.reduce((s, a) => s + sz(a), 0) }))
      .sort((a, b) => b.v - a.v);
    const rooms = squarify(kindItems, { x: 0, y: 0, w: W, h: H });
    const maxW = Math.max(...D.assets.map(wt));
    const GAP = 3;
    let html = '';
    rooms.forEach(room => {
      const showLabel = room.h > 58 && room.w > 64;
      const top = showLabel ? 20 : 0;
      const kv = room.list.reduce((s, a) => ({ c: s.c + a.cost, v: s.v + a.value }), { c: 0, v: 0 });
      const kindTip = state.mode === 'weight' ? `${((byCost ? kv.c : kv.v) / base * 100).toFixed(1)}%` : pct(kv.c > 0 ? (kv.v - kv.c) / kv.c : null, 1);
      html += `<div class="room" style="left:${room.x}px;top:${room.y}px;width:${room.w}px;height:${room.h}px">`;
      if (showLabel) html += `<div class="room-label">${esc(room.k)}<span>${kindTip}</span></div>`;
      const inner = { x: 0, y: top, w: room.w, h: room.h - top };
      squarify(room.list.filter(a => sz(a) > 0).map(a => ({ a, v: sz(a) })).sort((p, q) => q.v - p.v), inner).forEach(t => {
        const a = t.a;
        const w = Math.max(t.w - GAP, 0), h = Math.max(t.h - GAP, 0);
        const bg = state.mode === 'weight' ? weightColor(wt(a) / (maxW || 1)) : retColor(a.ret ?? 0);
        const fs = Math.max(10, Math.min(26, Math.sqrt(w * h) / 5.8));
        const label = state.mode === 'weight' ? `${(wt(a) * 100).toFixed(1)}%` : pct(a.ret, 1);
        html += `<button class="tile" data-asset="${esc(a.name)}" aria-label="${esc(a.name)} ${label}"
          style="left:${t.x + GAP / 2}px;top:${t.y + GAP / 2}px;width:${w}px;height:${h}px;background:${bg}">
          ${w < 44 && h > 50 ? `<span class="tile-name vert" style="font-size:${Math.min(13, Math.max(9, w * 0.5))}px">${esc(a.name.split(/[\s(]/)[0])}</span>${h > 110 ? `<span class="tile-val vert num" style="font-size:${Math.min(11, Math.max(8.5, w * 0.36))}px">${label}</span>` : ''}`
            : `${w > 30 && h > 20 ? `<span class="tile-name" style="font-size:${fs}px">${esc(shortName(a.name, w, fs))}</span>` : ''}
          ${w > 40 && h > 38 ? `<span class="tile-val num" style="font-size:${Math.max(10, fs * 0.7)}px">${label}</span>` : ''}`}
        </button>`;
      });
      html += `</div>`;
    });
    el.innerHTML = html;
    $$('.tile', el).forEach(b => b.onclick = () => openAsset(b.dataset.asset));
    fitPager();
  }

  function shortName(name, w, fs) {
    const max = Math.max(2, Math.floor(w / (fs * 0.62)));
    if (name.length <= max) return name;
    const n = name.replace(/\(.*?\)/g, '').replace(/미국나스닥100레버리지/, '나스닥').trim();
    if (n.length <= max) return n;
    const first = n.split(/\s+/)[0];          // 긴 이름은 첫 단어만 (예: TIGER)
    return first.length <= max ? first : `${first.slice(0, Math.max(1, max - 1))}…`;
  }

  function mix(a, b, t) { return `rgb(${a.map((v, i) => Math.round(v + (b[i] - v) * t)).join(',')})`; }
  function retColor(r) {
    if (!Number.isFinite(r) || Math.abs(r) < 0.0005) return 'rgb(176,184,193)';
    const t = Math.min(Math.abs(r) / 0.3, 1);
    return r > 0 ? mix([108, 196, 145], [14, 150, 82], t) : mix([246, 145, 152], [222, 48, 66], t);
  }
  function weightColor(t) { return mix([112, 196, 148], [18, 150, 84], Math.sqrt(t)); }

  function squarify(items, rect) {
    const total = items.reduce((s, i) => s + i.v, 0);
    if (!total || rect.w <= 0 || rect.h <= 0) return [];
    const scale = (rect.w * rect.h) / total;
    let rest = items.map(i => ({ ...i, area: i.v * scale }));
    let { x, y, w, h } = rect;
    const out = [];
    const worst = (row, side) => {
      const s = row.reduce((t, r) => t + r.area, 0);
      const mx = Math.max(...row.map(r => r.area)), mn = Math.min(...row.map(r => r.area));
      return Math.max((side * side * mx) / (s * s), (s * s) / (side * side * mn));
    };
    while (rest.length) {
      const side = Math.min(w, h);
      let row = [], best = Infinity;
      while (rest.length) {
        const cand = row.concat(rest[0]);
        const wr = worst(cand, side);
        if (row.length && wr > best) break;
        row = cand; best = wr; rest = rest.slice(1);
      }
      const s = row.reduce((t, r) => t + r.area, 0);
      if (w >= h) {
        const cw = rest.length ? s / h : w;
        let cy = y;
        row.forEach(r => { const ch = r.area / cw; out.push({ ...r, x, y: cy, w: cw, h: ch }); cy += ch; });
        x += cw; w -= cw;
      } else {
        const rh = rest.length ? s / w : h;
        let cx = x;
        row.forEach(r => { const cw = r.area / rh; out.push({ ...r, x: cx, y, w: cw, h: rh }); cx += cw; });
        y += rh; h -= rh;
      }
    }
    return out;
  }

  function groupBy(arr, fn) {
    const m = new Map();
    arr.forEach(x => { const k = fn(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); });
    return m;
  }

  /* ── 자산별 ── */
  function renderAssets() {
    const D = state.data;
    const sorters = { value: (a, b) => b.value - a.value, cost: (a, b) => b.cost - a.cost, ret: (a, b) => (b.ret ?? -9) - (a.ret ?? -9) };
    const groupSort = { value: (a, b) => b.v - a.v, cost: (a, b) => b.c - a.c, ret: (a, b) => (b.ret ?? -9) - (a.ret ?? -9) };
    if (!sorters[state.sort]) state.sort = 'cost';
    const dir = state.sortDir === 'asc' ? -1 : 1;
    const MODES = ['cost', 'value', 'ret'];
    const groupsFor = mode => [...groupBy([...D.assets, ...(D.extraAssets || [])], a => a.kind)].map(([k, list]) => {
      const c = list.reduce((s, a) => s + a.cost, 0), v = list.reduce((s, a) => s + a.value, 0);
      return { k, list: list.slice().sort((a, b) => dir * sorters[mode](a, b)), c, v, ret: c > 0 ? (v - c) / c : null };
    }).sort((a, b) => dir * groupSort[mode](a, b));
    const arrow = key => state.sort === key ? `<span class="arrow" aria-hidden="true">${state.sortDir === 'asc' ? '↑' : '↓'}</span>` : '';
    const maxAbs = Math.max(0.05, ...D.assets.map(a => Math.abs(a.ret ?? 0)));
    const bar = r => `<span class="bar" aria-hidden="true"><i style="width:${Math.min(100, Math.abs(r ?? 0) / maxAbs * 100)}%;background:${(r ?? 0) >= 0 ? 'var(--bar-up)' : 'var(--down)'}"></i></span>`;
    const page = mode => {
      const kinds = groupsFor(mode), byCost = mode === 'cost';
      const base = (byCost ? D.total.cost : D.total.value) || 1;
      // 링: 모든 종류가 한 바퀴를 나눠 갖고, 자기 칸만 진하게 (나머지는 연하게)
      const shares = kinds.map(g => Math.max(0, (byCost ? g.c : g.v) / base));
      const ringOf = i => {
        let acc = 0; const segs = [];
        kinds.forEach((g, j) => {
          const a0 = acc * 100, a1 = (acc + shares[j]) * 100; acc += shares[j];
          const col = kindColor(g.k).fg;
          const c = j === i ? col : `color-mix(in srgb, ${col} 22%, var(--fill))`;
          const gap = shares[j] > 0.02 ? 0.6 : 0;
          segs.push(`${c} ${a0.toFixed(2)}% ${(a1 - gap).toFixed(2)}%`, `var(--card) ${(a1 - gap).toFixed(2)}% ${a1.toFixed(2)}%`);
        });
        if (acc < 1) segs.push(`var(--fill) ${(acc * 100).toFixed(2)}% 100%`);
        return `conic-gradient(${segs.join(',')})`;
      };
      return `<div class="page" data-mode="${mode}">
      <div class="card kind-list">
        ${kinds.map((g, i) => {
          const main = byCost ? g.c : g.v;
          const share = main / base;
          const col = kindColor(g.k);
          const names = g.list.flatMap(a => a.rows.filter(r => !/예수금/.test(r.sub)).map(r => r.sub));
          const subLine = names.length > 1 ? `${names[0]} 외 ${names.length - 1}개` : (names[0] || g.list.map(a => a.name).join(', '));
          const right = mode === 'ret'
            ? `<span class="kl-amt ${cls(g.ret)}">${pct(g.ret, 1)}</span><span class="kl-share">평가손익 <b class="${cls(g.v - g.c)}">${compactSigned(g.v - g.c)}</b></span>`
            : `<span class="kl-amt">${compact(main)}원</span><span class="kl-share">전체의 <b>${(share * 100).toFixed(1)}%</b></span>`;
          return `
          <button class="kl-row" data-kind="${esc(g.k)}" style="--i:${i};--c:${col.fg};--bg:${col.bg};--p:${(share * 100).toFixed(1)}"
            aria-label="${esc(g.k)}">
            <span class="kl-ring" aria-hidden="true" style="background:${ringOf(i)}"><span class="kl-icon">${esc(kindShort(g.k))}</span></span>
            <span class="kl-main">
              <span class="kl-name">${esc(g.k)}</span>
              <span class="kl-sub">${esc(subLine)}${g.list.some(a => a.rows.some(r => isTradable(r) && !(r.qty > 0))) ? ' <small class="pre-buy blink">수량 0</small>' : ''}</span>
            </span>
            <span class="kl-right num">${right}</span>
          </button>`;
        }).join('')}
      </div>
      <p class="note" style="padding:0 6px"><span class="nb">링은 전체 ${byCost ? '원금' : '평가금'} 중 비중입니다.</span> <span class="nb">누르면 수익률과 종목이 나옵니다.</span></p>
      </div>`;
    };
    state.assetGroups = groupsFor(state.sort);
    $('#view-assets').innerHTML = `
      <div class="sort">
        <div class="seg" id="sortTabs" role="tablist" aria-label="정렬">
          <button data-p="0" data-sort="cost">원금${arrow('cost')}</button>
          <button data-p="1" data-sort="value">평가금${arrow('value')}</button>
          <button data-p="2" data-sort="ret">수익률${arrow('ret')}</button>
        </div>
      </div>
      <div class="pager" id="aPager">${MODES.map(page).join('')}</div>`;
    const tabs = $$('#sortTabs button');
    assetsPagerApi = setupPager($('#aPager'), tabs, {
      start: MODES.indexOf(state.sort),
      onChange: (i, first) => {
        if (first) return;
        state.sort = MODES[i]; store.set(LS.sort, state.sort);
        state.assetGroups = groupsFor(state.sort);
        tabs.forEach(b => { const ar = b.querySelector('.arrow'); if (ar) ar.remove(); });
        tabs[i].insertAdjacentHTML('beforeend', `<span class="arrow" aria-hidden="true">${state.sortDir === 'asc' ? '↑' : '↓'}</span>`);
      },
    });
    // 이미 고른 칸을 한 번 더 누르면 정렬 방향 전환
    tabs.forEach(b => {
      const go2 = b.onclick;
      b.onclick = () => {
        if (state.sort === b.dataset.sort) {
          state.sortDir = state.sortDir === 'desc' ? 'asc' : 'desc'; store.set('dh_sortdir', state.sortDir);
          const y = window.scrollY; renderAssets(); window.scrollTo({ top: y });
        } else go2();
      };
    });
    $$('#view-assets .kl-row').forEach(b => b.onclick = () => openKind(b.dataset.kind));
    state.barFn = bar;
  }

  // 종류마다 고정 색 (원금 큰 순서로 배정 → 정렬을 바꿔도 색이 그대로)
  const KIND_COLORS = [
    { fg: '#3182F6', bg: 'rgba(49,130,246,.14)' }, { fg: '#12A15A', bg: 'rgba(18,161,90,.14)' },
    { fg: '#F5A524', bg: 'rgba(245,165,36,.16)' }, { fg: '#F04452', bg: 'rgba(240,68,82,.14)' },
    { fg: '#8B5CF6', bg: 'rgba(139,92,246,.15)' }, { fg: '#14B8A6', bg: 'rgba(20,184,166,.15)' },
    { fg: '#8B95A1', bg: 'rgba(139,149,161,.18)' }, { fg: '#EC4899', bg: 'rgba(236,72,153,.14)' },
  ];
  function kindColor(k) {
    const order = [...groupBy(state.data.assets, a => a.kind)].map(([n, l]) => [n, l.reduce((t, a) => t + a.cost, 0)]).sort((a, b) => b[1] - a[1]).map(x => x[0]);
    const i = order.indexOf(k);
    return KIND_COLORS[(i < 0 ? 0 : i) % KIND_COLORS.length];
  }
  function kindShort(k) {
    const m = k.match(/\(([^)]+)\)/);
    if (m) return m[1].length > 4 ? m[1].slice(0, 4) : m[1];
    return k.replace(/\s/g, '').slice(0, 2);
  }

  // 종류 타일을 누르면 가운데로 튀어나오는 팝업
  function openKind(k) {
    const D = state.data, g = (state.assetGroups || []).find(x => x.k === k);
    if (!g) return;
    const w = state.sort === 'cost' ? g.c / (D.total.cost || 1) : g.v / (D.total.value || 1);
    const bar = state.barFn;
    openSheet(`
      <div class="pop-hero ${(g.ret ?? 0) >= 0 ? 'gain' : 'loss'}">
        <div>
          <div class="pop-kind">${esc(g.k)}</div>
          <h2 id="sheetTitle" class="num">${won(g.v)}</h2>
          <div class="pop-sub num">원금 ${won(g.c)}</div>
          <div class="pop-sub num">평가손익 <b>${signWon(g.v - g.c)} (${pct(g.ret)})</b></div>
          ${(() => { const ty = new Date().getFullYear(), names = g.list.map(a => a.name), rz = D.realized.filter(x => names.includes(x.asset)); const yr = rz.filter(x => x.year === ty).reduce((t, x) => t + x.amount, 0), all = rz.reduce((t, x) => t + x.amount, 0);
            return rz.length ? `<div class="pop-sub num pop-sub-gap">자산 실현손익 합계</div><div class="pop-sub num">${String(ty).slice(2)}년 <b>${compactSigned(yr)}</b> · 누적 <b>${compactSigned(all)}</b></div>` : ''; })()}
        </div>
        <span class="kt-donut big" style="--p:${(w * 100).toFixed(1)}" aria-hidden="true"><b>${(w * 100).toFixed(1)}%</b></span>
      </div>
      <div class="pop-list">
        ${g.list.map(a => `<div class="kasset">
          <button class="row" data-asset="${esc(a.name)}">
            <span>
              <span class="row-name"><span class="rn">${esc(a.name)}</span>${a.rows.some(r => isTradable(r) && !(r.qty > 0)) ? '<small class="pre-buy blink">수량 0</small>' : ''}<span class="row-go">상세 보기 ›</span></span>
              <span class="row-sub num">평가금 ${compact(a.value)}원</span><br>
              <span class="row-sub num">원금 ${compact(a.cost)}원</span>
            </span>
            <span class="row-right">
              <span class="row-value num ${cls(a.ret)}">${pct(a.ret)}</span><br>
              <span class="row-sub num">평가손익 <span class="${cls(a.pl)}">${compactSigned(a.pl)}</span></span>
            </span>
            ${bar(a.ret)}
          </button>
            ${(() => {
              const rz = D.realized.filter(x => x.asset === a.name);
              const ty = new Date().getFullYear();
              const bySub = [...groupBy(rz, x => String(x.sub || a.name))].map(([k, l]) => ({ k, all: l.reduce((t, x) => t + x.amount, 0), yr: l.filter(x => x.year === ty).reduce((t, x) => t + x.amount, 0), g: l.filter(x => x.amount > 0).length, lo: l.filter(x => x.amount < 0).length }))
                .sort((p, q) => Math.abs(q.all) - Math.abs(p.all));
              if (!bySub.length) return '';
              const yrSum = bySub.reduce((t, x) => t + x.yr, 0), allSum = bySub.reduce((t, x) => t + x.all, 0), n = rz.length;
              return `<details class="rz-fold">
                <summary class="num"><span class="rf-l">실현손익 <small>${n}건</small></span>
                  <span class="rf-v"><small>${String(ty).slice(2)}년</small><b class="${cls(yrSum)}">${yrSum ? compactSigned(yrSum) : '—'}</b></span>
                  <span class="rf-v"><small>누적</small><b class="${cls(allSum)}">${compactSigned(allSum)}</b></span></summary>
                <div class="rz-grid">
                  <span class="rz-h">종목</span><span class="rz-h r">${String(ty).slice(2)}년</span><span class="rz-h r">누적</span>
                  ${bySub.map(x => `<span class="rz-name"><span class="rz-n">${esc(x.k)}</span><small>익절 ${x.g} · 손절 ${x.lo}</small></span><b class="r num ${cls(x.yr)}">${x.yr ? compactSigned(x.yr) : '—'}</b><b class="r num ${cls(x.all)}">${compactSigned(x.all)}</b>`).join('')}
                </div>
              </details>`;
            })()}
          </div>`).join('')}
      </div>
      <button class="btn pop-close" data-close>닫기</button>`, 'pop');
    $$('#sheetBody .row').forEach(b => b.onclick = () => openAsset(b.dataset.asset, state.sort === 'cost' ? 'cost' : 'value'));
  }

  // basis: 비중 기준(원금/평가금). 자산별 탭에서 열면 그 탭의 정렬 기준, 그 외에는 포트폴리오 맵 기준
  function openAsset(name, basis = state.basis) {
    const D = state.data;
    const a = D.assets.find(x => x.name === name) || (D.extraAssets || []).find(x => x.name === name);
    if (!a) return;
    const thisYear = new Date().getFullYear();
    const rz = D.realized.filter(r => r.asset === name);
    const rzYear = rz.filter(r => r.year === thisYear).reduce((s, r) => s + r.amount, 0);
    const rzAll = rz.reduce((s, r) => s + r.amount, 0);
    // 비중: 포트폴리오에서 고른 기준(원금/평가금)을 따름
    const share = basis === 'cost' ? (D.total.cost > 0 ? a.cost / D.total.cost : 0) : a.weight;

    // 해외 종목: 달러 원금(수량×평단)과 수익률을 주가분·환율분으로 나눠 보여 줌 (저장은 원화 원금 그대로)
    const usdSplit = (r, a) => {
      if (r.cur !== 'USD' || !(r.avg > 0) || !(r.qty > 0) || !(r.price > 0)) return '';
      const usdCost = r.qty * r.avg, px = r.price / r.avg - 1;
      const $ = v => `$${v.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
      // 같은 자산 안에 예수금 줄이 있으면(나예 TQQQ처럼) 원금에 예수금이 섞여 있어 환율분을 나눌 수 없음
      const mixed = a.rows.some(x => x !== r && /예수금/.test(x.sub));
      if (mixed || !(r.cost > 0)) return `<div class="holding-pl num usd-split"><span>달러 원금 ${$(usdCost)}</span><span>주가 <b class="${cls(px)}">${pct(px, 1)}</b></span></div>`;
      const tot = r.value / r.cost - 1, fx = tot - px;
      return `<div class="holding-pl num usd-split"><span>달러 원금 ${$(usdCost)}</span><span>주가 <b class="${cls(px)}">${pct(px, 1)}</b> · 환율 <b class="${cls(fx)}">${pct(fx, 1)}</b></span></div>`;
    };
    const holdings = a.rows.map(r => {
      const isCash = /예수금/.test(r.sub) || r.method.startsWith('수동');
      const unitRet = r.avg > 0 && r.price > 0 ? (r.price - r.avg) / r.avg : null;
      const money = r.cur === 'USD' ? v => `$${v.toLocaleString('en-US', USD2)}` : v => won(v);
      const unit = qtyUnit(r);
      return `
        <div class="holding">
          <div class="holding-top"><span>${esc(r.asset !== '예수금' && /예수금$/.test(r.sub) ? '예수금' : r.sub)}${!isCash && isTradable(r) && !(r.qty > 0) ? ' <small class="pre-buy blink">수량 0</small>' : ''}</span><span class="num">${won(r.value)}</span></div>
          ${isCash ? (r.cur === 'USD' && r.qty ? `<div class="holding-sub num"><span>${money(r.qty)}</span></div>` : '') : `
          <div class="holding-sub num">
            <span>${r.qty.toLocaleString('ko-KR', { maximumFractionDigits: 4 })}${unit}${r.avg ? ` · 평단 ${money(r.avg)}` : ''} · 현재 ${money(r.price)}${r.src ? ` <small class="live" title="${esc(r.src)}"><i class="live-src">${esc(r.src.trim().charAt(0) === '네' ? 'N' : r.src.trim().charAt(0) === '업' ? 'U' : r.src.trim().charAt(0))}</i>실시간</small>` : ''}</span>
            <span class="${cls(unitRet)}">${unitRet === null ? '' : pct(unitRet, 1)}</span>
          </div>
          ${r.cost > 0 ? `<div class="holding-pl num"><span>원금 ${compact(r.cost)}원</span><span>평가손익 <b class="${cls(r.value - r.cost)}">${signWon(r.value - r.cost)}</b> <b class="${cls(r.value - r.cost)}">(${pct((r.value - r.cost) / r.cost, 1)})</b></span></div>` : ''}
          ${usdSplit(r, a)}
          ${(() => { const rz = state.data.realized.filter(x => x.asset === r.asset && String(x.sub || '') === r.sub); const t = rz.reduce((q, x) => q + x.amount, 0);
            return rz.length ? `<div class="holding-pl num"><span>실현 ${rz.length}건</span><span>실현손익 <b class="${cls(t)}">${signWon(t)}</b></span></div>` : ''; })()}`}
        </div>`;
    }).join('');

    openSheet(`
      <div class="kind">${esc(a.kind)}</div>
      <h2 id="sheetTitle">${esc(a.name)}</h2>
      <div class="stats num">
        <div><div class="stat-label">평가금</div><div class="stat-value">${won(a.value)}</div></div>
        <div><div class="stat-label">원금</div><div class="stat-value">${won(a.cost)}</div></div>
        <div><div class="stat-label">평가손익</div><div class="stat-value ${cls(a.pl)}">${signWon(a.pl)}</div></div>
        <div><div class="stat-label">수익률</div><div class="stat-value ${cls(a.ret)}">${pct(a.ret)}</div></div>
        <div><div class="stat-label">전체 중 비중 <em class="basis-tag">${basis === 'cost' ? '원금' : '평가금'} 기준</em></div><div class="stat-value">${(share * 100).toFixed(1)}%</div></div>
        <div><div class="stat-label">${thisYear}년 실현손익</div><div class="stat-value ${cls(rzYear)}">${signWon(rzYear)}</div></div>
      </div>
      <h3 class="section-title">보유 내역</h3>
      ${holdings}
      ${rz.length ? `
        <h3 class="section-title">익절·손절 ${rz.length}건<span class="note">누적 <span class="${cls(rzAll)}">${signWon(rzAll)}</span></span></h3>
        ${[...groupBy(rz.slice().sort((p, q) => q.date - p.date), r => r.year)].map(([yy, list], yi) => {
          const sum = list.reduce((t, r) => t + r.amount, 0), gN = list.filter(r => r.amount > 0).length, lN = list.length - gN;
          return `<details class="rz-year" ${yi === 0 ? 'open' : ''}>
            <summary><span class="ry-t">${yy}년</span><span class="ry-c">익절 ${gN} · 손절 ${lN}</span><b class="num ${cls(sum)}">${signWon(sum)}</b></summary>
            ${[...groupBy(list, r => r.month)].map(([mm, ml]) => {
              const ms = ml.reduce((t, r) => t + r.amount, 0);
              return `<div class="rz-month"><div class="rm-h"><span>${mm}월</span><b class="num ${cls(ms)}">${signWon(ms)}</b></div>
                ${ml.map(r => `<div class="trade"><span>${esc(r.text)}<br><small>${fmtDate(r.date)}</small></span><span class="num ${cls(r.amount)}">${signWon(r.amount)}</span></div>`).join('')}</div>`;
            }).join('')}
          </details>`;
        }).join('')}` : ''}`);
  }

  /* ── 월별·연도별 ── */
  function renderYears() {
    const D = state.data;
    if (!state.year) state.year = D.years.includes(new Date().getFullYear()) ? new Date().getFullYear() : (D.years.at(-1) || 'all');
    const chips = [...D.years.map(y => [y, `${y}년`]), ['all', '전체']];
    const el = $('#view-years');
    el.innerHTML = `
      <div class="pager-dots" id="yTabs" role="tablist" aria-label="수익률 화면">
        <button role="tab" data-p="0"><i></i><span class="yt"><b>항목별</b><small>자산 비교</small></span></button>
        <button role="tab" data-p="1"><i></i><span class="yt"><b>월간·연간</b><small>손익 추이</small></span></button>
        <button role="tab" data-p="2"><i></i><span class="yt"><b>성장</b><small>장기 성과</small></span></button>
      </div>
      <div class="year-chips" id="yChips" role="group" aria-label="연도 선택">
        ${chips.map(([y, l]) => `<button class="chip ${state.year === y ? 'on' : ''}" data-year="${y}">${l}</button>`).join('')}
      </div>
      <div id="yearBody"></div>`;
    $$('.year-chips .chip', el).forEach(b => b.onclick = () => {
      state.year = b.dataset.year === 'all' ? 'all' : Number(b.dataset.year);
      state.openKinds.clear();
      renderYears();
    });
    renderYearBody();
  }

  function renderYearBody() {
    if (state.year === 'all') renderAllYears(); else renderOneYear(state.year);
    const body = $('#yearBody');
    // 화면 순서: 자산별 → 연도·월별 → 자산 성장
    const yp = $('#yPager'); if (yp) { const pg = [...yp.children]; yp.insertBefore(pg[1], pg[0]); }
    yPagerApi = setupPager($('#yPager'), $$('#yTabs button'), {
      start: state.yPage || 0,
      onChange: (i, first) => {
        state.yPage = i; sess.set('dh_ypage', i);
        const chips = $('#yChips'); if (chips) chips.hidden = i === 2;
        if (!first) { const tabs = $('#yTabs'); const top = tabs.getBoundingClientRect().top + window.scrollY - 70; if (window.scrollY > top) window.scrollTo({ top, behavior: 'smooth' }); }
      },
    });
    bindCompare(body);
    bindBars(body);
    bindLines(body);
    requestAnimationFrame(() => fitOneLine(body));
    $$('#fxSeg button', body).forEach(b => b.onclick = () => { state.fx = b.dataset.fx === '1'; store.set(LS.fx, state.fx ? '1' : '0'); keepScroll(renderYearBody); });
  }

  // 한 줄 문장: 폭에 맞을 때까지 글자 크기를 줄임
  function fitOneLine(root) {
    $$('.one-line', root).forEach(e => {
      const box = e.parentElement; if (!box.clientWidth) return;
      let fs = 13; e.style.fontSize = `${fs}px`;
      while (e.scrollWidth > box.clientWidth && fs > 9.5) { fs -= 0.25; e.style.fontSize = `${fs}px`; }
    });
  }

  const keepScroll = fn => { const y = window.scrollY; fn(); window.scrollTo({ top: y }); };

  /* 누적 수익률 vs 주요 지수 */
  const SERIES = [
    { key: 'mine', label: '내 투자', color: 'var(--up)' },
    { key: 'kospi', label: '코스피', color: 'var(--c-kospi)' },
    { key: 'sp500', label: 'S&P500', color: 'var(--c-sp)', usd: true },
    { key: 'nasdaq', label: '나스닥', color: 'var(--c-nasdaq)', usd: true },
  ];

  function cumulativeSeries() {
    const D = state.data;
    if (!D.realized.length) return null;
    const first = D.realized.reduce((m, r) => (r.date < m ? r.date : m), D.realized[0].date);
    const now = new Date();
    const pts = [];
    // 시작점: 첫 기록 달의 직전 달 말일
    let cur = new Date(first.getFullYear(), first.getMonth(), 0);
    pts.push({ date: cur, label: `${String(cur.getFullYear()).slice(2)}.${cur.getMonth() + 1}` });
    let y = first.getFullYear(), m = first.getMonth();
    while (new Date(y, m, 1) <= now) {
      const end = new Date(y, m + 1, 0, 23, 59, 59);
      pts.push({ date: end > now ? now : end, label: `${String(y).slice(2)}.${m + 1}`, y, m: m + 1 });
      m++; if (m > 11) { m = 0; y++; }
    }
    const base = D.total.cost || 1;
    pts.forEach(p => {
      const cum = D.realized.filter(r => r.date <= p.date).reduce((s, r) => s + r.amount, 0);
      p.mine = cum / base;
    });
    const idx = D.index || {};
    const fxArr = idx.usdkrw || [];
    const at = (arr, date) => {
      const ds = date.toISOString().slice(0, 10);
      let v = null;
      for (const [d, x] of arr) { if (d <= ds) v = x; else break; }
      return v ?? (arr[0] ? arr[0][1] : null);
    };
    const avail = new Set(['mine']);
    SERIES.filter(s => s.key !== 'mine').forEach(s => {
      const arr = idx[s.key] || [];
      if (arr.length < 2) return;
      avail.add(s.key);
      const v0 = at(arr, pts[0].date) * (s.usd && state.fx ? at(fxArr, pts[0].date) || 1 : 1);
      pts.forEach(p => {
        const v = at(arr, p.date) * (s.usd && state.fx ? at(fxArr, p.date) || 1 : 1);
        p[s.key] = v0 ? v / v0 - 1 : null;
      });
    });
    return { pts, avail };
  }

  function cumulativeCard() {
    if (state.data.household.length > 1) return growthCard() + indexSimCard();
    return oldCumulativeCard();
  }

  const won0 = v => `${compactSigned(v)}`;
  const ymLabel = h => `${String(h.y).slice(2)}.${h.m}`;
  const monthEnd = h => new Date(h.y, h.m, 0, 23, 59, 59);

  // ① 우리 집 자산 성장: 순자산 = 시작 + 모은 돈(수입−지출) + 투자손익
  function growthCard() {
    const D = state.data, H = D.household;
    const start = H[0].nw;
    let saveCum = 0, pnlCum = 0, adjCum = 0;
    // 2026년 9월까지 = 편한가계부 기록 (저축 = 순자산 변화 − 실현손익), 10월부터 = 가계부 수입 − 지출 (나머지는 기타 보정)
    const pts = H.map((h, i) => {
      if (i > 0) {
        pnlCum += h.pnl;
        const d = h.nw - H[i - 1].nw;
        if (h.auto) { const sv = h.inc - h.exp; saveCum += sv; adjCum += d - sv - h.pnl; }
        else saveCum += d - h.pnl;
      }
      return { label: ymLabel(h), nw: h.nw, save: start + saveCum, saveCum, pnlCum, adjCum };
    });
    const last = pts.at(-1);
    const unreal = D.total.pl;
    const series = [
      { key: 'nw', label: '순자산', color: 'var(--up)', solid: true },
      { key: 'save', label: '저축만 했을 경우', color: 'var(--ink-4)' },
    ];
    const meta = {
      nw: [['시작', compact(start)], ['늘어난 돈', won0(last.nw - start), cls(last.nw - start)], ['그중 투자', won0(last.pnlCum), cls(last.pnlCum)]],
      save: [['시작', compact(start)], ['저축', won0(last.saveCum), cls(last.saveCum)], ['월평균', won0(last.saveCum / (pts.length - 1)), '']],
    };
    const tot = last.nw - start;
    const wS = Math.max(0, last.saveCum), wP = Math.abs(last.pnlCum);
    return `
      <div class="card">
        <div class="card-head"><h2 class="card-title">자산 성장</h2><span class="card-aside">${pts[0].label} → ${last.label}</span></div>
        <div class="gw-hero num"><small>순자산</small><b>${compact(start)} → ${compact(last.nw)}</b><span class="${cls(tot)}">${won0(tot)}</span></div>
        <div class="gw-split" aria-hidden="true"><i style="flex:${wS};background:var(--accent)"></i><i style="flex:${wP};background:${last.pnlCum >= 0 ? 'var(--up)' : 'var(--down)'}"></i></div>
        <div class="gw-legend num">
          <span><i style="background:var(--accent)"></i>저축 <small class="lg-sub">(근로·기타소득 − 지출)</small> <b>${won0(last.saveCum)}</b></span>
          <span><i style="background:${last.pnlCum >= 0 ? 'var(--up)' : 'var(--down)'}"></i>투자 손익 (양도소득세 후) <b class="${cls(last.pnlCum)}">${won0(last.pnlCum)}</b></span>
          ${Math.abs(last.adjCum) >= 10000 ? `<button class="adj-open" data-adjopen><i style="background:var(--ink-4)"></i>기타 보정 <small class="lg-sub">(눌러서 내역 보기)</small> <b class="${cls(last.adjCum)} blink">${won0(last.adjCum)}</b></button>` : ''}
        </div>
        <div class="legend">${series.map(s => `<span><i class="${s.key === 'inv' || s.key === 'save' ? 'dash' : ''}" style="border-color:${s.color}"></i>${s.label}</span>`).join('')}</div>
        ${lineChart(pts, series, { L: 46, fmt: v => compact(v), noDot: true, noZero: true, interactive: true, areaKey: 'nw', tagFmt: v => compact(v), valFmt: v => `${compact(v)}원`, meta })}
        <p class="note"><span class="nb one-line">매도하지 않은 자산의 평가손익 <b class="${cls(unreal)}">${won0(unreal)}원</b>은 제외되었습니다.</span>→ 반영 시 순자산 약 ${compact(last.nw + unreal)}원</p>
      </div>`;
  }

  // ② 지수별 비교: 내 투자 수익률(넣은 돈 대비)과 지수 등락률을 같은 기간으로 나란히
  function indexSimCard() {
    const D = state.data, H = D.household, idx = D.index || {};
    const at = (arr, ds) => { let v = null; for (const [d, x] of arr) { if (d <= ds) v = x; else break; } return v ?? (arr[0] ? arr[0][1] : null); };
    const ds = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const IDX = SERIES.filter(s => s.key !== 'mine' && (idx[s.key] || []).length > 1);
    const snap = {};
    (D.monthly || []).forEach(r => {
      const k = String(r['월']).slice(0, 7); if (String(r['종류']) === '기타') return;
      snap[k] = (snap[k] || 0) + num(r['평가금(원)']);
    });
    const myNow = D.assets.filter(a => a.kind !== '기타').reduce((t, a) => t + a.value, 0);
    const now = new Date();
    let inv = 0;
    const base = {};
    const pts = H.map((h, i) => {
      const end = monthEnd(h), d = ds(end > now ? now : end);
      inv += h.flow;
      const p = { label: ymLabel(h), inv };
      IDX.forEach(s => {
        const px = at(idx[s.key], d);
        if (i === 0) base[s.key] = px;
        p[s.key] = base[s.key] > 0 && px > 0 ? px / base[s.key] - 1 : null;
      });
      const key = `${h.y}-${String(h.m).padStart(2, '0')}`;
      const isLast = i === H.length - 1 && end >= new Date(now.getFullYear(), now.getMonth(), 1);
      const val = isLast ? myNow : (snap[key] ?? h.book);
      p.val = val;
      p.mine = inv > 0 ? val / inv - 1 : 0;
      return p;
    });
    const last = pts.at(-1);
    const series = [
      { key: 'mine', label: '내 투자', color: 'var(--up)', solid: true },
      ...IDX.map(s => ({ key: s.key, label: s.label, color: s.color, dash: true })),
    ];
    const meta = {};
    series.forEach(s => {
      meta[s.key] = s.key === 'mine'
        ? [['지금 평가금', compact(last.val)], ['순입금', compact(last.inv)], ['손익', won0(last.val - last.inv), cls(last.val - last.inv)]]
        : [[`${pts[0].label} 대비`, pct(last[s.key], 1), cls(last[s.key])], ['내 투자', pct(last.mine, 1), cls(last.mine)], ['차이', `${((last.mine - last[s.key]) * 100).toFixed(1)}%p`, cls(last.mine - last[s.key])]];
    });
    const rows = series.map(s => ({ s, v: last[s.key] })).filter(x => Number.isFinite(x.v)).sort((a, b) => b.v - a.v);
    return `
      <div class="card">
        <div class="card-head"><h2 class="card-title">지수별 비교</h2><span class="card-aside">${pts[0].label} 이후 등락률</span></div>
        <div class="legend">${series.map(s => `<span><i class="${s.dash ? 'dash' : ''}" style="border-color:${s.color}"></i>${s.label}</span>`).join('')}</div>
        ${lineChart(pts, series, { L: 42, fmt: v => `${Math.round(v * 100)}%`, tagFmt: v => `${v >= 0 ? '+' : ''}${Math.round(v * 100)}%`, noDot: true, interactive: true, valFmt: v => pct(v, 1), meta })}
        <div class="sim-list num">
          ${rows.map(({ s, v }) => s.key === 'mine'
            ? `<div class="sim-row me mine-row">
                <div class="mine-top"><span><i style="background:${s.color}"></i>내 투자 <b class="num">${compact(last.val)}원</b></span><em class="${cls(v)}">${pct(v, 1)}</em></div>
                <div class="mine-sub num"><span>순입금 ${compact(last.inv)}원 대비</span><b class="${cls(v)}">${pct(v, 1)}</b></div>
                <div class="mine-sub num"><span>원금 ${compact(D.total.cost)}원 대비</span><b class="${cls(D.total.ret)}">${pct(D.total.ret, 1)}</b></div>
              </div>`
            : `<div class="sim-row"><span><i style="background:${s.color}"></i>${s.label}</span><b><em class="${cls(v)}">${pct(v, 1)}</em></b></div>`).join('')}
        </div>
        <dl class="defs">
          <dt>지수</dt><dd><span class="nb">KODEX 200·SPY·QQQ 종가,</span> <span class="nb">${pts[0].label} 대비 등락률</span> <span class="nb">(배당·환율 미반영)</span></dd>
          <dt>내 투자</dt><dd><span class="nb">누적 순투입 대비 손익률.</span> <span class="nb">전월까지 장부가격,</span> <span class="nb">당월은 평가금 기준</span></dd>
        </dl>
      </div>`;
  }

  function oldCumulativeCard() {
    const C = cumulativeSeries();
    if (!C) return '';
    const series = SERIES.filter(s => C.avail.has(s.key));
    const last = C.pts.at(-1);
    return `
      <div class="card">
        <div class="card-head"><h2 class="card-title">지수별 비교</h2>
          ${C.avail.size > 1 ? `<div class="seg" id="fxSeg" role="group" aria-label="환율 반영">
            <button data-fx="0" class="${state.fx ? '' : 'on'}">기본</button><button data-fx="1" class="${state.fx ? 'on' : ''}">환율</button></div>` : '<span class="card-aside">vs 주요 지수</span>'}
        </div>
        <div class="legend">${series.map(s => `<span><i class="${s.key === 'mine' ? '' : 'dash'}" style="border-color:${s.color}"></i>${s.label}</span>`).join('')}</div>
        ${lineChart(C.pts, series)}
        <div class="compare num">
          ${SERIES.map(s => `<div><small>${s.label === '내 투자' ? '내 투자' : s.label}</small><b style="color:${C.avail.has(s.key) ? s.color : 'var(--ink-4)'}">${C.avail.has(s.key) ? pct(last[s.key], 1) : '—'}</b></div>`).join('')}
        </div>
        <p class="note">내 투자 = ${C.pts[1]?.label.replace('.', '년 ')}월부터 쌓인 실현손익 ÷ 현재 투자원금. 지수는 대표 ETF(KODEX 200·SPY·QQQ) 주간 종가로 비교${state.fx ? ', 미국 지수는 원화 환산' : ''}.
        ${C.avail.size > 1 ? '' : '<br>지수 선은 Apps Script를 새 버전으로 배포하면 표시됩니다.'}</p>
      </div>`;
  }

  // 부드러운 곡선(단조 3차 보간: 값이 튀지 않음)
  function smoothPath(P) {
    if (!P.length) return '';
    if (P.length < 3) return P.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
    const n = P.length, dx = [], m = [], t = [];
    for (let i = 0; i < n - 1; i++) { dx[i] = P[i + 1][0] - P[i][0]; m[i] = (P[i + 1][1] - P[i][1]) / (dx[i] || 1); }
    t[0] = m[0]; t[n - 1] = m[n - 2];
    for (let i = 1; i < n - 1; i++) t[i] = m[i - 1] * m[i] <= 0 ? 0 : 3 * (dx[i - 1] + dx[i]) / ((2 * dx[i] + dx[i - 1]) / m[i - 1] + (dx[i] + 2 * dx[i - 1]) / m[i]);
    let d = `M${P[0][0].toFixed(1)},${P[0][1].toFixed(1)}`;
    for (let i = 0; i < n - 1; i++) {
      const h = dx[i] / 3;
      d += `C${(P[i][0] + h).toFixed(1)},${(P[i][1] + t[i] * h).toFixed(1)} ${(P[i + 1][0] - h).toFixed(1)},${(P[i + 1][1] - t[i + 1] * h).toFixed(1)} ${P[i + 1][0].toFixed(1)},${P[i + 1][1].toFixed(1)}`;
    }
    return d;
  }
  let chartSeq = 0;

  const linePath = P => P.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');

  // 선 그래프: 직선 + 그라데이션 + 오른쪽 끝 값 표시(태그)
  function lineChart(pts, series, opt = {}) {
    const tags = opt.tagFmt !== undefined ? opt.tagFmt : null;
    const W = 340, H = 210, L = opt.L || 38, R = tags ? 60 : 10, T = 12, B = 24;
    const fmt = opt.fmt || (v => `${Math.round(v * 100)}%`);
    const vals = pts.flatMap(p => series.map(s => p[s.key]).filter(v => Number.isFinite(v)));
    let lo = opt.noZero ? Math.min(...vals) : Math.min(0, ...vals), hi = opt.noZero ? Math.max(...vals) : Math.max(0, ...vals);
    const padV = (hi - lo) * 0.1 || 0.05; lo -= padV; hi += padV;
    const X = i => L + (W - L - R) * (pts.length > 1 ? i / (pts.length - 1) : 0);
    const Y = v => T + (H - T - B) * (1 - (v - lo) / (hi - lo));
    const ticks = [0, 1, 2, 3].map(i => lo + (hi - lo) * i / 3);
    const grid = ticks.map(v => `<line x1="${L}" x2="${W - R}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" class="grid"/>
      <text x="${L - 8}" y="${(Y(v) + 3).toFixed(1)}" text-anchor="end">${fmt(v)}</text>`).join('');
    const zero = opt.noZero || lo > 0 || hi < 0 ? '' : `<line x1="${L}" x2="${W - R}" y1="${Y(0).toFixed(1)}" y2="${Y(0).toFixed(1)}" class="zero"/>`;
    const step = Math.max(1, Math.ceil(pts.length / 6));
    const xl = pts.map((p, i) => (i % step === 0 || i === pts.length - 1) && !(i !== pts.length - 1 && pts.length - 1 - i < step / 2)
      ? `<text x="${X(i).toFixed(1)}" y="${H - 5}" text-anchor="middle">${p.label}</text>` : '').join('');
    const id = `lc${++chartSeq}`;
    const ptsArr = s => pts.map((p, i) => (Number.isFinite(p[s.key]) ? [X(i), Y(p[s.key])] : null)).filter(Boolean);
    const isRef = s => s.key === 'inv' || s.key === 'save';
    const isDash = s => isRef(s) || s.dash;
    const isBold = s => s.key === 'mine' || s.key === 'nw' || s.key === opt.focus;
    const mainKey = opt.focus || opt.areaKey || (series.find(s => s.key === 'mine') || (opt.interactive ? null : series[0]) || {}).key;
    const muted = s => !!opt.focus && s.key !== opt.focus;
    const base = Math.min(H - B, Math.max(T, opt.noZero ? H - B : Y(Math.max(lo, Math.min(0, hi)))));
    const defs = series.map(s => `<linearGradient id="${id}-${s.key}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" style="stop-color:${s.color};stop-opacity:.32"/><stop offset=".75" style="stop-color:${s.color};stop-opacity:.04"/><stop offset="1" style="stop-color:${s.color};stop-opacity:0"/></linearGradient>`).join('');
    const areas = series.map(s => {
      const P = ptsArr(s); if (P.length < 2) return '';
      return `<path class="area ${s.key === mainKey ? 'on' : ''}" data-k="${s.key}" d="${linePath(P)}L${P.at(-1)[0].toFixed(1)},${base.toFixed(1)}L${P[0][0].toFixed(1)},${base.toFixed(1)}Z" fill="url(#${id}-${s.key})"/>`;
    }).join('');
    // 굵은 선(내 투자)이 맨 위에 오도록
    const order = series.slice().sort((p, q) => (isBold(p) ? 1 : 0) - (isBold(q) ? 1 : 0) || (isDash(q) ? 1 : 0) - (isDash(p) ? 1 : 0));
    const lines = order.map(s => {
      const d = linePath(ptsArr(s));
      if (muted(s)) return `<path class="ln mute" data-k="${s.key}" d="${d}" fill="none" stroke="var(--ink-4)" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>`;
      const w = isBold(s) ? 3 : isDash(s) ? 1.8 : 2.2;
      return `<path class="ln ${isDash(s) ? 'ref' : 'draw'}" data-k="${s.key}" d="${d}" fill="none" stroke="${s.color}" stroke-width="${w}" stroke-linejoin="round" stroke-linecap="round" ${isDash(s) ? `stroke-dasharray="${isRef(s) ? '3 5' : '6 5'}"` : 'pathLength="1"'}/>`;
    }).join('');
    const lastP = pts.at(-1);
    const ends = series.filter(s => !isRef(s) && Number.isFinite(lastP[s.key]));
    const dots = ends.map(s => {
      const cx = X(pts.length - 1).toFixed(1), cy = Y(lastP[s.key]).toFixed(1);
      const c = muted(s) ? 'var(--ink-4)' : s.color;
      return `<g class="end" data-k="${s.key}"><circle cx="${cx}" cy="${cy}" r="${isBold(s) ? 7 : 5}" fill="${c}" opacity="${muted(s) ? 0 : .18}"/><circle cx="${cx}" cy="${cy}" r="${isBold(s) ? 3.6 : 2.6}" fill="${c}" stroke="var(--card)" stroke-width="1.5"/></g>`;
    }).join('');
    // 오른쪽 끝 값 태그 (겹치지 않게 위아래로 밀기)
    let tagSvg = '';
    if (tags) {
      const items = ends.map(s => ({ s, y: Y(lastP[s.key]), t: tags(lastP[s.key]) })).sort((p, q) => p.y - q.y);
      const gap = 17;
      items.forEach((it, i) => { if (i && it.y - items[i - 1].y < gap) it.y = items[i - 1].y + gap; });
      const over = items.length ? items.at(-1).y - (H - B + 4) : 0;
      if (over > 0) items.forEach(it => { it.y -= over; });
      for (let i = items.length - 2; i >= 0; i--) if (items[i + 1].y - items[i].y < gap) items[i].y = items[i + 1].y - gap;
      const x0 = X(pts.length - 1) + 9;
      tagSvg = items.map(({ s, y, t }) => {
        const w = Math.max(30, String(t).length * 6.1 + 12);
        if (muted(s)) return `<g class="tag" data-k="${s.key}"><rect x="${x0.toFixed(1)}" y="${(y - 8.5).toFixed(1)}" width="${w.toFixed(1)}" height="17" rx="8.5" fill="var(--fill)"/>
          <text x="${(x0 + w / 2).toFixed(1)}" y="${(y + 3.6).toFixed(1)}" text-anchor="middle" class="tag-t mute">${esc(t)}</text></g>`;
        return `<g class="tag" data-k="${s.key}"><rect x="${x0.toFixed(1)}" y="${(y - 8.5).toFixed(1)}" width="${w.toFixed(1)}" height="17" rx="8.5" fill="${s.color}" ${isDash(s) ? 'fill-opacity=".22" stroke="' + s.color + '" stroke-width="1"' : ''}/>
          <text x="${(x0 + w / 2).toFixed(1)}" y="${(y + 3.6).toFixed(1)}" text-anchor="middle" class="tag-t ${isDash(s) ? 'soft' : ''}">${esc(t)}</text></g>`;
      }).join('');
    }
    const svgInner = `<defs>${defs}</defs>${grid}${zero}${areas}${lines}${dots}${tagSvg}${xl}`;
    if (!opt.interactive) return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="수익률 비교 그래프">${svgInner}</svg>`;
    const valFmt = opt.valFmt || fmt;
    const info = {
      areaKey: mainKey || null, focus: opt.focus || null, W, L, R, n: pts.length, xs: pts.map((_, i) => +X(i).toFixed(1)), labels: pts.map(p => p.label),
      series: series.map(s => ({ key: s.key, label: s.label, color: s.color, meta: (opt.meta || {})[s.key] || null, vals: pts.map(p => p[s.key]), ys: pts.map(p => Number.isFinite(p[s.key]) ? +Y(p[s.key]).toFixed(1) : null), fmt: pts.map(p => Number.isFinite(p[s.key]) ? valFmt(p[s.key]) : '—') })),
    };
    const hits = series.map(s => `<path class="hit" data-k="${s.key}" d="${linePath(ptsArr(s))}" fill="none" stroke="transparent" stroke-width="22" stroke-linejoin="round"/>`).join('');
    return `<div class="line-wrap" ${opt.detail ? 'data-detail="1"' : ''} data-info='${esc(JSON.stringify(info))}'>
      <svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="비교 그래프. 선을 누르면 이름과 금액이 표시됩니다">${svgInner}
        <line class="guide" x1="0" x2="0" y1="${T}" y2="${H - B}" style="display:none"/>${hits}
        <circle class="pick-halo" r="9" style="display:none" cx="0" cy="0"/>
        <circle class="pick-dot" r="4.5" stroke="var(--card)" stroke-width="2" style="display:none" cx="0" cy="0"/></svg>
      <div class="ro-row"><div class="line-readout num">선을 누르면 상세 내용이 표시됩니다</div>${opt.action || ''}</div>
    </div>`;
  }

  /* 골라서 비교: 자산 구성(종류) 또는 종목 */
  const CMP_COLORS = ['#3182F6', '#12A15A', '#F5A524', '#F04452', '#8B5CF6'];
  const CMP_MAX = 5;

  // y: 숫자(그 해만) 또는 'all'(전체 기간)
  const inYear = (r, y) => y === 'all' || r.year === y;

  function compareOptions(y = state.year) {
    const D = state.data, now = new Date().getFullYear();
    const rz = D.realized.filter(r => inYear(r, y));
    const holdingsCount = y === 'all' || y === now;
    if (state.cmpMode === 'kind') {
      const compKinds = y === 'all' ? [] : [...D.comp].filter(([k]) => k.startsWith(`${y}|`)).map(([, v]) => v.kind);
      const names = [...new Set([...(holdingsCount ? D.assets.map(a => a.kind) : []), ...compKinds, ...rz.map(r => r.kind)])];
      return names.filter(n => rz.some(r => r.kind === n) || (holdingsCount && D.assets.some(a => a.kind === n && a.cost > 0 && !/현금|기타/.test(n))));
    }
    const subs = [...new Set([...rz.map(r => String(r.sub || '')), ...(holdingsCount ? D.rows.filter(isTradable).map(r => r.sub) : [])])];
    return subs.filter(x => x && !x.startsWith('('));
  }

  function compareScore(n, y) {
    const D = state.data;
    const rz = D.realized.filter(r => inYear(r, y) && (state.cmpMode === 'kind' ? r.kind === n : String(r.sub) === n));
    const hold = state.cmpMode === 'kind' ? D.assets.filter(a => a.kind === n).reduce((t, a) => t + a.cost, 0) : D.rows.filter(r => r.sub === n).reduce((t, r) => t + r.cost, 0);
    return Math.abs(rz.reduce((t, r) => t + r.amount, 0)) + (y === 'all' || y === new Date().getFullYear() ? hold * 0.01 : 0);
  }

  function compareSelection(y = state.year) {
    const opts = compareOptions(y);
    const saved = state.cmpSel[state.cmpMode];
    const sel = Array.isArray(saved) ? saved.filter(x => opts.includes(x)) : [];
    if (sel.length) return sel;
    // 고른 게 이 연도에 없으면 손익이 큰 3개를 보여줌 (저장은 안 함)
    return opts.slice().sort((a, b) => compareScore(b, y) - compareScore(a, y)).slice(0, 3);
  }

  function compareMetrics(name, y) {
    const D = state.data;
    const isKind = state.cmpMode === 'kind';
    const rz = D.realized.filter(r => inYear(r, y) && (isKind ? r.kind === name : String(r.sub) === name));
    const rows = isKind ? D.rows.filter(r => r.kind === name) : D.rows.filter(r => r.sub === name && isTradable(r));
    const cost = rows.reduce((t, r) => t + r.cost, 0), value = rows.reduce((t, r) => t + r.value, 0);
    const avgRow = !isKind && rows.length === 1 && rows[0].avg > 0 && rows[0].price > 0 ? rows[0] : null;
    let base = null;
    if (isKind && y !== 'all') {
      const b = [...D.comp].filter(([k, v]) => k.startsWith(`${y}|`) && v.kind === name && v.base).reduce((t, [, v]) => t + v.base, 0);
      base = b || null;
    }
    const amt = rz.reduce((t, r) => t + r.amount, 0);
    return {
      amt, base, baseRet: base ? amt / base : null,
      thisYear: D.realized.filter(r => r.year === new Date().getFullYear() && (isKind ? r.kind === name : String(r.sub) === name)).reduce((t, r) => t + r.amount, 0),
      value, ret: avgRow ? (avgRow.price - avgRow.avg) / avgRow.avg : (cost > 0 ? (value - cost) / cost : null),
      rz,
    };
  }

  function monthPoints(y) {
    const D = state.data, now = new Date(), pts = [];
    if (y !== 'all') {
      pts.push({ date: new Date(y, 0, 0, 23, 59, 59), label: '시작' });
      for (let m = 0; m < 12; m++) {
        if (new Date(y, m, 1) > now) break;
        const end = new Date(y, m + 1, 0, 23, 59, 59);
        pts.push({ date: end > now ? now : end, label: `${m + 1}월` });
      }
      return pts;
    }
    const first = D.realized.reduce((m, r) => (r.date < m ? r.date : m), D.realized[0].date);
    let yy = first.getFullYear(), mm = first.getMonth();
    const start = new Date(yy, mm, 0);
    pts.push({ date: start, label: `${String(start.getFullYear()).slice(2)}.${start.getMonth() + 1}` });
    while (new Date(yy, mm, 1) <= now) {
      const end = new Date(yy, mm + 1, 0, 23, 59, 59);
      pts.push({ date: end > now ? now : end, label: `${String(yy).slice(2)}.${mm + 1}` });
      mm++; if (mm > 11) { mm = 0; yy++; }
    }
    return pts;
  }

  function compareCard(y = state.year) {
    const D = state.data;
    if (!D.realized.length) return '';
    const sel = compareSelection(y);
    const color = n => CMP_COLORS[sel.indexOf(n)] || 'var(--ink-4)';
    const M = Object.fromEntries(sel.map(n => [n, compareMetrics(n, y)]));
    const pts = monthPoints(y);
    const series = sel.map((n, i) => ({ key: `c${i}`, label: n, color: CMP_COLORS[i], solid: true }));
    const fName = sel.includes(state.cmpFocus[state.cmpMode]) ? state.cmpFocus[state.cmpMode] : sel[0];
    const focusKey = `c${sel.indexOf(fName)}`;
    pts.forEach(p => sel.forEach((n, i) => { p[`c${i}`] = M[n].rz.filter(r => r.date <= p.date).reduce((t, r) => t + r.amount, 0); }));
    const ty = new Date().getFullYear();
    const yearLabel = y === 'all' ? '전체 기간' : `${y}년`;
    return `
      <div class="card">
        <div class="card-head"><h2 class="card-title">자산별 비교</h2>
          <div class="seg" id="cmpMode" role="group" aria-label="비교 단위">
            <button data-mode="kind" class="${state.cmpMode === 'kind' ? 'on' : ''}">자산 구성</button>
            <button data-mode="sub" class="${state.cmpMode === 'sub' ? 'on' : ''}">종목</button>
          </div>
        </div>
        ${sel.length ? `
          <div class="cmp-label">${yearLabel} 누적 실현손익</div>
          ${lineChart(pts, series, { L: 46, fmt: v => compactSigned(v), tagFmt: v => compactSigned(v), action: `<button class="pick-edit" id="cmpPick" aria-label="비교할 항목 바꾸기"><svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>변경</button>`, noDot: true, interactive: true, detail: true, focus: focusKey, valFmt: v => `${compactSigned(v)}원`,
            meta: Object.fromEntries(sel.map((n, i) => { const m = M[n]; return [`c${i}`, y === 'all'
              ? [['누적 실현', compactSigned(m.amt), cls(m.amt)], [`${ty}년`, m.thisYear ? compactSigned(m.thisYear) : '—', cls(m.thisYear)], ['지금 수익률', m.value > 0 ? pct(m.ret, 1) : '보유 없음', cls(m.ret)]]
              : [[`${y}년 실현`, m.amt ? compactSigned(m.amt) : '—', cls(m.amt)], ['기준원금 대비', pct(m.baseRet, 1), cls(m.baseRet)], ['지금 수익률', m.value > 0 ? pct(m.ret, 1) : '보유 없음', cls(m.ret)]]]; })) })}
          <div class="pick small focus-chips" role="group" aria-label="강조할 항목">
            ${sel.map(n => `<button class="pick-chip ${n === fName ? 'on' : 'off'}" data-focus="${esc(n)}" style="--c:${color(n)}" aria-pressed="${n === fName}"><i></i>${esc(n)}</button>`).join('')}
          </div>
          <dl class="defs">
            <dt>기간</dt><dd>위에서 고른 연도 기준</dd>
            <dt>지금 수익률</dt><dd>보유분 평가금 기준${state.cmpMode === 'sub' ? ' (종목은 평단 대비)' : ''}</dd>
          </dl>`
        : `<p class="empty">${yearLabel}에 비교할 기록이 없습니다.</p>
          <div class="pick small"><button class="pick-add" id="cmpPick">+ 비교할 자산 고르기</button></div>`}
      </div>`;
  }

  function bindCompare(el) {
    $$('#cmpMode button', el).forEach(b => b.onclick = () => { state.cmpMode = b.dataset.mode; store.set('dh_cmpmode', state.cmpMode); keepScroll(renderYearBody); });
    const btn = $('#cmpPick', el);
    if (btn) btn.onclick = openComparePicker;
    const setFocus = n => { state.cmpFocus[state.cmpMode] = n; store.set('dh_cmpfocus', JSON.stringify(state.cmpFocus)); keepScroll(renderYearBody); };
    $$('.focus-chips [data-focus]', el).forEach(b => b.onclick = () => setFocus(b.dataset.focus));
    $$('.line-wrap[data-detail]', el).forEach(w => w.addEventListener('linefocus', e => setFocus(e.detail)));
  }

  // 비교할 항목 고르는 팝업
  function openComparePicker() {
    const y = state.year;
    const opts = compareOptions(y);
    let sel = compareSelection(y).slice();
    const D = state.data;
    const draw = () => {
      openSheet(`
        <div class="picker">
          <h2 id="sheetTitle">비교할 ${state.cmpMode === 'kind' ? '자산 구성' : '종목'} 고르기</h2>
          <p class="kind">${y === 'all' ? '전체 기간' : `${y}년`} · 최대 ${CMP_MAX}개 · ${sel.length}개 선택</p>
          <div class="picker-list">
            ${opts.map(n => {
              const i = sel.indexOf(n);
              const amt = D.realized.filter(r => inYear(r, y) && (state.cmpMode === 'kind' ? r.kind === n : String(r.sub) === n)).reduce((t, r) => t + r.amount, 0);
              return `<button class="picker-item ${i >= 0 ? 'on' : ''}" data-name="${esc(n)}" style="--c:${CMP_COLORS[i] || 'var(--line)'}" aria-pressed="${i >= 0}">
                <span class="check" aria-hidden="true">${i >= 0 ? '✓' : ''}</span>
                <span class="picker-name">${esc(n)}</span>
                <span class="picker-amt num ${cls(amt)}">${amt ? compactSigned(amt) : ''}</span>
              </button>`;
            }).join('')}
          </div>
          <div class="sheet-actions"><button class="btn primary" id="pickDone">${sel.length ? `${sel.length}개 비교하기` : '닫기'}</button></div>
        </div>`, 'pop');
      $$('#sheetBody .picker-item').forEach(b => b.onclick = () => {
        const n = b.dataset.name;
        if (sel.includes(n)) sel.splice(sel.indexOf(n), 1);
        else if (sel.length >= CMP_MAX) { toast(`최대 ${CMP_MAX}개까지 비교할 수 있습니다`); return; }
        else sel.push(n);
        const sc = $('.picker-list').scrollTop; draw(); $('.picker-list').scrollTop = sc;
      });
      $('#pickDone').onclick = () => {
        state.cmpSel[state.cmpMode] = sel;
        store.set('dh_cmpsel', JSON.stringify(state.cmpSel));
        closeSheet();
        keepScroll(renderYearBody);
      };
    };
    draw();
  }

  // 선 그래프: 선을 누르면 그 자산 이름과 그 시점 금액 표시
  function bindLines(root) {
    $$('.line-wrap', root).forEach(wrap => {
      const svg = $('svg', wrap), ro = $('.line-readout', wrap);
      const info = JSON.parse(wrap.dataset.info || '{}');
      const select = (k, i) => {
        const s = info.series.find(x => x.key === k); if (!s) return;
        const v = s.vals[i];
        $$('.ln, .end, .tag', svg).forEach(l => l.classList.toggle('dim', !info.focus && l.dataset.k !== k));
        $$('.area', svg).forEach(a => a.classList.toggle('on', a.dataset.k === k));
        const dot = $('.pick-dot', svg), halo = $('.pick-halo', svg), guide = $('.guide', svg);
        dot.setAttribute('cx', info.xs[i]); dot.setAttribute('cy', s.ys[i]); dot.setAttribute('fill', s.color); dot.style.display = '';
        halo.setAttribute('cx', info.xs[i]); halo.setAttribute('cy', s.ys[i]); halo.style.fill = s.color; halo.style.display = '';
        guide.setAttribute('x1', info.xs[i]); guide.setAttribute('x2', info.xs[i]); guide.style.display = i === info.n - 1 && info.focus ? 'none' : '';
        ro.innerHTML = `<div class="ro-top"><i style="background:${s.color}"></i><b>${esc(s.label)}</b><span>${esc(info.labels[i])}</span><b class="${cls(v)}">${esc(s.fmt[i])}</b></div>
          ${s.meta ? `<div class="ro-cells">${s.meta.map(([l, t, c]) => `<div><small>${esc(l)}</small><b class="${c}">${esc(t)}</b></div>`).join('')}</div>` : ''}
          ${wrap.dataset.detail ? `<div class="ro-more">눌러서 거래·월별·보유 자세히 보기 ›</div>` : ''}`;
        ro.style.setProperty('--c', s.color);
        ro.classList.add('on');
        if (wrap.dataset.detail) {
          ro.classList.add('tap'); ro.setAttribute('role', 'button'); ro.tabIndex = 0;
          ro.onclick = () => openSeriesDetail(s.label, s.color);
          ro.onkeydown = ev => { if (ev.key === 'Enter') openSeriesDetail(s.label, s.color); };
        }
      };
      const reset = () => {
        if (info.focus) { select(info.focus, info.n - 1); return; }
        $$('.ln, .end, .tag', svg).forEach(l => l.classList.remove('dim'));
        $$('.area', svg).forEach(a => a.classList.toggle('on', a.dataset.k === info.areaKey));
        ['.pick-dot', '.pick-halo', '.guide'].forEach(q => { $(q, svg).style.display = 'none'; });
        ro.classList.remove('on', 'tap'); ro.onclick = null; ro.onkeydown = null; ro.removeAttribute('role'); ro.removeAttribute('tabindex');
        ro.innerHTML = '선을 누르면 상세 내용이 표시됩니다';
      };
      $$('.hit', svg).forEach(h => h.onclick = e => {
        const k = h.dataset.k;
        // 강조 모드: 회색 선을 누르면 그 항목으로 강조를 옮김
        if (info.focus && k !== info.focus) { wrap.dispatchEvent(new CustomEvent('linefocus', { detail: info.series.find(x => x.key === k).label })); return; }
        const r = svg.getBoundingClientRect();
        const vx = (e.clientX - r.left) / r.width * info.W;
        let i = Math.round((vx - info.L) / ((info.W - info.L - info.R) / Math.max(1, info.n - 1)));
        select(k, Math.max(0, Math.min(info.n - 1, i)));
      });
      svg.addEventListener('click', e => { if (!e.target.classList.contains('hit')) reset(); });
      if (info.focus) select(info.focus, info.n - 1);
    });
  }

  // 비교 그래프의 상세 카드를 누르면: 그 자산 구성/종목의 월별 손익·보유·거래 전체
  function openSeriesDetail(name, color = 'var(--accent)') {
    const D = state.data, y = state.year, isKind = state.cmpMode === 'kind';
    const m = compareMetrics(name, y);
    const list = m.rz.slice().sort((a, b) => b.date - a.date);
    const g = list.filter(r => r.amount > 0), l = list.filter(r => r.amount < 0);
    const yearLabel = y === 'all' ? '전체 기간' : `${y}년`;
    const hold = (isKind ? D.rows.filter(r => r.kind === name) : D.rows.filter(r => r.sub === name)).filter(r => r.cost > 0 || r.value > 0);
    const hCost = hold.reduce((t, r) => t + r.cost, 0), hVal = hold.reduce((t, r) => t + r.value, 0);
    // 월별 묶음 (전체 기간이면 연.월)
    const key = r => (y === 'all' ? `${String(r.year).slice(2)}.${String(r.month).padStart(2, '0')}` : `${r.month}월`);
    const months = [...groupBy(list, key)].map(([k, x]) => ({
      k, amt: x.reduce((t, r) => t + r.amount, 0), g: x.filter(r => r.amount > 0).length, l: x.filter(r => r.amount < 0).length,
      order: x[0].year * 100 + x[0].month, items: x,
    })).sort((a, b) => a.order - b.order);
    const mx = Math.max(...months.map(x => Math.abs(x.amt)), 1);
    const cells = [
      [y === 'all' ? '누적 실현' : `${y}년 실현`, m.amt ? compactSigned(m.amt) : '—', cls(m.amt)],
      [y === 'all' ? `${new Date().getFullYear()}년` : '기준원금 대비', y === 'all' ? (m.thisYear ? compactSigned(m.thisYear) : '—') : pct(m.baseRet, 1), cls(y === 'all' ? m.thisYear : m.baseRet)],
      ['지금 수익률', hVal > 0 ? pct(hCost > 0 ? (hVal - hCost) / hCost : null, 1) : '보유 없음', cls(hVal - hCost)],
    ];
    openSheet(`
      <div class="pop-hero ${m.amt >= 0 ? 'gain' : 'loss'}">
        <div><div class="pop-kind">${yearLabel} · ${isKind ? '자산 구성' : '종목'}</div>
          <div class="sd-name"><i style="background:${color}"></i>${esc(name)}</div>
          <h2 id="sheetTitle" class="num">${signWon(m.amt)}</h2>
          <div class="pop-sub num">${[g.length ? `익절 ${g.length}건 ${compactSigned(g.reduce((t, r) => t + r.amount, 0))}` : '', l.length ? `손절 ${l.length}건 ${compactSigned(l.reduce((t, r) => t + r.amount, 0))}` : ''].filter(Boolean).join(' · ') || '실현손익 기록 없음'}</div></div>
      </div>
      <div class="pop-list">
        <div class="ro-cells sd-cells num">${cells.map(([a, b, c]) => `<div><small>${esc(a)}</small><b class="${c}">${esc(b)}</b></div>`).join('')}</div>
        ${months.length ? `<h3 class="section-title">월별 실현손익 <span class="note">월을 누르면 거래 건</span></h3>
          ${months.map((x, i) => `<div class="sd-month-wrap">
            <button class="sd-month num" data-i="${i}" aria-expanded="false">
              <span class="sd-m">${esc(x.k)}</span>
              <span class="sd-bar" aria-hidden="true"><i style="width:${Math.max(2, Math.abs(x.amt) / mx * 100)}%;background:${x.amt >= 0 ? 'var(--bar-up)' : 'var(--down)'}"></i></span>
              <b class="${cls(x.amt)}">${compactSigned(x.amt)}</b>
              <small>${x.g ? `익절 ${x.g}` : ''}${x.g && x.l ? ' · ' : ''}${x.l ? `손절 ${x.l}` : ''}<span class="sd-chev" aria-hidden="true">›</span></small>
            </button>
            <div class="sd-trades" hidden>
              ${x.items.slice().sort((a, b) => b.date - a.date).map(r => `<div class="trade"><span>${esc(r.text)}<br><small>${fmtDate(r.date)}${isKind ? ` · ${esc(r.sub || r.asset)}` : ''}</small></span><span class="num ${cls(r.amount)}">${signWon(r.amount)}</span></div>`).join('')}
            </div>
          </div>`).join('')}` : '<p class="empty">이 기간에는 실현손익 기록이 없습니다.</p>'}
        ${hold.length ? `<h3 class="section-title">지금 보유 <span class="note">${compact(hVal)}원 · 원금 ${compact(hCost)}원</span></h3>
          ${hold.map(r => {
            const ret = r.avg > 0 && r.price > 0 && isTradable(r) ? (r.price - r.avg) / r.avg : (r.cost > 0 ? (r.value - r.cost) / r.cost : null);
            return `<button class="stat-row tap" data-asset="${esc(r.asset)}">
              <div class="stat-row-top"><span class="stat-row-name">${esc(r.sub)}</span><b class="num">${won(r.value)}</b></div>
              <div class="stat-row-sub num">${r.qty && isTradable(r) ? `${r.qty.toLocaleString('ko-KR')}${qtyUnit(r)} · ` : ''}원금 ${compact(r.cost)}원 · <span class="${cls(ret)}">${pct(ret, 1)}</span></div>
            </button>`;
          }).join('')}` : ''}
      </div>
      <button class="btn pop-close" data-close>닫기</button>`, 'pop');
    $$('#sheetBody .stat-row[data-asset]').forEach(b => b.onclick = () => openAsset(b.dataset.asset));
    $$('#sheetBody .sd-month').forEach(b => b.onclick = () => {
      const box = b.nextElementSibling, open = box.hidden;
      box.hidden = !open; b.setAttribute('aria-expanded', String(open)); b.classList.toggle('open', open);
    });
  }

  function renderOneYear(y) {
    const D = state.data;
    const list = D.realized.filter(r => r.year === y);
    const sum = list.reduce((s, r) => s + r.amount, 0);
    const gains = list.filter(r => r.amount > 0), losses = list.filter(r => r.amount < 0);
    const byMonth = byMonthOf(list);

    const compAssets = [...D.comp].filter(([k]) => k.startsWith(`${y}|`)).map(([k, v]) => ({ asset: k.split('|')[1], ...v }));
    const kindOrder = [];
    compAssets.forEach(c => { if (!kindOrder.includes(c.kind)) kindOrder.push(c.kind); });
    list.forEach(r => { if (!kindOrder.includes(r.kind)) kindOrder.push(r.kind); });
    const kinds = kindOrder.map(k => {
      const assets = [...new Set([...compAssets.filter(c => c.kind === k).map(c => c.asset), ...list.filter(r => r.kind === k).map(r => r.asset)])];
      const rows = assets.map(a => {
        const mine = list.filter(r => r.asset === a);
        const amt = mine.reduce((s, r) => s + r.amount, 0);
        const base = D.comp.get(`${y}|${a}`)?.base ?? null;
        const subs = [...groupBy(mine, r => String(r.sub || a))].map(([s, l]) => ({ s, amt: l.reduce((t, r) => t + r.amount, 0), n: l.length }))
          .sort((p, q) => q.amt - p.amt);
        return { a, amt, base, ret: base ? amt / base : null, subs };
      }).sort((p, q) => q.amt - p.amt);
      const amt = rows.reduce((s, r) => s + r.amt, 0);
      const baseRows = rows.filter(r => r.base);
      const base = baseRows.reduce((s, r) => s + r.base, 0);
      return { k, rows, amt, ret: base ? baseRows.reduce((s, r) => s + r.amt, 0) / base : null, months: byMonthOf(list.filter(r => r.kind === k)) };
    });
    const totalBase = kinds.flatMap(k => k.rows).filter(r => r.base).reduce((s, r) => s + r.base, 0);
    const totalRet = totalBase ? sum / totalBase : null;
    const activeMonths = byMonth.map((v, i) => [i + 1, v]).filter(([, v], i) => v !== 0 || kinds.some(k => k.months[i] !== 0));
    const shownKinds = kinds.filter(k => k.months.some(v => v !== 0));
    const best = activeMonths.slice().sort((a, b) => b[1] - a[1])[0], worst = activeMonths.slice().sort((a, b) => a[1] - b[1])[0];

    $('#yearBody').innerHTML = `
      <div class="pager" id="yPager"><div class="page">
      <div class="card">
        <div class="kpi-label">${y}년 실현손익</div>
        <div class="kpi-value num ${cls(sum)}">${signWon(sum)}</div>
        <div class="kpi-sub num">
          <span>익절 ${gains.length}건 <span class="up">${compactSigned(gains.reduce((s, r) => s + r.amount, 0))}</span></span>
          <span>손절 ${losses.length}건 <span class="down">${compactSigned(losses.reduce((s, r) => s + r.amount, 0))}</span></span>
          ${totalRet !== null ? `<span>기준원금 대비 <span class="${cls(totalRet)}">${pct(totalRet)}</span></span>` : ''}
        </div>
        ${barChart(byMonth.map((v, i) => [`${i + 1}월`, v]), { mode: 'month', year: y })}
      </div>

      <div class="card">
        <button class="card-head fold" id="monthsFold" aria-expanded="${state.monthsOpen}">
          <h2 class="card-title">월별 상세</h2>
          <span class="fold-right num"><span class="fold-hint">${state.monthsOpen ? '접기' : `${activeMonths.length}개월`}</span><span class="chev ${state.monthsOpen ? 'up' : ''}" aria-hidden="true"></span></span>
        </button>
        ${!activeMonths.length ? `<p class="empty">${y}년 실현손익 기록이 아직 없습니다.</p>` : !state.monthsOpen ? `
        <div class="fold-preview num">
          ${best && best[1] > 0 ? `<span>가장 좋았던 달 ${best[0]}월 <b class="up">${compactSigned(best[1])}</b></span>` : ''}
          ${worst && worst[1] < 0 ? `<span>가장 아쉬운 달 ${worst[0]}월 <b class="down">${compactSigned(worst[1])}</b></span>` : ''}
        </div>` : (() => {
          const maxM = Math.max(...activeMonths.map(([, v]) => Math.abs(v)), 1);
          return activeMonths.slice().reverse().map(([m, v]) => {
            const open = state.openMonths.has(`${y}-${m}`);
            const ks = shownKinds.filter(k => k.months[m - 1] !== 0).sort((p, q) => Math.abs(q.months[m - 1]) - Math.abs(p.months[m - 1]));
            const showTrades = state.openTrades.has(`${y}-${m}`);
            const items = list.filter(r => r.month === m).sort((p, q) => q.date - p.date);
            return `
            <div class="month ${open ? 'open' : ''}">
              <button class="month-head" data-month="${m}" aria-expanded="${open}">
                <span class="month-name">${m}월</span>
                <span class="month-total num ${cls(v)}">${signWon(v)}</span>
                <span class="chev ${open ? 'up' : ''}" aria-hidden="true"></span>
              </button>
              <div class="month-bar" aria-hidden="true"><i style="width:${Math.abs(v) / maxM * 100}%;background:${v >= 0 ? 'var(--up)' : 'var(--down)'}"></i></div>
              ${open ? `
              <div class="month-kinds num">
                ${ks.map(k => `<div><span>${esc(k.k)}</span><b class="${cls(k.months[m - 1])}">${signWon(k.months[m - 1])}</b></div>`).join('')}
              </div>
              <button class="link-btn" data-trades="${m}">${showTrades ? '거래 접기' : `거래 ${items.length}건 보기`}</button>
              ${showTrades ? `<div class="month-items">${items.map(r => `<div class="trade"><span>${esc(r.text)}<br><small>${fmtDate(r.date)} · ${esc(r.kind)}</small></span><span class="num ${cls(r.amount)}">${signWon(r.amount)}</span></div>`).join('')}</div>` : ''}` : ''}
            </div>`;
          }).join('');
        })()}
      </div>

      </div><div class="page">
      ${compareCard(y)}

      <div class="card">
        <button class="card-head fold" id="kindsFold" aria-expanded="${state.kindsOpen}">
          <h2 class="card-title">종류별 비교</h2>
          <span class="fold-right num">${state.kindsOpen ? '<span class="fold-hint">접기</span>' : `<span class="${cls(sum)}">${compactSigned(sum)}원</span>`}<span class="chev ${state.kindsOpen ? 'up' : ''}" aria-hidden="true"></span></span>
        </button>
        ${state.kindsOpen ? `<p class="note" style="margin:-6px 0 8px">종류를 누르면 자산·종목별로 펼쳐집니다</p>
        <div class="table-wrap">
          <table class="grid num kinds">
            <thead><tr><th>종류</th>${[['amt', '수익금'], ['ret', '수익률']].map(([k, l]) => `<th><button class="th-sort ${state.kindSort === k ? 'on' : ''}" data-sort="${k}" aria-pressed="${state.kindSort === k}">${l}<span aria-hidden="true">${state.kindSort === k ? '↓' : '↕'}</span></button></th>`).join('')}</tr></thead>
            <tbody>
              ${(state.kindSort ? kinds.slice().sort((p, q) => (q[state.kindSort] ?? -Infinity) - (p[state.kindSort] ?? -Infinity)) : kinds).map(k => `
                <tr class="kind-row" data-kind="${esc(k.k)}">
                  <td><span class="caret">${state.openKinds.has(k.k) ? '▼' : '▶'}</span>${esc(k.k)}</td>
                  <td class="${cls(k.amt)}">${signWon(k.amt)}</td>
                  <td class="${cls(k.ret)}">${pct(k.ret)}</td>
                </tr>
                ${state.openKinds.has(k.k) ? kindDetailRows(k) : ''}`).join('')}
              <tr class="total"><td>합계</td><td class="${cls(sum)}">${signWon(sum)}</td><td class="${cls(totalRet)}">${pct(totalRet)}</td></tr>
            </tbody>
          </table>
        </div>
        <p class="note">수익률 = 실현손익 ÷ 기준원금(시트의 연도별구성 탭). 기준원금이 없는 자산은 수익금만 표시됩니다.</p>` : `
        <div class="fold-preview num">${kinds.filter(k => k.amt !== 0).sort((p, q) => Math.abs(q.amt) - Math.abs(p.amt)).slice(0, 3)
          .map(k => `<span>${esc(k.k)} <b class="${cls(k.amt)}">${compactSigned(k.amt)}</b></span>`).join('')}</div>`}
      </div>

      </div><div class="page">
      ${cumulativeCard()}
      ${monthlyEvalCard(y)}
      </div></div>`;

    $('#monthsFold').onclick = () => { state.monthsOpen = !state.monthsOpen; keepScroll(renderYearBody); };
    $('#kindsFold').onclick = () => { state.kindsOpen = !state.kindsOpen; keepScroll(renderYearBody); };
    $$('#yearBody .month-head').forEach(el => el.onclick = () => {
      const key = `${y}-${el.dataset.month}`;
      state.openMonths.has(key) ? state.openMonths.delete(key) : state.openMonths.add(key);
      keepScroll(renderYearBody);
    });
    $$('#yearBody [data-trades]').forEach(el => el.onclick = () => {
      const key = `${y}-${el.dataset.trades}`;
      state.openTrades.has(key) ? state.openTrades.delete(key) : state.openTrades.add(key);
      keepScroll(renderYearBody);
    });
    $$('#yearBody .th-sort').forEach(b => b.onclick = e => {
      e.stopPropagation();
      state.kindSort = state.kindSort === b.dataset.sort ? null : b.dataset.sort;
      store.set('dh_kindsort', state.kindSort || '');
      keepScroll(renderYearBody);
    });
    $$('#yearBody tr.rz-go').forEach(tr => { tr.onclick = () => openRzSub(y, tr.dataset.rza, tr.dataset.rzs); tr.onkeydown = e => { if (e.key === 'Enter') tr.click(); }; });
    $$('#yearBody .kind-row').forEach(tr => tr.onclick = () => {
      const k = tr.dataset.kind;
      state.openKinds.has(k) ? state.openKinds.delete(k) : state.openKinds.add(k);
      keepScroll(renderYearBody);
    });
  }

  // 종류를 펼치면: 자산 → 그 안의 종목별 손익까지
  function kindDetailRows(k) {
    // 종목 줄을 누르면 그 종목의 실현손익 거래 목록 (openRzSub)
    const subRow = (s, indent, a) => `<tr class="sub rz-go ${indent ? 'subsub' : ''}" data-rza="${esc(a)}" data-rzs="${esc(s.s)}" role="button" tabindex="0"><td>${esc(s.s)}<small class="cnt"> ${s.n}건 ›</small></td><td class="${cls(s.amt)}">${signWon(s.amt)}</td><td></td></tr>`;
    if (k.rows.length === 1 && k.rows[0].a === k.k) return k.rows[0].subs.map(s => subRow(s, false, k.rows[0].a)).join('');
    return k.rows.map(r => {
      const showSubs = r.subs.length > 1 || (r.subs.length === 1 && r.subs[0].s !== r.a);
      return `<tr class="sub ${r.subs.length ? 'rz-go' : ''}" data-rza="${esc(r.a)}" data-rzs="" ${r.subs.length ? 'role="button" tabindex="0"' : ''}><td>${esc(r.a)}${r.subs.length && !showSubs ? '<small class="cnt"> ›</small>' : ''}</td><td class="${cls(r.amt)}">${signWon(r.amt)}</td><td class="${cls(r.ret)}">${pct(r.ret)}</td></tr>
        ${showSubs ? r.subs.map(s => subRow(s, true, r.a)).join('') : ''}`;
    }).join('');
  }

  function byMonthOf(list) { return Array.from({ length: 12 }, (_, i) => list.filter(r => r.month === i + 1).reduce((s, r) => s + r.amount, 0)); }

  function monthlyEvalCard(y) {
    const rows = state.data.monthly.filter(m => String(m['월']).startsWith(String(y)));
    if (!rows.length) return `<div class="card"><div class="card-head"><h2 class="card-title">월말 평가금</h2></div><p class="note" style="margin:0"><span class="nb">매월 말일 자산별 평가금 자동 저장.</span> <span class="nb">기록이 쌓이면 월별로 표시됩니다.</span></p></div>`;
    const months = [...groupBy(rows, r => String(r['월']).slice(0, 7))].map(([m, list]) => {
      const c = list.reduce((s, r) => s + num(r['원금(원)']), 0), v = list.reduce((s, r) => s + num(r['평가금(원)']), 0);
      return { m, c, v, ret: c ? (v - c) / c : null };
    });
    return `<div class="card"><div class="card-head"><h2 class="card-title">월말 평가금</h2></div>
      <div class="table-wrap"><table class="grid num">
        <thead><tr><th>월</th><th>원금</th><th>평가금</th><th>평가수익률</th></tr></thead>
        <tbody>${months.map(r => `<tr><td>${Number(r.m.slice(5))}월</td><td>${compact(r.c)}</td><td>${compact(r.v)}</td><td class="${cls(r.ret)}">${pct(r.ret)}</td></tr>`).join('')}</tbody>
      </table></div></div>`;
  }

  function renderAllYears() {
    const D = state.data;
    let cum = 0;
    const rows = D.years.map(y => {
      const amt = D.realized.filter(r => r.year === y).reduce((s, r) => s + r.amount, 0);
      cum += amt;
      return { y, amt, cum };
    });
    const total = rows.reduce((s, r) => s + r.amt, 0);
    $('#yearBody').innerHTML = `
      <div class="pager" id="yPager"><div class="page">
      <div class="card">
        <div class="kpi-label">전체 기간 매매 손익 (양도소득세 제외)</div>
        <div class="kpi-value num ${cls(total)}">${signWon(total)}</div>
        <div class="kpi-sub"><span>${D.realized.length}건 기록</span></div>
        ${barChart(rows.map(r => [`${r.y}`, r.amt]), { mode: 'year' })}
        <div class="table-wrap" style="margin-top:8px"><table class="grid num">
          <thead><tr><th>연도</th><th>수익금</th><th>누적</th></tr></thead>
          <tbody>${rows.map(r => `<tr><td>${r.y}년</td><td class="${cls(r.amt)}">${signWon(r.amt)}</td><td class="${cls(r.cum)}">${signWon(r.cum)}</td></tr>`).join('')}</tbody>
        </table></div>
      </div>
      </div><div class="page">
      ${compareCard('all')}
      </div><div class="page">
      ${cumulativeCard()}
      </div></div>`;
  }

  function barChart(pairs, ctx = {}) {
    const W = 340, H = 168, padB = 22, padT = 12;
    const posMax = Math.max(0, ...pairs.map(([, v]) => v)), negMax = Math.max(0, ...pairs.map(([, v]) => -v));
    const span = H - padT - padB;
    const tot = (posMax + negMax) || 1;
    const zy = padT + span * (posMax / tot);
    const scale = span / tot;
    const bw = W / pairs.length;
    const last = pairs.map(([, v], i) => (v ? i : -1)).filter(i => i >= 0).pop() ?? 0;
    const bars = pairs.map(([l, v], i) => {
      const h = Math.max(Math.abs(v) * scale, v ? 3 : 0);
      const y = v >= 0 ? zy - h : zy;
      const x = i * bw + bw * 0.22, w = bw * 0.56;
      const col = v >= 0 ? 'var(--up)' : 'var(--down)';
      return `<g class="bar-g ${i === last ? 'sel' : ''}" data-i="${i}" data-label="${esc(l)}" data-v="${v}">
        <rect x="${i * bw}" y="0" width="${bw}" height="${H}" fill="transparent"/>
        <rect class="track" x="${x}" y="${padT}" width="${w}" height="${span}" rx="${w / 2}" fill="var(--fill)"/>
        ${v ? `<rect class="val" x="${x}" y="${y}" width="${w}" height="${h}" rx="${Math.min(w / 2, h / 2)}" fill="${col}"/>` : ''}
        <text x="${i * bw + bw / 2}" y="${H - 5}" text-anchor="middle">${esc(l.replace('월', ''))}</text>
      </g>`;
    }).join('');
    const [ll, lv] = pairs[last] || ['', 0];
    return `<div class="bar-wrap" data-mode="${ctx.mode || ''}" data-year="${ctx.year || ''}">
      <div class="bar-readout num"><span class="br-label">${esc(ll)}</span><b class="br-value ${cls(lv)}">${signWon(lv)}</b><span class="br-hint">한 번 더 누르면 자세히</span></div>
      <svg class="chart bars" viewBox="0 0 ${W} ${H}" role="img" aria-label="실현손익 막대 그래프. 막대를 누르면 금액이 표시됩니다">
        <line x1="0" x2="${W}" y1="${zy}" y2="${zy}" stroke="var(--line)" stroke-width="1"/>${bars}</svg>
    </div>`;
  }

  function bindBars(root) {
    $$('.bar-wrap', root).forEach(wrap => {
      $$('.bar-g', wrap).forEach(g => g.onclick = () => {
        if (g.classList.contains('sel') && wrap.dataset.mode) { openBarDetail(wrap.dataset.mode, Number(wrap.dataset.year), g.dataset.label); return; }
        $$('.bar-g', wrap).forEach(x => x.classList.toggle('sel', x === g));
        const v = Number(g.dataset.v);
        $('.br-label', wrap).textContent = g.dataset.label;
        const b = $('.br-value', wrap); b.textContent = signWon(v); b.className = `br-value ${cls(v)}`;
      });
    });
  }

  // 막대를 두 번 누르면: 그 달(또는 그 해)의 종류별 손익과 거래
  function openBarDetail(mode, year, label) {
    const D = state.data;
    const m = parseInt(label, 10);
    const list = (mode === 'month' ? D.realized.filter(r => r.year === year && r.month === m) : D.realized.filter(r => r.year === m))
      .sort((a, b) => b.date - a.date);
    const title = mode === 'month' ? `${year}년 ${m}월` : `${m}년`;
    const sum = list.reduce((t, r) => t + r.amount, 0);
    const g = list.filter(r => r.amount > 0), l = list.filter(r => r.amount < 0);
    const ks = [...groupBy(list, r => r.kind)].map(([k, x]) => ({ k, amt: x.reduce((t, r) => t + r.amount, 0), n: x.length, g: x.filter(r => r.amount > 0).length, l: x.filter(r => r.amount < 0).length })).sort((a, b) => b.amt - a.amt);
    const mx = Math.max(...ks.map(k => Math.abs(k.amt)), 1);
    openSheet(`
      <div class="pop-hero ${sum >= 0 ? 'gain' : 'loss'}">
        <div><div class="pop-kind">${title} 실현손익</div><h2 id="sheetTitle" class="num">${signWon(sum)}</h2>
          <div class="pop-sub num">익절 ${g.length}건 ${compactSigned(g.reduce((t, r) => t + r.amount, 0))} · 손절 ${l.length}건 ${compactSigned(l.reduce((t, r) => t + r.amount, 0))}</div></div>
      </div>
      <div class="pop-list">
        ${ks.map(k => `<div class="bd-kind">
          <button class="stat-row bd-k" aria-expanded="false"><div class="stat-row-top"><span class="stat-row-name">${esc(k.k)}<span class="sd-chev" aria-hidden="true">›</span></span><b class="num ${cls(k.amt)}">${signWon(k.amt)}</b></div>
          <div class="stat-row-sub num">${k.n}건 (${[k.g ? `익절 ${k.g}` : '', k.l ? `손절 ${k.l}` : ''].filter(Boolean).join(' · ')})</div>
          <div class="stat-meter" aria-hidden="true"><i style="width:${Math.max(1.5, Math.abs(k.amt) / mx * 100)}%;background:${k.amt >= 0 ? 'var(--bar-up)' : 'var(--down)'}"></i></div></button>
          <div class="sd-trades" hidden>${list.filter(r => r.kind === k.k).map(r => `<div class="trade"><span>${esc(r.text)}<br><small>${fmtDate(r.date)}${r.sub && r.sub !== k.k ? ` · ${esc(r.sub)}` : ''}</small></span><span class="num ${cls(r.amount)}">${signWon(r.amount)}</span></div>`).join('')}</div></div>`).join('')}
        ${list.length ? `<button class="bd-all" aria-expanded="false"><span>전체 거래 ${list.length}건</span><span class="sd-chev" aria-hidden="true">›</span></button>
        <div class="bd-all-list" hidden>${list.map(r => `<div class="trade"><span>${esc(r.text)}<br><small>${fmtDate(r.date)} · ${esc(r.kind)}</small></span><span class="num ${cls(r.amount)}">${signWon(r.amount)}</span></div>`).join('')}</div>` : '<p class="empty">이 기간에는 기록이 없습니다.</p>'}
      </div>
      <button class="btn pop-close" data-close>닫기</button>`, 'pop');
    $$('#sheetBody .bd-k, #sheetBody .bd-all').forEach(b => b.onclick = () => {
      const box = b.nextElementSibling, open = box.hidden;
      box.hidden = !open; b.setAttribute('aria-expanded', String(open)); b.classList.toggle('open', open);
    });
  }

  /* ── 기록 ── */
  const TYPE_HELP = {
    '매수': '주식·코인을 샀을 때. 수량과 평단이 바뀌고,<br>연결된 예수금에서 차감됩니다.',
    '매도': '팔았을 때.<br>실현손익(익절·손절)이 자동 계산되어<br>월별 수익에 반영됩니다.',
    '입금': '계좌에 새 돈을 넣었을 때 (예: 월급에서 ISA로 이체).<br>원금과 예수금이 함께 늘어나<br>수익으로 잘못 잡히지 않습니다.',
    '출금': '계좌에서 돈을 뺐을 때.<br>원금과 예수금이 함께 줄어듭니다.',
    '추가·삭제': '분류 · 자산(계좌) · 예수금 · 종목을<br>매수 없이 미리 만들거나 지웁니다.',
    '금액 수정': '증권사 화면과 다를 때 지금 값으로 맞춥니다.<br>종목은 수량·평단·원금을,<br>예수금·금처럼 직접 관리하는 항목은<br>금액을 고칩니다.',
  };

  // 수량 단위: 코인 = 개, 티커가 있는 주식·ETF = 주, 애매하면 비움
  const qtyUnit = r => (!r ? '' : (r.kind === '코인' || /^(ETH|BMB|BTC|XRP|SOL|USDT)$/i.test(String(r.ticker || '')) ? '개' : String(r.ticker || '').trim() ? '주' : ''));
  const isTradable = r => !/예수금/.test(r.sub) && !r.method.startsWith('수동') && r.kind !== '현금';
  const isCashRow = r => /예수금/.test(r.sub) || r.kind === '현금';
  // 고르기 목록 이름: 'ISA 예수금' → '예수금 · ISA', '메인 계좌 예수금' → '예수금 · 메인 계좌', '달러 예수금' → '예수금 · 자산 이름'
  const pickLabel = r => { const m = /^(.+?)\s*예수금$/.exec(r.sub || ''); if (m) return `예수금 · ${m[1] === '달러' ? r.asset : m[1]}`;
    return `${r.sub || r.asset}${r.asset !== r.sub && r.asset !== r.kind ? ` · ${r.asset}` : ''}`; };
  // 금액 수정 때 원금도 같이 맞추는 예수금: 종류 '현금' 줄 + 자산 안의 연결 예수금(ISA 예수금 등)
  const isAdjCash = r => r.kind === '현금' || (() => { const c = (state.data && state.data.cashMap || {})[r.asset]; return !!(c && c.mode === 'internal' && c.sub === r.sub); })();
  const rowKey = r => `${r.asset}|${r.sub}`;
  const findRow = key => state.data.rows.find(r => rowKey(r) === key);

  // 종목·자산·분류 삭제: 미리보기(영향·막는 이유) → 삭제. req = { scope: 'sub'|'asset'|'kind', asset, sub, kind }
  // 추가만 해 둔(아직 종목 줄이 없는) 분류·자산: 서버 data.shells
  const shellsOf = () => (state.data && state.data.shells) || { kinds: [], assets: [] };
  const allKinds = () => { const s = shellsOf(); return [...new Set([...(state.data ? state.data.rows : []).map(r => r.kind), ...s.assets.map(x => x.kind), ...s.kinds].filter(Boolean))]; };
  const assetsOfKind = kind => { const s = shellsOf(); return [...new Set([...(state.data ? state.data.rows : []).filter(r => r.kind === kind).map(r => r.asset), ...s.assets.filter(x => x.kind === kind).map(x => x.asset)])]; };
  // 예수금을 새로 붙일 수 있는 자산: 예수금 연결이 없고, 예수금 줄·보유 종목이 없는 것
  const cashFree = a => { const D = state.data, c = (D.cashMap || {})[a]; return !(c && c.mode && c.mode !== 'none') && !D.rows.some(r => r.asset === a && (isCashRow(r) || r.method.startsWith('수동') || (isTradable(r) && r.qty > 0))); };
  const delKinds = allKinds;
  const delAssets = assetsOfKind;
  async function runHoldDel(req) {
    openSheet('<div class="ask"><h2 id="sheetTitle">확인 중…</h2><p class="note ask-note">지울 내용을 확인하고 있습니다.</p></div>', 'pop');
    let p; try { p = await api('holdDel', { ...req, dry: true }); } catch (e) { toast(`확인 실패: ${e.message}`, true); closeSheet(); return; }
    const held = p.rows.some(x => x.qty > 0 || x.cost !== 0);
    const warns = [
      held ? `보유 중인 항목이 있습니다. <b>팔았다면 지우지 말고 '매도'로 기록</b>하십시오. 지우면 원금 ${won(p.cost)}이 장부에서 빠지고, 이번 달 월 마감에 기타 보정으로 잡힙니다.` : '',
      p.trades ? `거래기록 ${p.trades}건은 남지만, 지운 뒤에는 그 기록을 고치거나 지울 수 없습니다.` : '',
      p.hh ? `가계부 투자 연결 내역 ${p.hh}건은 남지만, 금액·투자 연결을 고치거나 지울 수 없게 됩니다.` : '',
    ].filter(Boolean);
    const list = p.rows.map(x => `<li>${esc(x.asset === x.sub ? x.sub : `${x.asset} · ${x.sub}`)} <span class="num">${won(x.cost)}</span></li>`).join('')
      + (p.shells || []).map(a => `<li>${esc(a)} <span class="num">종목 없음</span></li>`).join('')
      + (p.shellKind && !p.rows.length && !(p.shells || []).length ? `<li>${esc(req.kind)} <span class="num">빈 분류</span></li>` : '');
    const nDel = p.rows.length + (p.shells || []).length;
    openSheet(`<div class="ask"><h2 id="sheetTitle">${p.blockers.length ? '지울 수 없습니다' : p.rows.length ? `${p.rows.length}줄을 지울까요?` : nDel ? '지울까요?' : '빈 분류를 지울까요?'}</h2>
      ${p.blockers.length ? `<p class="note ask-note">${p.blockers.map(esc).join('<br>')}</p><div class="sheet-actions"><button class="btn" data-close>닫기</button></div>`
        : `<ul class="del-list">${list}</ul>${warns.map(w => `<p class="note ask-note del-warn">${w}</p>`).join('')}
          <div class="sheet-actions two"><button class="btn" data-close>취소</button><button class="btn danger" id="hdOk">삭제</button></div>`}</div>`, 'pop');
    const okb = $('#hdOk'); if (okb) okb.onclick = async () => {
      okb.disabled = true; okb.textContent = '지우는 중…';
      try { const r = await api('holdDel', req); closeSheet(); state.form.delAsset = '__all'; state.form.delSub = '__all'; await load({ quiet: true }); toast(r.message); }
      catch (e) { okb.disabled = false; okb.textContent = '삭제'; toast(`삭제 실패: ${e.message}`, true); }
    };
  }


  // 달러 종목 단가 통화: 종목마다 기억 (원화로 사는 종목이 많음)
  // 새 자산을 살 때 고를 수 있는 예수금: 원화 예수금 줄 (원금을 그 줄에서 관리하는 것만)
  const linkCash = () => (state.data ? state.data.rows.filter(r => /예수금/.test(r.sub) && (r.cur !== 'USD' || r.kind === '현금')) : []);
  const linkOpts = () => linkCash().map(r => ({ asset: r.asset, sub: r.sub })).sort((a, b) => (/메인/.test(b.sub) ? 1 : 0) - (/메인/.test(a.sub) ? 1 : 0));
  const linkLabel = l => (l && l.sub ? `${l.sub}에서 빼기` : '예수금 없음');
  // 예수금 표시 이름: TQQQ(나예)의 '달러 예수금' → 'TQQQ(나예) 예수금'
  const cashName = (asset, sub) => (sub === '달러 예수금' ? `${asset} 예수금` : sub);
  const CHEV = '<i><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg></i>';

  /* ───────────── 추가·삭제 탭 → 추가 (2026-11-03): 분류 · 자산(계좌) · 예수금 · 종목을 매수 없이 만들기 ─────────────
   * 자산의 예수금 연결은 자산을 추가할 때 한 번 정하고 바꾸지 않음. 종목은 수량 0으로 생기고 첫 매수 때 채워짐 */
  // 기본 예수금 이름: '키움 계좌' → '키움 예수금'
  // 예수금 이름에 '예수금'이 없으면 끝에 붙임 (앱이 '예수금' 글자로 예수금 줄을 알아봄)
  const withCash = v => (/예수금/.test(v) ? v : `${v} 예수금`);
  const cashDefault = a => `${String(a || '계좌').replace(/\s*계좌$/, '') || a} 예수금`;
  const AD_WHAT = { kind: '분류', asset: '자산(계좌)', cash: '예수금', sub: '종목' };
  const adSeg = () => { const F = state.form; return `<div class="seg ad-seg" role="group" aria-label="추가 또는 삭제"><button type="button" data-ad="add" class="${F.adMode !== 'del' ? 'on' : ''}">추가</button><button type="button" data-ad="del" class="${F.adMode === 'del' ? 'on' : ''}">삭제</button></div>`; };
  const aLinkText = l => (!l ? '선택' : l.type === 'own' ? '이 계좌에 새 예수금 만들기' : l.type === 'none' ? '예수금 없음' : `${cashName(l.asset, l.sub)}에서 빠짐`);
  function addBody() {
    const F = state.form, D = state.data;
    if (!AD_WHAT[F.aWhat]) F.aWhat = 'sub';
    const kinds = allKinds().filter(k => k !== '현금');
    if ((F.aWhat === 'asset' || F.aWhat === 'sub') && !kinds.includes(F.aKind)) F.aKind = kinds[0] || '';
    const pick = (id, label, small, val) => `<div class="field"><span>${label}</span><button type="button" class="pick-btn" id="${id}"><small>${small}</small><b>${val ? esc(val) : '선택'}</b>${CHEV}</button></div>`;
    const curSeg = () => `<div class="field"><span>통화</span><div class="seg ad-cur" role="group"><button type="button" data-acur="KRW" class="${F.aCur !== 'USD' ? 'on' : ''}">원화</button><button type="button" data-acur="USD" class="${F.aCur === 'USD' ? 'on' : ''}">달러</button></div></div>`;
    let f = '';
    if (F.aWhat === 'kind') {
      f = `<label class="field"><span>분류 이름</span><input id="aKindName" maxlength="20" autocomplete="off" placeholder="예: 연금, 해외 배당주" value="${esc(F.aKindName || '')}"></label>
        <p class="help">분류만 먼저 만들어 둡니다.<br>자산(계좌)과 종목은 이어서 추가하십시오.</p>`;
    } else if (F.aWhat === 'asset') {
      const l = F.aLink;
      f = `${pick('aKindBtn', '분류', '어느 분류에 넣을까요', F.aKind)}
        <label class="field"><span>자산(계좌) 이름</span><input id="aAssetName" maxlength="40" autocomplete="off" placeholder="예: 키움 계좌, 나예 주식(NH증권)" value="${esc(F.aAssetName || '')}"></label>
        ${pick('aLinkBtn', '예수금', '종목을 사면 빠지는 돈 · 나중에 바꿀 수 없음', l ? aLinkText(l) : '')}
        ${l && l.type === 'own' ? `<label class="field"><span>새 예수금 이름</span><input id="aCashName" maxlength="40" autocomplete="off" placeholder="${esc(cashDefault(F.aAssetName))}" value="${esc(F.aCashName || '')}"></label><p class="note ad-note">이름 끝에 '예수금'이 없으면 자동으로 붙습니다.</p>${curSeg()}` : ''}
        <p class="help">${!l ? '같은 증권 계좌의 종목은 한 자산으로 모입니다.<br>새 증권 계좌라면 \'이 계좌에 새 예수금 만들기\'를 고르십시오.'
          : l.type === 'own' ? '예수금은 0원에서 시작합니다.<br>돈은 가계부 이체에서<br>\'예수금 입금\'으로 넣으십시오.'
          : l.type === 'none' ? '예수금과 연결하지 않습니다.<br>가계부 이체에서 \'바로 매수\'로 사는 종목용입니다. (TIGER처럼)'
          : `이 자산의 종목을 사면 ${esc(cashName(l.asset, l.sub))}에서 빠집니다.`}</p>`;
    } else if (F.aWhat === 'cash') {
      const ok = [...new Set([...D.rows.map(r => r.asset), ...shellsOf().assets.map(x => x.asset)])].filter(a => { const k = (D.rows.find(r => r.asset === a) || shellsOf().assets.find(x => x.asset === a) || {}).kind; return k && k !== '현금' && cashFree(a); });
      if (!ok.includes(F.aCashAsset)) F.aCashAsset = '';
      f = ok.length ? `${pick('aCashAssetBtn', '자산(계좌)', '예수금이 없는 자산만 나옵니다', F.aCashAsset)}
        <label class="field"><span>예수금 이름</span><input id="aCashName" maxlength="40" autocomplete="off" placeholder="${esc(F.aCashAsset ? cashDefault(F.aCashAsset) : '예: 키움 예수금')}" value="${esc(F.aCashName || '')}"></label>
        <p class="note ad-note">이름 끝에 '예수금'이 없으면 자동으로 붙습니다.</p>
        ${curSeg()}
        <p class="help">이 자산의 종목을 매매하면 해당 예수금에 반영됩니다.<br>0원에서 시작하니 돈은 가계부 이체<br>'예수금 입금'으로 넣으십시오.<br>한 번 만들면 연결은 바꿀 수 없습니다.</p>`
        : `<p class="help">예수금을 붙일 수 있는 자산이 없습니다.<br>(이미 예수금과 연결됐거나 보유 종목이 있는 자산)<br>새 계좌라면 '자산(계좌)'을 추가하면서 예수금을 함께 만드십시오.</p>`;
    } else {
      const assets = assetsOfKind(F.aKind).filter(a => !D.rows.some(r => r.asset === a && r.kind === '현금'));
      if (!assets.includes(F.aSubAsset)) F.aSubAsset = assets.length === 1 ? assets[0] : '';
      const c = F.aSubAsset && D.cashMap ? D.cashMap[F.aSubAsset] : null;
      f = `${pick('aKindBtn', '분류', '어느 분류에 넣을까요', F.aKind)}
        ${assets.length ? pick('aSubAssetBtn', '자산(계좌)', '이 분류의 자산', F.aSubAsset) : `<p class="help">이 분류에 자산(계좌)이 없습니다. '자산(계좌)'을 먼저 추가하십시오.</p>`}
        ${F.aSubAsset ? `<p class="cash-flow">${c && c.sub ? `매수하면 <b>${esc(cashName(F.aSubAsset, c.sub))}</b>에서 빠집니다` : '예수금과 연결 없음 · 매수하면 원금만 늘어납니다'}</p>` : ''}
        <div class="two">
          <label class="field"><span>종목 이름</span><input id="aSubName" maxlength="40" autocomplete="off" placeholder="예: NAVER" value="${esc(F.aSubName || '')}"></label>
          <label class="field"><span>티커 (선택)</span><input id="aTicker" maxlength="20" autocomplete="off" autocapitalize="characters" placeholder="예: SOXL, 005930" value="${esc(F.aTicker || '')}"></label>
        </div>
        <p class="help">티커를 넣으면 시세가 자동으로 들어옵니다.<br>미국 주식: <b>SOXL</b><br>국내 주식: <b>005930</b>(종목코드 6자리)<br>티커를 비워두면 산 단가가 현재가가 되고,<br>'수정'에서 고칠 수 있습니다.</p>
        ${curSeg()}`;
    }
    return `<div class="field"><span>무엇을 추가할까요?</span><div class="seg ad-what" role="group">${Object.keys(AD_WHAT).map(k => `<button type="button" data-aw="${k}" class="${F.aWhat === k ? 'on' : ''}">${k === 'asset' ? '자산' : AD_WHAT[k]}</button>`).join('')}</div></div>
      ${f}
      <p class="form-error" id="fErr" role="alert"></p>
      <button class="btn primary" id="fAddGo">${AD_WHAT[F.aWhat]} 추가하기</button>`;
  }
  function bindAdd(el) {
    const F = state.form, D = state.data;
    const keep = () => { [['aKindName', 'aKindName'], ['aAssetName', 'aAssetName'], ['aCashName', 'aCashName'], ['aSubName', 'aSubName'], ['aTicker', 'aTicker']].forEach(([id, k]) => { const x = $(`#${id}`, el); if (x) F[k] = x.value; }); };
    $$('[data-ad]', el).forEach(b => b.onclick = () => { keep(); F.adMode = b.dataset.ad; renderRecord(); });
    $$('[data-aw]', el).forEach(b => b.onclick = () => { keep(); F.aWhat = b.dataset.aw; renderRecord(); });
    $$('[data-acur]', el).forEach(b => b.onclick = () => { keep(); F.aCur = b.dataset.acur; renderRecord(); });
    ['aKindName', 'aAssetName', 'aCashName', 'aSubName', 'aTicker'].forEach(id => { const x = $(`#${id}`, el); if (x) x.addEventListener('input', () => { F[id] = x.value; if (id === 'aAssetName') { const c = $('#aCashName', el); if (c) c.placeholder = cashDefault(x.value); } }); });
    const sheetPick = (title, items, cur, set) => {
      keep();
      openSheet(`<h2 id="sheetTitle">${esc(title)}</h2><div class="pick-list">${items.map((it, i) => it.g ? `<div class="pick-g">${esc(it.g)}</div>` : `<button class="pick-i ${it.new ? 'new' : ''} ${it.on ? 'on' : ''}" data-ai="${i}"><span>${esc(it.l)}</span>${it.on ? '<b>✓</b>' : ''}</button>`).join('')}</div>`);
      $$('#sheet [data-ai]').forEach(b => b.onclick = () => { set(items[Number(b.dataset.ai)]); closeSheet(); renderRecord(); });
    };
    const kindItems = () => allKinds().filter(k => k !== '현금').map(k => ({ l: k, v: k, on: k === F.aKind }));
    const k1 = $('#aKindBtn', el); if (k1) k1.onclick = () => sheetPick('분류', kindItems(), F.aKind, it => { F.aKind = it.v; F.aSubAsset = ''; });
    const lb = $('#aLinkBtn', el); if (lb) lb.onclick = () => {
      const same = (a, b) => a && b && a.type === b.type && a.asset === b.asset && a.sub === b.sub;
      const items = [{ g: '있는 예수금에서 빠짐' }, ...linkOpts().map(o => { const v = { type: 'shared', asset: o.asset, sub: o.sub }; return { l: `${cashName(o.asset, o.sub)}`, v, on: same(v, F.aLink) }; }),
        { g: '새 증권 계좌' }, { l: '+ 이 계좌에 새 예수금 만들기', v: { type: 'own' }, new: true, on: F.aLink && F.aLink.type === 'own' },
        { g: '기타' }, { l: '예수금 없음 (가계부 이체로 바로 매수)', v: { type: 'none' }, on: F.aLink && F.aLink.type === 'none' }];
      sheetPick('예수금', items, F.aLink, it => { F.aLink = it.v; });
    };
    const cb = $('#aCashAssetBtn', el); if (cb) cb.onclick = () => {
      const ok = [...new Set([...D.rows.map(r => r.asset), ...shellsOf().assets.map(x => x.asset)])].filter(a => { const k = (D.rows.find(r => r.asset === a) || shellsOf().assets.find(x => x.asset === a) || {}).kind; return k && k !== '현금' && cashFree(a); });
      sheetPick('예수금을 붙일 자산', ok.map(a => ({ l: a, v: a, on: a === F.aCashAsset })), F.aCashAsset, it => { F.aCashAsset = it.v; });
    };
    const sb = $('#aSubAssetBtn', el); if (sb) sb.onclick = () => {
      const assets = assetsOfKind(F.aKind).filter(a => !D.rows.some(r => r.asset === a && r.kind === '현금'));
      sheetPick(`${F.aKind}의 자산`, assets.map(a => ({ l: a, v: a, on: a === F.aSubAsset })), F.aSubAsset, it => { F.aSubAsset = it.v; });
    };
    const go = $('#fAddGo', el); if (go) go.onclick = async () => {
      keep();
      const err = $('#fErr', el); err.textContent = '';
      const fail = m => { err.textContent = m; };
      let req;
      if (F.aWhat === 'kind') {
        const k = (F.aKindName || '').trim();
        if (!k) return fail('분류 이름을 적으십시오.');
        if (allKinds().includes(k)) return fail(`'${k}' 분류가 이미 있습니다.`);
        req = { what: 'kind', kind: k };
      } else if (F.aWhat === 'asset') {
        const a = (F.aAssetName || '').trim();
        if (!F.aKind) return fail('분류를 고르십시오.');
        if (!a) return fail('자산(계좌) 이름을 적으십시오.');
        if (assetsOfKind(F.aKind).includes(a) || D.rows.some(r => r.asset === a) || shellsOf().assets.some(x => x.asset === a)) return fail(`'${a}' 자산이 이미 있습니다.`);
        if (!F.aLink) return fail('예수금을 고르십시오.');
        const link = F.aLink.type === 'own' ? { type: 'own', sub: (F.aCashName || '').trim() || cashDefault(a), cur: F.aCur === 'USD' ? 'USD' : 'KRW' } : F.aLink;
        if (link.type === 'own') link.sub = withCash(link.sub);
        req = { what: 'asset', kind: F.aKind, asset: a, link };
      } else if (F.aWhat === 'cash') {
        if (!F.aCashAsset) return fail('자산(계좌)을 고르십시오.');
        const sub = (F.aCashName || '').trim() || cashDefault(F.aCashAsset);
        req = { what: 'cash', asset: F.aCashAsset, sub: withCash(sub), cur: F.aCur === 'USD' ? 'USD' : 'KRW' };
      } else {
        const sub = (F.aSubName || '').trim(), tk = (F.aTicker || '').trim().toUpperCase().replace(/^([0-9][0-9A-Z]{5})$/, 'KRX:$1');
        if (!F.aSubAsset) return fail('자산(계좌)을 고르십시오.');
        if (!sub) return fail('종목 이름을 적으십시오.');
        if (/예수금/.test(sub)) return fail("종목 이름에는 '예수금'을 쓸 수 없습니다.");
        if (D.rows.some(r => r.asset === F.aSubAsset && r.sub === sub)) return fail(`'${F.aSubAsset}'에 '${sub}'가 이미 있습니다.`);
        const cur = F.aCur === 'USD' ? 'USD' : 'KRW';
        if (cur === 'KRW' && /^[A-Z][A-Z.\-]*$/.test(tk) && F.aKrwOk !== tk) { F.aKrwOk = tk; return fail(`티커 ${tk}는 해외 종목으로 보입니다. 통화를 달러로 바꾸십시오. 원화가 맞으면 한 번 더 누르십시오.`); }
        req = { what: 'sub', asset: F.aSubAsset, sub, ticker: tk, cur };
      }
      go.disabled = true; go.textContent = '추가하는 중…';
      try {
        const r = await api('holdAdd', req);
        // 다음 추가를 위해 입력칸 비우기 (분류·자산 고른 것은 남김)
        if (req.what === 'kind') { F.aKindName = ''; F.aKind = req.kind; }
        if (req.what === 'asset') { F.aAssetName = ''; F.aCashName = ''; F.aLink = null; F.aSubAsset = req.asset; }
        if (req.what === 'cash') { F.aCashName = ''; F.aCashAsset = ''; }
        if (req.what === 'sub') { F.aSubName = ''; F.aTicker = ''; F.aKrwOk = ''; }
        await load({ quiet: true });
        toast(r.message);
        if (r.warn) openSheet(`<div class="ask"><h2 id="sheetTitle">시세를 불러오지 못했습니다</h2><p class="note ask-note">${esc(r.warn)}</p><div class="sheet-actions"><button class="btn primary" data-close>확인</button></div></div>`, 'pop');
      } catch (e) {
        if (e.code === 'auth') { logout('비밀번호를 다시 입력하십시오.'); return; }
        go.disabled = false; go.textContent = `${AD_WHAT[F.aWhat]} 추가하기`; fail(e.message);
      }
    };
  }
  const pcurKey = F => `dh_pcur_${F.key || ''}`;
  const pcurOf = F => { try { return store.get(pcurKey(F)) === 'KRW' ? 'KRW' : 'USD'; } catch { return 'USD'; } };
  function renderRecord() {
    const D = state.data, F = state.form;
    const el = $('#view-record');
    const types = ['매수', '매도', '금액 수정', '추가·삭제'];   // 입금·출금은 가계부 이체에서 자동 기록 (2차 ①)
    if (F.type === '삭제') { F.type = '추가·삭제'; F.adMode = 'del'; }
    if (!types.includes(F.type)) F.type = '매수';
    const kindsOf = rows => [...new Set(rows.map(r => r.kind))];

    let body = '';
    if (F.type === '추가·삭제' && F.adMode !== 'del') {
      body = `${adSeg()}${addBody()}`;
    } else if (F.type === '추가·삭제') {
      const ks = delKinds();
      if (!ks.includes(F.delKind)) { F.delKind = ks[0] || ''; F.delAsset = '__all'; F.delSub = '__all'; }
      if (F.delAsset !== '__all' && !delAssets(F.delKind).includes(F.delAsset)) { F.delAsset = '__all'; F.delSub = '__all'; }
      if (F.delSub !== '__all' && !D.rows.some(r => r.asset === F.delAsset && r.sub === F.delSub)) F.delSub = '__all';
      const chev = '<i><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg></i>';
      const what = F.delAsset === '__all' ? `분류 '${F.delKind}' 전체` : F.delSub === '__all' ? `자산 '${F.delAsset}' 전체` : `종목 '${F.delSub}'`;
      body = `${adSeg()}
        <div class="field"><span>분류</span><button type="button" class="pick-btn" id="dKind"><small>지울 분류</small><b>${esc(F.delKind || '선택')}</b>${chev}</button></div>
        <div class="field"><span>자산(계좌)</span><button type="button" class="pick-btn" id="dAsset"><small>${F.delAsset === '__all' ? '고르지 않으면 분류 전체' : '지울 자산'}</small><b>${F.delAsset === '__all' ? '분류 전체' : esc(F.delAsset)}</b>${chev}</button></div>
        ${F.delAsset !== '__all' ? `<div class="field"><span>종목</span><button type="button" class="pick-btn" id="dSub"><small>${F.delSub === '__all' ? '고르지 않으면 자산 전체' : '지울 종목'}</small><b>${F.delSub === '__all' ? '자산 전체' : esc(F.delSub)}</b>${chev}</button></div>` : ''}
        <p class="preview">지울 대상: <b>${esc(what)}</b></p>
        <p class="form-error" id="fErr" role="alert"></p>
        <button class="btn danger" id="fDelGo">삭제하기…</button>`;
    } else if (F.type === '금액 수정') {
      const fixRows = D.rows.filter(r => r.asset);
      if (!fixRows.some(r => rowKey(r) === F.key)) F.key = fixRows[0] ? rowKey(fixRows[0]) : '';
      const cur = findRow(F.key);
      const usd = cur && cur.cur === 'USD';
      const trad = cur && isTradable(cur);
      const label = pickLabel;
      const sym = usd ? '$' : '';
      body = `
        <div class="field"><span>수정할 항목</span><input type="hidden" id="fManual" value="${esc(F.key)}">
          <button type="button" class="pick-btn" id="fManualBtn"><small>${cur ? esc(cur.kind) : ''}</small><b>${cur ? esc(label(cur)) : '선택'}</b><i>${'<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>'}</i></button></div>
        ${trad ? `
        <p class="fix-note">증권사 앱의 <b>체결잔고·매입단가·매입금액</b>을<br>그대로 넣으십시오. 비워 둔 칸은 바뀌지 않습니다.</p>
        <div class="two">
          <label class="field"><span>수량</span><input id="fxQty" class="dec" type="text" inputmode="decimal" autocomplete="off" placeholder="${cur.qty.toLocaleString('ko-KR', { maximumFractionDigits: 8 })}"></label>
          <label class="field"><span id="fxAvgL">평단가 (${usd ? '달러' : '원'})</span><input id="fxAvg" class="dec" type="text" inputmode="decimal" autocomplete="off" placeholder="${Number(cur.avg || '' || 0).toLocaleString('ko-KR', (usd ? USD2 : KRW0))}"></label>
        </div>
        <div class="two">
          <label class="field"><span>통화</span><select id="fxCur"><option ${usd ? '' : 'selected'}>KRW</option><option ${usd ? 'selected' : ''}>USD</option></select></label>
          <label class="field"><span>자산(계좌) 이름</span><input id="fxAsset" autocomplete="off" placeholder="${esc(cur.asset)}"></label>
        </div>
        <label class="field"><span>원금 = 매입금액 (원)</span><input id="fxCost" class="money" type="text" inputmode="numeric" autocomplete="off" placeholder="${Math.round(cur.cost).toLocaleString('ko-KR')}"></label>
        ${String(cur.ticker || '').trim() ? '' : `<label class="field"><span>현재가 (${usd ? '달러' : '원'}) · 티커 없는 종목</span><input id="fxPrice" class="dec" type="text" inputmode="decimal" autocomplete="off" placeholder="${Number(cur.price || 0).toLocaleString('ko-KR', { maximumFractionDigits: 4 })}"></label>
        <p class="help">시세를 받아올 곳이 없어 마지막으로 사고판 단가가 현재가입니다.<br>지금 가격을 알면 여기에 넣으십시오.</p>`}
        <p class="preview num">지금 기록: ${cur.qty.toLocaleString('ko-KR', { maximumFractionDigits: 4 })}${qtyUnit(cur)} · 평단 ${sym}${(cur.avg || 0).toLocaleString('ko-KR', (usd ? USD2 : KRW0))}${usd ? '' : '원'} · 원금 ${won(cur.cost)}</p>
        <p class="preview num" id="fxHint"></p>` : `
        <label class="field"><span>${usd ? '지금 금액 (달러)' : '지금 금액 (원)'}</span>
          <input id="fValue" class="${usd ? '' : 'money'}" type="${usd ? 'number' : 'text'}" inputmode="decimal" step="any" autocomplete="off" placeholder="${cur ? (usd ? cur.qty : Math.round(cur.value).toLocaleString('ko-KR')) : ''}">
        </label>
        <p class="preview">${cur ? `기록된 값 ${usd ? `$${cur.qty.toLocaleString('en-US')}` : won(cur.value)}` : ''}</p>
        ${cur && !usd && isAdjCash(cur) ? `<div class="field"><span>차액 처리</span>
          <div class="seg pnl-seg" role="group"><button type="button" data-pnl="1" class="${F.pnl !== false ? 'on' : ''}">기타 손익으로 기록</button><button type="button" data-pnl="0" class="${F.pnl === false ? 'on' : ''}">원금만 맞춤</button></div></div>
          <p class="preview num" id="fPnlHint"></p>` : ''}`}
        <p class="form-error" id="fErr" role="alert"></p>
        <button class="btn primary" id="fSubmit">저장하기</button>`;
    } else if (F.type === '입금' || F.type === '출금') {
      // 돈을 넣고 뺄 수 있는 계좌 = 예수금 줄이 있는 자산
      const accts = [...new Set(D.rows.filter(isCashRow).map(r => r.asset))].map(a => ({ a, kind: D.rows.find(r => r.asset === a).kind }));
      if (!accts.some(x => x.a === F.cashAsset)) F.cashAsset = accts[0]?.a || '';
      body = `
        <label class="field"><span>어느 계좌?</span>
          <select id="fCash">${accts.map(x => `<option value="${esc(x.a)}" ${x.a === F.cashAsset ? 'selected' : ''}>${esc(x.kind)}${x.a !== x.kind && x.kind !== '현금' ? ` · ${esc(x.a)}` : ''}</option>`).join('')}</select>
        </label>
        <label class="field"><span>금액 (원)</span><input id="fKrw" class="money" type="text" inputmode="numeric" autocomplete="off"></label>
        <div class="two">
          <label class="field"><span>날짜</span><input id="fDate" type="date" value="${todayStr()}"></label>
          <label class="field"><span>메모</span><input id="fMemo" placeholder="선택"></label>
        </div>
        <p class="form-error" id="fErr" role="alert"></p>
        <button class="btn primary" id="fSubmit">${F.type} 기록하기</button>`;
    } else {
      const trad = D.rows.filter(isTradable).filter(r => F.type === '매수' || r.qty > 0);
      const kinds = kindsOf(trad);
      if (!kinds.includes(F.kind)) F.kind = kinds[0] || '';
      const inKind = trad.filter(r => r.kind === F.kind);
      if (!inKind.some(r => rowKey(r) === F.key)) F.key = inKind[0] ? rowKey(inKind[0]) : '';
      const row = findRow(F.key);
      const curr = row?.cur || 'KRW';
      const unit = row ? qtyUnit(row) : '';
      if (!trad.length) body = `<p class="empty">${F.type === '매수' ? "살 종목이 없습니다.<br>'추가·삭제'에서 종목을 먼저 추가하십시오." : '팔 수 있는 종목이 없습니다.'}</p>`;
      else body = `
        <div class="field"><span>종목</span>
          <button type="button" class="pick-btn" id="fRowBtn"><small>${esc(F.kind)}</small><b>${row ? esc(row.sub) : '선택'}</b><i><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg></i></button></div>
          <p class="preview num">${row ? (row.qty > 0 ? `보유 ${row.qty.toLocaleString('ko-KR', { maximumFractionDigits: 4 })}${unit}${row.avg ? ` · 평단 ${curr === 'USD' ? '$' : ''}${row.avg.toLocaleString('ko-KR', (curr === 'USD' ? USD2 : KRW0))}${curr === 'USD' ? '' : '원'}` : ''} · 현재 ${curr === 'USD' ? '$' : ''}${row.price.toLocaleString('ko-KR', (curr === 'USD' ? USD2 : KRW0))}${curr === 'USD' ? '' : '원'}` : '지금 수량 0') : ''}</p>
          ${row && D.cashMap ? (() => { const c = D.cashMap[row.asset], buy = F.type === '매수';
            return `<p class="cash-flow">${c && c.sub ? `${buy ? '매수한 종목은' : '매도한 종목은'} <b>${esc(cashName(row.asset, c.sub))}</b>${buy ? '에서 빠집니다' : '으로 들어갑니다'}` : `예수금과 연결 없음 · ${buy ? '원금만 늘어납니다' : '원금만 줄어듭니다'}`}</p>`; })() : ''}
        <div class="two">
          <label class="field"><span>수량</span><input id="fQty" class="dec" type="text" inputmode="decimal" autocomplete="off"></label>
          <label class="field"><span>단가 ${curr === 'USD' ? `<button type="button" class="pcur-btn" id="fPcur" aria-label="단가 통화 바꾸기">${pcurOf(F) === 'KRW' ? '원' : '달러'} ⇄</button>` : '(원)'}</span><input id="fPrice" class="dec" type="text" inputmode="decimal" autocomplete="off"></label>
        </div>
        <p class="preview num" id="fPreview"></p>
        <label class="field"><span>실제 원화 금액 (선택)</span>
          <input id="fKrw" class="money" type="text" inputmode="numeric" autocomplete="off" placeholder="비우면 수량 × 단가 × 환율">
        </label>
        <div class="two">
          <label class="field"><span>날짜</span><input id="fDate" type="date" value="${todayStr()}"></label>
          <label class="field"><span>메모</span><input id="fMemo" placeholder="선택"></label>
        </div>
        <p class="form-error" id="fErr" role="alert"></p>
        <button class="btn primary" id="fSubmit">${F.type} 기록하기</button>`;
    }

    el.innerHTML = `
      <div class="pager-dots" id="rTabs" role="tablist" aria-label="기록 화면">
        <button role="tab" data-p="0"><i></i>거래 입력</button>
        <button role="tab" data-p="1"><i></i>월 마감</button>
      </div>
      <div class="pager" id="rPager"><div class="page">
      <div class="card">
        <div class="form">
          <div class="type-seg" role="group" aria-label="거래 종류">
            ${types.map(t => `<button data-type="${t}" class="${F.type === t ? 'on' : ''}">${t === '금액 수정' ? '수정' : t}</button>`).join('')}
          </div>
          <p class="help">${TYPE_HELP[F.type]}</p>
          ${body}
        </div>
      </div>
      <div class="card">
        <div class="card-head"><h2 class="card-title">최근 기록</h2></div>
        ${recentTrades().length ? recentTrades().slice(0, 15).map(t => tradeRowHtml(t, D.trades.indexOf(t))).join('') + `<button class="btn all-rec-btn" id="allRecBtn">전체 기록 보기</button>` : `<p class="empty">아직 앱에서 기록한 거래가 없습니다.<br>매수·매도를 기록하면<br>보유현황과 월별 수익이 자동으로 바뀝니다.</p>`}
      </div>
      </div><div class="page">${monthCloseCard() || '<div class="card"><p class="empty">가계부월별 탭이 없습니다.</p></div>'}</div></div>`;
    recPagerApi = setupPager($('#rPager'), $$('#rTabs button'), { start: state.rPage || 0, onChange: i => { state.rPage = i; sess.set('dh_rpage', i); } });

    $$('.type-seg button', el).forEach(b => b.onclick = () => { F.type = b.dataset.type; renderRecord(); });
    $$('.tr-btn', el).forEach(b => b.onclick = () => { const t = D.trades[Number(b.dataset.ti)]; if (t) openTrade(t); });
    { const ab = $('#allRecBtn', el); if (ab) ab.onclick = openAllRecords; }
    const on = (id, ev, fn) => { const x = $(id, el); if (x) x.addEventListener(ev, fn); };
    on('#fRowBtn', 'click', () => {
      // 매수·매도 종목 고르기: 분류별로 묶은 목록. 새 종목은 '추가·삭제 → 추가'에서
      const buy = F.type === '매수';
      const trad = D.rows.filter(isTradable).filter(r => buy || r.qty > 0);
      const lab = r => `${r.sub}${r.asset !== r.sub && r.asset !== r.kind ? ` · ${r.asset}` : ''}`;
      openSheet(`<h2 id="sheetTitle">${buy ? '매수할 종목' : '매도할 종목'}</h2><div class="pick-list">${kindsOf(trad).map(k => `<div class="pick-g">${esc(k)}</div>${trad.filter(r => r.kind === k).map(r => {
        const on = F.kind === k && rowKey(r) === F.key;
        return `<button class="pick-i ${on ? 'on' : ''}" data-pk="${esc(rowKey(r))}" data-k="${esc(k)}"><span>${esc(lab(r))}${r.qty > 0 ? '' : ' <small class="pre-buy">수량 0</small>'}</span>${on ? '<b>✓</b>' : ''}</button>`;
      }).join('')}`).join('')}</div>`);
      $$('#sheet [data-pk]').forEach(b => b.onclick = () => { F.kind = b.dataset.k; F.key = b.dataset.pk; closeSheet(); renderRecord(); });
    });
    on('#fManualBtn', 'click', () => {
      const rows = D.rows.filter(r => r.asset);
      const lab = pickLabel;
      openSheet(`<h2 id="sheetTitle">수정할 항목</h2><div class="pick-list">${kindsOf(rows).map(k => `<div class="pick-g">${esc(k)}</div>${rows.filter(r => r.kind === k).map(r => `<button class="pick-i ${rowKey(r) === F.key ? 'on' : ''}" data-pk="${esc(rowKey(r))}"><span>${esc(lab(r))}</span>${rowKey(r) === F.key ? '<b>✓</b>' : ''}</button>`).join('')}`).join('')}</div>`);
      $$('#sheet [data-pk]').forEach(b => b.onclick = () => { F.key = b.dataset.pk; closeSheet(); renderRecord(); });
    });
    on('#fCash', 'change', e => { F.cashAsset = e.target.value; });
    const upd = () => {
      const p = $('#fPreview', el); if (!p) return;
      const q = num($('#fQty').value), pr = num($('#fPrice').value);
      const usd = findRow(F.key)?.cur === 'USD';
      if (usd && pcurOf(F) === 'KRW') { p.textContent = q && pr ? `원화로 매수 · ${won(q * pr)} (평단은 $${(pr / D.rate).toLocaleString('en-US', { maximumFractionDigits: 4 })}로 기록)` : '원화로 산 단가를 넣으십시오. 평단은 환율로 달러 환산합니다.'; return; }
      p.textContent = q && pr ? `${usd ? `$${(q * pr).toLocaleString('en-US', { maximumFractionDigits: 2 })} · ` : ''}약 ${won(q * pr * (usd ? D.rate : 1))}` : '';
    };
    on('#fPcur', 'click', e => { e.preventDefault(); const k = pcurKey(F); try { store.set(k, pcurOf(F) === 'KRW' ? 'USD' : 'KRW'); } catch { /* */ } const q = $('#fQty').value, pr = $('#fPrice').value; renderRecord(); $('#fQty').value = q; upd(); });
    on('#fQty', 'input', upd); on('#fPrice', 'input', upd);
    const fxUpd = () => {
      const h = $('#fxHint', el); if (!h) return;
      const row = findRow(F.key); if (!row) return;
      const q = $('#fxQty').value === '' ? row.qty : num($('#fxQty').value), a = $('#fxAvg').value === '' ? row.avg : num($('#fxAvg').value);
      const usdNow = $('#fxCur').value === 'USD';
      $('#fxAvgL', el).textContent = `평단가 (${usdNow ? '달러' : '원'})`;
      h.textContent = ($('#fxQty').value || $('#fxAvg').value) && q && a ? `수량×평단 = ${usdNow ? `$${(q * a).toLocaleString('en-US', { maximumFractionDigits: 2 })}` : won(q * a)}` : '';
    };
    on('#fxQty', 'input', fxUpd); on('#fxAvg', 'input', fxUpd);
    on('#fxCur', 'change', () => {
      const row = findRow(F.key); const a = $('#fxAvg', el);
      if (row && $('#fxCur').value !== (row.cur || 'KRW')) { a.value = ''; a.placeholder = $('#fxCur').value === 'USD' ? '달러 평단 (예: 327.18)' : '원화 평단'; }
      else if (row) a.placeholder = row.avg || '';
      fxUpd();
    });
    const pnlUpd = () => {
      const h = $('#fPnlHint', el); if (!h) return;
      const row = findRow(F.key); const v = String($('#fValue').value).replace(/,/g, '');
      const d = row && v !== '' ? Math.round(Number(v) - row.cost) : 0;
      h.innerHTML = d ? (F.pnl !== false ? `차액 <b class="${d > 0 ? 'up' : 'down'}">${d > 0 ? '+' : '−'}${Math.abs(d).toLocaleString('ko-KR')}원</b>을 이번 달 실현손익(기타)에 넣습니다.` : `차액 ${d > 0 ? '+' : '−'}${Math.abs(d).toLocaleString('ko-KR')}원은 손익 없이 원금만 바뀝니다.`) : '';
    };
    $$('[data-pnl]', el).forEach(b => b.onclick = () => { F.pnl = b.dataset.pnl === '1'; $$('[data-pnl]', el).forEach(x => x.classList.toggle('on', x === b)); pnlUpd(); });
    on('#fValue', 'input', pnlUpd);
    on('#fSubmit', 'click', submitForm);
    // 삭제 탭: 분류 → 자산(계좌) → 종목 고르기 ('__all' = 위 단계 전체)
    const pickDel = (title, items, curv, set) => {
      openSheet(`<h2 id="sheetTitle">${esc(title)}</h2><div class="pick-list">${items.map((it, i) => `<button class="pick-i ${it.v === curv ? 'on' : ''}" data-di="${i}"><span>${esc(it.l)}</span>${it.v === curv ? '<b>✓</b>' : ''}</button>`).join('')}</div>`);
      $$('#sheet [data-di]').forEach(b => b.onclick = () => { set(items[Number(b.dataset.di)].v); closeSheet(); renderRecord(); });
    };
    on('#dKind', 'click', () => pickDel('분류', delKinds().map(k => ({ v: k, l: k })), F.delKind, v => { F.delKind = v; F.delAsset = '__all'; F.delSub = '__all'; }));
    on('#dAsset', 'click', () => pickDel('자산(계좌)', [{ v: '__all', l: `분류 전체 (${F.delKind})` }, ...delAssets(F.delKind).map(a => ({ v: a, l: a }))], F.delAsset, v => { F.delAsset = v; F.delSub = '__all'; }));
    on('#dSub', 'click', () => pickDel('종목', [{ v: '__all', l: `자산 전체 (${F.delAsset})` }, ...state.data.rows.filter(r => r.asset === F.delAsset).map(r => ({ v: r.sub, l: r.sub }))], F.delSub, v => { F.delSub = v; }));
    if (F.type === '추가·삭제') bindAdd(el);
    on('#fDelGo', 'click', () => {
      const req = F.delAsset === '__all' ? { scope: 'kind', kind: F.delKind } : F.delSub === '__all' ? { scope: 'asset', asset: F.delAsset } : { scope: 'sub', asset: F.delAsset, sub: F.delSub };
      runHoldDel(req);
    });
    bindMonthClose(el);
    bindMoney(el);
  }

  // 금액 칸: 입력하는 동안 천 단위 콤마
  const fmtComma = v => (v === '' || v === null || v === undefined || !Number.isFinite(Number(v)) ? '' : Math.round(Number(v)).toLocaleString('ko-KR'));
  function bindMoney(root) {
    $$('input.money', root).forEach(inp => inp.addEventListener('input', () => {
      const raw = inp.value, pos = inp.selectionStart ?? raw.length;
      const digitsBefore = raw.slice(0, pos).replace(/[^\d]/g, '').length;
      const neg = raw.trim().startsWith('-');
      const digits = raw.replace(/[^\d]/g, '');
      const out = digits ? (neg ? '-' : '') + Number(digits).toLocaleString('ko-KR') : (neg ? '-' : '');
      inp.value = out;
      let n = 0, i = 0;
      while (i < out.length && n < digitsBefore) { if (/\d/.test(out[i])) n++; i++; }
      try { inp.setSelectionRange(i, i); } catch (e) { /* 일부 브라우저 */ }
    }));
  }

  /* ── 월 마감: 편한가계부 숫자 3개 + 앱 기록으로 '가계부월별' 한 줄 ── */
  function monthCloseCalc(y, m) {
    const D = state.data, ym = `${y}-${String(m).padStart(2, '0')}`;
    const rz = D.realized.filter(r => r.year === y && r.month === m);
    const pnl = rz.reduce((t, r) => t + r.amount, 0), gains = rz.filter(r => r.amount > 0).reduce((t, r) => t + r.amount, 0);
    const tr = D.trades.filter(t => String(t['날짜']).slice(0, 7) === ym);
    const flow = tr.filter(t => t['구분'] === '입금').reduce((q, t) => q + num(t['금액(원)']), 0) - tr.filter(t => t['구분'] === '출금').reduce((q, t) => q + num(t['금액(원)']), 0);
    const prev = D.household.filter(h => h.y * 100 + h.m < y * 100 + m).at(-1);
    const book = (prev ? prev.book : 0) + flow + pnl;
    const saved = D.household.find(h => h.y === y && h.m === m) || null;
    // 이미 저장된 달은 투자손익·넣은 돈을 그대로 두고 누적잔액·수입·지출만 고침
    if (saved) return { pnl: saved.pnl, gains, flow: saved.flow, book: saved.book, saved, prev, kept: true };
    return { pnl, gains, flow, book, saved, prev };
  }

  // 월 마감 (자동): 2026년 10월부터 가계부 내역으로 계산, 말일 밤 자동 저장
  // 기타 보정 상세: 순자산 변화 − 저축 − 투자손익 을 가계부 내역·투자 앱 원금 변화로 나눠 보여 줌
  function openAdjDetail(only) {
    const D = state.data, H = D.household;
    const blocks = H.map((h, i) => ({ h, prev: i > 0 ? H[i - 1] : null })).filter(x => x.h.auto && x.prev)
      .map(({ h, prev }) => {
        const ym = `${h.y}-${String(h.m).padStart(2, '0')}`;
        const d = h.nw - prev.nw, sv = h.inc - h.exp, adj = d - sv - h.pnl;
        return { h, prev, ym, d, sv, adj };
      }).filter(x => (only ? x.ym === only : Math.abs(x.adj) >= 1)).reverse();
    const W = v => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(Math.round(v)).toLocaleString('ko-KR')}원`;
    const item = (t, sub, v, id = '') => { const tag = id ? 'button' : 'div'; return `<${tag} class="ad-it${id ? ' ad-go' : ''}"${id ? ` data-adjtx="${esc(id)}"` : ''}><span><b>${esc(t)}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</span><em class="num ${cls(v)}">${W(v)}</em><i class="ad-chev">${id ? '›' : ''}</i></${tag}>`; };
    const body = blocks.map(({ h, prev, ym, d, sv, adj }) => {
      const it = window.DH.hhAdjItems ? window.DH.hhAdjItems(ym) : null;
      let rows = '';
      if (it) {
        const hhSum = it.adj.reduce((a, x) => a + x.amt, 0) + it.onInv.reduce((a, x) => a + x.amt, 0);
        const unl = it.unlinked.reduce((a, x) => a + x.amt, 0);
        // 투자 앱 원금 변화 중 가계부 이체·실현손익으로 설명 안 되는 부분 (투자 비용은 원금과 무관하므로 되돌림)
        const invPart = (h.book - prev.book) - h.flow - (h.pnl - it.cost);
        const direct = invPart - unl;
        const rest = adj - hhSum - invPart;
        const g = (title, list) => (list.length ? `<div class="ad-g">${title}</div>${list.map(x => item(x.text, `${x.d.slice(5).replace('-', '/')} · ${x.sub}`, x.amt, x.id)).join('')}` : '');
        rows = g('가계부 잔액 보정', it.adj) + g('투자 계좌에 적은 수입·지출', it.onInv) + g('투자 앱에 연결 안 된 이체', it.unlinked)
          + (Math.abs(direct) >= 1 ? `<div class="ad-g">투자 앱</div>${item('원금을 직접 고친 금액', '수정 탭 원금·새 종목 등록 등 (가계부와 연결 없이)', direct)}` : '')
          + (Math.abs(rest) >= 1 ? `<div class="ad-g">그 외</div>${item('지난달 기준과의 차이', prev.auto ? '반올림 등' : '지난달은 편한가계부 월별 기록, 이번 달은 앱 계산 (첫 자동 달)', rest)}` : '');
        if (!rows) rows = '<p class="note">보정이 없습니다.</p>';
      } else rows = '<p class="note">가계부를 한 번 열면 상세 내역이 보입니다.</p>';
      return `<section class="ad-m"><div class="ad-h"><b>${String(h.y).slice(2)}.${h.m}</b><em class="num ${cls(adj)}">기타 보정 ${W(adj)}</em></div>
        <div class="ad-f num">순자산 변화 ${W(d)} − 저축 ${W(sv)} − 투자손익 ${W(h.pnl)}</div>${rows}</section>`;
    }).join('') || '<p class="note">기타 보정이 없습니다.</p>';
    openSheet(`<div class="ask ad-box"><h2 id="sheetTitle">기타 보정 내역</h2><p class="note ask-note">순자산 변화 중 저축·투자손익으로<br>설명되지 않는 금액입니다.<br>내역을 누르면 바로 고칠 수 있습니다.</p>${body}
      <div class="sheet-actions"><button class="btn" data-close>닫기</button></div></div>`, 'pop');
  }

  document.addEventListener('click', ev => { const b = ev.target.closest && ev.target.closest('[data-adjopen]'); if (b && state.data) openAdjDetail(b.dataset.adjopen || null); });
  document.addEventListener('click', ev => {
    const b = ev.target.closest && ev.target.closest('[data-adjtx]');
    if (!b || !window.DH.hhOpenTx) return;
    closeSheet();
    if (!window.DH.hhOpenTx(b.dataset.adjtx)) toast('가계부를 한 번 연 뒤 다시 누르십시오', true);
  });

  function autoMonthCard() {
    const D = state.data, H = D.household;
    const autos = H.filter(h => h.auto);
    const rows = autos.slice().reverse().map(h => {
      const i = H.indexOf(h), prev = i > 0 ? H[i - 1] : null;
      const sv = h.inc - h.exp, adj = prev ? h.nw - prev.nw - sv - h.pnl : 0;
      return `<div class="am-row num"><b>${String(h.y).slice(2)}.${h.m}</b>
        <span><small>저축</small><em class="${cls(sv)}">${won0(sv)}</em></span>
        <span><small>투자손익</small><em class="${cls(h.pnl)}">${won0(h.pnl)}</em></span>
        <button class="am-adj" data-adjopen="${h.y}-${String(h.m).padStart(2, '0')}"><small>기타 보정</small><em class="${cls(adj)} ${Math.abs(adj) >= 10000 ? 'blink' : ''}">${won0(adj)}</em></button>
        <span><small>순자산</small><em>${compact(h.nw)}</em></span></div>`;
    }).join('');
    return `
      <div class="card mc-card">
        <div class="card-head"><h2 class="card-title">월 마감</h2><span class="card-aside">자동</span></div>
        <p class="help mc-help">26년 10월부터 가계부 내역으로 자동 계산하고,<br>매달 말일 밤 '가계부월별' 탭에 저장합니다.</p>
        <div class="am-list">${rows}</div>
        <dl class="defs">
          <dt>저축</dt><dd>가계부 수입(근로·기타소득) − 지출</dd>
          <dt>투자손익</dt><dd>그 달 실현손익 (익절 − 손절)</dd>
          <dt>기타 보정</dt><dd><span class="nb">순자산 변화 중 위 둘로 설명되지 않는 부분</span> <span class="nb">(잔액 수정, 투자 앱 수정·등록 등)</span></dd>
          <dt>순자산</dt><dd>가계부 생활 자산 + 투자 앱 원금</dd>
        </dl>
      </div>`;
  }

  function monthCloseCard() {
    const D = state.data;
    if (!D.household.length) return '';
    if (D.household.some(h => h.auto)) return autoMonthCard();
    const last = D.household.at(-1), now = new Date();
    let y = state.mc?.y, m = state.mc?.m;
    if (!y) { y = now.getFullYear(); m = now.getMonth() + 1; if (now.getDate() <= 10) { m -= 1; if (!m) { m = 12; y -= 1; } } }
    const C = monthCloseCalc(y, m);
    const v = k => (C.saved ? ({ nw: C.saved.nw, inc: C.saved.inc + C.gains, exp: C.saved.exp })[k] : '');
    // 전세·대출은 자주 안 바뀌므로 그 달 값이 없으면 가장 최근 값을 미리 채움
    const lastRef = D.household.slice().reverse().find(h => h.jeonse !== null && h.loan !== null && (h.y * 100 + h.m) <= y * 100 + m);
    const jv = C.saved && C.saved.jeonse !== null ? C.saved.jeonse : (lastRef ? lastRef.jeonse : '');
    const lv = C.saved && C.saved.loan !== null ? C.saved.loan : (lastRef ? lastRef.loan : '');
    return `
      <div class="card mc-card">
        <div class="card-head"><h2 class="card-title">월 마감</h2><span class="card-aside">마지막 저장 ${String(last.y).slice(2)}.${last.m}</span></div>
        <p class="help">매달 한 번, 편한가계부 <b>자산 → 전체통계</b><br>화면의 숫자 3개를 그대로 입력하십시오.<br>투자손익과 순입금은 앱 기록으로 자동 계산됩니다.</p>
        <div class="form">
          <label class="field"><span>마감할 달</span><input type="month" id="mcMonth" value="${y}-${String(m).padStart(2, '0')}"></label>
          <label class="field"><span>누적잔액</span><input id="mcNw" class="money" type="text" inputmode="numeric" autocomplete="off" placeholder="예: 285,322,041" value="${fmtComma(v('nw'))}"></label>
          <div class="two">
            <label class="field"><span>수입 (파란 숫자)</span><input id="mcInc" class="money" type="text" inputmode="numeric" autocomplete="off" value="${fmtComma(v('inc'))}"></label>
            <label class="field"><span>지출 (빨간 숫자)</span><input id="mcExp" class="money" type="text" inputmode="numeric" autocomplete="off" value="${fmtComma(v('exp'))}"></label>
          </div>
          <div class="two">
            <label class="field"><span>전세보증금 합계</span><input id="mcJeonse" class="money" type="text" inputmode="numeric" autocomplete="off" value="${fmtComma(jv)}"></label>
            <label class="field"><span>대출·갚을 돈 합계</span><input id="mcLoan" class="money" type="text" inputmode="numeric" autocomplete="off" value="${fmtComma(lv)}"></label>
          </div>
          <div class="mc-auto num">
            <div><small>실현손익 ${C.kept ? '(저장된 값)' : '(앱 기록)'}</small><b class="${cls(C.pnl)}">${signWon(C.pnl)}</b></div>
            <div><small>순입금 ${C.kept ? '(저장된 값)' : '(앱 입금−출금)'}</small><b>${signWon(C.flow)}</b></div>
          </div>
          <p class="note" style="margin:0">편한가계부 수입에 포함된 ${m}월 익절 ${compact(C.gains)}원은<br>투자손익으로 따로 계산되므로,<br>수입에서는 빼고 저장합니다.${C.saved ? '<br><b>이미 저장된 달이라 실현손익·순입금은 유지하고<br>나머지 칸만 수정합니다.</b>' : ''}</p>
          <p id="mcErr" class="form-error" role="alert"></p>
          <button class="btn primary" id="mcSave">${y}년 ${m}월 마감 저장</button>
        </div>
      </div>`;
  }

  function bindMonthClose(el) {
    const mi = $('#mcMonth', el); if (!mi) return;
    mi.onchange = () => { const [y, m] = mi.value.split('-').map(Number); if (y && m) { state.mc = { y, m }; renderRecord(); } };
    $('#mcSave', el).onclick = async () => {
      const err = $('#mcErr'); err.textContent = '';
      const [y, m] = mi.value.split('-').map(Number);
      const val = id => Number(String($(id).value).replace(/[^\d.-]/g, ''));
      const nw = val('#mcNw'), inc = val('#mcInc'), exp = val('#mcExp');
      const rawJ = String($('#mcJeonse').value).trim(), rawL = String($('#mcLoan').value).trim();
      if (!y || !m) { err.textContent = '마감할 달을 선택하십시오.'; return; }
      if (!(nw > 0)) { err.textContent = '누적잔액을 입력하십시오.'; return; }
      if (!Number.isFinite(inc) || !Number.isFinite(exp)) { err.textContent = '수입과 지출을 입력하십시오.'; return; }
      const C = monthCloseCalc(y, m);
      const btn = $('#mcSave'); btn.disabled = true; btn.textContent = '저장 중…';
      try {
        const r = await api('month', { month: { y, m, nw, inc: Math.max(0, inc - C.gains), exp, pnl: C.pnl, flow: C.flow, book: C.book,
          jeonse: rawJ === '' ? '' : val('#mcJeonse'), loan: rawL === '' ? '' : Math.abs(val('#mcLoan')) } });
        state.mc = null;
        await load({ quiet: true });
        toast(`${y}년 ${m}월 마감을 저장했습니다`);
      } catch (e) {
        if (e.code === 'auth') { logout('비밀번호를 다시 입력하십시오.'); return; }
        err.textContent = e.message; btn.disabled = false; btn.textContent = `${y}년 ${m}월 마감 저장`;
      }
    };
  }

  /* ── 최근 기록 누르기: 상세 → 수정·삭제 (보유현황도 함께 되돌림) ── */
  const tradeSig = t => ({ type: t['구분'], asset: t['자산'], sub: t['세부종목'], amt: num(t['금액(원)']) });
  // 불러오는 화면 (앱 아이콘 모양): 빨간 화면 전체에 그래프가 계속 올라가고 돼지가 걸음. 진행 막대는 .ar-bar / .ar-load b
  const on2 = (x, fn) => { if (x) x.onclick = fn; };
  const loadSplash = label => `<div class="ar-load" role="status" aria-live="polite">
      <button class="ls-back" aria-label="뒤로"><svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg></button>
      <div class="ls-art" aria-hidden="true">
        <svg class="ls-chart" viewBox="118 52 246 202">
          <rect class="lb lb1" x="143" y="194" width="34" height="53" rx="5"/><rect class="lb lb2" x="203" y="164" width="34" height="83" rx="5"/><rect class="lb lb3" x="262" y="134" width="34" height="113" rx="5"/>
          <polyline class="ll" points="130,168 207,115 258,131 350,68" pathLength="100"/><polyline class="la" points="316,68 350,68 350,102"/>
        </svg>
        <div class="ls-pig"><svg class="lp" viewBox="0 0 255 195" aria-hidden="true"><g fill="#F2CB5B" fill-rule="evenodd"><path class="lg lgb" d="M80.2 188.3 L64.8 188.3 L63.2 188.0 L61.0 186.6 L60.0 185.2 L59.0 183.0 L54.5 169.2 L53.8 167.8 L53.7 161.2 L54.0 160.4 L55.1 160.2 L56.0 160.9 L57.2 161.3 L58.2 162.1 L60.0 162.2 L61.2 163.1 L63.1 163.2 L64.2 164.1 L67.0 164.2 L68.5 165.1 L72.0 165.2 L73.5 166.1 L90.5 166.2 L91.5 166.4 L91.7 167.0 L91.8 168.2 L91.8 172.2 L91.5 173.2 L89.0 176.5 L87.0 180.5 L85.5 184.4 L84.5 186.0 L83.5 187.0 L82.0 187.9 L80.2 188.3Z"/><path class="lg lgf" d="M168.0 188.3 L153.0 188.3 L151.0 188.0 L149.5 187.0 L148.1 185.2 L147.2 183.4 L145.8 179.1 L144.1 176.2 L143.9 174.8 L144.0 169.8 L144.8 169.2 L148.2 169.1 L149.8 168.2 L157.0 168.2 L158.8 167.2 L162.2 167.1 L163.8 166.2 L166.2 166.1 L167.5 165.3 L169.5 165.0 L170.5 164.3 L172.5 164.0 L173.5 163.3 L174.5 163.0 L175.5 162.3 L176.6 162.0 L177.5 161.3 L179.2 161.1 L180.2 160.5 L180.7 160.5 L181.0 161.5 L180.9 166.8 L179.2 169.7 L178.2 172.2 L175.8 179.9 L173.9 183.5 L172.3 186.0 L171.2 186.9 L169.5 187.9 L168.0 188.3Z"/><path class="lpb" d="M154.5 175.1 L143.5 175.1 L142.8 174.9 L140.5 173.3 L138.2 173.1 L133.8 173.2 L131.5 174.1 L129.0 174.2 L109.8 174.2 L108.7 174.0 L107.0 173.2 L98.8 173.0 L95.5 172.2 L89.5 172.2 L88.4 173.0 L87.8 173.2 L78.8 173.2 L78.1 173.0 L77.0 172.2 L71.5 172.1 L70.0 171.2 L66.2 171.1 L65.1 170.2 L63.2 170.1 L62.2 169.3 L60.2 169.1 L59.0 168.2 L57.2 168.1 L56.2 167.3 L55.1 167.0 L54.2 166.3 L53.0 165.8 L51.5 162.5 L48.7 159.2 L45.5 156.4 L43.0 154.8 L39.3 151.2 L36.0 148.9 L24.8 137.8 L24.0 136.6 L21.8 132.5 L21.4 131.2 L20.8 130.5 L20.4 129.2 L19.8 128.5 L19.4 127.2 L18.8 126.5 L17.8 124.0 L17.4 122.2 L14.3 116.0 L11.2 112.1 L3.8 104.5 L2.9 103.2 L1.8 100.5 L0.4 96.0 L0.0 95.4 L0.0 91.3 L1.0 91.2 L1.5 91.4 L2.5 92.2 L3.8 93.8 L6.8 95.8 L8.0 95.9 L9.0 95.8 L10.3 94.8 L11.4 92.0 L11.7 86.0 L12.5 83.5 L12.8 81.2 L12.9 78.2 L14.4 72.8 L14.8 70.2 L18.8 58.7 L20.4 55.5 L22.9 49.5 L27.8 41.2 L31.3 37.2 L34.4 33.0 L38.4 29.0 L43.5 25.3 L47.2 21.9 L53.2 18.0 L56.5 16.3 L60.3 13.8 L70.1 8.8 L72.8 7.8 L81.8 4.8 L84.5 4.4 L89.5 2.9 L93.5 2.5 L96.5 1.6 L105.0 1.4 L110.2 -0.0 L127.2 -0.0 L128.2 0.4 L132.5 1.5 L140.0 1.7 L142.0 2.4 L147.8 3.7 L157.0 6.8 L180.2 18.5 L183.5 19.6 L185.2 19.4 L187.8 18.5 L191.8 16.4 L195.6 13.8 L205.8 8.6 L207.8 8.0 L208.8 8.0 L210.6 8.8 L211.8 10.0 L213.0 12.5 L213.6 15.2 L213.6 18.5 L213.0 22.0 L212.1 24.8 L211.9 29.5 L211.2 31.8 L210.5 35.0 L210.7 36.8 L211.5 39.2 L214.0 42.5 L219.8 48.3 L222.0 51.4 L224.8 55.8 L229.5 65.2 L231.5 68.8 L235.2 72.5 L236.5 73.5 L243.5 77.1 L249.3 81.0 L253.3 85.0 L254.8 87.2 L254.8 99.9 L253.6 103.5 L253.1 107.8 L252.4 109.8 L252.0 112.2 L250.5 117.5 L250.0 120.2 L249.0 122.2 L248.0 123.7 L244.0 127.7 L242.8 128.6 L235.5 132.2 L233.8 133.6 L232.5 134.2 L230.8 135.6 L229.5 136.2 L227.6 137.8 L226.5 138.2 L224.6 139.8 L223.5 140.2 L221.8 141.6 L220.5 142.2 L215.6 145.8 L214.5 146.2 L212.6 147.8 L211.4 148.2 L209.6 149.8 L206.4 151.2 L201.2 154.8 L194.5 158.2 L190.5 160.9 L185.2 163.3 L180.6 167.0 L179.5 167.3 L178.5 168.1 L176.5 168.3 L175.6 169.0 L174.5 169.3 L173.5 170.1 L171.6 170.2 L170.5 171.1 L168.5 171.3 L167.5 172.1 L165.5 172.3 L164.5 173.1 L161.6 173.2 L160.2 174.1 L155.8 174.2 L154.5 175.1Z M70.2 35.0 L72.8 34.4 L81.8 29.9 L93.8 25.9 L97.2 24.8 L100.5 24.5 L106.8 22.9 L124.2 22.9 L130.5 24.5 L134.0 24.8 L136.0 25.5 L141.8 26.8 L145.0 27.9 L150.9 30.5 L154.8 31.8 L156.2 32.6 L159.8 33.7 L161.8 33.3 L163.5 32.5 L164.8 31.5 L165.9 29.5 L166.7 27.2 L166.7 26.0 L165.8 23.0 L164.8 21.8 L163.5 20.8 L153.6 15.8 L148.2 13.7 L132.5 9.9 L128.0 9.8 L122.8 8.5 L110.5 8.5 L104.5 9.8 L100.2 9.9 L97.0 10.6 L94.8 11.3 L92.2 11.7 L90.5 12.3 L85.0 13.6 L81.7 15.2 L79.9 15.8 L75.1 17.8 L70.0 20.7 L66.8 22.8 L64.8 24.7 L63.8 26.2 L63.4 28.2 L63.9 30.8 L64.8 32.3 L65.8 33.5 L67.2 34.6 L69.2 35.0 L70.2 35.0Z M213.5 82.8 L215.8 81.5 L217.0 79.8 L217.3 77.2 L217.0 74.8 L215.9 73.0 L214.2 71.9 L211.8 71.6 L209.0 72.0 L207.0 73.2 L205.3 75.2 L204.9 77.2 L205.2 79.0 L206.2 80.5 L207.2 81.5 L209.2 82.6 L211.0 82.9 L213.5 82.8Z"/></g></svg></div>
        <div class="ls-ground"></div>
      </div>
      <div class="ar-bar"><i></i></div><b class="num">0%</b><small>${label}</small></div>`;
  // 최근 기록·전체 기록에는 입금·출금을 뺌 (가계부 투자 계좌 화면에 모두 있음)
  const noFlow = t => t['구분'] !== '입금' && t['구분'] !== '출금';
  // 거래 날짜 순 (같은 날이면 나중에 입력한 것이 위). 전체 기록과 같은 순서
  const byTradeDate = (a, b) => String(b['날짜']).localeCompare(String(a['날짜'])) || (b._r || 0) - (a._r || 0);
  const recentTrades = () => (state.data ? state.data.trades.filter(noFlow).sort(byTradeDate) : []);
  // 거래기록 한 줄 (최근 기록 · 전체 기록 공통)
  const tradeRowHtml = (t, i) => `
          <button class="trade tr-btn" data-ti="${i}">
            <span><span class="tr-t"><span class="tag ${t['구분'] === '매수' ? 'buy' : t['구분'] === '매도' ? 'sell' : ''}">${esc(t['구분'])}</span><span class="tr-n">${esc(t['세부종목'] || t['자산'])}${t['수량'] ? ` ${esc(t['수량'])}주` : ''}${t['연결'] ? ' <span class="tag hh-link">가계부</span>' : ''}</span></span>
              <small>${fmtDate(new Date(t['날짜']))}${t['입력자'] ? ` · ${esc(t['입력자'])}` : ''}${t['메모'] ? ` · ${esc(t['메모'])}` : ''}</small></span>
            <span class="num" style="text-align:right">${won(num(t['금액(원)']))}${isNum(t['실현손익(원)']) && t['실현손익(원)'] !== '' ? `<br><small class="${cls(num(t['실현손익(원)']))}">${signWon(num(t['실현손익(원)']))}</small>` : ''}</span>
          </button>`;

  /* ───────────── 전체 기록 (2026-11-06): 거래기록 전부를 연도 · 월별로. 화면을 열 때 서버에서 불러옴 ───────────── */
  const REC_FILTER = { all: '전체', buy: '매수', sell: '매도', etc: '비용' };   // 입금·출금은 빼고 보여 줌 (가계부 투자 계좌 화면에 모두 있음). '비용'에는 예전 '수정'(기타 손익) 기록도 함께
  const recMatch = (f, t) => { const ty = t['구분']; return f === 'all' || (f === 'buy' && ty === '매수') || (f === 'sell' && ty === '매도') || (f === 'flow' && (ty === '입금' || ty === '출금')) || (f === 'etc' && !['매수', '매도', '입금', '출금'].includes(ty)); };
  let allRecRefresh = null;
  function openAllRecords() {
    const push = window.DH.hhPushPage;
    if (!push) { toast('잠시 뒤 다시 누르십시오', true); return; }
    const st = { list: null, year: '', f: 'all', partial: false };
    let pg = null;
    const draw = () => {
      if (!pg) return;
      const body = $('.hh-pbody', pg);
      if (!st.list) {
        body.innerHTML = loadSplash('전체 기록을 불러오는 중');
        on2($('.ls-back', body), () => history.back());
        startLoadBar(body);
        return;
      }
      const years = [...new Set(st.list.map(t => String(t['날짜']).slice(0, 4)))].sort().reverse();
      if (!years.includes(st.year)) st.year = years[0] || '';
      const inYear = st.list.filter(t => String(t['날짜']).slice(0, 4) === st.year && recMatch(st.f, t));
      const months = [...new Set(inYear.map(t => String(t['날짜']).slice(5, 7)))].sort().reverse();
      const sum = (l, ty) => l.filter(t => t['구분'] === ty).reduce((a, t) => a + num(t['금액(원)']), 0);
      body.innerHTML = `
        ${st.partial ? '<p class="note ar-note">Code.gs를 새 버전으로 배포하면 전체 기록이 보입니다. 지금은 최근 200건만 보입니다.</p>' : ''}
        <div class="ar-years">${years.map(y => `<button type="button" data-ry="${y}" class="${y === st.year ? 'on' : ''}">${y}년</button>`).join('')}</div>
        <div class="seg ar-filter" role="group">${Object.keys(REC_FILTER).map(k => `<button type="button" data-rf="${k}" class="${st.f === k ? 'on' : ''}">${REC_FILTER[k]}</button>`).join('')}</div>
        ${months.length ? months.map(m => {
          const l = inYear.filter(t => String(t['날짜']).slice(5, 7) === m), b = sum(l, '매수'), s2 = sum(l, '매도');
          return `<section class="card ar-month"><div class="ar-mh"><b>${Number(m)}월</b><span>${l.length}건${b ? ` · 매수 ${won(b)}` : ''}${s2 ? ` · 매도 ${won(s2)}` : ''}</span></div>
            ${l.map(t => tradeRowHtml(t, st.list.indexOf(t))).join('')}</section>`;
        }).join('') : `<p class="empty">${st.year ? `${st.year}년에 ${st.f === 'all' ? '' : `${REC_FILTER[st.f]} `}기록이 없습니다.` : '기록이 없습니다.'}</p>`}`;
      $$('[data-ry]', body).forEach(b => b.onclick = () => { st.year = b.dataset.ry; draw(); });
      $$('[data-rf]', body).forEach(b => b.onclick = () => { st.f = b.dataset.rf; draw(); });
      $$('.tr-btn', body).forEach(b => b.onclick = () => { const t = st.list[Number(b.dataset.ti)]; if (t) openTrade(t); });
    };
    // 불러오기 막대: 서버가 진행률을 알려 주지 않아서 지난번 걸린 시간을 기준으로 채움 (끝나면 100%)
    let barTimer = null, barT0 = 0;
    const expectMs = () => { const v = Number(store.get('dh_allrec_ms')); return v > 300 && v < 30000 ? v : 2500; };
    const startLoadBar = root => {
      clearInterval(barTimer); barT0 = Date.now();
      const bar = $('.ar-bar i', root), pct = $('.ar-load b', root), ex = expectMs();
      const tick = () => { const p = Math.min(95, Math.round(95 * (1 - Math.exp(-2.2 * (Date.now() - barT0) / ex)))); if (bar) bar.style.width = `${p}%`; if (pct) pct.textContent = `${p}%`; };
      tick(); barTimer = setInterval(tick, 80);
    };
    const finishLoadBar = async () => {
      clearInterval(barTimer);
      if (!pg) return;
      const bar = $('.ar-bar i', pg), pct = $('.ar-load b', pg);
      if (bar) { bar.style.width = '100%'; if (pct) pct.textContent = '100%'; await new Promise(r => setTimeout(r, 220)); }
      if (barT0) store.set('dh_allrec_ms', String(Date.now() - barT0));
    };
    const fetchAll = async () => {
      if (st.list) { st.list = null; draw(); }   // 다시 불러올 때도 막대 표시
      try {
        const j = await api('tradesAll');
        st.list = (j.trades || []); st.partial = false;
      } catch (e) {
        if (e.code === 'auth') { logout('비밀번호를 다시 입력하십시오.'); return; }
        st.list = state.data ? state.data.trades.slice().reverse() : []; st.partial = true;   // 서버가 아직 예전 버전
      }
      st.list = st.list.filter(noFlow);
      st.list.sort(byTradeDate);
      await finishLoadBar();
      draw();
    };
    pg = push({ title: '전체 기록', body: '', cls: 'ar-page', onMount: p => { pg = p; draw(); }, onClose: () => { allRecRefresh = null; clearInterval(barTimer); } });
    allRecRefresh = fetchAll;
    fetchAll();
  }

  function openTrade(t) {
    const type = t['구분'], linked = !!String(t['연결'] || '').trim(), trade = type === '매수' || type === '매도';
    const locked = String(t['날짜'] || '').slice(0, 10) < '2026-11-01';   // 증권사 기준 출발점 전 기록 (Code.gs INV_BASE_DATE)
    const editable = !linked && !locked && ['매수', '매도', '입금', '출금'].includes(type);
    const rows = [
      ['종목', t['세부종목'] && t['세부종목'] !== t['자산'] ? `${t['자산']} · ${t['세부종목']}` : t['자산']],
      ['날짜', fmtDate(new Date(t['날짜']))],
      trade ? ['수량 · 단가', `${num(t['수량']).toLocaleString('ko-KR', { maximumFractionDigits: 8 })} × ${t['통화'] === 'USD' ? '$' : ''}${num(t['단가']).toLocaleString('ko-KR', { maximumFractionDigits: 4 })}${t['통화'] === 'USD' ? '' : '원'}`] : null,
      ['금액', won(num(t['금액(원)']))],
      isNum(t['실현손익(원)']) && t['실현손익(원)'] !== '' ? ['손익', signWon(num(t['실현손익(원)']))] : null,
      t['메모'] ? ['메모', t['메모']] : null,
      t['입력자'] ? ['입력자', t['입력자']] : null,
    ].filter(Boolean);
    const acts = locked && !linked
      ? `<p class="note ask-note">🔒 11월 1일 이전 기록은 수정·삭제할 수 없습니다.<br>증권사 기준으로 맞춘 원금이 틀어지기 때문입니다.<br>숫자가 다르면 '수정' 탭에서 지금 값으로 맞추십시오.</p>
         <div class="sheet-actions"><button class="btn" data-close>닫기</button></div>`
      : linked
      ? `<p class="note ask-note">가계부 내역과 연결된 기록입니다.<br>가계부 내역에서 고치거나 지우면 함께 바뀝니다.</p>
         <div class="sheet-actions two"><button class="btn" data-close>닫기</button><button class="btn primary" id="tdHh">가계부 내역 열기</button></div>`
      : `<div class="sheet-actions ${editable ? 'two' : ''}"><button class="btn danger-line" id="tdDel">삭제</button>${editable ? '<button class="btn primary" id="tdEdit">수정</button>' : ''}</div>
         <div class="sheet-actions"><button class="btn" data-close>닫기</button></div>`;
    openSheet(`<div class="ask td-box"><h2 id="sheetTitle">${esc(type)} 기록</h2>
      <dl class="td-kv">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>${acts}</div>`, 'pop');
    const hh = $('#tdHh'); if (hh) hh.onclick = () => { closeSheet(); if (!(window.DH.hhOpenTx && window.DH.hhOpenTx(String(t['연결']).trim()))) toast('가계부를 한 번 연 뒤 다시 누르십시오', true); };
    const del = $('#tdDel'); if (del) del.onclick = () => {
      openSheet(`<div class="ask"><h2 id="sheetTitle">이 기록을 지울까요?</h2><p class="note ask-note">${esc(t['세부종목'] || t['자산'])} ${esc(type)} ${won(num(t['금액(원)']))}<br>보유현황(수량·원금·예수금)도 기록 전으로 되돌립니다.</p>
        <div class="sheet-actions two"><button class="btn" data-close>취소</button><button class="btn danger" id="tdDelOk">삭제</button></div></div>`, 'pop');
      $('#tdDelOk').onclick = () => runTrade('tradeDel', { r: t._r, sig: tradeSig(t) }, $('#tdDelOk'));
    };
    const ed = $('#tdEdit'); if (ed) ed.onclick = () => editTrade(t);
  }
  // keep: 달력을 열었다 돌아올 때 적어 둔 값 (달력도 같은 팝업 창을 써서, 열면 수정 창 내용이 사라짐)
  function editTrade(t, keep) {
    const type = t['구분'], trade = type === '매수' || type === '매도', usd = t['통화'] === 'USD';
    const d0 = String(t['날짜']).slice(0, 10), tm0 = String(t['날짜']).slice(11, 19) || '12:00:00';
    const amt0 = Math.round(num(t['금액(원)'])), q0 = num(t['수량']), p0 = num(t['단가']);
    const decTxt = v => (v ? v.toLocaleString('ko-KR', { maximumFractionDigits: 8 }) : '');
    const kv = (k, v) => esc(keep && keep[k] !== undefined ? keep[k] : v);
    openSheet(`<div class="ask td-box"><h2 id="sheetTitle">${esc(t['세부종목'] || t['자산'])} ${esc(type)} 수정</h2>
      <div class="form td-form">
        ${trade ? `<div class="two">
          <label class="field"><span>수량</span><input id="tdQty" class="dec" type="text" inputmode="decimal" autocomplete="off" value="${kv('qty', decTxt(q0))}"></label>
          <label class="field"><span>단가 (${usd ? '달러' : '원'})</span><input id="tdPrice" class="dec" type="text" inputmode="decimal" autocomplete="off" value="${kv('price', decTxt(p0))}"></label></div>` : ''}
        <label class="field"><span>${trade ? '실제 원화 금액' : '금액(원)'}</span><input id="tdKrw" class="money" type="text" inputmode="numeric" autocomplete="off" value="${kv('krw', amt0.toLocaleString('ko-KR'))}"></label>
        ${trade ? '<p class="help">수량·단가를 바꾸고 원화 금액을 그대로 두면 새로 계산합니다.</p>' : ''}
        <div class="two">
          <label class="field"><span>날짜</span><input id="tdDate" type="date" data-ownpick="1" value="${kv('date', d0)}"></label>
          <label class="field"><span>메모</span><input id="tdMemo" value="${kv('memo', t['메모'] || '')}" placeholder="선택"></label>
        </div>
        <p class="form-error" id="tdErr" role="alert"></p>
      </div>
      <div class="sheet-actions two"><button class="btn" data-close>취소</button><button class="btn primary" id="tdSave">저장</button></div></div>`, 'pop');
    bindMoney($('#sheetBody'));
    $('#tdDate').addEventListener('click', async ev => {
      ev.preventDefault(); ev.stopPropagation();
      const v0 = { qty: $('#tdQty') ? $('#tdQty').value : undefined, price: $('#tdPrice') ? $('#tdPrice').value : undefined, krw: $('#tdKrw').value, date: $('#tdDate').value, memo: $('#tdMemo').value };
      const pick = window.DH.hhPickDate;
      if (!pick) return;
      const v = await pick(v0.date);
      setTimeout(() => editTrade(t, { ...v0, date: v || v0.date }), 0);   // 달력이 닫힌 뒤 수정 창을 다시 엶
    });
    $('#tdSave').onclick = () => {
      const err = $('#tdErr'); err.textContent = '';
      const krw = Number(String($('#tdKrw').value).replace(/,/g, ''));
      const tr = { date: `${$('#tdDate').value || d0}T${tm0}+09:00`, memo: $('#tdMemo').value.trim() };
      if (trade) {
        tr.qty = num($('#tdQty').value); tr.price = num($('#tdPrice').value);
        if (!(tr.qty > 0) || !(tr.price > 0)) { err.textContent = '수량과 단가를 입력하십시오.'; return; }
        const changed = Math.abs(tr.qty - q0) > 1e-12 || Math.abs(tr.price - p0) > 1e-12;
        tr.amountKrw = changed && krw === amt0 ? '' : krw;
        if (tr.amountKrw !== '' && !(tr.amountKrw > 0)) { err.textContent = '원화 금액을 확인하십시오.'; return; }
      } else {
        if (!(krw > 0)) { err.textContent = '금액을 입력하십시오.'; return; }
        tr.amountKrw = krw;
      }
      runTrade('tradeEdit', { r: t._r, sig: tradeSig(t), trade: tr }, $('#tdSave'));
    };
  }
  async function runTrade(action, extra, btn) {
    if (btn) { btn.disabled = true; btn.textContent = '처리 중…'; }
    spin(true);
    try {
      const j = await api(action, extra);
      closeSheet(); toast(j.message || '완료했습니다');
      await load({ quiet: true });
      if (allRecRefresh) allRecRefresh();   // 전체 기록 화면이 열려 있으면 다시 불러옴
    } catch (e) {
      toast(e.message, true);
      if (btn) { btn.disabled = false; btn.textContent = action === 'tradeDel' ? '삭제' : '저장'; }
    } finally { spin(false); }
  }

  async function submitForm() {
    const F = state.form, D = state.data;
    const err = $('#fErr'); err.textContent = '';
    const btn = $('#fSubmit');
    let payload, action;
    const base = () => ({ type: F.type, by: store.get(LS.name) || '', memo: $('#fMemo').value.trim(), date: `${$('#fDate').value}T${new Date().toTimeString().slice(0, 8)}+09:00` });
    if (F.type === '금액 수정' && $('#fxQty')) {
      const row = findRow($('#fManual').value);
      if (!row) { err.textContent = '수정할 항목을 선택하십시오.'; return; }
      const fix = {}; const q = $('#fxQty').value.replace(/,/g, '').trim(), a = $('#fxAvg').value.replace(/,/g, '').trim(), c = String($('#fxCost').value).replace(/,/g, '').trim();
      if (q !== '') fix.qty = Number(q); if (a !== '') fix.avg = Number(a); if (c !== '') fix.cost = Number(c);
      const px = $('#fxPrice') ? $('#fxPrice').value.replace(/,/g, '').trim() : '';
      if (px !== '') { fix.price = Number(px); if (!(fix.price > 0)) { err.textContent = '현재가를 올바르게 입력하십시오.'; return; } }
      const nc = $('#fxCur').value, na = $('#fxAsset').value.trim();
      if (nc !== (row.cur || 'KRW')) { fix.cur = nc; if (!('avg' in fix)) { err.textContent = `통화를 바꾸면 평단가도 ${nc === 'USD' ? '달러' : '원화'}로 다시 넣으십시오.`; return; } }
      if (na && na !== row.asset) fix.asset = na;
      if (!Object.keys(fix).length) { err.textContent = '바꿀 값을 하나 이상 입력하십시오.'; return; }
      if (['qty', 'avg', 'cost'].some(k => k in fix && (!Number.isFinite(fix[k]) || fix[k] < 0))) { err.textContent = '숫자를 올바르게 입력하십시오.'; return; }
      action = 'manual';
      payload = { manual: { asset: row.asset, sub: row.sub, fix } };
    } else if (F.type === '금액 수정') {
      const row = findRow($('#fManual').value);
      const v = String($('#fValue').value).replace(/,/g, '');
      if (!row) { err.textContent = '수정할 항목을 선택하십시오.'; return; }
      if (v === '' || !Number.isFinite(Number(v))) { err.textContent = '금액을 입력하십시오.'; return; }
      action = 'manual';
      payload = { manual: row.cur === 'USD' ? { asset: row.asset, sub: row.sub, usd: Number(v) } : { asset: row.asset, sub: row.sub, value: Number(v), pnl: isAdjCash(row) && F.pnl !== false, by: store.get(LS.name) || '' } };
    } else if (F.type === '입금' || F.type === '출금') {
      const t = { ...base(), asset: $('#fCash').value, amountKrw: Number(String($('#fKrw').value).replace(/,/g, '')) };
      if (!(t.amountKrw > 0)) { err.textContent = '금액을 입력하십시오.'; return; }
      action = 'trade'; payload = { trade: t };
    } else {
      const t = base();
      const krw = String($('#fKrw').value).replace(/,/g, '');
      if (krw !== '') t.amountKrw = Number(krw);
      t.qty = num($('#fQty').value); t.price = num($('#fPrice').value);
      // 달러 종목을 원화로 산 경우: 평단은 환율로 달러 환산, 원화 금액을 비우면 수량 × 원화 단가
      const usdRow = findRow(F.key)?.cur === 'USD';
      if (usdRow && pcurOf(F) === 'KRW' && t.price > 0) { if (!(t.amountKrw > 0)) t.amountKrw = Math.round(t.qty * t.price); t.price = Math.round(t.price / D.rate * 10000) / 10000; }
      if (!(t.qty > 0)) { err.textContent = '수량을 입력하십시오.'; return; }
      if (!(t.price > 0)) { err.textContent = '단가를 입력하십시오.'; return; }
      {
        const row = findRow(F.key);
        if (!row) { err.textContent = '종목을 선택하십시오.'; return; }
        t.asset = row.asset; t.sub = row.sub;
        if (F.type === '매도' && t.qty > row.qty + 1e-9) { err.textContent = `보유 수량(${row.qty})보다 많이 매도할 수 없습니다.`; return; }
      }
      action = 'trade'; payload = { trade: t };
    }
    btn.disabled = true; btn.textContent = '저장 중…';
    try {
      const r = await api(action, payload);
      const msg = r.realized !== null && r.realized !== undefined ? `${r.message} (${r.realized >= 0 ? '익절' : '손절'} ${signWon(r.realized)})` : r.message;
      await load({ quiet: true });
      toast(msg);
      // 저장은 됐지만 새 종목 티커로 시세를 못 불러온 경우: 막지 않고 알려만 줌
      if (r.warn) openSheet(`<div class="ask"><h2 id="sheetTitle">시세를 불러오지 못했습니다</h2><p class="note ask-note">${esc(r.warn)}</p><div class="sheet-actions"><button class="btn primary" data-close>확인</button></div></div>`, 'pop');
    } catch (e) {
      if (e.code === 'auth') { logout('비밀번호를 다시 입력하십시오.'); return; }
      err.textContent = e.message;
      btn.disabled = false; btn.textContent = F.type === '금액 수정' ? '저장하기' : `${F.type} 기록하기`;
    }
  }

  /* ───────────── 투자 ↔ 가계부 전환 (오른쪽 위 돼지 아이콘) ───────────── */
  const scrollKey = () => (state.app === 'hh' && window.HH ? window.HH.scrollKey() : `dh_scroll_${state.view}`);
  function setApp(mode, initial = false) {
    if (mode === 'hh' && !window.HH) mode = 'inv';
    if (!initial) sess.set(scrollKey(), Math.round(window.scrollY));
    state.app = mode; store.set('dh_app', mode);
    document.body.classList.toggle('hh-mode', mode === 'hh');
    $('#invTabs').hidden = mode === 'hh'; $('#hhTabs').hidden = mode !== 'hh';
    const sw = $('#appSwitch');
    sw.setAttribute('aria-label', mode === 'hh' ? '투자 화면으로' : '가계부로'); sw.title = mode === 'hh' ? '투자 화면으로' : '가계부로';
    if (mode === 'hh') {
      $$('.view:not(.hh-view)').forEach(v => { v.hidden = true; });
      $('#invFab').hidden = true;
      window.HH.enter();
    } else {
      if (window.HH) window.HH.leave();
      $$('.hh-view').forEach(v => { v.hidden = true; });
      go(state.view, true);
      const y = sessNum(`dh_scroll_${state.view}`);
      requestAnimationFrame(() => window.scrollTo({ top: y }));
      if (!initial && store.get(LS.pw) && Date.now() - state.loadedAt > 120000) load({ quiet: true });
    }
  }

  /* ───────────── 공통 UI ───────────── */
  function go(view, keepY = false) {
    state.view = view; sess.set('dh_view', view);
    if (state.app === 'hh') { $('#invFab').hidden = true; return; }
    $$('.view').forEach(v => { v.hidden = v.id !== `view-${view}`; });
    $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.view === view));
    $('#invFab').hidden = view !== 'assets';
    if (!keepY) window.scrollTo({ top: 0 });
    if (view === 'home') { homePagerApi.align(state.hPage || 0); drawPlan(); }
    if (view === 'years') { fitOneLine($('#view-years')); yPagerApi.align(state.yPage || 0); }
    if (view === 'assets') assetsPagerApi.align(['cost', 'value', 'ret'].indexOf(state.sort));
    if (view === 'record') recPagerApi.align(state.rPage || 0);
  }

  function openSheet(html, mode = '') {
    const s = $('#sheet');
    const wasOpen = !s.hidden && s.classList.contains('open');
    $('#sheetBody').innerHTML = html;
    $('.sheet-panel').scrollTop = 0;
    if (wasOpen && s.classList.contains('pop') !== (mode === 'pop')) s.classList.remove('open');
    s.classList.toggle('pop', mode === 'pop');
    s.hidden = false;
    $('.sheet-panel').scrollTop = 0;
    requestAnimationFrame(() => { $('.sheet-panel').scrollTop = 0; s.classList.add('open'); });
  }
  function closeSheet() {
    const s = $('#sheet');
    s.classList.remove('open');
    setTimeout(() => { if (!s.classList.contains('open')) s.hidden = true; }, 240);   // 그사이 새 창이 열렸으면 숨기지 않음
  }

  let toastTimer;
  function toast(msg, error = false) {
    const t = $('#toast');
    t.textContent = msg; t.classList.toggle('error', error); t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), error ? 4200 : 2400);
  }

  const todayStr = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
  const fmtDate = d => Number.isNaN(d?.getTime?.()) ? '' : `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;

  function openMenu() {
    const name = store.get(LS.name) || '';
    openSheet(`
      <h2 id="sheetTitle">설정</h2>
      <p class="kind">${name ? `${esc(name)} 님으로 사용 중` : ''}</p>
      <button class="menu-item" id="mName">사용자 바꾸기</button>
      <button class="menu-item" id="mLogout">로그아웃 (이 기기에서 비밀번호 지우기)</button>
      <p class="note">숫자는 구글 시트에서 직접 고쳐도 됩니다.<br>수정 후 새로고침을 누르면 반영됩니다.</p>`);
    $('#mName').onclick = () => { closeSheet(); showLogin('', true); };
    $('#mLogout').onclick = () => { closeSheet(); logout(); };
  }

  /* ───────────── 로그인 ───────────── */
  function showLogin(msg = '', keepPw = false) {
    $('#app').hidden = true; $('#login').hidden = false;
    $('#loginError').textContent = msg;
    const name = store.get(LS.name);
    $$('#nameChips .chip').forEach(c => c.classList.toggle('on', c.dataset.name === name));
    if (keepPw && store.get(LS.pw)) $('#pwInput').value = store.get(LS.pw);
  }

  function logout(msg = '') {
    store.del(LS.pw); store.del(LS.cache);
    if (window.HH) { window.HH.leave(); window.HH.clear(); }
    document.body.classList.remove('hh-mode');
    state.data = null;
    $('#pwInput').value = '';
    showLogin(msg);
  }

  function startApp() {
    $('#login').hidden = true; $('#app').hidden = false;
    const cached = store.get(LS.cache);
    if (cached && !state.data) {
      try { state.data = prepare(JSON.parse(cached)); render(); } catch { /* 캐시 손상 무시 */ }
    }
    if (!state.data) $('#view-home').innerHTML = '<div class="skeleton"></div><div class="skeleton" style="height:380px"></div>';
    if (state.app === 'hh' && window.HH) { setApp('hh', true); return; }   // 가계부 데이터는 HH가 불러옴
    setApp('inv', true);
    const sy = sessNum(`dh_scroll_${state.view}`);
    pendingScroll = sy;
    requestAnimationFrame(() => requestAnimationFrame(() => window.scrollTo({ top: sy })));
    load({ quiet: true });
  }

  /* ── 숫자 가리기 (다른 사람에게 화면을 보여줄 때) ── */
  const MASK_RES = [
    /[+\-−]?\$\s?\d[\d,.]*/g,                                // 달러 금액 (US$ 584.92 포함)
    /[+\-−]?\d[\d,.]*(?=\s*(?:억|만|원|%|%p|주))/g,            // 단위가 붙은 숫자
    /[+\-−]?\d{1,3}(?:,\d{3})+(?:\.\d+)?/g,                   // 콤마 숫자
  ];
  function maskText(t) { let out = t; MASK_RES.forEach(re => { out = out.replace(re, '•••'); }); return out; }
  function maskNode(root) {
    if (!document.body.classList.contains('masked') || !root) return;
    const walk = document.createTreeWalker(root.nodeType === 3 ? root.parentNode : root, NodeFilter.SHOW_TEXT);
    let n; const todo = [];
    while ((n = walk.nextNode())) { if (/\d/.test(n.nodeValue)) todo.push(n); }
    todo.forEach(t => { const v = maskText(t.nodeValue); if (v !== t.nodeValue) t.nodeValue = v; });
  }
  let maskObs = null;
  function setMask(on, silent = false) {
    document.body.classList.toggle('masked', on);
    store.set('dh_mask', on ? '1' : '0');
    const b = $('#maskBtn'); if (b) { b.setAttribute('aria-pressed', String(on)); b.setAttribute('aria-label', on ? '숫자 보이기' : '숫자 가리기'); }
    if (on) {
      maskNode(document.body);
      if (!maskObs) {
        maskObs = new MutationObserver(ms => ms.forEach(m => {
          if (m.type === 'characterData') maskNode(m.target);
          m.addedNodes.forEach(x => maskNode(x));
        }));
        maskObs.observe(document.body, { childList: true, subtree: true, characterData: true });
      }
      if (!silent) toast('숫자를 가렸습니다.\n눈 아이콘을 다시 누르면 보입니다.');
    } else {
      if (maskObs) { maskObs.disconnect(); maskObs = null; }
      if (!silent) { closeSheet(); const y = window.scrollY; render(); window.scrollTo({ top: y }); }
    }
  }

  function bind() {
    $$('#nameChips .chip').forEach(c => c.onclick = () => {
      $$('#nameChips .chip').forEach(x => x.classList.toggle('on', x === c));
    });
    $('#loginForm').addEventListener('submit', async e => {
      e.preventDefault();
      const pw = $('#pwInput').value.trim();
      const chosen = $('#nameChips .chip.on');
      if (!chosen) { $('#loginError').textContent = '사용자를 선택하십시오.'; return; }
      if (!pw) { $('#loginError').textContent = '비밀번호를 입력하십시오.'; return; }
      const btn = $('#loginBtn');
      btn.disabled = true; btn.textContent = '확인 중…';
      store.set(LS.pw, pw); store.set(LS.name, chosen.dataset.name);
      try {
        const j = await api('data');
        state.data = prepare(j.data);
        store.set(LS.cache, JSON.stringify(j.data));
        $('#login').hidden = true; $('#app').hidden = false;
        state.loadedAt = Date.now();
        render(); setApp(state.app, true);
      } catch (err) {
        if (err.code === 'auth') store.del(LS.pw);
        $('#loginError').textContent = err.code === 'auth' ? '비밀번호가 틀렸습니다.' : `연결 실패: ${err.message}`;
      } finally {
        btn.disabled = false; btn.textContent = '들어가기';
      }
    });
    $$('.tab').forEach(t => t.onclick = () => go(t.dataset.view));
    $('#refreshBtn').onclick = () => load();
    $('#appSwitch').onclick = () => setApp(state.app === 'hh' ? 'inv' : 'hh');
    $('#invFab').onclick = () => {
      // 보유자산 + 버튼 = 새 자산 추가 (매수 → 새 종목)
      const F = state.form; F.type = '추가·삭제'; F.adMode = 'add'; F.aWhat = 'sub';
      state.rPage = 0; renderRecord(); go('record');
    };
    $('#maskBtn').onclick = () => setMask(!document.body.classList.contains('masked'));
    setMask(store.get('dh_mask') === '1', true);
    $('#menuBtn').onclick = () => { if (state.app === 'hh' && window.HH && window.HH.menu && window.HH.menu()) return; openMenu(); };
    $('#sheet').addEventListener('click', e => { if (e.target.closest('[data-close]')) closeSheet(); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#sheet').hidden) closeSheet(); });
    let rT; window.addEventListener('resize', () => { clearTimeout(rT); rT = setTimeout(() => { if (state.view === 'home') drawPlan(); }, 120); });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') sess.set(scrollKey(), Math.round(window.scrollY));
      if (document.visibilityState !== 'visible' || !store.get(LS.pw) || $('#app').hidden) return;
      if (state.app === 'hh' && window.HH) window.HH.load();
      else if (state.data) load({ quiet: true });
    });
    let sT; window.addEventListener('scroll', () => {
      if (document.documentElement.classList.contains('hh-locked')) return;
      clearTimeout(sT); sT = setTimeout(() => sess.set(scrollKey(), Math.round(window.scrollY)), 150);
    }, { passive: true });
  }

  // 가계부(hh.js)가 쓰는 공용 도구
  window.DH = {
    writeSeq: () => writes.seq, staleSince, afterWrites,
    beginWrite: () => { writes.seq++; writes.pending++; }, endWrite: writeDone,   // 잠시 뒤 저장(공약 버튼 등)도 '저장 중'으로 셈
    invTotal: () => (state.data ? state.data.total : null),
    rate: () => (state.data ? state.data.rate : null),
    ensureInv: () => { if (store.get(LS.pw) && (!state.data || Date.now() - state.loadedAt > 300000)) load({ quiet: true }); },
    household: () => (state.data ? state.data.household : []),
    reloadInv: () => { if (store.get(LS.pw)) load({ quiet: true }); },
    // 가계부 이체와 연결할 투자 앱 계좌·종목
    invOptions: () => {
      const D = state.data; if (!D) return null;
      const acc = [], seen = new Set();
      D.rows.filter(isCashRow).forEach(r => { if (seen.has(r.asset)) return; seen.add(r.asset); acc.push({ asset: r.asset, sub: r.sub, label: r.kind === '현금' ? r.sub : `${r.kind} · ${r.sub}`, cur: r.cur }); });
      const items = D.rows.filter(r => isTradable(r) && !D.cashLinked.includes(r.asset))
        .map(r => ({ asset: r.asset, sub: r.sub, kind: r.kind, cur: r.cur, qty: r.qty, avg: r.avg, price: r.price, unit: qtyUnit(r), label: r.asset !== r.sub && r.asset !== r.kind ? `${r.sub} · ${r.asset}` : r.sub }));
      acc.sort((a, b) => (a.asset === '예수금' ? -1 : b.asset === '예수금' ? 1 : 0));
      // 투자 비용(구독료 등)을 넣을 구성: 구성마다 대표 자산 하나 (실현손익은 자산 → 구성으로 묶임)
      const kinds = [], ks = new Set();
      D.rows.filter(r => r.kind && r.kind !== '현금').forEach(r => {
        if (!ks.has(r.kind)) { ks.add(r.kind); kinds.push({ kind: r.kind, asset: r.asset, sub: r.sub, items: [] }); }
        if (!isCashRow(r)) kinds.find(k => k.kind === r.kind).items.push({ asset: r.asset, sub: r.sub, label: r.asset !== r.sub && r.asset !== r.kind ? `${r.sub} · ${r.asset}` : r.sub });
      });
      // 금·현용주화처럼 금액만 직접 관리하는 항목: 이체로 원금(평가금 함께) 늘리고 줄임
      const manual = D.rows.filter(r => r.asset && !isCashRow(r) && !isTradable(r))
        .map(r => ({ asset: r.asset, sub: r.sub, kind: r.kind, cost: r.cost, label: r.asset !== r.sub && r.asset !== r.kind ? `${r.sub} · ${r.asset}` : r.sub }));
      return { acc, items, kinds, manual };
    },
    // 가계부 '투자 화면으로' → 포트폴리오의 '투자 자산' 쪽
    openInvHome: () => { state.view = 'home'; state.hPage = 1; sess.set('dh_hpage', 1); sess.set('dh_scroll_home', 0); setApp('inv'); homePagerApi.align(1); window.scrollTo({ top: 0 }); },
    $, $$, esc, api, toast, openSheet, closeSheet, store, sess, logout: msg => logout(msg), spin, setApp: m => setApp(m) };

  // hh.js까지 읽힌 뒤 시작
  function boot() {
    bind();
    if (store.get(LS.pw) && store.get(LS.name)) startApp(); else showLogin();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else setTimeout(boot, 0);

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => {
      // 앱으로 돌아올 때마다 새 버전이 있는지 확인
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
    }).catch(() => { /* 오프라인 기능만 없음 */ });
    // 새 버전이 설치되면 한 번 새로고침해서 바로 적용
    let reloaded = false;
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController && !reloaded) { reloaded = true; location.reload(); }
    });
  }
})();
