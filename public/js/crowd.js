// 관광지 혼잡도 예측 (한국관광공사 "관광지 집중률 방문자 추이 예측")
// 상세 화면에 앞으로 2주를 막대로 보여 주고, 가장 한산한 날을 알려 줍니다.
// 값은 그 관광지가 30일 중 가장 붐비는 날을 100으로 본 상대값입니다.
import { state } from './state.js';
import { WEEKDAYS, addDays, daysBetween, escapeHtml, josa, parseYmd, weekdayOf } from './util.js';

const SHOW_DAYS = 14;
let file = null;

export function crowdAvailable() {
  return (state.meta?.dataStatus?.crowd?.count ?? 0) > 0;
}

function load() {
  if (!file) {
    const version = encodeURIComponent(state.meta.dataBuiltAt || state.meta.today);
    file = fetch(`/data/crowd.json?v=${version}`)
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null);
    file.then((data) => {
      if (!data) file = null; // 실패하면 다음에 다시 시도
    });
  }
  return file;
}

/** 오늘부터 최대 14일: [{ date, rate|null }] (예측이 없으면 null) */
export async function crowdFor(id) {
  if (!crowdAvailable() || !id) return null;
  const data = await load();
  const series = data?.ids?.[id];
  if (!series || !data.start) return null;
  const offset = daysBetween(data.start, state.today);
  if (offset < 0) return null;
  const days = [];
  for (let i = 0; i < SHOW_DAYS && offset + i < series.length; i++) {
    days.push({ date: addDays(state.today, i), rate: series[offset + i] ?? null });
  }
  return days.filter((d) => d.rate != null).length >= 3 ? days : null;
}

/** 혼잡도 예측 데이터가 아예 없는 시·도인지 (예: 통합 뒤의 광주·전남) */
export async function crowdMissingFor(region) {
  if (!crowdAvailable() || !region) return false;
  const data = await load();
  return Array.isArray(data?.noData) && data.noData.includes(region);
}

export function crowdMissingSection(region) {
  const where = region === '광주·전남' ? '광주·전남(전남광주통합특별시)은 2026년 7월 행정구역 통합 뒤로' : `${escapeHtml(region)} 지역은 지금`;
  return `<section class="detail-section crowd crowd-missing" aria-labelledby="crowdTitle">
    <div class="crowd-head"><h3 id="crowdTitle">혼잡도 예측</h3></div>
    <p class="crowd-tip">${where} 한국관광공사 혼잡도 예측 데이터가 나오지 않고 있어요. 데이터가 나오면 자동으로 보여 드릴게요.</p>
  </section>`;
}

export function crowdLevel(rate) {
  if (rate < 35) return { key: 'low', label: '여유' };
  if (rate < 65) return { key: 'mid', label: '보통' };
  return { key: 'high', label: '붐빔' };
}

export function dayText(ymd) {
  const { m, d } = parseYmd(ymd);
  return `${m}월 ${d}일(${WEEKDAYS[weekdayOf(ymd)]})`;
}

/** '12월 6일(토)' 뒤에 붙일 조사: 괄호 안 요일 글자의 받침 기준 (토 → 가/예요, 월 → 이/이에요) */
export function particle(ymd, withBatchim, withoutBatchim) {
  const wd = WEEKDAYS[weekdayOf(ymd)];
  return josa(wd, withBatchim, withoutBatchim).slice(wd.length);
}

function lowest(days) {
  return days.reduce((best, d) => (d.rate != null && (!best || d.rate < best.rate) ? d : best), null);
}

export function crowdReadout(date, rate, isToday) {
  if (rate == null) return `${dayText(date)} · 예측 없음`;
  return `${isToday ? '오늘 ' : ''}${dayText(date)} · ${crowdLevel(rate).label} (집중률 ${rate})`;
}

