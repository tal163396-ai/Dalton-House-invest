/**
 * Dalton House 투자 앱 — 데이터 배달원 (Google Apps Script)
 *
 * 하는 일
 *  1) 앱이 비밀번호와 함께 요청하면 시트 데이터를 보내줌
 *  2) 앱에서 입력한 매수·매도·입금·출금을 시트에 기록하고 보유현황을 자동으로 고침
 *  3) 모빅(BMB) 시세를 3시간마다 갱신
 *  4) 매달 말일 자산별 원금·평가금을 '월말평가' 탭에 저장
 *  5) 가계부(수입·지출·이체) 읽기·쓰기, 매월 반복 내역 자동 입력
 *
 * 설치: 시트 상단 메뉴 [Dalton House] → [① 처음 설정] 을 한 번 누르면 끝.
 * 이 파일에는 비밀번호가 들어있지 않습니다 (스크립트 속성에 암호화해 저장).
 */

const TZ = 'Asia/Seoul';

/**
 * 매매할 때 돈이 어디서 나가고 어디로 들어오는지.
 *  internal : 같은 자산 안의 예수금 줄
 *  shared   : 다른 자산(메인 계좌 예수금)과 공유
 *  2026-11-01부터 둘 다 같은 방식: 매수 = 예수금 줄 값·원금 → 종목 줄 원금으로 이동, 매도 = 판 돈 전체가 예수금 줄 값·원금으로.
 *  (증권사 기준: 종목 원금 = 매입금액, 예수금 원금 = 예수금 잔액. 그 전 기록을 지우면 옛 방식과 달라 어긋날 수 있음)
 *  목록에 없는 자산 : 예수금 연결 없음 (매수 = 새 돈 투입)
 */
const CASH = {
  'ISA':        { mode: 'internal', sub: 'ISA 예수금' },
  'TQQQ(나예)': { mode: 'internal', sub: '달러 예수금' },
  'ETHU':       { mode: 'shared', asset: '예수금', sub: '메인 계좌 예수금' },
  'QLD':        { mode: 'shared', asset: '예수금', sub: '메인 계좌 예수금' },
  'SOXL':       { mode: 'shared', asset: '예수금', sub: '메인 계좌 예수금' },
};
/* 새 종목(새 계좌)을 살 때 앱에서 고른 예수금 연결 (2026-11-01). 스크립트 속성 CASH_LINKS = {자산: {asset, sub}}
 *  - 예수금 줄이 같은 자산 안에 있으면 internal, 다른 자산이면 shared 와 같은 방식으로 움직임
 *  - 위 CASH 에 있는 자산은 언제나 CASH 가 우선 */
/* 2026-11-01 이름 바꾸기: '메인 계좌 원화 예수금' → '메인 계좌 예수금'.
 *  보유현황·거래기록·실현손익·가계부의 같은 글자 칸과 CASH_LINKS 를 한 번만 바꿈 (스크립트 속성 RENAMED_MAIN_CASH 로 표시) */
function renameOnce_() {
  const P = PropertiesService.getScriptProperties();
  if (P.getProperty('RENAMED_MAIN_CASH')) return;
  withLock_(() => {
    if (P.getProperty('RENAMED_MAIN_CASH')) return;
    const OLD = '메인 계좌 원화 예수금', NEW = '메인 계좌 예수금', ss = SpreadsheetApp.getActive();
    ['보유현황', '거래기록', '실현손익', '가계부'].forEach(n => {
      const sh = ss.getSheetByName(n); if (!sh || sh.getLastRow() < 1) return;
      const v = sh.getDataRange().getValues();
      v.forEach((row, r) => row.forEach((x, c) => { if (String(x).trim() === OLD) sh.getRange(r + 1, c + 1).setValue(NEW); }));
    });
    const links = cashLinks_();
    Object.keys(links).forEach(a => { if (links[a].sub === OLD) links[a].sub = NEW; });
    P.setProperty('CASH_LINKS', JSON.stringify(links));
    P.setProperty('RENAMED_MAIN_CASH', '1');
  });
}
/* 2026-11-01 메인 계좌 예수금을 달러로: 증권사에 달러로 있으므로 TQQQ(나예) 달러 예수금과 같은 형식
 *  (수량 = 달러, 현재가 1, 평가금 = 달러 × 환율). 원금(원)은 그대로. 스크립트 속성 USD_MAIN_CASH 로 한 번만 */
function usdOnce_() {
  const P = PropertiesService.getScriptProperties();
  if (P.getProperty('USD_MAIN_CASH')) return;
  withLock_(() => {
    if (P.getProperty('USD_MAIN_CASH')) return;
    const t = holdings_(), r = findRow_(t, '예수금', '메인 계좌 예수금');
    if (r >= 0 && String(t.values[r][t.col['통화']]).trim() !== 'USD') {
      const krw = num_(t.values[r][t.col['직접평가(원)']]) || num_(t.values[r][t.col['평가금(원)']]);
      const usd = round_(krw / rate_(), 2);
      const k = t.col['평가금(원)'] + 1;
      t.sh.getRange(2, k, 1, 3).copyTo(t.sh.getRange(r + 1, k, 1, 3));   // 평가금·평가손익·수익률 수식
      setCell_(t, r, '티커', 'USD'); setCell_(t, r, '통화', 'USD'); setCell_(t, r, '수량', usd);
      setCell_(t, r, '현재가', 1); setCell_(t, r, '직접평가(원)', '');
      if ('시세방식' in t.col) setCell_(t, r, '시세방식', '수동(달러 금액)');
    }
    P.setProperty('USD_MAIN_CASH', '1');
  });
}
/* 2026-11-01 증권사 기준 출발점: 이 날짜 전의 투자 기록(앱 거래기록, 가계부 투자 연결)은 고치거나 지우지 못하게 함.
 *  지우면 예전 기록을 지금 계산 방식으로 되돌려 맞춰 둔 원금·예수금이 틀어지기 때문 */
const INV_BASE_DATE = '2026-11-01';
const INV_LOCK_MSG = '11월 1일 이전 기록은 수정·삭제할 수 없습니다. 증권사 기준으로 맞춘 원금이 틀어지기 때문입니다. 숫자가 다르면 수정 탭에서 지금 값으로 맞추십시오.';
const HH_LOCK_MSG = '11월 1일 이전에 투자 앱과 연결된 내역입니다. 금액·투자 연결은 바꾸거나 지울 수 없습니다. 내용·분류·메모만 고칠 수 있습니다.';
const ymd_ = x => (Object.prototype.toString.call(x) === '[object Date]' ? Utilities.formatDate(x, sheetTz_(), 'yyyy-MM-dd') : String(x || '').slice(0, 10));   // 시트 날짜 = 벽시계 시각
const invLocked_ = spec => !!spec && spec.type !== '비용' && ymd_(spec.date) < INV_BASE_DATE;
function cashLinks_() { try { return JSON.parse(PropertiesService.getScriptProperties().getProperty('CASH_LINKS') || '{}'); } catch (e) { return {}; } }
function cashOf_(asset) {
  if (CASH[asset]) return CASH[asset];
  const m = cashLinks_()[asset];
  if (m && m.sub) return m.asset === asset ? { mode: 'internal', sub: m.sub } : { mode: 'shared', asset: m.asset, sub: m.sub };
  return { mode: 'none' };
}
function setCashLink_(asset, link) {
  const all = cashLinks_();
  all[asset] = { asset: String(link.asset || '').trim(), sub: String(link.sub || '').trim() };
  PropertiesService.getScriptProperties().setProperty('CASH_LINKS', JSON.stringify(all));
}

const HCOL = ['자산', '종류', '세부종목', '티커', '통화', '수량', '평단가', '원금(원)', '현재가', '직접평가(원)', '평가금(원)'];

/* ───────────────────────── 시트 메뉴 ───────────────────────── */

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Dalton House')
    .addItem('① 처음 설정 (비밀번호·자동실행)', '처음설정')
    .addSeparator()
    .addItem('모빅 시세 지금 업데이트', '모빅시세_메뉴')
    .addItem('이번 달 월말기록 지금 저장', '이번달기록_메뉴')
    .addItem('지수 비교 탭 만들기', '지수탭_메뉴')
    .addItem('비밀번호 바꾸기', '비밀번호설정')
    .addSeparator()
    .addItem('지금 백업하기 (구글 드라이브)', '백업_메뉴')
    .addToUi();
}

function 처음설정() {
  const ui = SpreadsheetApp.getUi();
  if (!비밀번호설정()) return;

  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('모빅시세업데이트').timeBased().everyHours(3).create();
  ScriptApp.newTrigger('월말기록저장').timeBased().everyDays(1).atHour(23).create();

  let mobick = '';
  try { mobick = `모빅 시세: $${모빅시세업데이트()}`; } catch (e) { mobick = `모빅 시세 실패: ${e.message}`; }

  const tzNote = Session.getScriptTimeZone() === TZ ? '' :
    `\n\n※ 스크립트 시간대가 ${Session.getScriptTimeZone()} 입니다. Apps Script ▸ 프로젝트 설정에서 (GMT+09:00) 서울로 바꿔 주세요.`;
  ui.alert('설정 완료',
    `비밀번호 저장, 자동실행 2개(모빅 3시간마다 / 월말기록 매일 밤 확인) 등록 완료.\n${mobick}\n\n이제 Apps Script에서 [배포 → 새 배포]를 진행하세요.${tzNote}`,
    ui.ButtonSet.OK);
}

function 비밀번호설정() {
  const ui = SpreadsheetApp.getUi();
  const res = ui.prompt('앱 비밀번호', '앱에서 사용할 비밀번호를 입력하세요 (4자 이상).\n두 분이 같은 비밀번호를 씁니다.', ui.ButtonSet.OK_CANCEL);
  if (res.getSelectedButton() !== ui.Button.OK) return false;
  const pw = res.getResponseText().trim();
  if (pw.length < 4) { ui.alert('4자 이상으로 입력해 주세요.'); return false; }
  PropertiesService.getScriptProperties().setProperty('PW_HASH', hash_(pw));
  ui.alert('비밀번호를 저장했습니다.');
  return true;
}

function 모빅시세_메뉴() {
  const ui = SpreadsheetApp.getUi();
  try { ui.alert(`모빅 시세 $${모빅시세업데이트()} 로 갱신했습니다.`); }
  catch (e) { ui.alert(`실패: ${e.message}`); }
}

function 이번달기록_메뉴() {
  const month = Utilities.formatDate(new Date(), TZ, 'yyyy-MM');
  const n = saveSnapshot_(month);
  SpreadsheetApp.getUi().alert(`${month} 월말평가 ${n}줄을 저장했습니다. (같은 달 기록은 덮어씀)`);
}

/* ───────────────────────── 앱 연결 (웹앱) ───────────────────────── */

function doGet() {
  return json_({ ok: true, message: 'Dalton House API 작동 중' });
}

