import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mountMonth } from '../../client/calendar/month.mjs';

class Node {
  constructor(document, tag) {
    this.ownerDocument = document;
    this.tag = tag;
    this.className = '';
    this.dataset = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this.children = [];
    this.text = '';
    this.title = '';
    this.classList = {
      toggle: (name, enabled) => {
        const classes = new Set(this.className.split(' '));
        if (enabled) classes.add(name);
        else classes.delete(name);
        this.className = [...classes].join(' ');
      },
    };
  }

  get textContent() {
    return this.text + this.children.map(child => typeof child === 'string' ? child : child.textContent).join('');
  }

  set textContent(text) { this.text = text; this.children = []; }
  setAttribute(name, value) { this.attributes.set(name, value); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  removeEventListener(type) { this.listeners.delete(type); }
  focus() { this.ownerDocument.activeElement = this; }
  contains(node) { return this === node || this.children.some(child => child.contains?.(node)); }

  append(...children) {
    for (const child of children) {
      if (child.tag === '#fragment') this.append(...child.children);
      else {
        this.children.push(child);
        if (typeof child !== 'string') child.parent = this;
      }
    }
  }

  replaceChildren(...children) {
    for (const child of this.children) if (typeof child !== 'string') child.parent = null;
    this.textContent = '';
    this.append(...children);
  }

  remove() {
    this.parent.children = this.parent.children.filter(child => child !== this);
    this.parent = null;
  }

  closest(selector) {
    if (this.tag === 'button' && (selector === 'button' || selector === 'button[data-date]' && this.dataset.date)) return this;
    return this.parent?.closest(selector) ?? null;
  }
}

function descendants(node, predicate) {
  return node.children.flatMap(child => typeof child === 'string' ? [] :
    [...(predicate(child) ? [child] : []), ...descendants(child, predicate)]);
}

function fixture(t, { date, events = [], loadYear = async () => ({ days: [], source: 'api' }) }) {
  const document = new EventTarget();
  document.hidden = false;
  document.createElement = tag => new Node(document, tag);
  document.createDocumentFragment = () => new Node(document, '#fragment');
  const page = new EventTarget();
  const timers = new Map();
  page.document = document;
  page.setTimeout = (callback, wait) => {
    const handle = Symbol();
    timers.set(handle, { callback, wait });
    return handle;
  };
  page.clearTimeout = handle => timers.delete(handle);
  document.defaultView = page;
  const host = document.createElement('div');
  const calls = [];
  let peopleLookups = 0;
  function person(id) {
    peopleLookups++;
    return id === 'a' ? { name: '하늘', letter: '하', owner: true } : { name: '다온', letter: '다', owner: false };
  }
  const month = mountMonth(host, {
    loadYear,
    onSelect(selected, visibleMonth) {
      calls.push(['select', selected, visibleMonth]);
      date = selected;
      month.update({ date, events, person });
    },
    onCreate: selected => calls.push(['create', selected]),
    onOpen: (id, selected) => calls.push(['open', id, selected]),
    onMore: selected => calls.push(['more', selected]),
  });
  t.after(month.dispose);
  month.update({ date, events, person });
  const root = host.children[0];
  return {
    document, host, calls, timers, month,
    peopleLookups: () => peopleLookups,
    find: className => descendants(root, node => node.className.split(' ').includes(className)),
    button: target => descendants(root, node => node.dataset.date === target)[0],
    update(values) {
      ({ date = date, events = events } = values);
      month.update({ date, events, person, visibleMonth: values.visibleMonth });
    },
    send(type, target, properties) {
      const event = { target, preventDefault() { this.defaultPrevented = true; }, ...properties };
      root.listeners.get(type)?.(event);
      return event;
    },
    visibility(hidden) {
      document.hidden = hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    },
  };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test('shows six weeks and updates selection in place with desktop and touch controls', async t => {
  const date = '2026-08-31';
  const events = [
    { date, id: 'first', start: '17:30', title: '<img src=x>', authorId: 'a', visibility: 'private' },
    { date, id: 'second', displayTitle: '책 반납', title: '책', authorId: 'b', done: true },
    { date, id: 'third', title: '정리', authorId: 'b' },
  ];
  const calendar = fixture(t, { date, events });
  const { find, button, send, calls } = calendar;
  assert.equal(find('calendar-month-day').length, 42);
  assert.equal(find('calendar-month-title')[0].textContent, '2026년 8월');
  assert.equal(find('calendar-month-event')[0].textContent, '하17:30 <img src=x>');
  assert.match(find('calendar-month-event')[0].getAttribute('aria-label'), /작성 하늘, 개인/);
  assert.match(find('calendar-month-event')[1].getAttribute('aria-label'), /책 반납, 작성 다온, 공유, 완료/);
  assert.equal(find('calendar-month-dot').length, 3);
  assert.equal(find('calendar-month-friend').length, 3);
  const more = find('calendar-month-more')[0];
  assert.equal(more.textContent, '+1개 더보기');
  send('click', more);
  send('click', find('calendar-month-event')[0]);
  assert.deepEqual(calls.splice(0), [['more', date], ['open', 'first', date]]);
  assert.equal(button(date).getAttribute('aria-pressed'), 'true');

  const adjacent = button('2026-09-01');
  const personCalls = calendar.peopleLookups();
  send('click', adjacent);
  assert.equal(button('2026-09-01'), adjacent);
  assert.equal(calendar.peopleLookups(), personCalls);
  assert.equal(button(date).getAttribute('aria-pressed'), 'false');
  assert.equal(adjacent.getAttribute('aria-pressed'), 'true');
  assert.equal(adjacent.tabIndex, 0);

  send('pointerdown', adjacent, { pointerType: 'touch' });
  send('dblclick', adjacent);
  send('pointerdown', adjacent, { pointerType: 'mouse' });
  send('dblclick', adjacent);
  assert.equal(send('keydown', adjacent, { key: 'Enter' }).defaultPrevented, true);
  send('keydown', adjacent, { key: 'Enter', repeat: true });
  assert.deepEqual(calls.splice(0), [
    ['select', '2026-09-01', '2026-08'], ['create', '2026-09-01'], ['create', '2026-09-01'],
  ]);

  const entry = find('calendar-month-event')[0];
  calendar.update({ events: events.map(event => ({ ...event })) });
  assert.equal(find('calendar-month-event')[0], entry);
  calendar.update({ date: '2026-09-01', visibleMonth: '2026-09' });
  assert.equal(find('calendar-month-title')[0].textContent, '2026년 9월');
  assert.equal(button('2026-09-01').getAttribute('aria-pressed'), 'true');
  await tick();
});

test('month and keyboard movement clamp dates, mark today, and stop idle timer while hidden', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2028-02-20T02:00:00Z') });
  const calendar = fixture(t, { date: '2028-01-31' });
  const { find, send, button, document, calls, timers } = calendar;
  send('click', find('calendar-month-next')[0]);
  assert.deepEqual(calls.pop(), ['select', '2028-02-29', '2028-02']);
  assert.equal(button('2028-02-20').getAttribute('aria-current'), 'date');
  const leapDay = button('2028-02-29');
  leapDay.focus();
  assert.equal(send('keydown', leapDay, { key: 'ArrowLeft' }).defaultPrevented, true);
  assert.equal(document.activeElement, button('2028-02-28'));
  assert.deepEqual(calls.pop(), ['select', '2028-02-28', '2028-02']);
  send('click', find('calendar-month-today')[0]);
  assert.deepEqual(calls.pop(), ['select', '2028-02-20', '2028-02']);
  assert.equal(button('2028-02-20').getAttribute('aria-pressed'), 'true');
  assert.equal(timers.size, 1);
  calendar.visibility(true);
  assert.equal(timers.size, 0);
  t.mock.timers.tick(86_400_000);
  calendar.visibility(false);
  assert.equal(button('2028-02-20').getAttribute('aria-current'), null);
  assert.equal(button('2028-02-21').getAttribute('aria-current'), 'date');
  assert.equal(timers.size, 1);

  calendar.update({ date: '0001-01-01' });
  assert.equal(find('calendar-month-prev')[0].disabled, true);
  assert.equal(button('0000-12-31'), undefined);
  calendar.update({ date: '9999-12-31' });
  assert.equal(find('calendar-month-next')[0].disabled, true);
  assert.equal(button('9999-12-31').getAttribute('aria-pressed'), 'true');
});

test('holiday cache keeps prior labels on failure and ignores abandoned late results', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-25T01:00:00Z') });
  const requests = [];
  const calendar = fixture(t, {
    date: '2026-12-25',
    loadYear: (year, { signal }) => new Promise((resolve, reject) => requests.push({ year, signal, resolve, reject })),
  });
  const { button, find, send, host } = calendar;
  const status = () => find('calendar-month-availability')[0].textContent;
  assert.deepEqual(requests.map(request => request.year), [2026, 2027]);
  requests[0].resolve({
    days: [{ date: '2026-12-25', name: '성탄절' }, { date: '2026-12-25', name: '성탄절' }],
    stale: true, checkedAt: null, source: 'reference',
  });
  await tick();
  assert.equal(button('2026-12-25').getAttribute('aria-label'), '2026년 12월 25일 금요일, 성탄절');
  assert.match(status(), /2026년 공휴일 참고본/);

  calendar.update({ date: '2026-11-25' });
  assert.equal(requests[1].signal.aborted, true);
  calendar.update({ date: '2026-12-25' });
  assert.deepEqual(requests.map(request => request.year), [2026, 2027, 2027]);
  requests[1].resolve({ days: [{ date: '2027-01-01', name: '지난 응답' }], source: 'api' });
  requests[2].resolve({ days: [{ date: '2027-01-01', name: '신정' }], source: 'api' });
  await tick();
  assert.match(button('2027-01-01').getAttribute('aria-label'), /신정/);

  send('click', find('calendar-month-today')[0]);
  assert.equal(requests.length, 3);
  t.mock.timers.tick(60_001);
  calendar.visibility(true);
  assert.equal(requests.length, 3);
  calendar.visibility(false);
  assert.equal(requests.length, 4);
  requests[3].reject(new Error('offline'));
  await tick();
  assert.match(button('2026-12-25').getAttribute('aria-label'), /성탄절/);
  assert.match(status(), /2026년 공휴일 참고본/);

  t.mock.timers.tick(60_001);
  send('click', find('calendar-month-today')[0]);
  assert.equal(requests.length, 5);
  calendar.month.dispose();
  assert.equal(requests[4].signal.aborted, true);
  assert.equal(host.children.length, 0);
  assert.equal(calendar.timers.size, 0);
});