export function crowdSection(days) {
  const today = days[0];
  const best = lowest(days);
  const weekendBest = lowest(days.filter((d) => [0, 6].includes(weekdayOf(d.date))));

  let tip;
  if (best.date === today.date) tip = '오늘이 앞으로 2주 중 <b>가장 한산</b>할 것 같아요';
  else tip = `2주 중 가장 한산한 날은 <b>${escapeHtml(dayText(best.date))}</b>${particle(best.date, '이에요', '예요')}`;
  if (weekendBest && weekendBest.date !== best.date && ![0, 6].includes(weekdayOf(best.date))) {
    tip += `<br>주말에 간다면 <b>${escapeHtml(dayText(weekendBest.date))}</b>${particle(weekendBest.date, '이', '가')} 덜 붐벼요`;
  }

  const bars = days
    .map((d, i) => {
      const wd = weekdayOf(d.date);
      const isToday = i === 0;
      const isBest = d.date === best.date;
      const cls = ['crowd-col', isToday && 'is-today', isBest && 'is-best', d.rate == null && 'is-empty', wd === 0 && 'sun', wd === 6 && 'sat']
        .filter(Boolean)
        .join(' ');
      return `<button type="button" class="${cls}" style="--h:${d.rate ?? 0}" data-date="${d.date}" data-rate="${d.rate ?? ''}" aria-label="${escapeHtml(crowdReadout(d.date, d.rate, isToday))}">
        <span class="crowd-track">${isBest ? '<span class="crowd-tag">추천</span>' : ''}<span class="crowd-bar"></span></span>
        <span class="crowd-day">${isToday ? '오늘' : parseYmd(d.date).d}</span>
        <span class="crowd-wd">${WEEKDAYS[wd]}</span>
      </button>`;
    })
    .join('');

  const level = today.rate != null ? crowdLevel(today.rate) : null;
  return `<section class="detail-section crowd" aria-labelledby="crowdTitle">
    <div class="crowd-head">
      <h3 id="crowdTitle">혼잡도 예측</h3>
      ${level ? `<span class="crowd-pill lv-${level.key}">오늘 ${level.label}</span>` : ''}
    </div>
    <p class="crowd-tip">${tip}</p>
    <div class="crowd-chart">${bars}</div>
    <p class="crowd-readout" aria-live="polite">${escapeHtml(crowdReadout(today.date, today.rate, true))}</p>
    <p class="crowd-note">한국관광공사 예측 · KT 이동통신 데이터 기반 · 막대가 높을수록 붐벼요 (가장 붐비는 날 = 100)</p>
  </section>`;
}

/** 목록 카드에 '오늘 여유/보통/붐빔' 표시 (예측이 있는 관광지만, 카드를 그린 뒤에 붙임) */
export async function decorateCrowdCards(container) {
  if (!crowdAvailable()) return;
  const data = await load();
  if (!data?.ids || !data.start) return;
  const offset = daysBetween(data.start, state.today);
  if (offset < 0) return;
  for (const card of container.querySelectorAll('.card[data-id]:not([data-crowd])')) {
    card.dataset.crowd = '';
    const rate = data.ids[card.dataset.id]?.[offset];
    if (rate == null) continue;
    const level = crowdLevel(rate);
    card.querySelector('.card-badges')?.insertAdjacentHTML(
      'beforeend',
      `<span class="badge crowd-badge lv-${level.key}" title="혼잡도 예측 (집중률 ${rate})">오늘 ${level.label}</span>`,
    );
  }
}

/** 막대를 누르거나 손가락·마우스를 올리면 아래 줄에 그날 예측을 보여 줌 */
export function bindCrowdChart(root) {
  const show = (e) => {
    const col = e.target.closest?.('.crowd-col');
    if (!col) return;
    const section = col.closest('.crowd');
    section.querySelectorAll('.crowd-col.is-active').forEach((el) => el.classList.remove('is-active'));
    col.classList.add('is-active');
    const rate = col.dataset.rate === '' ? null : Number(col.dataset.rate);
    section.querySelector('.crowd-readout').textContent = crowdReadout(col.dataset.date, rate, col.classList.contains('is-today'));
  };
  root.addEventListener('click', show);
  root.addEventListener('pointerover', show);
  root.addEventListener('focusin', show);
}
