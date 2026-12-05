import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';
import { previewBell, ringBell, unlockAudio } from './bell.js';
import { LANGS, STRINGS, LangContext, loadLang, saveLang, useT } from './i18n.js';

const REFRESH_MS = 30_000;
const PAGE = 6; // rows per "show more"
const MAX_FETCH = 100;
const ALARM_MS = 5 * 60_000; // ring when the bus is this far away
const FAV_KEY = 'bus-countdown:favourites';
const RECENT_KEY = 'bus-countdown:recent';
const RECENT_MAX = 6;

// ---------- small utilities ----------

const clock = (ms) =>
  new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Atlantic/Reykjavik' }).format(ms);

/** "4:05", "12 min", "1 h 20 min" — precise when it matters, calm when it doesn't. */
function countdown(diffMs, t) {
  if (diffMs <= 15_000) return { big: t.now, unit: '' };
  const s = Math.round(diffMs / 1000);
  if (s < 10 * 60) return { big: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`, unit: t.min };
  const m = Math.round(s / 60);
  if (m < 60) return { big: String(m), unit: t.min };
  const h = Math.floor(m / 60);
  return { big: `${h} ${t.hour} ${m % 60}`, unit: t.min };
}

function short(diffMs, t) {
  if (diffMs <= 15_000) return t.nowShort;
  const m = Math.round(diffMs / 60_000);
  if (m < 1) return `<1 ${t.min}`;
  if (m < 60) return `${m} ${t.min}`;
  return `${Math.floor(m / 60)} ${t.hour} ${m % 60} ${t.min}`;
}

function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  return { stop: p.get('stop'), route: p.get('route'), to: p.get('to') };
}
function writeHash({ stop, route, to }) {
  const p = new URLSearchParams();
  if (stop) p.set('stop', stop);
  if (route) p.set('route', route);
  if (to) p.set('to', to);
  const h = p.toString();
  history.replaceState(null, '', h ? `#${h}` : location.pathname);
}

function loadList(key) {
  try {
    return JSON.parse(localStorage.getItem(key)) || [];
  } catch {
    return [];
  }
}
function saveList(key, list) {
  try {
    localStorage.setItem(key, JSON.stringify(list));
  } catch {
    /* private mode etc. — the list just won't persist */
  }
}
const loadFavs = () => loadList(FAV_KEY);
const lineOf = (r) => (r ? { id: r.id, name: r.name, color: r.color, textColor: r.textColor } : null);
const saveFavs = (f) => saveList(FAV_KEY, f);

function useNow(interval = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), interval);
    return () => clearInterval(id);
  }, [interval]);
  return now;
}

// ---------- pieces ----------

function RouteBadge({ route, size = 'md' }) {
  const style = route?.color ? { background: route.color, color: route.textColor || '#fff' } : undefined;
  return (
    <span className={`badge badge-${size}`} style={style}>
      {route?.name ?? '?'}
    </span>
  );
}

const MAX_LINES = 8;

/** The bus numbers that stop somewhere, shown after its name. */
function Lines({ lines }) {
  if (!lines?.length) return null;
  const shown = lines.slice(0, MAX_LINES);
  const more = lines.length - shown.length;
  return (
    <span className="lines">
      {shown.map((r) => (
        <RouteBadge key={r.id} route={r} size="xs" />
      ))}
      {more > 0 && <span className="lines-more">+{more}</span>}
    </span>
  );
}

function StopLine({ name, lines, extra }) {
  return (
    <span className="stop-line">
      <span className="stop-line-name">
        {name}
        {extra}
      </span>
      <Lines lines={lines} />
    </span>
  );
}

function PickList({ items, onPick }) {
  return (
    <ul className="list">
      {items.map((f) => (
        <li key={`${f.stop}|${f.route}|${f.to}`}>
          <button className="list-item" onClick={() => onPick(f)}>
            <StopLine
              name={f.stopName}
              // a shortcut filtered to one route shows that route; otherwise every route at the stop
              lines={f.routeInfo ? [f.routeInfo] : f.lines}
              extra={f.to && <span className="muted"> → {f.to}</span>}
            />
          </button>
        </li>
      ))}
    </ul>
  );
}