function doPost(e) {
  let req;
  try { req = JSON.parse(e && e.postData ? e.postData.contents : ''); }
  catch (err) { return json_({ ok: false, error: '요청 형식 오류' }); }

  const saved = PropertiesService.getScriptProperties().getProperty('PW_HASH');
  if (!saved) return json_({ ok: false, code: 'setup', error: '시트 메뉴 [Dalton House → 처음 설정]을 먼저 해주세요' });
  if (!req.password || hash_(String(req.password)) !== saved) {
    Utilities.sleep(800);
    return json_({ ok: false, code: 'auth', error: '비밀번호가 틀렸습니다' });
  }

  try {
    switch (req.action) {
      case 'data':   renameOnce_(); usdOnce_(); return json_({ ok: true, data: readAll_() });
      case 'trade':  return json_(withLock_(() => recordTrade_(req.trade)));
      case 'manual': return json_(withLock_(() => setManual_(req.manual)));
      case 'month':  return json_(withLock_(() => saveMonth_(req.month)));
      case 'tradeDel':  return json_(withLock_(() => tradeDel_(req)));
      case 'tradeEdit': return json_(withLock_(() => tradeEdit_(req)));
      case 'holdDel':   return json_(req.dry ? holdDelPlan_(req) : withLock_(() => holdDel_(req)));
      case 'holdAdd':   return json_(withLock_(() => holdAdd_(req)));
      case 'tradesAll': return json_({ ok: true, trades: tradeRows_() });   // 기록 탭 '전체 기록' (앱 처음 불러올 때는 최근 200건만)
      case 'hh':        renameOnce_(); usdOnce_(); return json_({ ok: true, hh: readHH_() });
      case 'hhSave':    return json_(withLock_(() => hhSave_(req)));
      case 'hhDel':     return json_(withLock_(() => hhDel_(req)));
      case 'hhSettings':return json_(withLock_(() => hhSettings_(req)));
      default:       return json_({ ok: false, error: '알 수 없는 요청' });
    }
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

/* ───────────────────────── 데이터 읽기 ───────────────────────── */

function readAll_() {
  return {
    updatedAt: Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm'),
    rate: rate_(),
    cashLinked: Object.keys(CASH).concat(Object.keys(cashLinks_())),
    cashMap: Object.keys(CASH).concat(Object.keys(cashLinks_())).reduce((m, a) => { const c = cashOf_(a); m[a] = { mode: c.mode, sub: c.sub || '' }; return m; }, {}),
    holdings: applyLiveQuotes_(rowsAsObjects_('보유현황', o => !o['자산'] || o['자산'] === '합계')),
    composition: rowsAsObjects_('연도별구성', o => !o['연도']),
    realized: rowsAsObjects_('실현손익', o => !o['날짜']),
    monthly: rowsAsObjects_('월말평가', o => !o['월']),
    trades: tradeRows_().slice(-200),
    index: readIndex_(),
    household: SpreadsheetApp.getActive().getSheetByName('가계부월별') ? rowsAsObjects_('가계부월별', o => !o['연도']) : [],
    hhAuto: hhAutoMonths_(),
    shells: shellsLive_(),
  };
}

/* ───────────────────────── 실시간 시세 (앱 새로고침 때마다) ─────────────────────────
 * 국내 주식·ETF: 네이버 증권 / 이더리움: 업비트 / 모빅: CoinGecko
 * 실패하면 시트(구글 시세) 값을 그대로 사용. 같은 종목은 60초 동안 캐시. */
function applyLiveQuotes_(rows) {
  const cache = CacheService.getScriptCache();
  const jobs = [];
  rows.forEach((o, i) => {
    const tk = String(o['티커'] || '').trim().toUpperCase();
    let m;
    if ((m = tk.match(/^KRX:(\w{6})$/))) jobs.push({ i, key: 'krx_' + m[1], urls: [
      `https://polling.finance.naver.com/api/realtime/domestic/stock/${m[1]}`,
      `https://m.stock.naver.com/api/stock/${m[1]}/basic`], parse: parseNaver_, src: '네이버' });
    else if (tk === 'ETH' && String(o['통화']).trim() === 'KRW') jobs.push({ i, key: 'upbit_eth', urls: ['https://api.upbit.com/v1/ticker?markets=KRW-ETH'],
      parse: t => { const j = JSON.parse(t); return Number(j[0].trade_price); }, src: '업비트' });
    else if (tk === 'BMB') jobs.push({ i, key: 'bmb_usd', urls: ['https://api.coingecko.com/api/v3/simple/price?ids=btcmobick&vs_currencies=usd'],
      parse: t => Number(JSON.parse(t).btcmobick.usd), src: 'CoinGecko' });
  });
  if (!jobs.length) return rows;
  const price = {};
  const need = [];
  jobs.forEach(j => { const c = cache.get(j.key); if (c) price[j.key] = { p: Number(c), src: j.src }; else if (!need.some(n => n.key === j.key)) need.push(j); });
  // 1차 주소들을 한꺼번에 요청, 실패한 것만 2차 주소로
  for (let step = 0; step < 2 && need.length; step++) {
    const batch = need.filter(j => j.urls[step] && !price[j.key]);
    if (!batch.length) break;
    let res = [];
    try { res = UrlFetchApp.fetchAll(batch.map(j => ({ url: j.urls[step], muteHttpExceptions: true, headers: { 'User-Agent': 'Mozilla/5.0' } }))); } catch (e) { res = []; }
    batch.forEach((j, k) => {
      try {
        const r = res[k];
        if (!r || r.getResponseCode() !== 200) return;
        const p = j.parse(r.getContentText());
        if (p > 0) { price[j.key] = { p, src: j.src }; cache.put(j.key, String(p), 60); }
      } catch (e) { /* 다음 주소로 */ }
    });
  }
  let rate = null;
  jobs.forEach(j => {
    const q = price[j.key]; if (!q) return;
    const o = rows[j.i];
    const qty = num_(o['수량']);
    const usd = String(o['통화']).trim() === 'USD';
    if (usd && rate === null) rate = rate_();
    o['현재가'] = q.p;
    o['평가금(원)'] = Math.round(qty * q.p * (usd ? rate : 1));
    o['시세출처'] = q.src + ' 실시간';
  });
  return rows;
}

/** 새 종목 티커 확인: 'ok' | 'bad'(없는 티커) | 'pending'(아직 모름)
 *  국내(KRX:) = 네이버에 바로 물어봄. 해외 = 구글 시세 칸을 최대 3번(약 4초) 다시 읽음 — 처음 몇 초 늦게 들어오는 경우 때문 */
function quoteCheck_(tk, row) {
  const m = tk.match(/^KRX:(\w{6})$/i);
  if (m) {
    try {
      const r = UrlFetchApp.fetch(`https://polling.finance.naver.com/api/realtime/domestic/stock/${m[1]}`, { muteHttpExceptions: true, headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (r.getResponseCode() === 200) return parseNaver_(r.getContentText()) > 0 ? 'ok' : 'bad';
    } catch (e) { /* 아래 구글 시세로 */ }
  }
  for (let i = 0; i < 3; i++) {
    SpreadsheetApp.flush();
    const h = holdings_(), raw = h.values[row] ? h.values[row][h.col['현재가']] : '';
    if (num_(raw) > 0) return 'ok';
    if (/#N\/A|#ERROR|#REF|#VALUE/i.test(String(raw))) return 'bad';
    if (i < 2) Utilities.sleep(1500);
  }
  return 'pending';
}

function parseNaver_(text) {
  const j = JSON.parse(text);
  const d = j.datas ? j.datas[0] : j;
  return Number(String(d.closePrice || d.nv || '').replace(/,/g, ''));
}

/* ───────────────────────── 지수 비교 (누적 수익률 그래프용) ───────────────────────── */

// 지수는 구글 시세가 안정적으로 주는 대표 ETF로 대신함
const INDEX_SERIES = [
  { key: 'kospi',  label: '코스피(KODEX 200)', formula: '=GOOGLEFINANCE("KRX:069500","close",DATE(2023,11,1),TODAY(),"WEEKLY")' },
  { key: 'sp500',  label: 'S&P500(SPY)',       formula: '=GOOGLEFINANCE("SPY","close",DATE(2023,11,1),TODAY(),"WEEKLY")' },
  { key: 'nasdaq', label: '나스닥(QQQ)',        formula: '=GOOGLEFINANCE("QQQ","close",DATE(2023,11,1),TODAY(),"WEEKLY")' },
  { key: 'usdkrw', label: '환율(USD/KRW)',      formula: '=GOOGLEFINANCE("CURRENCY:USDKRW","price",DATE(2023,11,1),TODAY(),"WEEKLY")' },
];

function ensureIndexSheet_() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName('지수');
  if (sh) {
    // 예전 버전(2025-08부터)이면 2023-11부터로 수식 교체
    if (String(sh.getRange(2, 1).getFormula()).indexOf('DATE(2023,11,1)') < 0) {
      INDEX_SERIES.forEach((s, i) => sh.getRange(2, i * 2 + 1).setFormula(s.formula));
      sh.getRange(1, 10).setValue('자동으로 채워지는 탭입니다. 고치지 마세요. (2023-11부터 주간 종가)');
    }
    return sh;
  }
  sh = ss.insertSheet('지수');
  INDEX_SERIES.forEach((s, i) => {
    sh.getRange(1, i * 2 + 1).setValue(s.label).setFontWeight('bold');
    sh.getRange(2, i * 2 + 1).setFormula(s.formula);
  });
  sh.getRange(1, 10).setValue('자동으로 채워지는 탭입니다. 고치지 마세요. (2023-11부터 주간 종가)');
  return sh;
}

function readIndex_() {
  let sh;
  try { sh = ensureIndexSheet_(); } catch (e) { return null; }
  const v = sh.getDataRange().getValues();
  const out = {};
  INDEX_SERIES.forEach((s, i) => {
    const c = i * 2, pts = [];
    for (let r = 1; r < v.length; r++) {
      const d = v[r][c], x = v[r][c + 1];
      if (d instanceof Date && typeof x === 'number' && isFinite(x)) pts.push([Utilities.formatDate(d, sheetTz_(), 'yyyy-MM-dd'), x]);
    }
    out[s.key] = pts;
  });
  return out;
}

function 지수탭_메뉴() {
  ensureIndexSheet_();
  SpreadsheetApp.getUi().alert('지수 탭을 만들었습니다. 몇 초 뒤 숫자가 채워집니다.');
}

/* ───────────────────────── 거래 기록 ───────────────────────── */

/**
 * trade = { date?, asset, sub, type: 매수|매도|입금|출금, qty, price, amountKrw?,
 *           ticker?, currency?, kind?, memo?, by? }
 *  - price 는 그 종목의 통화 기준 (미국 주식은 달러)
 *  - amountKrw 를 주면 원화 금액으로 그대로 사용, 없으면 수량×단가×환율
 */
function recordTrade_(tr) {
  if (!tr) throw new Error('거래 정보가 없습니다');
  const type = String(tr.type || '').trim();
  const asset = String(tr.asset || '').trim();
  const sub = String(tr.sub || tr.asset || '').trim();
  if (!asset) throw new Error('자산을 선택하세요');
  if (['매수', '매도', '입금', '출금'].indexOf(type) < 0) throw new Error('구분은 매수/매도/입금/출금 중 하나여야 합니다');
  const date = tr.date ? new Date(tr.date) : new Date();
  if (isNaN(date.getTime())) throw new Error('날짜 형식이 올바르지 않습니다');

  let t = holdings_();
  const rate = rate_();
  // 새 자산을 처음 살 때 고른 예수금 연결을 먼저 저장 (이미 연결된 자산이면 무시)
  let newLink = null;
  if (type === '매수' && tr.cashLink && tr.cashLink.sub && !CASH[asset] && !cashLinks_()[asset] && findFirstRow_(holdings_(), asset) < 0) {
    newLink = { asset: String(tr.cashLink.asset || '').trim(), sub: String(tr.cashLink.sub).trim() };
    if (findRow_(holdings_(), newLink.asset, newLink.sub) < 0) throw new Error(`예수금 '${newLink.sub}'을 보유현황에서 찾지 못했습니다`);
  }
  const cash = newLink ? { mode: 'shared', asset: newLink.asset, sub: newLink.sub } : cashOf_(asset);
  let realized = null, amountKrw = 0, qty = '', price = '', cur = 'KRW'; let unitTxt = ''; let newRow = -1;

  if (type === '매수' || type === '매도') {
    qty = num_(tr.qty); price = num_(tr.price);
    if (!(qty > 0) || !(price > 0)) throw new Error('수량과 단가를 입력하세요');

    let r = findRow_(t, asset, sub);
    if (r < 0) {
      if (type === '매도') throw new Error(`보유현황에 '${asset} / ${sub}' 줄이 없습니다`);
      r = addHolding_(t, asset, sub, tr);
      t = holdings_();
      newRow = r;
    }
    cur = String(t.values[r][t.col['통화']]).trim() || 'KRW';
    { const kd = String(t.values[r][t.col['종류']]).trim(), tk = String(t.values[r][t.col['티커']]).trim();
      // 2026-11-03 티커 없는 종목: 시세가 없으므로 마지막 거래 단가를 현재가로 (평가금이 0원으로 보이지 않게)
      if (!tk && String(t.values[r][t.col['직접평가(원)']]) === '' && price > 0) setCell_(t, r, '현재가', price);
      unitTxt = kd === '코인' || /^(ETH|BMB|BTC|XRP|SOL|USDT)$/i.test(tk) ? '개' : tk ? '주' : ''; }
    const fx = cur === 'USD' ? rate : 1;
    amountKrw = num_(tr.amountKrw) > 0 ? Math.round(num_(tr.amountKrw)) : Math.round(qty * price * fx);

    const cashRow = resolveCash_(t, cash);
    const oldQty = num_(t.values[r][t.col['수량']]);
    const oldAvg = num_(t.values[r][t.col['평단가']]);
    const oldCost = num_(t.values[r][t.col['원금(원)']]);

    if (type === '매수') {
      setCell_(t, r, '수량', round_(oldQty + qty, 8));
      if (oldAvg > 0 || oldQty === 0) setCell_(t, r, '평단가', round_((oldQty * oldAvg + qty * price) / (oldQty + qty), 4));
      setCell_(t, r, '원금(원)', Math.round(oldCost + amountKrw));   // 2026-11-01: internal 도 종목 줄 원금에 더하고 예수금 줄 원금에서 뺌 (자산 합계는 그대로)
      moveCash_(t, cash, cashRow, -qty * price, -amountKrw, cur, rate);
    } else {
      if (qty > oldQty + 1e-9) throw new Error(`보유 수량(${oldQty})보다 많이 팔 수 없습니다`);
      if (cash.mode === 'internal') {
        if (!(oldAvg > 0)) throw new Error('평단가가 없어 손익을 계산할 수 없습니다. 보유현황에 평단가를 입력해 주세요');
        realized = Math.round((price - oldAvg) * qty * fx);
        setCell_(t, r, '원금(원)', Math.round(oldCost - (amountKrw - realized)));
      } else {
        const basis = oldQty > 0 ? oldCost * qty / oldQty : 0;
        realized = Math.round(amountKrw - basis);
        setCell_(t, r, '원금(원)', Math.round(oldCost - basis));
      }
      setCell_(t, r, '수량', round_(oldQty - qty, 8));
      moveCash_(t, cash, cashRow, qty * price, amountKrw, cur, rate);
    }
  } else {
    amountKrw = Math.round(num_(tr.amountKrw));
    if (!(amountKrw > 0)) throw new Error('금액(원)을 입력하세요');
    const sign = type === '입금' ? 1 : -1;
    if (cash.mode === 'internal' || cash.mode === 'shared') {
      const cashRow = resolveCash_(t, cash);
      moveCash_(t, cash, cashRow, null, sign * amountKrw, 'KRW', rate);   // 예수금 줄의 값·원금이 함께 늘고 줆
    } else {
      const r = findRow_(t, asset, sub) >= 0 ? findRow_(t, asset, sub) : findFirstRow_(t, asset);
      if (r < 0) throw new Error(`보유현황에 '${asset}' 줄이 없습니다`);
      addCost_(t, r, sign * amountKrw);
      // 달러 예수금 줄에 바로 입금·출금 (메인 계좌 예수금): 그날 환율로 달러 수량도 같이 늘고 줆 (2026-12-01 고침: 전에는 원금만 움직임)
      const rowSub = String(t.values[r][t.col['세부종목']] || ''), rowCur = String(t.values[r][t.col['통화']]).trim();
      if (rowCur === 'USD' && /예수금/.test(rowSub)) {
        setCell_(t, r, '수량', round_(num_(t.values[r][t.col['수량']]) + sign * amountKrw / rate, 2));
      } else if (String(t.values[r][t.col['직접평가(원)']]) !== '') {
        setCell_(t, r, '직접평가(원)', Math.round(num_(t.values[r][t.col['직접평가(원)']]) + sign * amountKrw));
      }
    }
  }

  if (newLink) setCashLink_(asset, newLink);   // 매수가 끝난 뒤에 연결 저장 (실패하면 남지 않음)
  if (tr.nolog) return { ok: true, amountKrw, realized };
  appendByHeader_('거래기록', {
    '날짜': kstWall_(date), '자산': asset, '세부종목': sub, '구분': type, '수량': qty, '단가': price,
    '통화': cur, '금액(원)': amountKrw, '실현손익(원)': realized === null ? '' : realized,
    '입력자': tr.by || '', '메모': tr.memo || '', '연결': tr.link || '',
  });

  if (realized !== null) {
    appendRealized_({
      '날짜': kstWall_(date), '자산': asset, '세부종목': sub,
      '내용': `${sub} ${qty}${unitTxt} 매도 ${realized >= 0 ? '익절' : '손절'}`,
      '손익(원)': realized, '구분': realized >= 0 ? '익절' : '손절', '출처': tr.link ? '가계부' : '앱', '메모': tr.memo || '', '연결': tr.link || '',
    });
  }

  // 새 종목을 티커와 함께 만들었으면 시세가 실제로 들어오는지 확인 → 안 들어오면 경고만 (저장은 그대로)
  let warn = '';
  if (newRow >= 0) {
    const tk = String(tr.ticker || '').trim();
    const st = tk ? quoteCheck_(tk, newRow) : 'ok';
    if (st === 'bad') warn = `티커 '${tk}'를 찾지 못했습니다. 저장은 됐지만 시세가 들어오지 않습니다. '수정'에서 티커를 고치십시오.`;
    else if (st === 'pending') warn = `티커 '${tk}'의 시세가 아직 들어오지 않았습니다. 몇 분 뒤 보유자산에서 확인하십시오. 계속 0원이면 '수정'에서 티커를 고치십시오.`;
  }
  return { ok: true, message: `${asset} ${type} 기록 완료`, amountKrw, realized, warn };
}

/** 수동 값 갱신: manual = { asset, sub, value(원) } 또는 달러 예수금이면 { usd } */
/** 실현손익 한 줄 추가 (연도·월 칸은 날짜에서 계산하는 수식) */
function appendRealized_(o) {
  const row = appendByHeader_('실현손익', o);
  const rt = table_('실현손익');
  const A = colLetter_(rt.col['날짜'] + 1);
  if ('연도' in rt.col) rt.sh.getRange(row, rt.col['연도'] + 1).setFormula(`=YEAR(${A}${row})`);
  if ('월' in rt.col) rt.sh.getRange(row, rt.col['월'] + 1).setFormula(`=MONTH(${A}${row})`);
  return row;
}

function setManual_(m) {
  if (!m) throw new Error('값이 없습니다');
  const t = holdings_();
  const r = findRow_(t, String(m.asset || '').trim(), String(m.sub || m.asset || '').trim());
  if (r < 0) throw new Error('보유현황에서 해당 줄을 찾지 못했습니다');
  const cur = String(t.values[r][t.col['통화']]).trim();
  if (m.fix) {
    // 종목 줄 직접 고치기: 수량·평단가·원금(원) 중 보낸 것만
    const f = m.fix, done = [];
    if (f.qty !== undefined && f.qty !== '') { if (!(num_(f.qty) >= 0)) throw new Error('수량이 올바르지 않습니다'); setCell_(t, r, '수량', round_(num_(f.qty), 6)); done.push('수량'); }
    if (f.avg !== undefined && f.avg !== '') { if (!(num_(f.avg) >= 0)) throw new Error('평단가가 올바르지 않습니다'); setCell_(t, r, '평단가', round_(num_(f.avg), 4)); done.push('평단가'); }
    if (f.cost !== undefined && f.cost !== '') { if (!(num_(f.cost) >= 0)) throw new Error('원금이 올바르지 않습니다'); setCell_(t, r, '원금(원)', Math.round(num_(f.cost))); done.push('원금'); }
    if (f.price !== undefined && f.price !== '') {
      // 티커 없는 종목만: 현재가 직접 입력 (시세를 받아올 곳이 없음)
      if (String(t.values[r][t.col['티커']]).trim()) throw new Error('티커가 있는 종목은 현재가가 자동으로 들어옵니다');
      if (!(num_(f.price) > 0)) throw new Error('현재가가 올바르지 않습니다');
      setCell_(t, r, '현재가', round_(num_(f.price), 4)); done.push('현재가');
    }
    if (f.cur === 'USD' || f.cur === 'KRW') { if (f.cur !== cur) { setCell_(t, r, '통화', f.cur); done.push('통화'); } }
    if (f.asset !== undefined && String(f.asset).trim() && String(f.asset).trim() !== String(m.asset).trim()) { setCell_(t, r, '자산', String(f.asset).trim().slice(0, 80)); done.push('자산 이름'); }
    if (!done.length) throw new Error('바꿀 값이 없습니다');
    return { ok: true, message: `${String(m.sub || m.asset)} ${done.join('·')} 저장했습니다` };
  }
  if (cur === 'USD' && m.usd !== undefined) {
    setCell_(t, r, '수량', round_(num_(m.usd), 2));
  } else {
    const v = Math.round(num_(m.value));
    const ca = cashOf_(String(m.asset).trim());
    const isCash = String(t.values[r][t.col['종류']]).trim() === '현금' || (ca.mode === 'internal' && ca.sub === String(m.sub || '').trim());
    const diff = isCash ? v - Math.round(num_(t.values[r][t.col['원금(원)']])) : 0;
    setCell_(t, r, '직접평가(원)', v);
    if (isCash) setCell_(t, r, '원금(원)', v);
    // 예수금 차액을 '기타 손익'으로 실현손익에 남김 (수수료·세금·환차 등) → 자산 성장의 기타 보정이 생기지 않음
    if (isCash && diff && m.pnl) {
      const asset = String(m.asset).trim(), sub = String(m.sub || m.asset).trim(), now = kstWall_(new Date());
      appendByHeader_('거래기록', {
        '날짜': now, '자산': asset, '세부종목': sub, '구분': '수정', '수량': '', '단가': '', '통화': 'KRW', '금액(원)': v, '실현손익(원)': diff,
        '입력자': m.by || '', '메모': '기타 손익', '연결': '',
      });
      appendRealized_({ '날짜': now, '자산': asset, '세부종목': sub, '내용': `${sub} 금액 수정 기타 ${diff >= 0 ? '이익' : '손실'}`, '손익(원)': diff, '구분': '기타', '출처': '앱', '메모': '기타 손익', '연결': '' });
      return { ok: true, message: `저장했습니다 · 차액 ${diff > 0 ? '+' : ''}${diff.toLocaleString('ko-KR')}원을 기타 손익으로 기록` };
    }
  }
  return { ok: true, message: '저장했습니다' };
}

/* ───────────────────────── 종목·자산·분류 삭제 (2026-11-03) ─────────────────────────
 * req = { scope: 'sub' | 'asset' | 'kind', asset, sub, kind, dry }
 * dry = 지우기 전 영향 미리보기 (지울 줄, 원금 합계, 연결된 거래기록·가계부 수, 막는 이유)
 * 막는 경우: '현금' 분류, 다른 자산이 쓰는 공용 예수금, 종목이 남아 있는 계좌의 예수금만 지우기
 * 지워도 거래기록·실현손익·가계부 내역은 기록으로 남음 (그 기록을 나중에 고치거나 지우면 줄을 못 찾아 거절됨) */
function holdDelPlan_(req) {
  const t = holdings_(), scope = String(req.scope || 'sub');
  const A = String(req.asset || '').trim(), S = String(req.sub || '').trim(), K = String(req.kind || '').trim();
  const v = (r, h) => t.values[r][t.col[h]];
  const rows = [];
  for (let r = 1; r < t.values.length; r++) {
    const a = String(v(r, '자산')).trim(), sb = String(v(r, '세부종목')).trim(), k = String(v(r, '종류')).trim();
    if (!a || a === '합계') continue;
    if ((scope === 'sub' && a === A && sb === S) || (scope === 'asset' && a === A) || (scope === 'kind' && k === K)) rows.push(r);
  }
  const blockers = [];
  // 아직 종목이 없는 분류·자산 (추가만 해 둔 것)
  const sh = shells_(), shellAssets = Object.keys(sh.assets).filter(a => findFirstRow_(t, a) < 0 && ((scope === 'asset' && a === A) || (scope === 'kind' && sh.assets[a] === K)));
  const shellKind = scope === 'kind' && sh.kinds.indexOf(K) >= 0;
  if (!rows.length && !shellAssets.length && !shellKind) blockers.push('지울 항목을 찾지 못했습니다. 새로고침 후 다시 하십시오.');
  if (scope === 'kind' && K === '현금') blockers.push("'현금' 분류는 지울 수 없습니다.");
  const gone = new Set(rows.map(r => `${String(v(r, '자산')).trim()}|${String(v(r, '세부종목')).trim()}`));
  const goneAssets = new Set(rows.map(r => String(v(r, '자산')).trim()));
  // 남는 자산들이 쓰는 예수금 줄은 못 지움
  const users = {};
  const assetsLeft = new Set();
  for (let r = 1; r < t.values.length; r++) { const a = String(v(r, '자산')).trim(); if (a && a !== '합계' && !rows.includes(r)) assetsLeft.add(a); }
  const allAssets = new Set([...assetsLeft, ...goneAssets]);
  allAssets.forEach(a => {
    const c = cashOf_(a); if (c.mode === 'none') return;
    const key = `${c.mode === 'internal' ? a : c.asset}|${c.sub}`;
    if (!gone.has(key)) return;
    // 그 자산의 '예수금이 아닌' 줄이 남아 있으면 막음
    const stillUses = c.mode === 'internal'
      ? t.values.some((x, r) => r > 0 && !rows.includes(r) && String(x[t.col['자산']]).trim() === a && String(x[t.col['세부종목']]).trim() !== c.sub)
      : assetsLeft.has(a) && a !== c.asset;
    if (stillUses) (users[key] = users[key] || []).push(a);
  });
  Object.keys(users).forEach(k => blockers.push(`예수금 '${k.split('|')[1]}'은(는) ${users[k].join(', ')}이(가) 쓰고 있어 지울 수 없습니다.`));
  // 연결된 기록 수
  let trades = 0, hh = 0;
  const lt = table_('거래기록');
  for (let r = 1; r < lt.values.length; r++) if (gone.has(`${String(lt.values[r][lt.col['자산']]).trim()}|${String(lt.values[r][lt.col['세부종목']]).trim()}`)) trades++;
  const hs = SpreadsheetApp.getActive().getSheetByName('가계부');
  if (hs && hs.getLastRow() > 1) {
    const hv = hs.getDataRange().getValues(), hh0 = hv[0].map(String), ia = hh0.indexOf('투자계좌'), is = hh0.indexOf('투자종목'), it = hh0.indexOf('투자구분');
    if (ia >= 0) for (let r = 1; r < hv.length; r++) {
      const ty = String(hv[r][it] || '').trim(); if (!ty || ty === '기존') continue;
      const a = String(hv[r][ia]).trim(), sb = String(hv[r][is] || hv[r][ia]).trim();
      if (gone.has(`${a}|${sb}`) || (scope !== 'sub' && goneAssets.has(a))) hh++;
    }
  }
  const list = rows.map(r => ({ asset: String(v(r, '자산')).trim(), sub: String(v(r, '세부종목')).trim(), qty: num_(v(r, '수량')), cost: Math.round(num_(v(r, '원금(원)'))) }));
  return { ok: true, rows: list, shells: shellAssets, shellKind, cost: list.reduce((x, o) => x + o.cost, 0), trades, hh, blockers };
}
function holdDel_(req) {
  const plan = holdDelPlan_(req);
  if (plan.blockers.length) throw new Error(plan.blockers[0]);
  const t = holdings_();
  const keys = new Set(plan.rows.map(o => `${o.asset}|${o.sub}`));
  const del = [];
  for (let r = 1; r < t.values.length; r++) if (keys.has(`${String(t.values[r][t.col['자산']]).trim()}|${String(t.values[r][t.col['세부종목']]).trim()}`)) del.push(r + 1);
  del.sort((a, b) => b - a).forEach(row => t.sh.deleteRow(row));
  // 추가만 해 둔 분류·자산도 지움
  const sh = shells_();
  plan.shells.forEach(a => { delete sh.assets[a]; });
  if (plan.shellKind) sh.kinds = sh.kinds.filter(k => k !== String(req.kind || '').trim());
  if (String(req.scope) === 'kind') { const K = String(req.kind || '').trim(); Object.keys(sh.assets).forEach(a => { if (sh.assets[a] === K) delete sh.assets[a]; }); }
  saveShells_(sh);
  // 자산이 통째로 없어졌으면 예수금 연결(CASH_LINKS)도 정리 (아직 종목 없이 추가만 해 둔 자산은 남김)
  const left = new Set(holdings_().values.slice(1).map(x => String(x[0]).trim()));
  Object.keys(sh.assets).forEach(a => left.add(a));
  const links = cashLinks_(); let changed = false;
  Object.keys(links).forEach(a => { if (!left.has(a)) { delete links[a]; changed = true; } });
  if (changed) PropertiesService.getScriptProperties().setProperty('CASH_LINKS', JSON.stringify(links));
  const n = plan.rows.length, what = n ? `${n}줄을 지웠습니다` : '지웠습니다';
  return { ok: true, message: what, removed: n };
}

/* ───────────────────────── 분류·자산·예수금·종목 추가 (2026-11-03) ─────────────────────────
 * 기록 탭 '추가·삭제 → 추가'. 매수 없이 미리 만들어 둠
 * - 분류·자산은 종목이 생기기 전까지 시트 줄이 없으므로 스크립트 속성 INV_SHELLS = { kinds: [], assets: { 자산: 분류 } } 에 보관
 * - 자산의 예수금 연결은 추가할 때 한 번 정하고 바꾸지 않음 (CASH_LINKS)
 * - 예수금: 그 자산 안에 새 줄 (원화 = 직접평가 0 / 달러 = 수량 0 · 현재가 1). 원금 0에서 시작, 돈은 가계부 이체 '예수금 입금'으로
 * - 종목: 수량 0인 줄. 첫 매수 때 수량·평단·원금이 생김 */
function shells_() {
  try { const o = JSON.parse(PropertiesService.getScriptProperties().getProperty('INV_SHELLS') || '{}'); return { kinds: o.kinds || [], assets: o.assets || {} }; }
  catch (e) { return { kinds: [], assets: {} }; }
}
function saveShells_(sh) { PropertiesService.getScriptProperties().setProperty('INV_SHELLS', JSON.stringify(sh)); }
/** 앱에 보낼 것: 시트에 아직 줄이 없는 분류·자산만 */
function shellsLive_() {
  const sh = shells_(), t = holdings_();
  const kindsInRows = new Set(), assetsInRows = new Set();
  for (let r = 1; r < t.values.length; r++) { const a = String(t.values[r][t.col['자산']]).trim(); if (!a || a === '합계') continue; assetsInRows.add(a); kindsInRows.add(String(t.values[r][t.col['종류']]).trim()); }
  const assets = Object.keys(sh.assets).filter(a => !assetsInRows.has(a)).map(a => ({ asset: a, kind: sh.assets[a] }));
  const kinds = sh.kinds.filter(k => !kindsInRows.has(k) && !assets.some(x => x.kind === k));
  return { kinds, assets };
}
function allKinds_(t) {
  const set = new Set(); for (let r = 1; r < t.values.length; r++) { const k = String(t.values[r][t.col['종류']]).trim(); if (k) set.add(k); }
  const sh = shells_(); sh.kinds.forEach(k => set.add(k)); Object.keys(sh.assets).forEach(a => set.add(sh.assets[a]));
  return set;
}
function kindOfAsset_(t, asset) {
  const r = findFirstRow_(t, asset); if (r >= 0) return String(t.values[r][t.col['종류']]).trim();
  return shells_().assets[asset] || '';
}
function holdAdd_(req) {
  const what = String(req.what || ''), t = holdings_();
  const name = (v, max) => String(v || '').trim().slice(0, max || 60);
  const sh = shells_();
  if (what === 'kind') {
    const k = name(req.kind, 30);
    if (!k) throw new Error('분류 이름을 적으십시오');
    if (k === '현금') throw new Error("'현금'은 예수금 전용 분류입니다");
    if (allKinds_(t).has(k)) throw new Error(`'${k}' 분류가 이미 있습니다`);
    sh.kinds.push(k); saveShells_(sh);
    return { ok: true, message: `분류 '${k}'를 추가했습니다` };
  }
  if (what === 'asset') {
    const k = name(req.kind, 30), a = name(req.asset, 80), link = req.link || {};
    if (!k || !allKinds_(t).has(k)) throw new Error('분류를 고르십시오');
    if (k === '현금') throw new Error("'현금' 분류에는 자산을 추가할 수 없습니다");
    if (!a) throw new Error('자산(계좌) 이름을 적으십시오');
    if (a === '합계' || CASH[a] || findFirstRow_(t, a) >= 0 || sh.assets[a]) throw new Error(`'${a}' 자산이 이미 있습니다`);
    if (link.type === 'shared') {
      const la = name(link.asset, 80), ls = name(link.sub, 60), r = findRow_(t, la, ls);
      if (r < 0 || !/예수금/.test(ls)) throw new Error(`예수금 '${ls}'을 찾지 못했습니다`);
      setCashLink_(a, { asset: la, sub: ls });
    } else if (link.type === 'own') {
      let ls = name(link.sub, 60); const cur = link.cur === 'USD' ? 'USD' : 'KRW';
      if (!ls) throw new Error('예수금 이름을 적으십시오');
      if (!/예수금/.test(ls)) ls = `${ls} 예수금`;   // 앱이 '예수금' 글자로 예수금 줄을 알아봄
      sh.assets[a] = k; saveShells_(sh);
      addCashRow_(t, a, k, ls, cur);
      setCashLink_(a, { asset: a, sub: ls });
      return { ok: true, message: `자산 '${a}'와 '${ls}'를 추가했습니다` };
    } else if (link.type !== 'none') throw new Error('예수금을 고르십시오');
    sh.assets[a] = k; saveShells_(sh);
    return { ok: true, message: `자산 '${a}'를 추가했습니다` };
  }
  if (what === 'cash') {
    const a = name(req.asset, 80), cur = req.cur === 'USD' ? 'USD' : 'KRW';
    let ls = name(req.sub, 60); if (!ls) throw new Error('예수금 이름을 적으십시오'); if (!/예수금/.test(ls)) ls = `${ls} 예수금`;
    const k = kindOfAsset_(t, a);
    if (!a || !k) throw new Error('자산(계좌)을 고르십시오');
    if (k === '현금') throw new Error("'현금' 분류의 예수금은 추가할 수 없습니다");
    if (cashOf_(a).mode !== 'none') throw new Error(`'${a}'는 이미 예수금과 연결되어 있습니다. 예수금 연결은 바꿀 수 없습니다`);
    if (findRow_(t, a, ls) >= 0) throw new Error(`'${ls}'가 이미 있습니다`);
    for (let r = 1; r < t.values.length; r++) if (String(t.values[r][t.col['자산']]).trim() === a && num_(t.values[r][t.col['수량']]) > 0) throw new Error(`'${a}'에 보유 중인 종목이 있어 예수금을 새로 연결할 수 없습니다`);
    for (let r = 1; r < t.values.length; r++) if (String(t.values[r][t.col['자산']]).trim() === a && /^수동/.test(String(t.values[r][t.col['시세방식']] || ''))) throw new Error(`'${a}'는 금액만 직접 관리하는 자산이라 예수금을 붙일 수 없습니다`);
    addCashRow_(t, a, k, ls, cur);
    setCashLink_(a, { asset: a, sub: ls });
    return { ok: true, message: `'${ls}'를 추가했습니다` };
  }
  if (what === 'sub') {
    const a = name(req.asset, 80), sb = name(req.sub, 80), k = kindOfAsset_(t, a);
    let tk = name(req.ticker, 30).toUpperCase(); if (/^\d{6}$/.test(tk)) tk = `KRX:${tk}`;
    if (!a || !k) throw new Error('자산(계좌)을 고르십시오');
    if (k === '현금') throw new Error("'현금' 분류에는 종목을 추가할 수 없습니다");
    if (!sb) throw new Error('종목 이름을 적으십시오');
    if (/예수금/.test(sb)) throw new Error("종목 이름에는 '예수금'을 쓸 수 없습니다");
    if (findRow_(t, a, sb) >= 0) throw new Error(`'${a}'에 '${sb}'가 이미 있습니다`);
    const row = addHolding_(t, a, sb, { kind: k, ticker: tk, currency: req.cur === 'USD' ? 'USD' : req.cur === 'KRW' ? 'KRW' : '' });
    let warn = '';
    if (tk) {
      const st = quoteCheck_(tk, row);
      if (st === 'bad') warn = `티커 '${tk}'를 찾지 못했습니다. 추가는 됐지만 시세가 들어오지 않습니다. 삭제 후 다시 추가하십시오.`;
      else if (st === 'pending') warn = `티커 '${tk}'의 시세가 아직 들어오지 않았습니다. 몇 분 뒤 보유자산에서 확인하십시오.`;
    }
    return { ok: true, message: `종목 '${sb}'를 추가했습니다`, warn };
  }
  throw new Error('무엇을 추가할지 고르십시오');
}
/** 예수금 줄 만들기: 원화 = 직접평가 0 (수동) / 달러 = 수량 0 · 현재가 1 (수동(달러 금액)). 원금 0 */
function addCashRow_(t, asset, kind, sub, cur) {
  const row = addHolding_(t, asset, sub, { kind, ticker: '', currency: cur });
  const h = holdings_();
  if (cur === 'USD') { setCell_(h, row, '티커', 'USD'); setCell_(h, row, '수량', 0); setCell_(h, row, '현재가', 1); setCell_(h, row, '직접평가(원)', ''); if ('시세방식' in h.col) setCell_(h, row, '시세방식', '수동(달러 금액)'); }
  else { setCell_(h, row, '수량', ''); setCell_(h, row, '직접평가(원)', 0); if ('시세방식' in h.col) setCell_(h, row, '시세방식', '수동'); }
  return row;
}

/* ───────────────────────── 보유현황 도우미 ───────────────────────── */

function holdings_() {
  const t = table_('보유현황');
  HCOL.forEach(h => { if (!(h in t.col)) throw new Error(`보유현황에 '${h}' 열이 없습니다`); });
  return t;
}

function findRow_(t, asset, sub) {
  for (let r = 1; r < t.values.length; r++) {
    if (String(t.values[r][t.col['자산']]).trim() === asset &&
        String(t.values[r][t.col['세부종목']]).trim() === sub) return r;
  }
  return -1;
}

function findFirstRow_(t, asset) {
  for (let r = 1; r < t.values.length; r++) {
    if (String(t.values[r][t.col['자산']]).trim() === asset) return r;
  }
  return -1;
}

function resolveCash_(t, cash) {
  if (cash.mode === 'none') return -1;
  const owner = cash.mode === 'internal' ? null : cash.asset;
  for (let r = 1; r < t.values.length; r++) {
    const a = String(t.values[r][t.col['자산']]).trim();
    const s = String(t.values[r][t.col['세부종목']]).trim();
    if (s === cash.sub && (owner === null || a === owner)) return r;
  }
  throw new Error(`예수금 줄 '${cash.sub}'을 보유현황에서 찾지 못했습니다`);
}

/** 예수금 줄에 돈을 더하거나 뺌. foreignAmt = 종목 통화 기준 금액, krwAmt = 원화 금액 */
function moveCash_(t, cash, r, foreignAmt, krwAmt, tradeCur, rate) {
  if (cash.mode === 'none' || r < 0) return;
  const cashCur = String(t.values[r][t.col['통화']]).trim();
  if (cashCur === 'USD') {
    const usd = (tradeCur === 'USD' && foreignAmt !== null) ? foreignAmt : krwAmt / rate;
    setCell_(t, r, '수량', round_(num_(t.values[r][t.col['수량']]) + usd, 2));
  } else {
    setCell_(t, r, '직접평가(원)', Math.round(num_(t.values[r][t.col['직접평가(원)']]) + krwAmt));
  }
  addCost_(t, r, krwAmt);   // shared·internal 모두 예수금 줄 원금도 같이 움직임 (2026-11-01 증권사 기준)
}

function addCost_(t, r, amt) {
  if (r < 0) return;
  setCell_(t, r, '원금(원)', Math.round(num_(t.values[r][t.col['원금(원)']]) + amt));
}

/** 보유현황에 없는 종목을 처음 매수할 때 새 줄을 '합계' 바로 위에 추가 */
function addHolding_(t, asset, sub, tr) {
  const sh = t.sh;
  let kind = String(tr.kind || '').trim();
  const first = findFirstRow_(t, asset);
  if (!kind && first >= 0) kind = t.values[first][t.col['종류']];
  if (!kind) throw new Error('새 자산은 종류를 함께 입력해야 합니다');

  const ticker = String(tr.ticker || '').trim();
  const cur = String(tr.currency || '').trim() ||
    (ticker && !/^KRX:/i.test(ticker) && /^[A-Z.]+$/.test(ticker) ? 'USD' : 'KRW');

  let totalIdx = -1;
  for (let i = 1; i < t.values.length; i++) if (String(t.values[i][t.col['자산']]).trim() === '합계') { totalIdx = i; break; }
  const lastCol = sh.getLastColumn();
  let row;
  if (totalIdx > 0) { row = totalIdx + 1; sh.insertRowBefore(row); }
  else { row = sh.getLastRow() + 1; }

  const C = h => t.col[h] + 1;
  sh.getRange(2, 1, 1, lastCol).copyTo(sh.getRange(row, 1, 1, lastCol), { formatOnly: true });
  const k = C('평가금(원)');
  sh.getRange(2, k, 1, 3).copyTo(sh.getRange(row, k, 1, 3)); // 평가금·평가손익·수익률 수식 복사
  const set = (h, v) => sh.getRange(row, C(h)).setValue(v);
  set('자산', asset); set('종류', kind); set('세부종목', sub); set('티커', ticker);
  set('통화', cur); set('수량', 0); set('평단가', ''); set('원금(원)', 0); set('직접평가(원)', '');
  if (ticker) sh.getRange(row, C('현재가')).setFormula(`=GOOGLEFINANCE("${ticker}","price")`);
  else set('현재가', '');
  // 티커 없는 종목 = '거래가': 매수·매도한 단가가 현재가 (수정 탭에서 직접 고칠 수 있음). '수동'은 예수금·금처럼 금액만 관리하는 줄
  if ('시세방식' in t.col) set('시세방식', ticker ? '자동(구글)' : '거래가');

  if (totalIdx > 0) {
    const tr2 = row + 1;
    ['원금(원)', '평가금(원)', '평가손익(원)'].forEach(h => {
      if (!(h in t.col)) return;
      const L = colLetter_(C(h));
      sh.getRange(tr2, C(h)).setFormula(`=SUM(${L}2:${L}${row})`);
    });
  }
  return row - 1;
}

/* ───────────────────────── 모빅 시세 ───────────────────────── */

function 모빅시세업데이트() {
  let usd = null, src = '';
  try {
    const r = UrlFetchApp.fetch('https://api.coingecko.com/api/v3/simple/price?ids=btcmobick&vs_currencies=usd', { muteHttpExceptions: true });
    if (r.getResponseCode() === 200) { usd = Number(JSON.parse(r.getContentText()).btcmobick.usd); src = 'CoinGecko'; }
  } catch (e) { /* 아래 엘뱅크로 */ }
  if (!(usd > 0)) {
    try {
      const r = UrlFetchApp.fetch('https://api.lbkex.com/v2/ticker/24hr.do?symbol=bmb_usdt', { muteHttpExceptions: true });
      const j = JSON.parse(r.getContentText());
      const d = Array.isArray(j.data) ? j.data[0] : j.data;
      usd = Number(d && (d.ticker ? d.ticker.latest : d.latest)); src = 'LBank';
    } catch (e) { /* 실패 */ }
  }
  if (!(usd > 0)) throw new Error('CoinGecko·엘뱅크 모두 응답이 없습니다');

  const t = holdings_();
  let n = 0;
  for (let r = 1; r < t.values.length; r++) {
    if (String(t.values[r][t.col['티커']]).trim().toUpperCase() === 'BMB') { setCell_(t, r, '현재가', usd); n++; }
  }
  Logger.log(`모빅 $${usd} (${src}) → ${n}줄 갱신`);
  return usd;
}

/* ───────────────────────── 월말 기록 ───────────────────────── */

/** 자동실행: 매일 밤 실행되고, 그날이 말일일 때만 저장 */
function 월말기록저장() {
  const now = new Date();
  const tomorrow = new Date(now.getTime() + 24 * 3600 * 1000);
  if (Utilities.formatDate(now, TZ, 'MM') === Utilities.formatDate(tomorrow, TZ, 'MM')) return;
  try { 모빅시세업데이트(); } catch (e) { /* 시세 실패해도 기록은 진행 */ }
  SpreadsheetApp.flush();
  const ym = Utilities.formatDate(now, TZ, 'yyyy-MM');
  saveSnapshot_(ym);
  if (ym >= HH_AUTO_FROM) { try { saveAutoMonth_(ym); } catch (e) { /* 가계부 탭이 없으면 건너뜀 */ } }
  try { backup_(); } catch (e) { console.error('백업 실패: ' + e.message); }
}

/* ───────────────────────── 자동 백업 ─────────────────────────
 * 매달 말일 밤(월말기록 직후) 시트 전체를 구글 드라이브 'Dalton House 백업' 폴더에 사본으로 저장.
 * 최근 BACKUP_KEEP 개만 남기고 오래된 사본은 휴지통으로 (휴지통에서 30일 동안 되살릴 수 있음). */
const BACKUP_FOLDER = 'Dalton House 백업';
const BACKUP_KEEP = 24;

function backup_() {
  const ss = SpreadsheetApp.getActive();
  const it = DriveApp.getFoldersByName(BACKUP_FOLDER);
  const folder = it.hasNext() ? it.next() : DriveApp.createFolder(BACKUP_FOLDER);
  const name = `${ss.getName()} 백업 ${Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HHmm')}`;
  DriveApp.getFileById(ss.getId()).makeCopy(name, folder);
  const files = [];
  const fi = folder.getFiles();
  while (fi.hasNext()) { const f = fi.next(); if (f.getName().indexOf(`${ss.getName()} 백업 `) === 0) files.push(f); }
  files.sort((a, b) => b.getDateCreated() - a.getDateCreated());
  files.slice(BACKUP_KEEP).forEach(f => f.setTrashed(true));
  return name;
}

function 백업_메뉴() {
  const name = backup_();
  SpreadsheetApp.getUi().alert('백업 완료', `구글 드라이브 '${BACKUP_FOLDER}' 폴더에 저장했습니다.\n${name}\n\n앞으로 매달 말일 밤에 자동으로 저장되고, 최근 ${BACKUP_KEEP}개만 남깁니다.`, SpreadsheetApp.getUi().ButtonSet.OK);
}

function saveSnapshot_(month) {
  const t = holdings_();
  const agg = {}, order = [];
  for (let r = 1; r < t.values.length; r++) {
    const a = String(t.values[r][t.col['자산']]).trim();
    if (!a || a === '합계') continue;
    if (!agg[a]) { agg[a] = { kind: t.values[r][t.col['종류']], cost: 0, val: 0 }; order.push(a); }
    agg[a].cost += num_(t.values[r][t.col['원금(원)']]);
    agg[a].val += num_(t.values[r][t.col['평가금(원)']]);
  }

  const mt = table_('월말평가');
  for (let r = mt.values.length - 1; r >= 1; r--) {
    if (String(clean_(mt.values[r][mt.col['월']])).slice(0, 7) === month) mt.sh.deleteRow(r + 1);
  }
  const stamp = kstWall_(new Date());
  order.forEach(a => appendByHeader_('월말평가', {
    '월': "'" + month, '자산': a, '종류': agg[a].kind,
    '원금(원)': Math.round(agg[a].cost), '평가금(원)': Math.round(agg[a].val),
    '평가손익(원)': Math.round(agg[a].val - agg[a].cost), '저장시각': stamp,
  }));
  return order.length;
}

/* ───────────────────────── 자동 월 마감 (2차 ②·③) ─────────────────────────
 * 2026년 10월부터는 가계부 내역으로 달마다 계산:
 *   저축(근로·기타소득) = 수입 − 지출, 생활 자산 = 투자 계좌를 뺀 가계부 자산 합,
 *   투자 순투입 = 투자 계좌로 보낸 돈 − 찾은 돈, 전세보증금 = 부동산 그룹, 대출 = 대출·마이너스 통장 그룹
 * 순자산 = 생활 자산 + 투자 앱 원금 (원금은 월말평가 / 이번 달은 지금 값) */
const HH_AUTO_FROM = '2026-10';
function hhAutoMonths_() {
  const ss = SpreadsheetApp.getActive();
  if (!ss.getSheetByName('가계부') || !ss.getSheetByName('가계부자산')) return [];
  const group = {}, inv = {};
  hhRows_('가계부자산').rows.forEach(r => { const n = String(r[1]).trim(); group[n] = String(r[0]).trim(); if (String(r[4]).trim() === '투자앱') inv[n] = true; });
  const t = table_('가계부'), c = t.col, months = {}, bal = {};
  const get = (v, h) => (h in c ? v[c[h]] : '');
  const rows = [];
  for (let r = 1; r < t.values.length; r++) {
    const v = t.values[r];
    let ts = get(v, '일시'); ts = ts instanceof Date ? Utilities.formatDate(ts, sheetTz_(), 'yyyy-MM-dd HH:mm:ss') : String(ts || '');
    if (!/^\d{4}-\d{2}/.test(ts)) continue;
    rows.push([ts.slice(0, 7), String(get(v, '구분')).trim(), num_(get(v, '금액')), String(get(v, '자산')).trim(), String(get(v, '받는자산')).trim()]);
  }
  rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const add = (a, x) => { bal[a] = (bal[a] || 0) + x; };
  const snap = ym => {
    let life = 0, jeonse = 0, loan = 0;
    Object.keys(bal).forEach(a => {
      if (inv[a]) return;
      life += bal[a];
      if (group[a] === '부동산') jeonse += bal[a];
      if (group[a] === '대출' || group[a] === '마이너스 통장') loan -= bal[a];
    });
    months[ym].life = Math.round(life); months[ym].jeonse = Math.round(jeonse); months[ym].loan = Math.round(loan);
  };
  let cur = '';
  const now = Utilities.formatDate(new Date(), TZ, 'yyyy-MM');
  rows.forEach(([ym, ty, amt, a, to]) => {
    if (ym > now) return;
    if (cur && ym !== cur && months[cur]) snap(cur);
    cur = ym;
    const m = months[ym] || (months[ym] = { inc: 0, exp: 0, flow: 0 });
    if (ty === '수입') { add(a, amt); m.inc += amt; }      // 가계부 화면의 수입·지출과 같게 (투자 계좌로 받은 수입 포함)
    else if (ty === '지출') { add(a, -amt); m.exp += amt; }
    else if (ty === '수정') add(a, amt);
    else if (ty === '이체') { add(a, -amt); add(to, amt); if (inv[to] && !inv[a]) m.flow += amt; if (inv[a] && !inv[to]) m.flow -= amt; }
  });
  if (cur && months[cur]) snap(cur);
  // 내역이 없는 달은 앞 달 잔액을 이어받음
  const out = [];
  let ym = HH_AUTO_FROM, prev = null;
  const keys = Object.keys(months).sort();
  const lastBefore = keys.filter(k => k < HH_AUTO_FROM).pop();
  if (lastBefore) prev = months[lastBefore];
  while (ym <= now) {
    const m = months[ym] || { inc: 0, exp: 0, flow: 0, life: prev ? prev.life : 0, jeonse: prev ? prev.jeonse : 0, loan: prev ? prev.loan : 0 };
    out.push({ y: Number(ym.slice(0, 4)), m: Number(ym.slice(5, 7)), inc: Math.round(m.inc), exp: Math.round(m.exp), flow: Math.round(m.flow), life: m.life, jeonse: m.jeonse, loan: m.loan });
    prev = m; ym = hhNextYm_(ym);
  }
  return out;
}

/** 말일 자동 저장: 가계부 계산값 + 투자 원금으로 '가계부월별' 한 줄 */
function saveAutoMonth_(ym) {
  const a = hhAutoMonths_().find(x => `${x.y}-${('0' + x.m).slice(-2)}` === ym);
  if (!a) return null;
  let cost = 0;
  const t = holdings_();
  for (let r = 1; r < t.values.length; r++) {
    const n = String(t.values[r][t.col['자산']]).trim();
    if (n && n !== '합계') cost += num_(t.values[r][t.col['원금(원)']]);
  }
  let pnl = 0;
  const rz = table_('실현손익');
  for (let r = 1; r < rz.values.length; r++) {
    const d = clean_(rz.values[r][rz.col['날짜']]);
    if (String(d).slice(0, 7) === ym || (d instanceof Date && Utilities.formatDate(d, TZ, 'yyyy-MM') === ym)) pnl += num_(rz.values[r][rz.col['손익(원)']]);
  }
  return saveMonth_({ y: a.y, m: a.m, nw: a.life + cost, inc: a.inc, exp: a.exp, pnl, flow: a.flow, book: Math.round(cost), jeonse: a.jeonse, loan: a.loan });
}

/* ───────────────────────── 월 마감 (가계부월별) ───────────────────────── */

const HH_HEADERS = ['연도', '월', '순자산', '수입(근로·기타)', '생활 지출', '투자손익(실현)', '투자 순투입', '투자 장부잔액', '기타 보정', '전세보증금', '대출'];

/** month = { y, m, nw, inc, exp, pnl, flow, book } → 같은 달이 있으면 덮어쓰고, 없으면 아래에 추가 */
function saveMonth_(mo) {
  if (!mo) throw new Error('값이 없습니다');
  const y = Math.round(num_(mo.y)), m = Math.round(num_(mo.m));
  if (!(y > 2000) || !(m >= 1 && m <= 12)) throw new Error('연도·월이 올바르지 않습니다');
  if (!(num_(mo.nw) > 0)) throw new Error('누적잔액을 입력하세요');
  const ss = SpreadsheetApp.getActive();
  if (!ss.getSheetByName('가계부월별')) {
    const sh = ss.insertSheet('가계부월별');
    sh.getRange(1, 1, 1, HH_HEADERS.length).setValues([HH_HEADERS]).setFontWeight('bold');
  }
  const obj = {
    '연도': y, '월': m, '순자산': Math.round(num_(mo.nw)), '수입(근로·기타)': Math.round(num_(mo.inc)), '생활 지출': Math.round(num_(mo.exp)),
    '투자손익(실현)': Math.round(num_(mo.pnl)), '투자 순투입': Math.round(num_(mo.flow)), '투자 장부잔액': Math.round(num_(mo.book)),
  };
  if (mo.jeonse !== '' && mo.jeonse !== undefined && mo.jeonse !== null) obj['전세보증금'] = Math.round(num_(mo.jeonse));
  if (mo.loan !== '' && mo.loan !== undefined && mo.loan !== null) obj['대출'] = Math.round(num_(mo.loan));
  ensureHeaders_('가계부월별', ['전세보증금', '대출']);
  const t = table_('가계부월별');
  for (let r = 1; r < t.values.length; r++) {
    if (num_(t.values[r][t.col['연도']]) === y && num_(t.values[r][t.col['월']]) === m) {
      Object.keys(obj).forEach(h => { if (h in t.col) setCell_(t, r, h, obj[h]); });
      return { ok: true, message: `${y}년 ${m}월 마감을 수정했습니다` };
    }
  }
  appendByHeader_('가계부월별', obj);
  return { ok: true, message: `${y}년 ${m}월 마감을 저장했습니다` };
}

/** 탭에 없는 머리글을 오른쪽 끝(설명 칸 앞)에 추가 */
function ensureHeaders_(name, headers) {
  const sh = sheet_(name);
  const head = sh.getRange(1, 1, 1, Math.max(1, sh.getLastColumn())).getValues()[0].map(h => String(h).trim());
  // 첫 빈 칸 = 데이터 표의 끝
  let end = head.indexOf(''); if (end < 0) end = head.length;
  headers.forEach(h => {
    if (head.indexOf(h) >= 0) return;
    // 시트에 빈 열이 없으면(가져오기로 만든 탭) 맨 끝 뒤에 새 열을 붙임
    const maxC = typeof sh.getMaxColumns === 'function' ? sh.getMaxColumns() : Infinity;
    if (end + 1 > maxC) sh.insertColumnAfter(maxC); else sh.insertColumnBefore(end + 1);
    sh.getRange(1, end + 1).setValue(h).setFontWeight('bold');
    head.splice(end, 0, h); end++;
  });
}

/* ───────────────────────── 가계부 (편한가계부 대신) ─────────────────────────
 * 가계부        : 내역 한 줄 = 수입·지출·이체·수정(잔액 수정). 금액은 원화. 수정은 +늘림 / −줄임
 * 가계부분류    : 구분(수입/지출) · 분류 · 소분류(' | '로 구분)
 * 가계부자산    : 그룹 · 자산 · 숨김(Y) · 메모 · 연결(체크카드의 결제 계좌)   (위에서부터 화면 순서)
 * 가계부예산    : 분류 · 소분류(비우면 분류 전체) · 금액 · 월
 *                 월: 비움 = 기본예산(처음부터), '2026-11~' = 그 달부터 기본예산, '2026-09' = 그 달만
 * 가계부반복    : 매월 같은 날 자동으로 들어가는 내역 (앱을 열 때 밀린 달까지 채움)
 * 가계부메모    : 날짜별 메모 (첫 줄 = 제목, 고정 = 'Y'면 메모 탭 맨 위)
 * 공약규칙      : 운동 공약 규칙. 적용일부터 다음 규칙 전날까지. 항목 = '운동,야식,배달' (첫 항목은 하면 좋은 것, 나머지는 하면 위반)
 *                 완수/완수+위반/미완/미완+위반 = 그날 금액 (+면 나예→준환, −면 준환→나예)
 * 공약기록      : 날짜별 체크. 값 = '운동:O,야식:X,배달:X' / 면제 = 'Y'면 그날 0원 / ID가 gs-로 시작하면 그 달 정산 완료 표시
 * 일시·ID 칸은 글자 서식(구글 시트가 날짜로 바꾸지 않게) */

const HH_TABS = {
  '가계부':     ['ID', '일시', '구분', '분류', '소분류', '내용', '금액', '자산', '받는자산', '메모', '화폐', '외화금액', '반복', '입력자', '투자구분', '투자계좌', '투자종목', '투자수량', '투자단가'],
  '가계부분류': ['구분', '분류', '소분류'],
  '가계부자산': ['그룹', '자산', '숨김', '메모', '연결'],
  '가계부반복': ['ID', '주기', '일', '구분', '분류', '소분류', '내용', '금액', '자산', '받는자산', '메모', '시작', '종료', '마지막생성', '투자구분', '투자계좌', '투자종목'],
  '가계부메모': ['ID', '날짜', '내용', '입력자', '고정'],
  '가계부예산': ['분류', '소분류', '금액', '월'],
  '공약규칙':   ['ID', '적용일', '항목', '완수', '완수+위반', '미완', '미완+위반', '내용', '입력자'],
  '공약기록':   ['ID', '날짜', '값', '면제', '메모', '입력자'],
};
// 글자로 저장할 칸 (시트가 '23:39', '1/2' 같은 글자를 시각·날짜로 바꾸지 않게)
const HH_TEXT = { '가계부': ['ID', '일시', '내용', '메모'], '가계부반복': ['ID', '시작', '종료', '마지막생성', '내용', '메모'], '가계부메모': ['ID', '날짜', '내용'], '가계부예산': ['월'], '공약규칙': ['ID', '적용일', '항목', '내용'], '공약기록': ['ID', '날짜', '메모'] };
const HH_KIND = { tx: '가계부', rule: '가계부반복', memo: '가계부메모', habit: '공약기록', hrule: '공약규칙' };

function readHH_() {
  if (!SpreadsheetApp.getActive().getSheetByName('가계부')) return { ready: false };
  // 잠금은 정말 쓸 일이 있을 때만 (오늘 점검 전이거나 반복 내역을 넣어야 할 때). 그냥 읽기는 잠금 없이 → 다른 저장을 막지 않음
  const key = HH_SCHEMA_VER + '|' + Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  const need = PropertiesService.getScriptProperties().getProperty('HH_ENSURED') !== key || hhRunRules_(true) > 0;
  const made = need ? withLock_(() => { hhEnsureDaily_(); return hhRunRules_(); }) : 0;
  const read = name => {
    try { return hhRows_(name).rows; }
    catch (e) { withLock_(() => hhEnsure_()); return hhRows_(name).rows; }   // 그날 탭이 지워졌으면 다시 만들고 읽음
  };
  return {
    ready: true, made,
    tx: read('가계부'), cats: read('가계부분류'), assets: read('가계부자산'), rules: read('가계부반복'), memos: read('가계부메모'),
    budgets: read('가계부예산'), hrules: read('공약규칙'), habits: read('공약기록'),
  };
}

/* ── 탭·머리글 점검은 하루에 한 번만 (2026-10-28 변경) ──────────────────────────
 * 예전: 저장할 때마다 가계부 탭 8개 + 거래기록·실현손익의 머리글을 모두 열어 확인 → 저장마다 0.5~1초 더 걸림
 * 지금: 아래 HH_SCHEMA_VER + 날짜(한국)가 바뀌었을 때만 점검. 기록은 스크립트 속성 'HH_ENSURED'.
 *   · 새 칸·새 탭이 필요한 업데이트를 하면 HH_SCHEMA_VER 를 바꿀 것 → 배포하자마자 바로 한 번 점검됨
 *   · 그날 시트에서 탭·머리글을 직접 지우거나 바꿔도: hhUpsert_ / hhUpsertMany_ / readHH_ 가 필요한 칸이
 *     없는 것을 발견하면 그 자리에서 hhEnsure_() 를 돌리고 다시 저장함 (값이 빠진 채 저장되지 않음)
 *   · 바로 다시 점검하고 싶으면 스크립트 속성 'HH_ENSURED' 를 지우면 됨 */
const HH_SCHEMA_VER = '2026-10-28';
function hhEnsureDaily_() {
  const key = HH_SCHEMA_VER + '|' + Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('HH_ENSURED') === key) return;
  hhEnsure_();
  props.setProperty('HH_ENSURED', key);
}
/** 저장 직전: 이 탭에 필요한 칸이 다 있는지 (머리글은 어차피 읽으므로 추가 비용 거의 없음). 없으면 즉시 점검 */
function hhSheetReady_(name) {
  let sh = SpreadsheetApp.getActive().getSheetByName(name);
  let head = sh ? hhHead_(sh) : [];
  if (!sh || (HH_TABS[name] || []).some(h => head.indexOf(h) < 0)) {
    hhEnsure_();
    PropertiesService.getScriptProperties().deleteProperty('HH_ENSURED');
    sh = sheet_(name); head = hhHead_(sh);
  }
  return { sh, head };
}

/** 탭이 없으면 만들고, 머리글이 빠졌으면 채움 */
function hhEnsure_() {
  const ss = SpreadsheetApp.getActive();
  ['거래기록', '실현손익'].forEach(n => { if (ss.getSheetByName(n)) ensureHeaders_(n, ['연결']); });
  Object.keys(HH_TABS).forEach(name => {
    const sh = ss.getSheetByName(name);
    if (!sh) {
      const n = ss.insertSheet(name);
      n.getRange(1, 1, 1, HH_TABS[name].length).setValues([HH_TABS[name]]).setFontWeight('bold');
      n.setFrozenRows(1);
    } else ensureHeaders_(name, HH_TABS[name]);
  });
}

/** 탭의 내용을 HH_TABS 순서의 배열로 (빈 줄 제외). ID가 빈 줄은 ID를 만들어 채움 */
function hhRows_(name) {
  const t = table_(name), F = HH_TABS[name], rows = [], fill = [];
  for (let r = 1; r < t.values.length; r++) {
    const v = t.values[r];
    const a = F.map(h => (h in t.col ? hhVal_(v[t.col[h]], h) : ''));
    if (a.every(x => x === '' || x === null)) continue;
    if (F[0] === 'ID' && !String(a[0]).trim()) { a[0] = 'm' + Date.now().toString(36) + r; fill.push([r + 1, a[0]]); }
    rows.push(a);
  }
  if (fill.length && 'ID' in t.col) fill.forEach(([row, id]) => t.sh.getRange(row, t.col['ID'] + 1).setNumberFormat('@').setValue(id));
  return { rows };
}

function hhVal_(v, h) {
  if (v instanceof Date && v.getFullYear() < 1900) return Utilities.formatDate(v, sheetTz_(), 'H:mm');   // 시트가 '23:39'를 시각으로 바꿔 둔 예전 칸
  if (v instanceof Date) {
    const f = h === '일시' ? 'yyyy-MM-dd HH:mm:ss' : (h === '시작' || h === '종료' || h === '마지막생성' || h === '월') ? 'yyyy-MM' : 'yyyy-MM-dd';
    return Utilities.formatDate(v, sheetTz_(), f);
  }
  if (typeof v === 'number' && !isFinite(v)) return '';
  if (typeof v === 'string') return v.trim();
  return v;
}

function hhHead_(sh) {
  const head = sh.getRange(1, 1, 1, Math.max(1, sh.getLastColumn())).getValues()[0].map(h => String(h).trim());
  const end = head.indexOf('');
  return end < 0 ? head : head.slice(0, end);
}

function hhTextFormat_(sh, name, head, row, n) {
  (HH_TEXT[name] || []).forEach(h => { const i = head.indexOf(h); if (i >= 0) sh.getRange(row, i + 1, n, 1).setNumberFormat('@'); });
}

function hhFindRow_(sh, head, id) {
  const idc = head.indexOf('ID') + 1, last = sh.getLastRow();
  if (!idc || last < 2) return 0;
  const ids = sh.getRange(2, idc, last - 1, 1).getValues();
  for (let i = ids.length - 1; i >= 0; i--) if (String(ids[i][0]).trim() === id) return i + 2;
  return 0;
}

/** ID가 같은 줄은 고치고, 없으면 맨 아래에 추가 */
function hhUpsert_(name, obj) {
  const { sh, head } = hhSheetReady_(name);
  let row = hhFindRow_(sh, head, obj.ID), vals;
  if (row) vals = sh.getRange(row, 1, 1, head.length).getValues()[0];
  else { row = sh.getLastRow() + 1; vals = head.map(() => ''); }
  head.forEach((h, i) => { if (h in obj) vals[i] = obj[h]; });
  hhTextFormat_(sh, name, head, row, 1);
  sh.getRange(row, 1, 1, head.length).setValues([vals]);
  return HH_TABS[name].map(h => (h in obj ? obj[h] : hhVal_(vals[head.indexOf(h)], h)));
}

const hhStr_ = (v, max) => String(v === null || v === undefined ? '' : v).trim().slice(0, max || 300);
function hhId_(v) {
  const id = hhStr_(v, 40);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('ID가 올바르지 않습니다');
  return id;
}
function hhAmt_(v) {
  const n = Math.round(Number(v));
  if (!isFinite(n)) throw new Error('금액이 올바르지 않습니다');
  return n;
}

function hhTx_(t) {
  const o = {
    'ID': hhId_(t['ID']), '일시': hhStr_(t['일시'], 19), '구분': hhStr_(t['구분'], 4),
    '분류': hhStr_(t['분류'], 60), '소분류': hhStr_(t['소분류'], 60), '내용': hhStr_(t['내용'], 200), '금액': hhAmt_(t['금액']),
    '자산': hhStr_(t['자산'], 80), '받는자산': hhStr_(t['받는자산'], 80), '메모': hhStr_(t['메모'], 2000),
    '화폐': hhStr_(t['화폐'], 5), '외화금액': t['외화금액'] === '' || t['외화금액'] === undefined ? '' : Number(t['외화금액']),
    '반복': hhStr_(t['반복'], 40), '입력자': hhStr_(t['입력자'], 20),
  };
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(o['일시'])) o['일시'] += ':00';
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(o['일시'])) throw new Error('날짜가 올바르지 않습니다');
  if (['수입', '지출', '이체', '수정'].indexOf(o['구분']) < 0) throw new Error('구분이 올바르지 않습니다');
  if (o['구분'] !== '수정' && !(o['금액'] > 0)) throw new Error('금액을 입력하세요');
  if (!o['자산']) throw new Error('자산을 고르세요');
  if (o['구분'] === '이체') {
    if (!o['받는자산']) throw new Error('입금 자산을 고르세요');
    if (o['받는자산'] === o['자산']) throw new Error('출금·입금 자산이 같습니다');
    o['분류'] = ''; o['소분류'] = '';
  } else o['받는자산'] = '';
  // 투자 앱 연결: 이체 = 입금·매수(투자 계좌로 보냄) / 출금·매도(투자 계좌에서 찾음)
  //               잔액수정 = 비용(구독료 등 투자에 든 돈 → 그 구성의 실현손익에 기타 비용)
  o['투자구분'] = o['구분'] === '이체' || o['구분'] === '수정' ? hhStr_(t['투자구분'], 4) : '';
  if (o['투자구분'] && (o['구분'] === '이체' ? ['입금', '출금', '매수', '매도', '기존'] : ['비용']).indexOf(o['투자구분']) < 0) throw new Error('투자 앱 연결 구분이 올바르지 않습니다');
  if (o['투자구분'] === '비용' && !(o['금액'] < 0)) throw new Error('투자 비용은 잔액이 줄어드는 금액(−)으로 입력하세요');
  o['투자계좌'] = o['투자구분'] ? hhStr_(t['투자계좌'], 80) : '';
  o['투자종목'] = o['투자구분'] ? hhStr_(t['투자종목'], 80) : '';
  const tq = o['투자구분'] === '매수' || o['투자구분'] === '매도';
  o['투자수량'] = tq ? Number(t['투자수량']) : '';
  o['투자단가'] = tq ? Number(t['투자단가']) : '';
  // '기존' = 이미 투자 앱 원금에 들어간 이체 (기록만 연결, 투자 앱 숫자는 그대로)
  if (o['투자구분'] === '기존') {
    o['투자계좌'] = ''; o['투자종목'] = '';
    const inv = hhInvAssets_();
    if (!inv[o['받는자산']] === !inv[o['자산']]) throw new Error('이미 반영됨은 투자 계좌와 주고받는 이체에만 쓸 수 있습니다');
  } else if (o['투자구분'] === '비용') { if (!o['투자계좌']) throw new Error('투자 비용을 넣을 구성을 고르세요'); }
  else if (o['투자구분']) {
    if (!o['투자계좌']) throw new Error('투자 앱 계좌를 고르세요');
    if (tq && !(o['투자수량'] > 0 && o['투자단가'] > 0)) throw new Error('수량과 단가를 입력하세요');
    const inv = hhInvAssets_(), into = o['투자구분'] === '입금' || o['투자구분'] === '매수';
    if (!inv[into ? o['받는자산'] : o['자산']]) throw new Error(into ? '투자 앱 입금·매수는 투자 계좌로 보내는 이체에만 쓸 수 있습니다' : '투자 앱 출금·매도는 투자 계좌에서 찾는 이체에만 쓸 수 있습니다');
  }
  return o;
}

/** 가계부자산 중 '연결'이 투자앱인 자산 이름 */
let HH_INV_ = null;
function hhInvAssets_() {
  if (HH_INV_) return HH_INV_;
  HH_INV_ = {};
  hhRows_('가계부자산').rows.forEach(r => { if (String(r[4]).trim() === '투자앱') HH_INV_[String(r[1]).trim()] = true; });
  return HH_INV_;
}

/** 내역 한 줄 → 투자 앱 거래 (없으면 null) */
function hhLinkSpec_(o) {
  const ty = String(o['투자구분'] || '').trim(), kind = String(o['구분']).trim();
  const ts = String(o['일시'] || '').replace(' ', 'T') + '+09:00';
  if (ty === '비용' && kind === '수정') {
    return { type: '비용', asset: String(o['투자계좌']).trim(), sub: String(o['투자종목'] || o['투자계좌']).trim(), amountKrw: Math.abs(Math.round(num_(o['금액']))), date: ts, by: o['입력자'] || '', memo: String(o['내용'] || '').trim() || '투자 비용' };
  }
  if (!ty || ty === '기존' || kind !== '이체') return null;   // 기존 = 투자 앱 기록 없음
  const spec = { type: ty, asset: String(o['투자계좌']).trim(), sub: String(o['투자종목'] || o['투자계좌']).trim(), amountKrw: Math.round(num_(o['금액'])), date: ts, by: o['입력자'] || '' };
  if (ty === '매수' || ty === '매도') { spec.qty = num_(o['투자수량']); spec.price = num_(o['투자단가']); }
  spec.memo = `가계부: ${String(o['내용'] || '').trim() || (ty === '입금' || ty === '매수' ? '투자 계좌로 이체' : '투자 계좌에서 찾음')}`;
  return spec;
}
const hhSpecKey_ = s => (s ? [s.type, s.asset, s.sub, s.amountKrw, s.qty || '', s.price || ''].join('|') : '');

/** 연결 기록 실행: 비용은 실현손익(기타)과 거래기록만, 나머지는 recordTrade_ */
function hhApplyLink_(spec, id) {
  if (spec.type !== '비용') return recordTrade_(Object.assign({}, spec, { link: id }));
  const d = kstWall_(new Date(spec.date)), amt = spec.amountKrw;
  appendByHeader_('거래기록', {
    '날짜': d, '자산': spec.asset, '세부종목': spec.sub, '구분': '비용', '수량': '', '단가': '', '통화': 'KRW', '금액(원)': amt, '실현손익(원)': -amt,
    '입력자': spec.by || '', '메모': `가계부: ${spec.memo}`, '연결': id,
  });
  appendRealized_({ '날짜': d, '자산': spec.asset, '세부종목': spec.sub, '내용': spec.memo === '투자 비용' ? '투자 비용' : `${spec.memo} (투자 비용)`, '손익(원)': -amt, '구분': '기타', '출처': '가계부', '메모': '투자 비용', '연결': id });
  return { ok: true, amountKrw: amt, realized: -amt };
}

/** 내역 ID에 연결된 투자 앱 거래를 되돌리고 기록을 지움 */
function hhUndoLink_(id) {
  const lt = table_('거래기록');
  if (!('연결' in lt.col)) return false;
  let r = -1;
  for (let i = lt.values.length - 1; i >= 1; i--) if (String(lt.values[i][lt.col['연결']]).trim() === id) { r = i; break; }
  if (r < 0) return false;
  undoTradeAt_(lt, r, () => {
    const rt = table_('실현손익');
    if ('연결' in rt.col) for (let i = rt.values.length - 1; i >= 1; i--) if (String(rt.values[i][rt.col['연결']]).trim() === id) { rt.sh.deleteRow(i + 1); break; }
  });
  return true;
}

/** 거래기록 r번째 줄(0 = 머리글)의 효과를 보유현황에서 되돌리고 그 줄을 지움 */
function undoTradeAt_(lt, r, dropRealized) {
  const v = h => lt.values[r][lt.col[h]];
  const type = String(v('구분')).trim(), asset = String(v('자산')).trim(), sub = String(v('세부종목')).trim();
  const amt = Math.round(num_(v('금액(원)'))), qty = num_(v('수량')), price = num_(v('단가'));
  if (type === '비용') {
    dropRealized();
  } else if (type === '입금' || type === '출금') {
    recordTrade_({ type: type === '입금' ? '출금' : '입금', asset, sub, amountKrw: amt, nolog: true });
  } else if (type === '수정') {
    // 예수금 금액 수정(기타 손익): 차액만큼 되돌림
    const t = holdings_(), h = findRow_(t, asset, sub), diff = Math.round(num_(v('실현손익(원)')));
    if (h < 0) throw new Error(`되돌릴 줄 '${asset} / ${sub}'을 보유현황에서 찾지 못했습니다`);
    setCell_(t, h, '직접평가(원)', Math.round(num_(t.values[h][t.col['직접평가(원)']]) - diff));
    setCell_(t, h, '원금(원)', Math.round(num_(t.values[h][t.col['원금(원)']]) - diff));
    dropRealized();
  } else {
    const t = holdings_(), rate = rate_(), cash = cashOf_(asset);
    const h = findRow_(t, asset, sub);
    if (h < 0) throw new Error(`되돌릴 종목 '${asset} / ${sub}'을 보유현황에서 찾지 못했습니다`);
    const cur = String(t.values[h][t.col['통화']]).trim() || 'KRW';
    const Q = num_(t.values[h][t.col['수량']]), A = num_(t.values[h][t.col['평단가']]), C = num_(t.values[h][t.col['원금(원)']]);
    const cashRow = resolveCash_(t, cash);
    if (type === '매수') {
      const nq = round_(Q - qty, 8);
      if (nq < -1e-9) throw new Error('되돌릴 수량이 보유 수량보다 많습니다');
      setCell_(t, h, '수량', Math.max(0, nq));
      if (nq > 1e-9 && A > 0) setCell_(t, h, '평단가', round_((Q * A - qty * price) / nq, 4));
      setCell_(t, h, '원금(원)', Math.round(C - amt));
      moveCash_(t, cash, cashRow, qty * price, amt, cur, rate);
    } else {
      const realized = num_(v('실현손익(원)'));
      setCell_(t, h, '수량', round_(Q + qty, 8));
      setCell_(t, h, '원금(원)', Math.round(C + (amt - realized)));
      moveCash_(t, cash, cashRow, -qty * price, -amt, cur, rate);
      dropRealized();
    }
  }
  lt.sh.deleteRow(r + 1);
}

/* ───────────────────────── 최근 기록 수정·삭제 ───────────────────────── */

/** 거래기록 + 시트 줄 번호(_r) */
function tradeRows_() {
  const t = table_('거래기록'), out = [];
  for (let r = 1; r < t.values.length; r++) {
    const row = t.values[r];
    if (row.every(x => x === '' || x === null)) continue;
    const o = { _r: r + 1 };
    t.headers.forEach((h, i) => { if (h) o[h] = clean_(row[i]); });
    if (!o['날짜']) continue;
    out.push(o);
  }
  return out;
}

/** 앱이 보낸 줄 번호와 내용이 지금 시트와 같은지 확인 (그사이 다른 사람이 고쳤으면 거절) */
function tradeAt_(req) {
  const lt = table_('거래기록'), r = Math.round(num_(req.r)) - 1, g = req.sig || {};
  if (!(r >= 1 && r < lt.values.length)) throw new Error('기록을 찾지 못했습니다. 새로고침 후 다시 하십시오');
  const v = h => lt.values[r][lt.col[h]];
  const same = String(v('구분')).trim() === String(g.type || '').trim() && String(v('자산')).trim() === String(g.asset || '').trim()
    && String(v('세부종목')).trim() === String(g.sub || '').trim() && Math.round(num_(v('금액(원)'))) === Math.round(num_(g.amt));
  if (!same) throw new Error('그사이 기록이 바뀌었습니다. 새로고침 후 다시 하십시오');
  if ('연결' in lt.col && String(v('연결')).trim()) throw new Error('가계부와 연결된 기록입니다. 가계부 내역에서 고치십시오');
  if (ymd_(v('날짜')) < INV_BASE_DATE) throw new Error(INV_LOCK_MSG);
  return { lt, r, v };
}

/** 연결 없는 기록의 실현손익 줄 찾아 지우기 (날짜·종목·손익이 같은 가장 아래 줄) */
function dropRealizedFor_(v) {
  const p = Math.round(num_(v('실현손익(원)')));
  if (!p) return;
  const d = v('날짜'), dk = d instanceof Date ? d.getTime() : String(d);
  const rt = table_('실현손익');
  for (let i = rt.values.length - 1; i >= 1; i--) {
    const x = rt.values[i], xd = x[rt.col['날짜']];
    if ((xd instanceof Date ? xd.getTime() : String(xd)) !== dk) continue;
    if (String(x[rt.col['자산']]).trim() !== String(v('자산')).trim() || String(x[rt.col['세부종목']]).trim() !== String(v('세부종목')).trim()) continue;
    if (Math.round(num_(x[rt.col['손익(원)']])) !== p) continue;
    if ('연결' in rt.col && String(x[rt.col['연결']]).trim()) continue;
    rt.sh.deleteRow(i + 1); return;
  }
}

function tradeDel_(req) {
  const { lt, r, v } = tradeAt_(req);
  const label = `${String(v('세부종목') || v('자산')).trim()} ${String(v('구분')).trim()}`;
  undoTradeAt_(lt, r, () => dropRealizedFor_(v));
  return { ok: true, message: `${label} 기록을 지우고 되돌렸습니다` };
}

function tradeEdit_(req) {
  const { lt, r, v } = tradeAt_(req);
  const type = String(v('구분')).trim();
  if (['매수', '매도', '입금', '출금'].indexOf(type) < 0) throw new Error('이 기록은 고칠 수 없습니다. 지우고 새로 입력하십시오');
  const d0 = v('날짜'), wall = d0 instanceof Date ? Utilities.formatDate(d0, sheetTz_(), "yyyy-MM-dd'T'HH:mm:ss") + '+09:00' : String(d0);
  const old = { type, asset: String(v('자산')).trim(), sub: String(v('세부종목')).trim(), amountKrw: Math.round(num_(v('금액(원)'))),
    date: wall, by: String(v('입력자') || ''), memo: String(v('메모') || '') };
  if (type === '매수' || type === '매도') { old.qty = num_(v('수량')); old.price = num_(v('단가')); }
  const n = req.trade || {};
  const neu = Object.assign({}, old, { date: n.date || old.date, memo: n.memo !== undefined ? String(n.memo) : old.memo, amountKrw: Math.round(num_(n.amountKrw)) || old.amountKrw });
  if (type === '매수' || type === '매도') { neu.qty = num_(n.qty) || old.qty; neu.price = num_(n.price) || old.price; if (n.amountKrw === '' || n.amountKrw === null) delete neu.amountKrw; }
  undoTradeAt_(lt, r, () => dropRealizedFor_(v));
  try { recordTrade_(neu); }
  catch (e) {
    try { recordTrade_(old); } catch (e2) { /* 되살리기 실패 */ }
    throw new Error(`고치지 못했습니다: ${e.message}`);
  }
  return { ok: true, message: `${old.sub || old.asset} ${type} 기록을 고쳤습니다` };
}

/** 내역 저장 전후 비교: 연결이 바뀌었으면 예전 것을 되돌리고 새로 기록 */
function hhSyncLink_(id, oldSpec, newSpec) {
  if (hhSpecKey_(oldSpec) === hhSpecKey_(newSpec)) return null;
  if (invLocked_(oldSpec)) throw new Error(HH_LOCK_MSG);
  const undone = oldSpec ? hhUndoLink_(id) : false;
  if (!newSpec) return null;
  try { return hhApplyLink_(newSpec, id); }
  catch (e) {
    if (undone) { try { hhApplyLink_(oldSpec, id); } catch (e2) { /* 되살리기 실패 */ } }
    throw new Error(`투자 앱 기록 실패: ${e.message}`);
  }
}

function hhTxRowObj_(id) {
  const sh = sheet_('가계부'), head = hhHead_(sh), row = hhFindRow_(sh, head, id);
  if (!row) return null;
  const vals = sh.getRange(row, 1, 1, head.length).getValues()[0], o = {};
  head.forEach((h, i) => { o[h] = hhVal_(vals[i], h); });
  return o;
}

function hhRule_(t) {
  const o = hhTx_(Object.assign({}, t, { '일시': '2000-01-01 00:00:00' }));
  delete o['일시']; delete o['반복']; delete o['입력자']; delete o['화폐']; delete o['외화금액']; delete o['투자수량']; delete o['투자단가'];
  if (o['투자구분'] === '매수' || o['투자구분'] === '매도') throw new Error('반복 내역은 투자 앱 입금·출금만 연결할 수 있습니다');
  o['주기'] = HH_PERIODS.indexOf(String(t['주기'] || '').trim()) >= 0 ? String(t['주기']).trim() : '매월';
  o['일'] = Math.min(31, Math.max(1, Math.round(Number(t['일'])) || 1));
  ['시작', '종료', '마지막생성'].forEach(h => {
    o[h] = hhStr_(t[h], 10);
    if (o[h] && !/^\d{4}-\d{2}(-\d{2})?$/.test(o[h])) throw new Error(`${h} 날짜가 올바르지 않습니다`);
  });
  if (!o['시작']) throw new Error('시작 달이 없습니다');
  return o;
}

function hhMemo_(t) {
  const o = { 'ID': hhId_(t['ID']), '날짜': hhStr_(t['날짜'], 10), '내용': hhStr_(t['내용'], 5000), '입력자': hhStr_(t['입력자'], 20), '고정': t['고정'] ? 'Y' : '' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o['날짜'])) throw new Error('날짜가 올바르지 않습니다');
  if (!o['내용']) throw new Error('메모 내용이 없습니다');
  return o;
}

