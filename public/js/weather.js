// 날씨 (기상청 단기예보): 내 주변 화면의 날씨 띠와 상세 화면의 날씨 칸
import { api } from './api.js';
import { crowdLevel, dayText, particle } from './crowd.js';
import { state } from './state.js';
import { sunTimes } from './sun.js';
import { WEEKDAYS, escapeHtml, parseYmd, storage, weekdayOf } from './util.js';

const KEEP_MS = 10 * 60 * 1000;
const EMOJI = { clear: '☀️', cloudy: '⛅', overcast: '☁️', rain: '🌧️', shower: '🌦️', sleet: '🌨️', snow: '❄️' };
const SKY_RANK = { clear: 0, cloudy: 1, overcast: 2 };
const cache = new Map();

/** 그 위치의 예보. 아직 쓸 수 없거나 실패하면 null (화면에서 숨김) */
export function weatherFor(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return Promise.resolve(null);
  // 예보가 5km 칸 단위라 소수점 둘째 자리(약 1km)까지만 보냄
  const key = `${lat.toFixed(2)},${lng.toFixed(2)}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.promise;
  const ask = () => api.weather({ lat: lat.toFixed(2), lng: lng.toFixed(2) });
  const promise = ask()
    // 기상청이 잠깐 느린 때가 있어서 한 번만 더 물어봄 (활용신청 전이면 바로 숨김)
    .then((data) => (data?.reason === 'error' ? new Promise((r) => setTimeout(r, 3000)).then(ask) : data))
    .then((data) => (data?.available ? data : null))
    .catch(() => null);
  cache.set(key, { at: Date.now(), promise });
  promise.then((data) => {
    if (!data) cache.delete(key); // 다음에 다시 확인
  });
  return promise;
}

const emoji = (d) => (d.night && d.kind === 'clear' ? '🌙' : EMOJI[d.kind] || '');
const degree = (v) => (v == null ? '–' : `${Math.round(v)}°`);

function isNight(lat, lng) {
  const sun = sunTimes(state.today, lat, lng);
  const now = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit' }).format(new Date());
  return sun ? now < sun.rise || now > sun.set : false;
}

/** days: 예보 날짜, crowd: Map(날짜 → 집중률) 또는 null */
function daysHtml(days, crowd = null, bestDate = null) {
  return `<ul class="wx-days">${days
    .map((d) => {
      const wd = weekdayOf(d.date);
      const rate = crowd?.get(d.date);
      const level = rate == null ? null : crowdLevel(rate);
      const cls = [d.date === bestDate && 'is-best', wd === 0 && 'sun', wd === 6 && 'sat'].filter(Boolean).join(' ');
      return `<li class="${cls}">
        <span class="wx-date">${d.night ? '오늘 밤' : `${d.date === state.today ? '오늘' : `${parseYmd(d.date).d}일`} <i>${WEEKDAYS[wd]}</i>`}</span>
        <span class="wx-icon" aria-hidden="true">${emoji(d)}</span>
        <span class="wx-label">${escapeHtml(d.label)}</span>
        <span class="wx-temp"><span class="sr-only">최저 </span>${degree(d.min)}<i>/</i><span class="sr-only">최고 </span><b>${degree(d.max)}</b></span>
        <span class="wx-pop"><span class="sr-only">비 올 확률 </span>💧${d.pop}%</span>
        ${level ? `<span class="wx-crowd lv-${level.key}">${level.label}</span>` : ''}
      </li>`;
    })
    .join('')}</ul>`;
}

/** 비·눈 예보가 없는 날 중 가장 덜 붐비는 날, 혼잡도 자료가 없으면 맑고 지내기 좋은 기온인 날 (이미 저문 오늘은 제외) */
export function pickBestDay(days, crowd = null) {
  const dry = days.filter((d) => d.dry && !d.night);
  if (!dry.length) return null;
  const rated = crowd ? dry.filter((d) => crowd.get(d.date) != null) : [];
  if (rated.length) {
    return { day: rated.reduce((a, b) => (crowd.get(b.date) < crowd.get(a.date) ? b : a)), by: 'crowd' };
  }
  // 하늘이 비슷하면 낮 기온이 20도에 가까운 날 (겨울엔 덜 추운 날, 여름엔 덜 더운 날)
  const comfort = (d) => (d.max == null ? 99 : Math.abs(d.max - 20));
  const better = (a, b) => SKY_RANK[b.kind] - SKY_RANK[a.kind] || comfort(b) - comfort(a);
  return { day: dry.reduce((a, b) => (better(a, b) < 0 ? b : a)), by: 'sky' };
}

/** 상세 화면. crowdDays: crowdFor() 결과 또는 null */
export function weatherSection(item, weather, crowdDays = null) {
  const days = weather.days.filter((d) => (!item.start || d.date >= item.start) && (!item.end || d.date <= item.end));
  if (!days.length) return '';
  const crowd = crowdDays ? new Map(crowdDays.filter((d) => d.rate != null).map((d) => [d.date, d.rate])) : null;
  const best = days.length > 1 ? pickBestDay(days, crowd) : null;

  let tip;
  if (days.length === 1) {
    const [only] = days;
    tip = `${only.night ? '오늘 밤은' : `${escapeHtml(dayText(only.date))}${particle(only.date, '은', '는')}`} ${only.dry ? '비·눈 예보가 없어요' : `<b>${escapeHtml(only.label)}</b> 예보가 있어요. 우산을 챙기세요`}`;
  } else if (!best) {
    tip = '앞으로 며칠은 비나 눈 예보가 있어요. 우산을 챙기세요';
  } else {
    const when = `<b>${escapeHtml(dayText(best.day.date))}</b>${particle(best.day.date, '이에요', '예요')}`;
    tip = best.by === 'crowd' ? `비·눈 예보 없이 가장 한산한 날은 ${when}` : `비·눈 예보 없이 나들이하기 좋은 날은 ${when}`;
  }
  return `<section class="detail-section wx" aria-labelledby="wxTitle">
    <h3 id="wxTitle">날씨</h3>
    <p class="crowd-tip">${tip}</p>
    ${daysHtml(days, crowd, best?.day.date)}
    <p class="crowd-note">기상청 단기예보 · 낮(9~18시) 기준${crowd?.size ? ' · 여유/보통/붐빔은 혼잡도 예측' : ''}${weather.demo ? ' · 예시 날씨' : ''}</p>
  </section>`;
}

// ===== 내 주변 화면의 날씨 띠 =====

const strip = document.getElementById('weatherStrip');
let requested = 0;

/** onIndoor: '실내 보기'를 눌렀을 때 */
export function initWeatherStrip({ onIndoor }) {
  strip.addEventListener('click', (e) => {
    if (e.target.closest('[data-indoor]')) return onIndoor();
    const head = e.target.closest('.wx-head');
    if (!head) return;
    const open = head.getAttribute('aria-expanded') !== 'true';
    head.setAttribute('aria-expanded', String(open));
    document.getElementById('weatherMore').hidden = !open;
    storage.set('weatherOpen', open);
  });
}

export async function updateWeatherStrip() {
  const loc = state.location;
  if (!loc) return;
  const id = ++requested;
  // 지난번에 날씨가 나왔으면 자리를 미리 잡아 두어 목록이 밀리지 않게
  if (strip.hidden && storage.get('weatherSeen')) {
    strip.hidden = false;
    strip.innerHTML = '<p class="wx-loading">날씨를 확인하는 중…</p>';
  }
  const weather = await weatherFor(loc.lat, loc.lng);
  if (id !== requested) return;
  storage.set('weatherSeen', Boolean(weather));
  strip.hidden = !weather;
  if (!weather) return;
  const { now, days } = weather;
  const icon = now.kind === 'clear' && isNight(loc.lat, loc.lng) ? '🌙' : EMOJI[now.kind];
  const today = days.find((d) => d.date === state.today);
  const open = Boolean(storage.get('weatherOpen'));
  // 한 줄로 보여 주고, 누르면 날짜별로 자세히
  const mini = days
    .filter((d) => d.date !== state.today)
    .slice(0, 4)
    .map((d) => `<span title="${escapeHtml(`${dayText(d.date)} ${d.label}`)}"><i>${WEEKDAYS[weekdayOf(d.date)]}</i>${emoji(d)}<span class="sr-only">${escapeHtml(d.label)}</span></span>`)
    .join('');
  strip.innerHTML = `
    <button type="button" class="wx-head" aria-expanded="${open}" aria-controls="weatherMore">
      <span class="wx-now-icon" aria-hidden="true">${icon}</span>
      <span class="wx-now-text"><b>${degree(now.temp)}</b> ${escapeHtml(now.label)}</span>
      <span class="wx-mini">${mini}</span>
      <svg class="caret" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
    </button>
    <div id="weatherMore" ${open ? '' : 'hidden'}>
      ${daysHtml(days)}
      <p class="crowd-note">${escapeHtml(loc.label)} · 기상청 단기예보 · 낮(9~18시) 기준${weather.demo ? ' · 예시 날씨' : ''}</p>
    </div>
    ${today && !today.dry && !today.night ? '<button type="button" class="wx-indoor" data-indoor>오늘 비·눈 소식이 있어요 · 실내 문화시설 보기</button>' : ''}`;
}
