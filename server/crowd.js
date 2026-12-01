// 관광지 혼잡도 예측
//
// 한국관광공사 "관광지 집중률 방문자 추이 예측 정보"(TatsCnctrRateService)는 관광지별로 오늘부터 30일 동안의
// 예상 집중률을 줍니다 (그 기간에 가장 붐비는 날 = 100, KT 이동통신 데이터 기반).
// 관광지를 이름으로만 구분하므로, 같은 시군구 안에서 이름이 맞는 TourAPI 관광지와 짝지어 저장합니다.
//
// 저장 형식 (dist/data/crowd.json): { start: 'YYYYMMDD', builtAt, ids: { [관광지 id]: [집중률, ...] } }
//   ids 의 배열은 start 날짜부터 하루씩, 값이 없는 날은 null
import { addDays, daysBetween, isYmd } from './lib/dates.js';
import { regionFromLdongCode } from './lib/regions.js';
import { TourApiError, createTourApi } from './tourApi.js';

export const CROWD_DAYS = 30;
// 짝짓는 방법이 바뀌면 올림: 같은 날 다시 배포해도 저장해 둔 파일을 다시 쓰지 않고 새로 받음
export const CROWD_FORMAT = 2;
// 공개된 명세에 오퍼레이션 이름이 없어서, 알려진 이름을 차례로 시도합니다.
export const CROWD_OPERATIONS = ['tatsCnctrRatedList', 'tatsCnctrRateList'];

// 시군구 코드가 바뀐 지역은 예전 코드로도 조회합니다.
// 2026년 광주·전남이 '전남광주통합특별시'로 합쳐지면서 TourAPI 코드와 혼잡도 데이터 코드가 어긋났고,
// 세종은 TourAPI 관광지에 시군구 코드가 없어서 목록에 안 잡힙니다.
export const LEGACY_SIGUNGU = [
  '29110', '29140', '29155', '29170', '29200', // 광주 동구·서구·남구·북구·광산구
  '46110', '46130', '46150', '46170', '46230', '46710', '46720', '46730', '46770', '46780', '46790',
  '46800', '46810', '46820', '46830', '46840', '46860', '46870', '46880', '46890', '46900', '46910', // 전남 22개 시군
  '36110', // 세종
];

const AUTH_CODES = new Set(['20', '30', '31', '32']); // 활용신청 안 됨 / 키 문제
const DAILY_LIMIT = '22'; // 하루 호출 한도
const PER_SECOND_LIMIT = '23'; // 초당 호출 한도 (잠깐 쉬었다 다시)
const isNoData = (err) => err.code === '03' || /NO_DATA/.test(err.message);

export class CrowdUnavailableError extends Error {
  constructor(message, reason) {
    super(message);
    this.name = 'CrowdUnavailableError';
    this.reason = reason; // 'not-applied' | 'limit' | 'no-operation' | 'no-data'
  }
}

