# 달력 날짜와 공휴일 사용 예

`calendarDay(date, eventDate)`는 오늘 날짜, 연도, 요일(일요일 0), D-day까지 남은 달력 일수를 반환한다. 행사일은 `YYYY-MM-DD` 종일 문자열로 전달한다. `watchToday`는 자정과 화면 복귀 때 서울 날짜를 확인하고 날짜가 달라지면 호출한다.

`loadHolidays(year)`는 현재 기기 세션으로 서버 공휴일을 조회한다. `checkedAt === null`이면 API 확인 이력이 없다. `source === 'reference'`인 경우 날짜 목록을 참고본으로 표시할 수 있다. `stale === true`이고 `checkedAt`이 있으면 마지막 확인 시각을 표시한다. 새 조회에서 서버가 서울 날짜 기준 갱신 또는 실패 후 재시도 가능 여부를 판단한다.

아래 함수는 초기 화면과 날짜 전환을 연결한다. `refresh`는 사용자가 재시도하거나 다시 연결했을 때 호출할 수 있다. 표시할 연도가 오늘 연도와 다르면 `loadHolidays`에 표시 중인 연도를 넘긴다.

```js
import { calendarDay, loadHolidays, today, watchToday } from './index.mjs';

export function connectDates({ getEventDate, render, showError }) {
  let request;
  let holidays;
  let year;

  async function refresh(date = today()) {
    const day = calendarDay(date, getEventDate());
    request?.abort();
    const current = new AbortController();
    request = current;
    if (day.year !== year) {
      year = day.year;
      holidays = undefined;
    }
    render(day, holidays);
    try {
      const result = await loadHolidays(year, { signal: current.signal });
      if (current.signal.aborted) return;
      holidays = result;
      render(day, holidays);
    } catch (error) {
      if (!current.signal.aborted) showError(error);
    }
  }

  const stopWatching = watchToday(refresh);
  void refresh();
  return {
    refresh,
    stop() {
      stopWatching();
      request?.abort();
    },
  };
}
```