/** req = { tx?, rule?, memo? } — 반복 내역을 새로 만들 때는 tx와 rule을 함께 보냄 */
function hhSave_(req) {
  hhEnsureDaily_();
  const out = { ok: true };
  if (req.rule) out.rule = hhUpsert_('가계부반복', hhRule_(req.rule));
  if (req.tx) {
    const o = hhTx_(req.tx), prev = hhTxRowObj_(o.ID);
    const r = hhSyncLink_(o.ID, prev && hhLinkSpec_(prev), hhLinkSpec_(o));   // 투자 앱 먼저 (실패하면 내역도 저장 안 함)
    out.tx = hhUpsert_('가계부', o);
    if (r) out.inv = { type: o['투자구분'], amountKrw: r.amountKrw, realized: r.realized };
  }
  if (req.memo) out.memo = hhUpsert_('가계부메모', hhMemo_(req.memo));
  if (req.habit) out.habit = hhUpsert_('공약기록', hhHabit_(req.habit));
  if (req.hrule) out.hrule = hhUpsert_('공약규칙', hhHRule_(req.hrule));
  if (req.habits || req.hrules) {
    const hs = (req.habits || []).slice(0, 2000).map(hhHabit_), rs = (req.hrules || []).slice(0, 100).map(hhHRule_);
    out.bulk = { habits: hhUpsertMany_('공약기록', hs), hrules: hhUpsertMany_('공약규칙', rs) };
  }
  return out;
}

