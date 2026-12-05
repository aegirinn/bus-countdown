// Live bus times from a GTFS-Realtime TripUpdates feed. Strætó publishes theirs through Swiftly:
//   STRAETO_RT_URL = https://api.goswift.ly/real-time/<agency>/gtfs-rt-trip-updates
//   STRAETO_RT_KEY = your Swiftly API key (sent as the Authorization header)
// Put both in a .env file locally (see server/env.js) and under Environment on Render.
// Without STRAETO_RT_URL the app simply uses the timetable.
let transit_realtime = null;
async function decoder() {
  if (!transit_realtime) {
    try {
      transit_realtime = (await import('gtfs-realtime-bindings')).default.transit_realtime;
    } catch {
      throw new Error('STRAETO_RT_URL is set but gtfs-realtime-bindings is not installed. Run: npm install gtfs-realtime-bindings');
    }
  }
  return transit_realtime;
}

// read lazily, so settings from .env are in place first
const feedUrl = () => process.env.STRAETO_RT_URL || '';
function feedHeaders() {
  const h = process.env.STRAETO_RT_HEADER ? JSON.parse(process.env.STRAETO_RT_HEADER) : {};
  if (process.env.STRAETO_RT_KEY) h.Authorization = process.env.STRAETO_RT_KEY;
  return h;
}
// Swiftly asks apps to cache the feed for at least 30 seconds. Fetching only happens when someone
// asks for bus times, so nothing is downloaded while nobody uses the app.
const CACHE_MS = 30_000;

let cache = { at: 0, updates: null, error: null, feedTime: null };

export const realtimeEnabled = () => !!feedUrl();

/** Map of tripId -> { delay, stops: [{ stopId, seq, time(ms)|null, delay|null, skipped }], canceled } */
async function getUpdates() {
  if (!feedUrl()) return null;
  if (Date.now() - cache.at < CACHE_MS) return cache.updates;
  cache.at = Date.now(); // also stops a burst of requests from each starting a download
  try {
    const res = await fetch(feedUrl(), { headers: feedHeaders() });
    if (!res.ok) throw new Error(`HTTP ${res.status}${res.status === 401 || res.status === 403 ? ' (check STRAETO_RT_KEY)' : ''}`);
    const rt = await decoder();
    const feed = rt.FeedMessage.decode(new Uint8Array(await res.arrayBuffer()));
    const updates = new Map();
    for (const e of feed.entity) {
      const tu = e.tripUpdate;
      if (!tu?.trip?.tripId) continue;
      const stops = (tu.stopTimeUpdate || []).map((s) => {
        const ev = s.departure || s.arrival;
        return {
          stopId: s.stopId || null,
          seq: s.stopSequence ?? null,
          time: ev?.time ? Number(ev.time) * 1000 : null,
          delay: ev?.delay ?? null,
          skipped: s.scheduleRelationship === 1,
        };
      });
      updates.set(tu.trip.tripId, { delay: tu.delay ?? null, stops, canceled: tu.trip.scheduleRelationship === 3 });
    }
    const ts = Number(feed.header?.timestamp || 0);
    cache = { at: Date.now(), updates, error: null, feedTime: ts ? ts * 1000 : null };
  } catch (err) {
    console.warn(`[realtime] ${err.message}`);
    cache = { ...cache, at: Date.now(), error: err.message };
  }
  return cache.updates;
}

/**
 * Adds `expected` (ms) and `live` (bool) to each departure and drops cancelled or skipped ones.
 * `tripStops(tripId, serviceDate)` gives the trip's stops in order with their scheduled times; it's
 * used when the feed has no entry for this stop, to carry the delay from the nearest stop before it.
 */
export async function applyRealtime(departures, tripStops) {
  const updates = await getUpdates();
  if (!updates) return departures.map((d) => ({ ...d, expected: d.scheduled, live: false }));
  return departures
    .map((d) => {
      const u = updates.get(d.tripId);
      if (!u) return { ...d, expected: d.scheduled, live: false };
      if (u.canceled) return null;
      const here = u.stops.find((s) => s.stopId === d.stopId);
      if (here?.skipped) return null;
      let expected = null;
      if (here?.time) expected = here.time;
      else if (here?.delay != null) expected = d.scheduled + here.delay * 1000;
      else {
        // GTFS-RT: a stop without its own update keeps the delay of the closest updated stop before it
        const order = tripStops?.(d.tripId, d.serviceDate) || [];
        const idx = order.findIndex((s) => s.stopId === d.stopId && s.time === d.scheduled);
        for (let i = idx - 1; i >= 0 && expected == null; i--) {
          const s = u.stops.find((x) => x.stopId === order[i].stopId);
          if (!s || s.skipped) continue;
          if (s.time) expected = d.scheduled + (s.time - order[i].time);
          else if (s.delay != null) expected = d.scheduled + s.delay * 1000;
        }
        if (expected == null && u.delay != null) expected = d.scheduled + u.delay * 1000;
      }
      if (expected == null) return { ...d, expected: d.scheduled, live: false };
      return { ...d, expected, live: true };
    })
    .filter(Boolean);
}

/** For /api/status: is the live feed working, and do its trips match the timetable? */
export async function realtimeStatus(hasTrip) {
  if (!feedUrl()) return { enabled: false };
  const updates = await getUpdates();
  const ids = updates ? [...updates.keys()] : [];
  return {
    enabled: true,
    ok: !!updates && !cache.error,
    error: cache.error,
    fetchedAt: cache.at || null,
    feedTime: cache.feedTime,
    trips: ids.length,
    matchingTimetable: ids.filter(hasTrip).length,
  };
}