function StopSearch({ onPick, favourites, recent, onPickFav, onClearRecent, onLocate }) {
  const t = useT();
  const [q, setQ] = useState('');
  const [results, setResults] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const seq = useRef(0);

  useEffect(() => {
    if (!q.trim()) return setResults([]);
    const n = ++seq.current;
    const t = setTimeout(async () => {
      try {
        const r = await api.search(q);
        if (n === seq.current) setResults(r);
      } catch (e) {
        setError(e.message);
      }
    }, 150);
    return () => clearTimeout(t);
  }, [q]);

  const nearMe = () => {
    if (!navigator.geolocation) return setError(t.noGeo);
    setBusy(true);
    setError('');
    navigator.geolocation.getCurrentPosition(
      async ({ coords }) => {
        try {
          onLocate?.({ lat: coords.latitude, lon: coords.longitude });
          setResults(await api.nearby(coords.latitude, coords.longitude));
          setQ('');
        } catch (e) {
          setError(e.message);
        }
        setBusy(false);
      },
      () => {
        setError(t.geoFailed);
        setBusy(false);
      },
      { timeout: 10_000 },
    );
  };

  return (
    <section className="panel">
      <label className="label" htmlFor="stop-q">{t.whichStop}</label>
      <div className="search-row">
        <input
          id="stop-q"
          className="input"
          placeholder={t.placeholder}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          autoComplete="off"
          autoFocus
        />
        <button className="btn ghost" onClick={nearMe} disabled={busy} title={t.nearMeTitle}>
          {busy ? '…' : t.nearMe}
        </button>
      </div>
      {error && <p className="error">{error}</p>}

      {results.length > 0 && (
        <ul className="list">
          {results.map((s) => (
            <li key={s.key}>
              <button className="list-item" onClick={() => onPick(s.key)}>
                <StopLine name={s.name} lines={s.lines} />
                {s.distanceM != null && <span className="muted dist">{s.distanceM} m</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {q.trim() && results.length === 0 && <p className="muted pad">{t.noMatch(q)}</p>}

      {!q.trim() && results.length === 0 && favourites.length > 0 && (
        <>
          <p className="label spaced">{t.saved}</p>
          <PickList items={favourites} onPick={onPickFav} />
        </>
      )}

      {!q.trim() && results.length === 0 && recent.length > 0 && (
        <>
          <div className="label-row spaced">
            <p className="label">{t.recent}</p>
            <button className="link" onClick={onClearRecent}>{t.clear}</button>
          </div>
          <PickList items={recent} onPick={onPickFav} />
        </>
      )}
    </section>
  );
}

// ---------- pinned stop (start screen) ----------
const PINS_KEY = 'bus-countdown:pins';
const OLD_PIN_KEY = 'bus-countdown:pinned'; // the earlier single pinned stop
const MAX_PINS = 8;
const pinKey = (p) => `${p.stop}|${p.route || ''}|${p.to || ''}`;
function loadPins() {
  try {
    const list = JSON.parse(localStorage.getItem(PINS_KEY));
    if (Array.isArray(list)) return list;
    const old = JSON.parse(localStorage.getItem(OLD_PIN_KEY)); // carry over a pin made before this change
    return old ? [old] : [];
  } catch {
    return [];
  }
}
function savePins(list) {
  try {
    localStorage.setItem(PINS_KEY, JSON.stringify(list));
    localStorage.removeItem(OLD_PIN_KEY);
  } catch {
    /* storage blocked: pins last until the page is closed */
  }
}

function PinIcon({ filled, size = 20 }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round">
      <path d="M9 3h6l-1 6 4 4H6l4-4-1-6Z" />
      <path d="M12 13v8" fill="none" />
    </svg>
  );
}

/** One pinned line on the start screen, on a single row: route, stop → direction, countdown. */
function PinRow({ pin, onOpen, onUnpin, onGone }) {
  const t = useT();
  const now = useNow(1000);
  const [data, setData] = useState(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .arrivals(pin.stop, pin.route, 12)
        .then((r) => alive && setData(r))
        .catch((e) => alive && e.status === 404 && onGone());
    load();
    const id = setInterval(load, REFRESH_MS);
    const onVis = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      alive = false;
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [pin.stop, pin.route]); // eslint-disable-line react-hooks/exhaustive-deps

  const next = (data?.arrivals || []).find((a) => (!pin.to || a.headsign === pin.to) && a.expected > now - 15_000);
  const line = pin.routeInfo || (next && (pin.lines || []).find((l) => l.id === next.routeId));
  const cd = next && countdown(next.expected - now, t);
  const label = `${pin.stopName}${pin.to ? ` → ${pin.to}` : ''}`;

  return (
    <li className="pin-row">
      <button className="pin-open" onClick={onOpen} aria-label={label}>
        {line ? <RouteBadge route={line} size="sm" /> : <span className="badge badge-sm">?</span>}
        <span className="pin-where">
          <span className="pin-stop">{pin.stopName}</span>
          {pin.to && (
            <span className="pin-to">
              <Arrow size={14} weight={2.6} />
              {pin.to}
            </span>
          )}
        </span>
        <span className="pin-count">
          {!data ? '…' : next ? (
            <>
              <span className="pin-num">{cd.big}</span>
              {cd.unit && <span className="pin-unit">{cd.unit}</span>}
            </>
          ) : (
            <span className="pin-none">{t.noneToday}</span>
          )}
        </span>
      </button>
      <button className="pin-unpin" onClick={onUnpin} aria-label={`${t.unpin}: ${label}`} title={t.unpin}>
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" /></svg>
      </button>
    </li>
  );
}

/** The pinned lines on the start screen, one row each. */
function PinnedLines({ pins, onOpen, onUnpin, onGone }) {
  const t = useT();
  return (
    <section className="pin-card" aria-label={t.pinned}>
      <p className="pin-label"><PinIcon filled size={15} /> {t.pinned}</p>
      <ul className="pin-list">
        {pins.map((p) => (
          <PinRow key={pinKey(p)} pin={p} onOpen={() => onOpen(p)} onUnpin={() => onUnpin(p)} onGone={() => onGone(p)} />
        ))}
      </ul>
    </section>
  );
}

// ---------- light / dark ----------
const THEME_KEY = 'bus-countdown:theme';
const systemTheme = () => (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
function savedTheme() {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'dark' || v === 'light' ? v : null;
  } catch {
    return null;
  }
}

function SunIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <circle cx="12" cy="12" r="4.6" />
      <path d="M12 1.8v2.6M12 19.6v2.6M1.8 12h2.6M19.6 12h2.6M4.8 4.8l1.85 1.85M17.35 17.35l1.85 1.85M4.8 19.2l1.85-1.85M17.35 6.65l1.85-1.85" />
    </svg>
  );
}
function MoonIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
      <path d="M20.5 14.3A8.5 8.5 0 0 1 9.7 3.5a8.5 8.5 0 1 0 10.8 10.8Z" />
    </svg>
  );
}

/** A drawn arrow: easier to read than the ← → characters, and the same weight in every font. */
function Arrow({ dir = 'right', size = 22, weight = 2.6 }) {
  const d = dir === 'left' ? 'M19 12H5M11 6l-6 6 6 6' : 'M5 12h14M13 6l6 6-6 6';
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" className="arrow">
      <path d={d} fill="none" stroke="currentColor" strokeWidth={weight} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function Chips({ options, value, onChange, render, chipProps }) {
  return (
    <div className="chips" role="radiogroup">
      {options.map((o) => (
        <button
          key={o.value ?? 'all'}
          role="radio"
          aria-checked={value === o.value}
          className={`chip ${value === o.value ? 'on' : ''} ${chipProps?.(o)?.className ?? ''}`}
          style={chipProps?.(o)?.style}
          onClick={() => onChange(o.value)}
        >
          {render ? render(o) : o.label}
        </button>
      ))}
    </div>
  );
}

const StopMap = lazy(() => import('./StopMap.jsx'));

const tripCache = new Map(); // `${tripId}|${date}` -> stops

/** The stops the next bus makes, as a horizontal line: passed stops faded, this stop highlighted. */
function RouteStops({ bus, route, onOpenStop }) {
  const t = useT();
  const stops = useTripStops(bus);
  const scroller = useRef(null);
  const here = useRef(null);

  // which entry is "your" stop: same platform and same time as the departure shown in the counter
  const hereIdx = stops ? Math.max(0, stops.findIndex((s) => s.stopId === bus.stopId && s.time === bus.scheduled)) : -1;
  const delay = bus.live ? bus.expected - bus.scheduled : 0;

  // bring "your" stop into view, with one passed stop showing to its left
  useEffect(() => {
    if (!here.current || !scroller.current) return;
    const prev = here.current.previousElementSibling || here.current;
    scroller.current.scrollLeft = prev.offsetLeft - scroller.current.offsetLeft - 8;
  }, [stops, hereIdx]);

  if (!stops || stops.length < 2) return null;
  const color = route?.color || 'var(--ink)';

  return (
    <section className="panel route-panel" aria-label={t.stopsOnRoute(route?.name)}>
      <p className="label">{t.stopsOnRoute(route?.name)}</p>
      <ol className="route-line" ref={scroller} style={{ '--route': color }}>
        {stops.map((s, i) => {
          const state = i < hereIdx ? 'past' : i === hereIdx ? 'here' : 'next';
          return (
            <li key={`${s.stopId}|${i}`} className={`rs ${state}`} ref={i === hereIdx ? here : null}>
              <button
                className="rs-btn"
                onClick={() => s.key && i !== hereIdx && onOpenStop(s.key)}
                disabled={!s.key || i === hereIdx}
                aria-current={i === hereIdx ? 'location' : undefined}
              >
                <span className="rs-dot" />
                <span className="rs-name">{s.name}</span>
                <span className="rs-time">{clock(s.time + (i >= hereIdx ? delay : 0))}</span>
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** Fetches (and caches) every stop a trip makes. */
function useTripStops(bus) {
  const key = bus ? `${bus.tripId}|${bus.serviceDate}` : null;
  const [stops, setStops] = useState(() => (key && tripCache.get(key)) || null);
  useEffect(() => {
    if (!key) return setStops(null);
    const hit = tripCache.get(key);
    if (hit) return setStops(hit);
    let alive = true;
    setStops(null);
    api
      .trip(bus.tripId, bus.serviceDate)
      .then((r) => {
        tripCache.set(key, r.stops);
        if (alive) setStops(r.stops);
      })
      .catch(() => alive && setStops([]));
    return () => {
      alive = false;
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return stops;
}

const LINE_BACK = 3; // stops shown before yours on the card's line

/**
 * The line along the bottom of the countdown card: a few stops before yours, your stop at the end,
 * and the bus where the timetable (or live data) says it is now. Returns null when it can't be drawn.
 */
function HeroLine({ bus, now }) {
  const t = useT();
  const stops = useTripStops(bus);
  if (!stops || stops.length < 2) return null;
  const here = stops.findIndex((s) => s.stopId === bus.stopId && s.time === bus.scheduled);
  if (here < 1) return null; // the trip starts here: nothing to draw before your stop

  const delay = bus.live ? bus.expected - bus.scheduled : 0;
  const at = (i) => stops[i].time + delay;
  // the last stop the bus has reached by now (-1 = it hasn't set off yet)
  let reached = -1;
  for (let i = 0; i <= here; i++) if (at(i) <= now) reached = i;
  const notStarted = reached === -1;

  const first = Math.max(0, Math.min(here - LINE_BACK, reached));
  const span = here - first;
  const pos = (i) => ((i - first) / span) * 100;

  // where the bus is, as a % along the line
  let busPct;
  if (notStarted || reached < first) busPct = 0;
  else if (reached >= here) busPct = 100;
  else {
    const f = Math.min(1, Math.max(0, (now - at(reached)) / Math.max(1, at(reached + 1) - at(reached))));
    busPct = pos(reached) + f * (pos(reached + 1) - pos(reached));
  }

  const dots = [];
  for (let i = first; i < here; i++) dots.push(i);

  return (
    <div className="hero-line">
      <div className="hl-track">
        <span className="hl-base" />
        <span className="hl-fill" style={{ width: `${busPct}%` }} />
        {dots.map((i) => (
          <span key={i} className="hl-stop" style={{ left: `${pos(i)}%` }} />
        ))}
        <span className="hl-bus" style={{ left: `${busPct}%` }} />
        <span className="hl-here" style={{ left: '100%' }} />
      </div>
      <div className="hl-labels">
        <span className="hl-from">{stops[first].name}</span>
        <span className="hl-status">{notStarted ? t.busStarts(clock(at(0))) : t.busOnWay}</span>
        <span className="hl-you">{t.youAt(clock(bus.expected))}</span>
      </div>
    </div>
  );
}

function Board({ stop, route, to, setSel, onBack, isFav, toggleFav, pins, setPins, realtime }) {
  const t = useT();
  const now = useNow(1000);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  // "Næstu ferðir" shows PAGE rows at a time; the arrows step between pages
  const [page, setPage] = useState(0);
  useEffect(() => setPage(0), [stop.key, route, to]);
  // fetch past the end of this page so we know whether there's a next one
  // (and extra when one direction is filtered out on this side)
  const fetchLimit = Math.min(((page + 1) * PAGE + 8) * (to ? 2 : 1), MAX_FETCH);

  const load = useCallback(async () => {
    try {
      const r = await api.arrivals(stop.key, route, fetchLimit);
      setData(r);
      setError('');
    } catch (e) {
      setError(e.message);
    }
  }, [stop.key, route, fetchLimit]);

  // clear the board only when switching stop/route, not when "show more" fetches a longer list
  useEffect(() => setData(null), [stop.key, route]);

  useEffect(() => {
    load();
    const id = setInterval(load, REFRESH_MS);
    const onVis = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [load]);

  const routeInfo = stop.routes.find((r) => r.id === route);
  const routesById = useMemo(() => Object.fromEntries(stop.routes.map((r) => [r.id, r])), [stop]);

  const list = (data?.arrivals || [])
    .filter((a) => !to || a.headsign === to)
    .filter((a) => a.expected > now - 15_000);
  const [next, ...later] = list;
  const pageNow = Math.min(page, Math.max(0, Math.ceil(later.length / PAGE) - 1));

  // When the shown bus has gone, fetch again so the list doesn't run dry
  useEffect(() => {
    if (data && list.length < 3) load();
  }, [list.length < 3]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- bell alarm: follows one specific bus, rings once when it's 5 minutes away ----
  const [alarm, setAlarm] = useState(null); // { id, rung }
  const idOf = (a) => `${a.tripId}|${a.serviceDate}`;
  const armed = alarm && next && alarm.id === idOf(next) && !alarm.rung;
  useEffect(() => {
    if (!alarm || alarm.rung || !data) return;
    const bus = list.find((a) => idOf(a) === alarm.id);
    if (!bus) return setAlarm(null); // that bus has gone
    if (bus.expected - now <= ALARM_MS) {
      ringBell();
      setAlarm({ ...alarm, rung: true });
    }
  }, [now, alarm, data]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setAlarm(null), [stop.key, route, to]);
  const toggleAlarm = () => {
    if (armed) return setAlarm(null);
    unlockAudio();
    previewBell();
    setAlarm({ id: idOf(next), rung: false });
  };
  const rangForNext = alarm?.rung && next && alarm.id === idOf(next);

  // pinning: the line of the bus shown in the card, at this stop. When that line runs both ways
  // here, the pin keeps this bus's direction, so the start screen shows the right one.
  const pinFor = (bus) => {
    if (!bus) return null;
    const r = routesById[bus.routeId];
    const dir = to || ((r?.headsigns?.length ?? 0) > 1 ? bus.headsign : null);
    return { stop: stop.key, route: bus.routeId, to: dir || null, stopName: stop.name, routeInfo: lineOf(r), lines: stop.routes.map(lineOf) };
  };
  const nextPin = pinFor(next);
  const isPinned = !!nextPin && pins.some((p) => pinKey(p) === pinKey(nextPin));
  const togglePin = () => {
    if (!nextPin) return;
    const k = pinKey(nextPin);
    const list = isPinned ? pins.filter((p) => pinKey(p) !== k) : [...pins.filter((p) => pinKey(p) !== k), nextPin].slice(-MAX_PINS);
    setPins(list);
  };

  const cd = next && countdown(next.expected - now, t);
  const late = next && next.live ? Math.round((next.expected - next.scheduled) / 60_000) : 0;

  return (
    <>
      <section className="panel">
        <div className="stop-head">
          <button className="back" onClick={onBack} aria-label={t.back}>
            <Arrow dir="left" size={24} weight={2.6} />
          </button>
          <h1 className="stop-name">{stop.name}</h1>
          <button
            className={`star ${isFav ? 'on' : ''}`}
            onClick={toggleFav}
            aria-label={isFav ? t.favRemove : t.favAdd}
            title={isFav ? t.saved : t.save}
          >
            {isFav ? '★' : '☆'}
          </button>
        </div>

        <p className="label">{t.bus}</p>
        <Chips
          value={route || null}
          onChange={(v) => setSel({ stop: stop.key, route: v, to: null })}
          options={[{ value: null, label: t.any }, ...stop.routes.map((r) => ({ value: r.id, r }))]}
          render={(o) => (o.r ? o.r.name : o.label)}
          chipProps={(o) =>
            o.r && {
              className: 'chip-route',
              style: o.r.color ? { '--route': o.r.color, '--route-ink': o.r.textColor || '#ffffff' } : undefined,
            }
          }
        />

        {routeInfo && routeInfo.headsigns.length > 1 && (
          <>
            <p className="label spaced">{t.towards}</p>
            <Chips
              value={to || null}
              onChange={(v) => setSel({ stop: stop.key, route, to: v })}
              options={[{ value: null, label: t.eitherWay }, ...routeInfo.headsigns.map((h) => ({ value: h, label: h }))]}
            />
          </>
        )}
      </section>

      {route && next && (
        <RouteStops
          bus={next}
          route={routesById[next.routeId]}
          onOpenStop={(key) => setSel({ stop: key, route, to: null })}
        />
      )}

      <section className="hero" aria-live="polite">
        {error && !data && <p className="error">{error}</p>}
        {!data && !error && <p className="muted">{t.loading}</p>}
        {data && !next && <p className="muted">{t.noMore(route ? routeInfo?.name : null)}</p>}
        {next && (
          <>
            <div className="hero-top">
              <RouteBadge route={routesById[next.routeId]} size="lg" />
              <span className="hero-where">
                <span className="hero-dest">
                  <Arrow size={22} weight={2.8} />
                  {next.headsign || '—'}
                </span>
                {next.platform && <span className="plat plat-lg">{t.platform(next.platform)}</span>}
              </span>
              <div className="hero-actions">
              <button
                className={`card-btn ${isPinned ? 'on' : ''}`}
                onClick={togglePin}
                aria-pressed={isPinned}
                aria-label={isPinned ? t.unpin : t.pin}
                title={isPinned ? t.unpin : t.pin}
              >
                <PinIcon filled={isPinned} size={20} />
              </button>
              <button
                className={`bell ${armed ? 'on' : ''}`}
                onClick={toggleAlarm}
                aria-pressed={!!armed}
                aria-label={armed ? t.bellOff : t.bellOn}
                title={armed ? t.bellOff : t.bellOn}
              >
                <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
                  <path
                    d="M12 3a6 6 0 0 0-6 6v3.5L4.5 16h15L18 12.5V9a6 6 0 0 0-6-6Zm-2.2 15a2.3 2.3 0 0 0 4.4 0"
                    fill={armed ? 'currentColor' : 'none'}
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
              </div>
            </div>
            <div className={`count ${next.expected - now < 120_000 ? 'soon' : ''}`}>
              <span className="count-num">{cd.big}</span>
              {cd.unit && <span className="count-unit">{cd.unit}</span>}
            </div>
            {armed && <p className="bell-note">{t.bellArmed}</p>}
            {rangForNext && <p className="bell-note">{t.bellRang}</p>}
            <HeroLine bus={next} now={now} />
            <p className={`hero-meta ${next.live ? '' : 'hero-meta-quiet'}`}>
              {next.live ? (
                <>
                  <span className="dot live" /> {t.live(clock(next.expected))}
                  {late > 0 && ` · ${t.late(late)}`}
                  {late < 0 && ` · ${t.early(-late)}`}
                </>
              ) : (
                <>
                  <span className="dot" /> {t.timetable(clock(next.scheduled))}
                </>
              )}
            </p>
          </>
        )}
      </section>

      {later.length > 0 && (
        <section className="panel">
          <p className="label">{t.afterThat}</p>
          {pageNow > 0 && (
            <button className="more more-up" onClick={() => setPage(pageNow - 1)}>
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                <path d="M6 15l6-6 6 6" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <span>{t.earlier}</span>
            </button>
          )}
          <ul className="list later">
            {later.slice(pageNow * PAGE, pageNow * PAGE + PAGE).map((a) => (
              <li key={`${a.tripId}|${a.serviceDate}`} className="later-row">
                <span className="tl-dot" style={routesById[a.routeId]?.color ? { '--route': routesById[a.routeId].color } : undefined} />
                <RouteBadge route={routesById[a.routeId]} size="sm" />
                <span className="later-dest">
                  {a.headsign}
                  {a.platform && <span className="plat"> · {a.platform}</span>}
                </span>
                <span className="later-time">{clock(a.expected)}</span>
                <span className="later-in">{short(a.expected - now, t)}</span>
              </li>
            ))}
          </ul>
          {later.length > (pageNow + 1) * PAGE && (
            <button className="more" onClick={() => setPage(pageNow + 1)}>
              <span>{t.later}</span>
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                <path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          )}
        </section>
      )}

      {data && !realtime && (
        <p className="foot">{t.foot}</p>
      )}
    </>
  );
}

// ---------- app ----------

export default function App() {
  const [sel, setSelRaw] = useState(readHash);
  const [stop, setStop] = useState(null);
  const [status, setStatus] = useState(null);
  const [error, setError] = useState('');
  const [favs, setFavs] = useState(loadFavs);
  const [pins, setPinsRaw] = useState(loadPins);
  const setPins = (list) => {
    setPinsRaw(list);
    savePins(list);
  };
  const [recent, setRecent] = useState(() => loadList(RECENT_KEY));
  const [userPos, setUserPos] = useState(null);
  const [lang, setLangRaw] = useState(loadLang);

  // light/dark: a saved choice wins; otherwise follow the phone's setting (and its changes)
  const [theme, setTheme] = useState(() => savedTheme() || systemTheme());
  useEffect(() => {
    if (savedTheme()) return;
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    const onChange = () => !savedTheme() && setTheme(systemTheme());
    mq?.addEventListener?.('change', onChange);
    return () => mq?.removeEventListener?.('change', onChange);
  }, []);
  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      /* storage blocked: the choice lasts until the page is closed */
    }
    setTheme(next);
  };
  const t = STRINGS[lang];
  const setLang = (code) => {
    setLangRaw(code);
    saveLang(code);
  };

  useEffect(() => {
    document.documentElement.lang = lang;
    document.title = t.brand;
  }, [lang, t]);

  const setSel = (s) => {
    if (s.stop) setError('');
    writeHash(s);
    setSelRaw(s);
  };

  useEffect(() => {
    api.status().then(setStatus).catch((e) => setError(e.message));
  }, []);

  useEffect(() => {
    if (!sel.stop) return setStop(null);
    if (stop?.key === sel.stop) return;
    api
      .stop(sel.stop)
      .then(setStop)
      .catch((e) => {
        if (e.status === 404) {
          // e.g. a saved "Ártún" from before it was split into separate stops: drop it so it can be re-added
          const keep = (list) => list.filter((x) => x.stop !== sel.stop);
          setFavs((f) => { const n = keep(f); saveFavs(n); return n; });
          setRecent((r) => { const n = keep(r); saveList(RECENT_KEY, n); return n; });
          setPinsRaw((ps) => { const n = keep(ps); savePins(n); return n; });
          setError(t.stopGone);
        } else setError(e.message);
        setSel({});
      });
  }, [sel.stop]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onHash = () => setSelRaw(readHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const favKey = (f) => `${f.stop}|${f.route || ''}|${f.to || ''}`;

  // Remember the last stops opened (one entry per stop, keeping the route/direction last picked there)
  useEffect(() => {
    if (!stop || stop.key !== sel.stop) return;
    const entry = {
      stop: stop.key,
      route: sel.route || null,
      to: sel.to || null,
      stopName: stop.name,
      routeInfo: lineOf(stop.routes.find((r) => r.id === sel.route)),
      lines: stop.routes.map(lineOf),
    };
    setFavs((prev) => {
      if (!prev.some((f) => f.stop === entry.stop && !f.lines)) return prev;
      const next = prev.map((f) => (f.stop === entry.stop && !f.lines ? { ...f, lines: entry.lines } : f));
      saveFavs(next);
      return next;
    });
    setRecent((prev) => {
      const next = [entry, ...prev.filter((r) => r.stop !== entry.stop)].slice(0, RECENT_MAX);
      saveList(RECENT_KEY, next);
      return next;
    });
  }, [stop, sel.stop, sel.route, sel.to]);
  const clearRecent = () => {
    setRecent([]);
    saveList(RECENT_KEY, []);
  };
  // don't repeat something that's already in Saved
  const recentShown = recent.filter((r) => !favs.some((f) => favKey(f) === favKey(r)));
  const isFav = favs.some((f) => favKey(f) === favKey(sel));
  const toggleFav = () => {
    const next = isFav
      ? favs.filter((f) => favKey(f) !== favKey(sel))
      : [
          {
            stop: sel.stop,
            route: sel.route || null,
            to: sel.to || null,
            stopName: stop.name,
            routeInfo: lineOf(stop.routes.find((r) => r.id === sel.route)),
            lines: stop.routes.map(lineOf),
          },
          ...favs,
        ].slice(0, 12);
    setFavs(next);
    saveFavs(next);
  };

  return (
    <LangContext.Provider value={t}>
    <div className="app">
      <header className="top">
        <span className="logo" aria-hidden>
          <img src="/favicon.svg" width="40" height="40" alt="" />
        </span>
        <span className="brand">{t.brand}</span>
        {status?.sample && <span className="tag">{t.sampleData}</span>}
        {status?.realtime && <span className="tag live-tag">{t.liveTag}</span>}
        <div className="lang" role="radiogroup" aria-label={t.language}>
          {LANGS.map((l) => (
            <button
              key={l.code}
              role="radio"
              aria-checked={lang === l.code}
              className={lang === l.code ? 'on' : ''}
              onClick={() => setLang(l.code)}
              title={l.name}
              lang={l.code}
            >
              {l.label}
            </button>
          ))}
        </div>
        <button
          className="theme-btn"
          onClick={toggleTheme}
          aria-label={theme === 'dark' ? t.toLight : t.toDark}
          title={theme === 'dark' ? t.toLight : t.toDark}
        >
          {/* the key restarts the little turn animation each time the icon changes */}
          <span key={theme} className="theme-icon">{theme === 'dark' ? <MoonIcon /> : <SunIcon />}</span>
        </button>
      </header>
      <div className="top-line" aria-hidden="true" />

      {error && !stop && <p className="error panel">{error}</p>}

      {!sel.stop && (
        <>
          {pins.length > 0 && (
            <PinnedLines
              pins={pins}
              onOpen={(p) => setSel({ stop: p.stop, route: p.route, to: p.to })}
              onUnpin={(p) => setPins(pins.filter((x) => pinKey(x) !== pinKey(p)))}
              onGone={(p) => {
                setPins(pins.filter((x) => x.stop !== p.stop));
                setError(t.stopGone);
              }}
            />
          )}
          <StopSearch
            favourites={favs}
            recent={recentShown}
            onClearRecent={clearRecent}
            onPick={(key) => setSel({ stop: key, route: null, to: null })}
            onPickFav={(f) => setSel({ stop: f.stop, route: f.route, to: f.to })}
            onLocate={setUserPos}
          />
          <Suspense fallback={null}>
            <StopMap onPick={(key) => setSel({ stop: key, route: null, to: null })} userPos={userPos} StopLine={StopLine} />
          </Suspense>
        </>
      )}

      {sel.stop && stop && stop.key === sel.stop && (
        <Board
          stop={stop}
          route={sel.route}
          to={sel.to}
          setSel={setSel}
          onBack={() => setSel({})}
          isFav={isFav}
          toggleFav={toggleFav}
          pins={pins}
          setPins={setPins}
          realtime={!!status?.realtime}
        />
      )}
    </div>
    </LangContext.Provider>
  );
}