function hhHabit_(t) {
  const o = { 'ID': hhId_(t['ID']), '날짜': hhStr_(t['날짜'], 10), '값': hhStr_(t['값'], 200), '면제': t['면제'] ? 'Y' : '', '메모': hhStr_(t['메모'], 300), '입력자': hhStr_(t['입력자'], 20) };
  if (!/^gs?-/.test(o['ID'])) throw new Error('공약 기록 ID가 올바르지 않습니다');
  if (!/^\d{4}-\d{2}(-\d{2})?$/.test(o['날짜'])) throw new Error('공약 날짜가 올바르지 않습니다');
  return o;
}
function hhHRule_(t) {
  const n = k => Math.round(num_(t[k]));
  const o = { 'ID': hhId_(t['ID']), '적용일': hhStr_(t['적용일'], 10), '항목': hhStr_(t['항목'], 100), '완수': n('완수'), '완수+위반': n('완수+위반'), '미완': n('미완'), '미완+위반': n('미완+위반'), '내용': hhStr_(t['내용'], 5000), '입력자': hhStr_(t['입력자'], 20) };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o['적용일'])) throw new Error('적용일이 올바르지 않습니다');
  if (!o['항목']) throw new Error('항목을 입력하십시오');
  return o;
}
/** 여러 줄 한 번에 저장 (지난 기록 가져오기). 같은 ID는 덮어씀 */
function hhUpsertMany_(name, objs) {
  if (!objs.length) return 0;
  const { sh, head } = hhSheetReady_(name), last = sh.getLastRow();
  const idc = head.indexOf('ID');
  const cur = last >= 2 ? sh.getRange(2, 1, last - 1, head.length).getValues() : [];
  const at = new Map(); cur.forEach((r, i) => { const id = String(r[idc]).trim(); if (id) at.set(id, i); });
  const add = [];
  objs.forEach(o => {
    const i = at.get(o.ID);
    if (i !== undefined) head.forEach((h, c) => { if (h in o) cur[i][c] = o[h]; });
    else { add.push(head.map(h => (h in o ? o[h] : ''))); at.set(o.ID, -1); }
  });
  if (cur.length) { hhTextFormat_(sh, name, head, 2, cur.length); sh.getRange(2, 1, cur.length, head.length).setValues(cur); }
  if (add.length) { const r0 = Math.max(last, 1) + 1; hhTextFormat_(sh, name, head, r0, add.length); sh.getRange(r0, 1, add.length, head.length).setValues(add); }
  return objs.length;
}

