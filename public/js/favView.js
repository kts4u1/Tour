// "찜한 곳" 화면: 행사 / 가 볼 곳 / 맛집·카페·숙소로 나눠 가까운 순으로 보여 줍니다.
import { openDetail, openFoodDetail } from './detail.js';
import { favorites, onFavoritesChange } from './favorites.js';
import { foodCardHtml } from './food.js';
import { cardHtml } from './nearby.js';
import { state } from './state.js';
import { distanceKm } from './util.js';

const dialog = document.getElementById('favDialog');
const body = document.getElementById('favBody');
const button = document.getElementById('favOpen');
const count = document.getElementById('favCount');
const byKey = new Map();

function withDistance(f) {
  const loc = state.location;
  const km = loc && Number.isFinite(f.lat) && Number.isFinite(f.lng) ? distanceKm(loc.lat, loc.lng, f.lat, f.lng) : null;
  return f.t === 'food' ? { ...f, distanceM: km == null ? null : Math.round(km * 1000) } : { ...f, distanceKm: km };
}

const km = (f) => (f.t === 'food' ? (f.distanceM ?? Infinity) / 1000 : f.distanceKm ?? Infinity);
const ended = (f) => Boolean(f.end) && f.end < state.today;

function section(title, list, cardOf) {
  if (!list.length) return '';
  return `<section class="fav-group"><h3 class="group-title">${title} <span>${list.length}개</span></h3>
    <div class="card-list">${list.map(cardOf).join('')}</div></section>`;
}

function render() {
  const all = favorites().map(withDistance);
  byKey.clear();
  for (const f of all) byKey.set(`${f.t}:${f.id}`, f);
  if (!all.length) {
    body.innerHTML = `<div class="empty"><strong>아직 찜한 곳이 없어요</strong>마음에 드는 곳의 하트를 누르면 여기에 모여요.</div>`;
    return;
  }
  const near = (a, b) => km(a) - km(b);
  // 행사는 끝난 것을 뒤로, 나머지는 빨리 끝나는 순
  const events = all.filter((f) => f.t === 'tour' && f.start).sort((a, b) => ended(a) - ended(b) || (a.end < b.end ? -1 : a.end > b.end ? 1 : near(a, b)));
  const places = all.filter((f) => f.t === 'tour' && !f.start).sort(near);
  const foods = all.filter((f) => f.t === 'food').sort(near);
  body.innerHTML =
    section('축제·행사', events, (f) => cardHtml(f, state.today)) +
    section('가 볼 곳', places, (f) => cardHtml(f, state.today)) +
    section('맛집·카페·숙소', foods, foodCardHtml) +
    '<p class="hint">찜은 이 기기에만 저장돼요. 행사 날짜와 평점은 찜했을 때 기준이니 가기 전에 한 번 더 확인하세요.</p>';
}

function renderCount(list) {
  count.textContent = list.length > 99 ? '99+' : String(list.length);
  count.hidden = !list.length;
  button.setAttribute('aria-label', list.length ? `찜한 곳 ${list.length}개 보기` : '찜한 곳 보기');
}

function open(card) {
  const f = byKey.get(`${card.classList.contains('food-card') ? 'food' : 'tour'}:${card.dataset.id}`);
  if (!f) return;
  if (f.t === 'food') openFoodDetail(f);
  else openDetail(f);
}

export function initFavView() {
  button.addEventListener('click', () => {
    render();
    dialog.showModal();
    dialog.scrollTop = 0;
  });
  body.addEventListener('click', (e) => {
    const card = e.target.closest('.card[data-id]');
    if (card) open(card);
  });
  body.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const card = e.target.closest('.card[data-id]');
    if (!card) return;
    e.preventDefault();
    open(card);
  });
  onFavoritesChange((list) => {
    renderCount(list);
    if (dialog.open) render();
  });
  renderCount(favorites());
}
