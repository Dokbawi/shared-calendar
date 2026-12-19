import { addDays, isDate, loadHolidays, today, watchToday, weekday } from '../dates/index.mjs';

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
const FIRST_MONTH = '0001-01';
const LAST_MONTH = '9999-12';
const SHIFTS = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
const MAX_ENTRIES = 4;
const RETRY_DELAY = 60_000;
const CACHE_SIZE = 6;
const CHECKED_TIME = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', dateStyle: 'short', timeStyle: 'short',
});

function button(document, className, text, label) {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = className;
  element.textContent = text;
  if (label) element.setAttribute('aria-label', label);
  return element;
}

function element(document, tag, className, text = '') {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

function monthLength(month) {
  const end = new Date(month + '-01');
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  return end.getUTCDate();
}

function moveMonth(month, delta, day) {
  const start = new Date(month + '-01');
  start.setUTCMonth(start.getUTCMonth() + delta);
  const target = start.toISOString().slice(0, 7);
  if (target < FIRST_MONTH || target > LAST_MONTH || !/^\d{4}-\d{2}$/.test(target)) return null;
  return target + '-' + String(Math.min(day, monthLength(target))).padStart(2, '0');
}

function indexEvents(events) {
  const byDate = new Map();
  for (const event of events) {
    if (!byDate.has(event.date)) byDate.set(event.date, []);
    byDate.get(event.date).push(event);
  }
  return byDate;
}

function holidayRecord(year, payload, previous) {
  if (!Array.isArray(payload?.days)) throw new Error('Missing holiday dates');
  const days = new Map();
  for (const { date, name } of payload.days) {
    if (!isDate(date) || Number(date.slice(0, 4)) !== year || typeof name !== 'string' || !name) continue;
    if (!days.has(date)) days.set(date, []);
    days.get(date).push(name);
  }
  if (!payload.source && !days.size && previous?.source) {
    return { ...previous, stale: true };
  }
  return { ...payload, days: new Map([...days].map(([date, names]) => [date, [...new Set(names)].join(' · ')])) };
}

export function mountMonth(host, { onSelect, onCreate, onOpen, onMore, onDayChange, loadYear = loadHolidays }) {
  const document = host.ownerDocument;
  const page = document.defaultView;
  const root = element(document, 'section', 'calendar-month');
  root.setAttribute('aria-label', '월간 달력');
  const toolbar = element(document, 'header', 'calendar-month-heading');
  const title = element(document, 'h2', 'calendar-month-title');
  title.setAttribute('aria-live', 'polite');
  const yearText = element(document, 'span', 'calendar-month-year');
  const monthText = element(document, 'span', 'calendar-month-name');
  title.append(yearText, ' ', monthText);
  const controls = element(document, 'div', 'calendar-month-controls');
  const prev = button(document, 'calendar-month-prev', '‹', '이전 달');
  const now = button(document, 'calendar-month-today', '오늘');
  const next = button(document, 'calendar-month-next', '›', '다음 달');
  controls.append(prev, now, next);
  toolbar.append(title, controls);

  const weekdays = element(document, 'div', 'calendar-month-weekdays');
  for (const day of WEEKDAYS) weekdays.append(element(document, 'span', 'calendar-month-weekday', day));
  weekdays.setAttribute('aria-hidden', 'true');
  const grid = element(document, 'div', 'calendar-month-grid');
  const status = element(document, 'p', 'calendar-month-availability');
  status.setAttribute('role', 'status');
  root.append(toolbar, weekdays, grid, status);
  host.append(root);

  const days = new Map();
  const cache = new Map();
  const loading = new Map();
  let month;
  let selected;
  let current = today();
  let nextMonth;
  let eventList;
  let eventsByDate = new Map();
  let person;
  let visibleYears = new Set();
  let pointerType;
  let stopClock;
  let disposed = false;
  let capacity = 2;
  let gridHeight = 0;
  let dotsOnly = false;
  // Reserve the date and overflow link. Use larger click targets on tall rows.
  function rowCapacity() {
    if (!gridHeight) return 2;
    const height = gridHeight / Number(grid.dataset.weeks);
    const compact = height < 39;
    const spacious = height >= 84;
    grid.dataset.compact = String(compact);
    grid.dataset.spacious = String(spacious);
    return compact || dotsOnly ? -1 : Math.min(MAX_ENTRIES, Math.floor((height - 39) / (spacious ? 22 : 18)));
  }
  const resize = page?.ResizeObserver && new page.ResizeObserver(([entry]) => {
    if (disposed || !grid.dataset.weeks) return;
    gridHeight = entry.contentRect.height;
    dotsOnly = (entry.borderBoxSize?.[0]?.inlineSize ?? grid.offsetWidth) <= 520;
    const next = rowCapacity();
    if (next === capacity) return;
    capacity = next;
    for (const day of days.values()) paintEntries(day);
  });
  resize?.observe(grid);

  function paintDate(day) {
    const names = cache.get(day.year)?.days.get(day.date) ?? '';
    if (day.holiday.textContent !== names) day.holiday.textContent = names;
    day.cell.classList.toggle('calendar-month-holiday', Boolean(names));
    if (day.holiday.title !== names) day.holiday.title = names;
    const count = eventsByDate.get(day.date)?.length ?? 0;
    const label = [
      `${day.year}년 ${day.month}월 ${day.number.textContent}일 ${WEEKDAYS[day.weekday]}요일`,
      names,
      count ? `일정 ${count}개` : '',
    ].filter(Boolean).join(', ');
    if (day.pick.getAttribute('aria-label') !== label) day.pick.setAttribute('aria-label', label);
  }

  function paintEntries(day) {
    const entries = eventsByDate.get(day.date) ?? [];
    if (!entries.length && !day.signature) return;
    const showDots = capacity < 0 || !resize;
    const preview = entries.slice(0, showDots ? 3 : capacity).map((entry) => [entry, person(entry.authorId)]);
    const rows = preview.slice(0, Math.max(0, capacity)).map(([entry, author]) => {
      const time = entry.start ? entry.start.slice(0, 5) : '';
      const text = [time, entry.displayTitle ?? entry.title].filter(Boolean).join(' ');
      return [entry.id, text, author.letter, author.name, author.owner, entry.done, entry.visibility];
    });
    const dots = showDots ? preview.slice(0, 3).map(([, author]) => author.owner) : [];
    const signature = JSON.stringify([capacity, entries.length, rows, dots]);
    if (day.signature === signature) return;
    day.signature = signature;

    const active = document.activeElement;
    const restore = day.entries.contains(active);
    let focus = day.pick;
    const fragment = document.createDocumentFragment();
    for (const [id, text, letter, name, owner, done, visibility] of rows) {
      const label = [text, '작성 ' + name, visibility === 'private' ? '개인' : '공유', done && '완료']
        .filter(Boolean).join(', ');
      const entry = button(document, 'calendar-month-event', '', label);
      entry.title = label;
      entry.dataset.entry = id;
      entry.dataset.entryDate = day.date;
      entry.classList.toggle('calendar-month-event-done', Boolean(done));
      const initial = element(document, 'span', 'calendar-month-initial', letter);
      initial.setAttribute('aria-hidden', 'true');
      initial.classList.toggle('calendar-month-friend', !owner);
      entry.append(initial);
      if (done) entry.append(element(document, 'span', 'calendar-month-check', '✓'));
      entry.append(element(document, 'span', 'calendar-month-event-title', text));
      if (visibility === 'private') entry.append(element(document, 'span', 'calendar-month-private'));
      fragment.append(entry);
      if (restore && active.dataset.entry === id) focus = entry;
    }
    if (capacity >= 0 && entries.length > capacity) {
      const extra = entries.length - capacity;
      const more = button(document, 'calendar-month-more', `+${extra}개 더보기`, `일정 ${extra}개 더보기`);
      more.dataset.more = day.date;
      fragment.append(more);
      if (restore && active.dataset.more) focus = more;
    }
    day.entries.replaceChildren(fragment);
    day.dots.replaceChildren(...dots.map(owner => element(document, 'span',
      'calendar-month-dot' + (owner ? '' : ' calendar-month-friend'))));
    if (restore) focus.focus({ preventScroll: true });
  }

  function setSelected(date, value) {
    const day = days.get(date);
    if (!day) return;
    day.pick.setAttribute('aria-pressed', String(value));
    day.pick.tabIndex = value ? 0 : -1;
  }

  function setCurrent(date, value) {
    const day = days.get(date);
    if (!day) return;
    if (value) day.pick.setAttribute('aria-current', 'date');
    else day.pick.removeAttribute('aria-current');
  }

  function renderMonth() {
    yearText.textContent = Number(month.slice(0, 4)) + '년';
    monthText.textContent = Number(month.slice(5)) + '월';
    prev.disabled = month === FIRST_MONTH;
    next.disabled = month === LAST_MONTH;
    const first = month + '-01';
    const start = weekday(first);
    const length = monthLength(month);
    const weeks = Math.ceil((start + length) / 7);
    grid.dataset.weeks = weeks;
    capacity = rowCapacity();
    days.clear();
    visibleYears = new Set();
    const fragment = document.createDocumentFragment();
    for (let index = 0; index < weeks * 7; index++) {
      const cell = element(document, 'div', 'calendar-month-day');
      fragment.append(cell);
      const offset = index - start;
      if ((month === FIRST_MONTH && offset < 0) || (month === LAST_MONTH && offset >= length)) continue;
      const date = addDays(first, offset);
      const year = Number(date.slice(0, 4));
      cell.dataset.day = date;
      cell.classList.toggle('calendar-month-outside', !date.startsWith(month));
      const pick = button(document, 'calendar-month-date', '');
      pick.dataset.date = date;
      const number = element(document, 'span', 'calendar-month-number', String(Number(date.slice(8))));
      const holiday = element(document, 'span', 'calendar-month-holiday-name');
      const dots = element(document, 'span', 'calendar-month-dots');
      dots.setAttribute('aria-hidden', 'true');
      const entries = element(document, 'div', 'calendar-month-entries');
      pick.append(number, holiday, dots);
      cell.append(pick, entries);
      const day = { date, year, month: Number(date.slice(5, 7)), weekday: index % 7,
        cell, pick, number, holiday, entries, dots, signature: null };
      days.set(date, day);
      visibleYears.add(year);
      setSelected(date, date === selected);
      if (date === current) setCurrent(date, true);
      paintDate(day);
      paintEntries(day);
    }
    grid.replaceChildren(fragment);
  }

  function renderStatus() {
    const notes = [];
    for (const year of visibleYears) {
      const record = cache.get(year);
      if (!record?.stale) continue;
      if (Number.isFinite(record.checkedAt)) {
        notes.push(`${year}년 공휴일 마지막 확인 ${CHECKED_TIME.format(record.checkedAt)}`);
      } else if (record.source === 'reference') {
        notes.push(`${year}년 공휴일 참고본`);
      } else {
        notes.push(`${year}년 공휴일을 확인하지 못했어요.`);
      }
    }
    const text = notes.join(' · ');
    if (status.textContent !== text) status.textContent = text;
  }

  async function fetchHolidays(year) {
    const controller = new AbortController();
    loading.set(year, controller);
    const previous = cache.get(year);
    let record;
    try {
      const payload = await loadYear(year, { signal: controller.signal });
      record = holidayRecord(year, payload, previous);
    } catch {
      record = { ...previous, days: previous?.days ?? new Map(), stale: true };
    }
    if (loading.get(year) !== controller) return;
    loading.delete(year);
    cache.delete(year);
    cache.set(year, { ...record, openedOn: current, fetchedAt: Date.now() });
    if (cache.size > CACHE_SIZE) {
      const oldest = [...cache.keys()].find(cached => !visibleYears.has(cached));
      if (oldest !== undefined) cache.delete(oldest);
    }
    for (const day of days.values()) if (day.year === year) paintDate(day);
    renderStatus();
  }

  function refreshHolidays() {
    if (disposed || document.hidden) return;
    for (const year of visibleYears) {
      const record = cache.get(year);
      if (loading.has(year)) continue;
      if (!record || record.openedOn !== current || (record.stale && Date.now() - record.fetchedAt >= RETRY_DELAY)) {
        void fetchHolidays(year);
      }
    }
  }

  function cancelUnusedHolidays() {
    for (const [year, controller] of loading) {
      if (visibleYears.has(year)) continue;
      loading.delete(year);
      controller.abort();
    }
  }

  function rollDay(date) {
    if (current === date) return;
    setCurrent(current, false);
    current = date;
    setCurrent(current, true);
    onDayChange?.(date);
    refreshHolidays();
  }

  function visibilityChanged() {
    if (disposed) return;
    // The editor also uses midnight to schedule tomorrow's device reminders.
    if (document.hidden && !onDayChange) {
      stopClock?.();
      stopClock = undefined;
      return;
    }
    rollDay(today());
    if (page && !stopClock) stopClock = watchToday(rollDay, { page });
    refreshHolidays();
  }

  function update({ date, events, person: describePerson, visibleMonth }) {
    if (disposed) return;
    const monthToShow = visibleMonth ?? nextMonth ?? (selected === date ? month : date.slice(0, 7));
    const changedMonth = monthToShow !== month;
    const newEntries = events !== eventList || describePerson !== person;
    if (events !== eventList) {
      eventList = events;
      eventsByDate = indexEvents(events);
    }
    person = describePerson;
    const before = selected;
    selected = date;
    if (changedMonth) {
      const restoreFocus = grid.contains(document.activeElement);
      month = monthToShow;
      renderMonth();
      cancelUnusedHolidays();
      renderStatus();
      refreshHolidays();
      if (restoreFocus) days.get(date)?.pick.focus({ preventScroll: true });
      return;
    }
    if (before !== date) {
      setSelected(before, false);
      setSelected(date, true);
    }
    if (newEntries) {
      for (const day of days.values()) {
        paintDate(day);
        paintEntries(day);
      }
    }
  }

  function select(date, monthToShow) {
    if (!date || date === selected && monthToShow === month) return;
    nextMonth = monthToShow;
    try {
      onSelect(date, monthToShow);
    } finally {
      nextMonth = undefined;
    }
  }

  function click(event) {
    const target = event.target.closest('button');
    if (!target) return;
    if (target === prev || target === next) {
      const date = moveMonth(month, target === prev ? -1 : 1, Number(selected.slice(8)));
      if (date) select(date, date.slice(0, 7));
    } else if (target === now) {
      const date = today();
      rollDay(date);
      select(date, date.slice(0, 7));
      refreshHolidays();
    } else if (target.dataset.entry) {
      onOpen(target.dataset.entry, target.dataset.entryDate, target);
    } else if (target.dataset.more) {
      onMore(target.dataset.more);
    } else if (target.dataset.date) {
      if (event.target.closest('.calendar-month-dots')) onMore(target.dataset.date);
      else select(target.dataset.date, month);
    }
  }

  function recordPointer(event) {
    pointerType = event.pointerType;
  }

  function doubleClick(event) {
    const date = event.target.closest('button[data-date]')?.dataset.date;
    if (date && pointerType !== 'touch' && !event.sourceCapabilities?.firesTouchEvents) onCreate(date, event.target.closest('button[data-date]'));
  }

  function keydown(event) {
    const date = event.target.closest('button[data-date]')?.dataset.date;
    if (!date || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const { key } = event;
    if (key === 'Enter') {
      event.preventDefault();
      if (!event.repeat) onCreate(date, event.target);
      return;
    }
    let target;
    if (Object.hasOwn(SHIFTS, key)) {
      try { target = addDays(date, SHIFTS[key]); } catch { return; }
      if (target < '0001-01-01') return;
    } else if (key === 'PageUp' || key === 'PageDown') {
      target = moveMonth(month, key === 'PageUp' ? -1 : 1, Number(date.slice(8)));
    } else {
      return;
    }
    event.preventDefault();
    if (!target) return;
    select(target, Object.hasOwn(SHIFTS, key) && days.has(target) ? month : target.slice(0, 7));
    days.get(target)?.pick.focus({ preventScroll: true });
  }

  root.addEventListener('click', click);
  root.addEventListener('pointerdown', recordPointer);
  root.addEventListener('dblclick', doubleClick);
  root.addEventListener('keydown', keydown);
  document.addEventListener('visibilitychange', visibilityChanged);
  visibilityChanged();

  function dispose() {
    if (disposed) return;
    disposed = true;
    resize?.disconnect();
    stopClock?.();
    document.removeEventListener('visibilitychange', visibilityChanged);
    visibleYears.clear();
    cancelUnusedHolidays();
    root.removeEventListener('click', click);
    root.removeEventListener('pointerdown', recordPointer);
    root.removeEventListener('dblclick', doubleClick);
    root.removeEventListener('keydown', keydown);
    root.remove();
  }

  return { update, dispose };
}