/** req = { kind: 'tx'|'rule'|'memo', id } */
function hhDel_(req) {
  const name = HH_KIND[req.kind];
  if (!name) throw new Error('삭제할 종류가 올바르지 않습니다');
  const id = hhId_(req.id), sh = sheet_(name);
  const row = hhFindRow_(sh, hhHead_(sh), id);
  if (!row) return { ok: true, message: '이미 지워진 내역입니다' };
  let undone = false;
  if (req.kind === 'tx') {
    const prev = hhTxRowObj_(id), spec = prev ? hhLinkSpec_(prev) : null;
    if (invLocked_(spec)) throw new Error(HH_LOCK_MSG);
    if (spec) undone = hhUndoLink_(id);
  }
  sh.deleteRow(row);
  return { ok: true, invUndone: undone };
}

/** req = { renames?: [{what:'asset'|'cat'|'sub', type, cat, from, to}], cats?: [[구분,분류,소분류]], assets?: [[그룹,자산,숨김,메모,연결]], budgets?: [[분류,소분류,금액,월]] } */
function hhSettings_(req) {
  hhEnsureDaily_();
  (req.renames || []).forEach(hhRename_);
  if (req.cats) hhRewrite_('가계부분류', req.cats.map(r => [hhStr_(r[0], 4), hhStr_(r[1], 60), hhStr_(r[2], 2000)]).filter(r => r[1]));
  if (req.assets) hhRewrite_('가계부자산', req.assets.map(r => [hhStr_(r[0], 30), hhStr_(r[1], 80), r[2] ? 'Y' : '', hhStr_(r[3], 200), hhStr_(r[4], 80)]).filter(r => r[1]));
  if (req.budgets) hhRewrite_('가계부예산', req.budgets.map(r => {
    const m = String(r[3] || '').trim();
    return [hhStr_(r[0], 60), hhStr_(r[1], 60), Math.max(0, Math.round(Number(r[2])) || 0), /^\d{4}-\d{2}~?$/.test(m) ? m : ''];
  }).filter(r => r[0] && (r[2] > 0 || r[3])));
  return { ok: true };
}

