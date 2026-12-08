(() => {
  const DAY_MS = 86_400_000;
  const DAY_SECONDS = DAY_MS / 1000;
  const isoDate = timestamp => new Date(timestamp * 1000).toISOString().slice(0, 10);

  function utcTimestamp(date) {
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return NaN;
    const seconds = Date.parse(`${date}T00:00:00Z`) / 1000;
    return Number.isFinite(seconds) && isoDate(seconds) === date ? seconds : NaN;
  }

  function tradingDay(now = Date.now()) {
    const todayStart = Math.floor(now / DAY_MS) * DAY_MS;
    const timestamp = (todayStart - DAY_MS) / 1000;
    return {
      date: isoDate(timestamp),
      previousDate: isoDate(timestamp - DAY_SECONDS),
      todayDate: isoDate(todayStart / 1000),
      timestamp,
      nextDay: todayStart + DAY_MS,
    };
  }

  function selectedDates({ date, previousDate }, choice) {
    const yesterday = { date, label: 'yesterday' };
    const dayBefore = { date: previousDate, label: 'dayBefore' };
    if (choice === 'both') return [yesterday, dayBefore];
    return [choice === 'day-before' ? dayBefore : yesterday];
  }

  globalThis.scwvDates = { DAY_MS, DAY_SECONDS, isoDate, utcTimestamp, tradingDay, selectedDates };
})();