/** 이름 비교용: 괄호 안 설명, 띄어쓰기, 기호를 빼고 소문자로 */
export function normalizeName(name) {
  return String(name ?? '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, '')
    .replace(/[\s·.,:'"`~!@#$%^&*_+=|\\/<>?-]/g, '')
    .toLowerCase();
}

function rateOf(row) {
  const value = Number(row.cnctrRate ?? row.cnctrRt ?? row.rate);
  return Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : null;
}

// 광주는 전남과 합쳐져 TourAPI 주소·지역이 '전남'으로 나옵니다.
const areaGroup = (region) => (region === '광주' ? '전남' : region);

/** 이름이 같은 관광지 하나 찾기 (없거나 애매하면 null) */
function findByName(list, key) {
  if (key.length < 2) return null;
  const exact = list.filter((p) => p.key === key);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;
  // "OO관광지" ↔ "OO 관광지(OO동)" 처럼 한쪽이 다른 쪽을 품는 경우 (짧은 이름 오인을 막으려 3글자 이상)
  if (key.length < 3) return null;
  const candidates = list.filter((p) => p.key.length >= 3 && (p.key.includes(key) || key.includes(p.key)));
  return candidates.length === 1 ? candidates[0] : null;
}

/**
 * API 응답 행(관광지 × 날짜)을 TourAPI 관광지 id 기준 30일 배열로 바꿉니다.
 * places: [{ id, title, addr, region, sigungu: '51130' }]
 * 1) 같은 시군구 코드 안에서 이름으로, 2) 코드가 안 맞으면 같은 시·도에서 주소에 시군구 이름이 들어 있는 곳 중 이름으로
 */
export function buildCrowdIndex(rows, places, { days = CROWD_DAYS } = {}) {
  const bySigungu = new Map();
  const byArea = new Map();
  for (const p of places) {
    const key = normalizeName(p.title);
    if (key.length < 2) continue;
    const entry = { id: p.id, key, tokens: String(p.addr || '').split(/\s+/) };
    if (p.sigungu) {
      if (!bySigungu.has(p.sigungu)) bySigungu.set(p.sigungu, []);
      bySigungu.get(p.sigungu).push(entry);
    }
    const area = areaGroup(p.region);
    if (area) {
      if (!byArea.has(area)) byArea.set(area, []);
      byArea.get(area).push(entry);
    }
  }

  const poolCache = new Map();
  function fallbackPool(areaCd, signguNm) {
    const area = areaGroup(regionFromLdongCode(areaCd));
    const cacheKey = `${area}|${signguNm}`;
    if (!poolCache.has(cacheKey)) {
      const all = byArea.get(area) || [];
      const name = String(signguNm || '').trim();
      const last = name.split(/\s+/).pop();
      const inSigungu = name ? all.filter((p) => p.tokens.includes(name) || p.tokens.includes(last)) : [];
      poolCache.set(cacheKey, inSigungu.length ? inSigungu : all);
    }
    return poolCache.get(cacheKey);
  }

  const matchCache = new Map();
  function match(row) {
    const sigungu = String(row.signguCd ?? '').trim();
    const cacheKey = `${sigungu}|${row.signguNm}|${row.tAtsNm}`;
    if (matchCache.has(cacheKey)) return matchCache.get(cacheKey);
    const key = normalizeName(row.tAtsNm);
    const found =
      findByName(bySigungu.get(sigungu) || [], key) ||
      findByName(fallbackPool(String(row.areaCd ?? sigungu.slice(0, 2)), row.signguNm), key);
    const id = found ? found.id : null;
    matchCache.set(cacheKey, id);
    return id;
  }

  const byId = new Map();
  const stats = new Map(); // 시도코드 → { names, matched, misses } (배포 기록용)
  let start = null;
  for (const row of rows) {
    const date = String(row.baseYmd ?? '').trim();
    const rate = rateOf(row);
    if (!isYmd(date) || rate == null || !row.tAtsNm) continue;
    const id = match(row);
    const areaCd = String(row.areaCd ?? String(row.signguCd ?? '').slice(0, 2));
    if (!stats.has(areaCd)) stats.set(areaCd, { names: new Set(), matched: new Set(), misses: [] });
    const st = stats.get(areaCd);
    const label = `${row.signguCd} ${row.signguNm ?? ''} ${row.tAtsNm}`;
    if (!st.names.has(label)) {
      st.names.add(label);
      if (id) st.matched.add(label);
      else if (st.misses.length < 3) st.misses.push(label);
    }
    if (!id) continue;
    if (!byId.has(id)) byId.set(id, new Map());
    byId.get(id).set(date, rate);
    if (!start || date < start) start = date;
  }
  if (!start) return { start: null, ids: {}, stats };

  const ids = {};
  for (const [id, dates] of byId) {
    const series = Array.from({ length: days }, (_, i) => dates.get(addDays(start, i)) ?? null);
    if (series.some((v) => v != null)) ids[id] = series;
  }
  return { start, ids, stats };
}

/** 관광지가 있는 시군구 목록: [{ areaCd: '51', signguCd: '51130' }] */
export function sigunguList(places, extra = []) {
  const set = new Set([...places.map((p) => p.sigungu), ...extra].filter((s) => /^\d{5}$/.test(s || '')));
  return [...set].sort().map((signguCd) => ({ areaCd: signguCd.slice(0, 2), signguCd }));
}

async function mapLimit(values, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < values.length) {
      const i = next++;
      await fn(values[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker));
}

/**
 * 시군구마다 집중률 예측을 받아 관광지와 짝지은 결과를 돌려줍니다.
 * 활용신청이 안 되어 있거나 오퍼레이션을 못 찾으면 CrowdUnavailableError.
 */
export async function fetchCrowd({ serviceKey, apiBase, mobileApp, places, fetchImpl, retries = 2, retryDelayMs = 2000, log = console.log }) {
  const api = createTourApi({ serviceKey, apiBase, mobileApp, fetchImpl, retries, retryDelayMs });
  const areas = sigunguList(places, LEGACY_SIGUNGU);
  if (areas.length === 0) throw new CrowdUnavailableError('관광지에 시군구 코드가 없습니다.', 'no-data');

  async function list(operation, area) {
    try {
      return await api.listAll(operation, area, { pageSize: 1000, concurrency: 1 });
    } catch (err) {
      if (!(err instanceof TourApiError) || String(err.code) !== PER_SECOND_LIMIT) throw err;
      await new Promise((r) => setTimeout(r, retryDelayMs));
      return api.listAll(operation, area, { pageSize: 1000, concurrency: 1 });
    }
  }

  // 1) 첫 시군구로 오퍼레이션 이름과 활용신청 여부 확인
  let operation = null;
  let lastError = null;
  const rows = [];
  for (const candidate of CROWD_OPERATIONS) {
    try {
      rows.push(...(await list(candidate, areas[0])));
      operation = candidate;
      break;
    } catch (err) {
      if (!(err instanceof TourApiError)) throw err;
      if (AUTH_CODES.has(String(err.code))) {
        throw new CrowdUnavailableError(err.message, 'not-applied');
      }
      if (String(err.code) === DAILY_LIMIT) throw new CrowdUnavailableError(err.message, 'limit');
      if (isNoData(err)) {
        operation = candidate; // 이 시군구만 자료가 없음
        break;
      }
      lastError = err; // 없는 오퍼레이션 등: 다음 이름으로
    }
  }
  if (!operation) {
    throw new CrowdUnavailableError(`오퍼레이션을 찾지 못했습니다 (${CROWD_OPERATIONS.join(', ')}: ${lastError?.message})`, 'no-operation');
  }

  // 2) 나머지 시군구 (한도에 걸리면 받은 데까지만)
  let calls = 1;
  let limited = false;
  let failed = 0;
  await mapLimit(areas.slice(1), 2, async (area) => {
    if (limited) return;
    try {
      calls += 1;
      rows.push(...(await list(operation, area)));
    } catch (err) {
      if (err instanceof TourApiError && String(err.code) === DAILY_LIMIT) limited = true;
      else if (!(err instanceof TourApiError && isNoData(err))) failed += 1; // 자료 없는 시군구는 그냥 건너뜀
    }
  });

  const index = buildCrowdIndex(rows, places);
  const matched = Object.keys(index.ids).length;
  const names = new Set(rows.map((r) => `${r.signguCd}|${r.tAtsNm}`)).size;
  log(`  혼잡도: ${operation} · 시군구 ${areas.length}곳 중 ${calls}곳 조회${limited ? ' (호출 한도로 중단)' : ''}` +
    `${failed ? `, 실패 ${failed}` : ''} · 관광지 ${names}곳 중 ${matched}곳 연결`);
  if (rows[0]) log(`  혼잡도 응답 필드: ${Object.keys(rows[0]).join(', ')}`);
  const byArea = [...index.stats].sort(([a], [b]) => a.localeCompare(b));
  log(`  혼잡도 시도별 연결: ${byArea.map(([cd, st]) => `${regionFromLdongCode(cd) || cd} ${st.matched.size}/${st.names.size}`).join(', ')}`);
  for (const [cd, st] of byArea) {
    if (st.names.size >= 5 && st.matched.size / st.names.size < 0.3) log(`    ${regionFromLdongCode(cd) || cd} 예: ${st.misses.join(' | ')}`);
  }
  const noData = regionsWithoutData(places, index.ids);
  if (noData.length) {
    const queried = (region) => areas.filter((a) => places.some((p) => p.region === region && p.sigungu === a.signguCd)).map((a) => a.signguCd);
    for (const region of noData) log(`  혼잡도 자료 없음: ${region} (조회한 코드 예: ${queried(region).slice(0, 4).join(', ') || '없음'})`);
  }
  const { stats, ...result } = index;
  return { ...result, noData, operation, partial: limited };
}

/** 관광지가 꽤 있는데 예측이 하나도 연결되지 않은 시·도 (화면에서 '데이터 없음' 안내용) */
export function regionsWithoutData(places, ids, { minPlaces = 50 } = {}) {
  const count = new Map();
  for (const p of places) {
    if (!p.region || p.region === '기타') continue;
    const c = count.get(p.region) || { all: 0, matched: 0 };
    c.all += 1;
    if (ids[p.id]) c.matched += 1;
    count.set(p.region, c);
  }
  return [...count].filter(([, c]) => c.all >= minPlaces && c.matched === 0).map(([region]) => region).sort();
}

/** 저장해 둔 예측을 오늘 기준으로 계속 써도 되는지 (며칠 지나면 앞부분만 잘라 씀) */
export function crowdUsable(crowd, today, { minDays = 7 } = {}) {
  if (!crowd?.start || !crowd.ids || !isYmd(crowd.start)) return false;
  const offset = daysBetween(crowd.start, today);
  return offset >= 0 && CROWD_DAYS - offset >= minDays;
}

// ===== 데모 =====

function seeded(seed) {
  let s = seed % 2147483647 || 1;
  return () => (s = (s * 48271) % 2147483647) / 2147483647;
}

/** 예시 데이터: 주말에 붐비고 평일에 한산한 30일 패턴 */
export function demoCrowd(places, today) {
  const ids = {};
  for (const p of places) {
    if (!['12', '14', '28'].includes(p.typeId)) continue;
    const rand = seeded(Number(p.id) || 7);
    const base = 25 + rand() * 25;
    const raw = Array.from({ length: CROWD_DAYS }, (_, i) => {
      const date = addDays(today, i);
      const day = new Date(Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8))).getUTCDay();
      const weekend = day === 0 || day === 6 ? 35 + rand() * 25 : 0;
      return base + weekend + rand() * 18;
    });
    const max = Math.max(...raw);
    ids[p.id] = raw.map((v) => Math.round((v / max) * 100));
  }
  return { start: today, ids };
}