function hhRewrite_(name, rows) {
  const sh = sheet_(name), head = hhHead_(sh), F = HH_TABS[name];
  const last = sh.getLastRow();
  if (last > 1) sh.getRange(2, 1, last - 1, head.length).clearContent();
  if (!rows.length) return;
  (HH_TEXT[name] || []).forEach(h => { const i = head.indexOf(h); if (i >= 0) sh.getRange(2, i + 1, rows.length, 1).setNumberFormat('@'); });
  const vals = rows.map(r => head.map(h => { const i = F.indexOf(h); return i >= 0 ? r[i] : ''; }));
  sh.getRange(2, 1, vals.length, head.length).setValues(vals);
}

/** 이름 바꾸기: 지난 내역·반복 내역에 적힌 이름도 함께 바꿈 */
function hhRename_(rn) {
  if (rn.what === 'move') return hhMove_(rn);
  const from = hhStr_(rn.from, 80), to = hhStr_(rn.to, 80);
  if (!from || !to || from === to) return;
  ['가계부', '가계부반복'].forEach(name => {
    const t = table_(name), c = t.col, changed = {};
    const get = (v, h) => (h in c ? String(v[c[h]]).trim() : '');
    for (let r = 1; r < t.values.length; r++) {
      const v = t.values[r];
      if (rn.what === 'asset') {
        ['자산', '받는자산'].forEach(h => { if (get(v, h) === from) { v[c[h]] = to; changed[h] = true; } });
      } else if (get(v, '구분') === rn.type) {
        if (rn.what === 'cat' && get(v, '분류') === from) { v[c['분류']] = to; changed['분류'] = true; }
        if (rn.what === 'sub' && get(v, '분류') === rn.cat && get(v, '소분류') === from) { v[c['소분류']] = to; changed['소분류'] = true; }
      }
    }
    Object.keys(changed).forEach(h => {
      const col = c[h];
      t.sh.getRange(2, col + 1, t.values.length - 1, 1).setValues(t.values.slice(1).map(v => [v[col]]));
    });
  });
}

/** 분류 옮기기: { what:'move', type, fromCat, fromSub(null = 그 분류 전체), toCat, toSub }
 *  소분류 → 다른 분류, 소분류 → 대분류로, 대분류 → 다른 분류의 소분류로 */
function hhMove_(rn) {
  const type = hhStr_(rn.type, 4), fc = hhStr_(rn.fromCat, 60), tc = hhStr_(rn.toCat, 60), ts = hhStr_(rn.toSub, 60);
  const fs = rn.fromSub === null || rn.fromSub === undefined ? null : hhStr_(rn.fromSub, 60);
  if (!type || !fc || !tc) return;
  ['가계부', '가계부반복'].forEach(name => {
    const t = table_(name), c = t.col;
    if (!('분류' in c) || !('소분류' in c)) return;
    const get = (v, h) => (h in c ? String(v[c[h]]).trim() : '');
    let n = 0;
    for (let r = 1; r < t.values.length; r++) {
      const v = t.values[r];
      if (get(v, '구분') !== type || get(v, '분류') !== fc) continue;
      if (fs !== null && get(v, '소분류') !== fs) continue;
      v[c['분류']] = tc; v[c['소분류']] = ts; n++;
    }
    if (!n) return;
    ['분류', '소분류'].forEach(h => { const col = c[h]; t.sh.getRange(2, col + 1, t.values.length - 1, 1).setValues(t.values.slice(1).map(v => [v[col]])); });
  });
}

/** 반복 내역: 마지막으로 만든 달 다음 달부터 이번 달(오늘 날짜까지)까지 채움 */
function hhRunRules_(dry) {
  const rt = table_('가계부반복'), c = rt.col;
  if (rt.values.length < 2) return 0;
  const now = new Date();
  const todayD = Utilities.formatDate(now, TZ, 'yyyy-MM-dd');
  const add = [], done = [];
  for (let r = 1; r < rt.values.length; r++) {
    const v = rt.values[r], g = h => (h in c ? hhVal_(v[c[h]], h) : '');
    const id = String(g('ID')).trim();
    if (!id) continue;
    const per = HH_PERIODS.indexOf(String(g('주기')).trim()) >= 0 ? String(g('주기')).trim() : '매월';
    const day = Math.min(31, Math.max(1, Math.round(num_(g('일'))) || 1));
    const start = String(g('시작')).trim(), endS = String(g('종료')).trim(), lastS = String(g('마지막생성')).trim();
    if (!/^\d{4}-\d{2}/.test(start)) continue;
    const clampD = ym => `${ym}-${('0' + Math.min(day, hhDays_(ym))).slice(-2)}`;
    const anchor = start.length >= 10 ? start.slice(0, 10) : clampD(start.slice(0, 7));
    const endD = !endS ? '' : endS.length >= 10 ? endS.slice(0, 10) : `${endS.slice(0, 7)}-${hhDays_(endS.slice(0, 7))}`;
    const lastD = lastS.length >= 10 ? lastS.slice(0, 10) : /^\d{4}-\d{2}$/.test(lastS) ? clampD(lastS) : hhAddDays_(anchor, -1);
    let d = hhOccAfter_(per, anchor, lastD), made = '', guard = 0;
    while (d && d <= todayD && (!endD || d <= endD) && guard++ < 400) {
      add.push({
        'ID': per === '매월' ? `${id}-${d.slice(0, 7).replace('-', '')}` : `${id}-${d.replace(/-/g, '')}`, '일시': `${d} 00:00:00`, '구분': g('구분'),
        '분류': g('분류'), '소분류': g('소분류'), '내용': g('내용'), '금액': num_(g('금액')), '자산': g('자산'),
        '받는자산': g('받는자산'), '메모': g('메모'), '반복': id, '입력자': '자동',
        '투자구분': g('구분') === '이체' ? g('투자구분') : '', '투자계좌': g('투자계좌'), '투자종목': g('투자종목'),
      });
      made = d; d = hhOccAfter_(per, anchor, d);
    }
    if (made) done.push([r + 1, made]);
  }
  if (dry) return add.length;   // 잠금 없이 '넣을 것이 있는지'만 확인
  let n = 0;
  if (add.length) {
    const sh = sheet_('가계부'), head = hhHead_(sh), idc = head.indexOf('ID') + 1, last = sh.getLastRow();
    const have = {};
    if (idc && last > 1) sh.getRange(2, idc, last - 1, 1).getValues().forEach(x => { have[String(x[0]).trim()] = true; });
    const fresh = add.filter(o => !have[o.ID]);
    const rows = fresh.map(o => head.map(h => (h in o ? o[h] : '')));
    if (rows.length) {
      hhTextFormat_(sh, '가계부', head, last + 1, rows.length);
      sh.getRange(last + 1, 1, rows.length, head.length).setValues(rows);
      n = rows.length;
      // 투자 앱 연결된 반복 이체 (예: 매월 ISA 입금)
      fresh.forEach(o => { const sp = hhLinkSpec_(o); if (sp) { try { hhApplyLink_(sp, o.ID); } catch (e) { /* 투자 앱 기록 실패는 내역 생성을 막지 않음 */ } } });
    }
  }
  done.forEach(([row, m]) => rt.sh.getRange(row, c['마지막생성'] + 1).setNumberFormat('@').setValue(m));
  return n;
}

/* 반복 주기 (편한가계부와 같은 목록) */
const HH_PERIODS = ['매일', '주중', '주말', '매주', '2주마다', '4주마다', '매월', '월말', '2개월마다', '3개월마다', '4개월마다', '6개월마다', '1년마다'];
const HH_PER_M = { '매월': 1, '2개월마다': 2, '3개월마다': 3, '4개월마다': 4, '6개월마다': 6, '1년마다': 12 };
const HH_PER_D = { '매주': 7, '2주마다': 14, '4주마다': 28 };
function hhAddDays_(d, k) { const t = new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10) + k)); return t.toISOString().slice(0, 10); }
function hhAddMonths_(ym, k) { const t = new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7) - 1 + k, 1)); return t.toISOString().slice(0, 7); }
function hhWd_(d) { return new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10))).getUTCDay(); }
/** 반복의 다음 날짜: anchor(시작일) 기준, after 보다 뒤의 첫 날짜 */
function hhOccAfter_(per, anchor, after) {
  const day = +anchor.slice(8, 10);
  if (per in HH_PER_M) {
    let ym = anchor.slice(0, 7);
    for (let i = 0; i < 1200; i++) { const d = `${ym}-${('0' + Math.min(day, hhDays_(ym))).slice(-2)}`; if (d > after) return d; ym = hhAddMonths_(ym, HH_PER_M[per]); }
    return '';
  }
  if (per === '월말') {
    let ym = anchor.slice(0, 7);
    for (let i = 0; i < 1200; i++) { const d = `${ym}-${hhDays_(ym)}`; if (d >= anchor && d > after) return d; ym = hhAddMonths_(ym, 1); }
    return '';
  }
  if (per in HH_PER_D) {
    const n = HH_PER_D[per];
    if (after < anchor) return anchor;
    const diff = Math.round((Date.UTC(+after.slice(0, 4), +after.slice(5, 7) - 1, +after.slice(8, 10)) - Date.UTC(+anchor.slice(0, 4), +anchor.slice(5, 7) - 1, day)) / 864e5);
    return hhAddDays_(anchor, (Math.floor(diff / n) + 1) * n);
  }
  let d = after < anchor ? anchor : hhAddDays_(after, 1);
  for (let i = 0; i < 8; i++) {
    const w = hhWd_(d);
    if (per === '매일' || (per === '주중' && w > 0 && w < 6) || (per === '주말' && (w === 0 || w === 6))) return d;
    d = hhAddDays_(d, 1);
  }
  return '';
}

function hhNextYm_(ym) {
  let y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7)) + 1;
  if (m > 12) { m = 1; y++; }
  return `${y}-${('0' + m).slice(-2)}`;
}
function hhDays_(ym) { return new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0).getDate(); }

/* ───────────────────────── 공통 도우미 ───────────────────────── */

function sheet_(name) {
  const s = SpreadsheetApp.getActive().getSheetByName(name);
  if (!s) throw new Error(`'${name}' 탭이 없습니다`);
  return s;
}

function table_(name) {
  const sh = sheet_(name);
  const values = sh.getDataRange().getValues();
  const headers = values[0].map(h => String(h).trim());
  const col = {};
  headers.forEach((h, i) => { if (h && !(h in col)) col[h] = i; });
  return { sh, values, headers, col };
}

function rowsAsObjects_(name, skip) {
  const t = table_(name), out = [];
  for (let r = 1; r < t.values.length; r++) {
    const row = t.values[r];
    if (row.every(v => v === '' || v === null)) continue;
    const o = {};
    t.headers.forEach((h, i) => { if (h) o[h] = clean_(row[i]); });
    if (skip && skip(o)) continue;
    out.push(o);
  }
  return out;
}

function appendByHeader_(name, obj) {
  const t = table_(name);
  const lastData = lastDataRow_(t);
  const row = lastData + 1;
  const values = t.headers.map(h => (h in obj ? obj[h] : ''));
  t.sh.getRange(row, 1, 1, values.length).setValues([values]);
  return row;
}

function lastDataRow_(t) {
  for (let r = t.values.length - 1; r >= 1; r--) {
    if (!t.values[r].every(v => v === '' || v === null)) return r + 1;
  }
  return 1;
}

function setCell_(t, r, header, value) {
  t.sh.getRange(r + 1, t.col[header] + 1).setValue(value);
  t.values[r][t.col[header]] = value;
}

function rate_() {
  const v = sheet_('설정').getDataRange().getValues();
  for (let r = 0; r < v.length; r++) if (String(v[r][0]).indexOf('환율') === 0) return num_(v[r][1]) || 1400;
  return 1400;
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) throw new Error('다른 저장이 진행 중입니다. 잠시 뒤 다시 저장하십시오.');
  try { const res = fn(); SpreadsheetApp.flush(); return res; }
  finally { lock.releaseLock(); }
}

// 시트에 적힌 날짜를 그대로 보내기 위해 시트의 시간대로 변환 (시트 시간대가 서울이 아니어도 날짜가 밀리지 않음)
let SHEET_TZ_ = null;
function sheetTz_() {
  if (!SHEET_TZ_) { try { SHEET_TZ_ = SpreadsheetApp.getActive().getSpreadsheetTimeZone() || TZ; } catch (e) { SHEET_TZ_ = TZ; } }
  return SHEET_TZ_;
}
// 시트에 쓸 날짜: 한국 시각 그대로 보이도록 (시트 시간대와 무관하게)
function kstWall_(d) {
  return Utilities.parseDate(Utilities.formatDate(d, TZ, 'yyyy-MM-dd HH:mm:ss'), sheetTz_(), 'yyyy-MM-dd HH:mm:ss');
}
function clean_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, sheetTz_(), "yyyy-MM-dd'T'HH:mm:ss");
  if (typeof v === 'number' && !isFinite(v)) return null;
  return v;
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function hash_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, 'dalton:' + s, Utilities.Charset.UTF_8)
    .map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
}

function num_(v) { const n = Number(v); return isFinite(n) ? n : 0; }
function round_(x, d) { const p = Math.pow(10, d); return Math.round(x * p) / p; }
function colLetter_(n) { let s = ''; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; }
