// Records drives with the phone's GPS and keeps them in this browser (IndexedDB).
// No page code in here: app.js draws the Track and Results screens.
window.Drives = (function () {
  "use strict";

  const GOOD_ACCURACY_M = 50; // rougher fixes than this are ignored
  const MIN_MOVE_M = 10; // smaller moves are usually GPS wobble, not driving
  const MAX_SPEED_MS = 70; // about 250 km/h: anything faster is a bad fix
  const GAP_S = 30; // no fix for this long, and moved, means part of the route is missing
  const GAP_MOVE_M = 200;
  const SAVE_EVERY_MS = 5000;
  const LOCK_NAME = "tripTracker.recording";
  const DATABASE = "tripTracker";
  const OLD_DATABASE = "evGas"; // the name until version 2.10.0
  const MOVED_KEY = "tripTracker.drivesMoved"; // set once the old database's drives are copied

  // A drive is { id, started, ended, points }. Times are in ms, and ended is null
  // while recording. Each point is [latitude, longitude, seconds since the start],
  // with a fourth value of 1 if the route before it is missing.
  // A fourth value of 2 means that stretch was on a ferry (quotes only).
  // A drive has a name only if it was given one.
  // A quote is { id, started, ended, points: [], trip, quote }. Its quote is what was
  // typed, Google's place IDs and the price: { from, to, fromId, toId, total }. The
  // route isn't kept, because Google's terms don't allow it.
  // It can also have a trip: what the cost estimate needs, as it was that day, so
  // editing a car or charger later doesn't change old drives. Its battery is the level
  // at the start, in percent. Readings from the car make it exact: battery_end, then
  // fuel_start and fuel_end in percent of a full tank, which holds fuel_tank_l.
  // Its car_id says which car in the garage it was, even if that's renamed later.

  // ---------------------------------------------------------------- Storage

  let opening = null;
  let finished = [];

  function database() {
    opening ??= new Promise((resolve, reject) => {
      const request = indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("drives", { keyPath: "id" });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).then(async (db) => {
      await moveOldDrives(db);
      return db;
    }).catch((error) => {
      opening = null;
      throw error;
    });
    return opening;
  }

  // Copies the drives saved under the old database name, once, then deletes that database.
  // If it can't be read this time, it's tried again the next time the page opens.
  async function moveOldDrives(db) {
    try {
      if (localStorage.getItem(MOVED_KEY)) {
        return;
      }
    } catch (_error) {
      // Storage is blocked: look for the old database each time.
    }
    try {
      const old = await new Promise((resolve, reject) => {
        let missing = false;
        const request = indexedDB.open(OLD_DATABASE, 1);
        request.onupgradeneeded = () => { // there's none: don't make one
          missing = true;
          request.transaction.abort();
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => (missing ? resolve(null) : reject(request.error));
      });
      if (old) {
        const drives = old.objectStoreNames.contains("drives")
          ? await new Promise((resolve, reject) => {
            const request = old.transaction("drives").objectStore("drives").getAll();
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          })
          : [];
        old.close();
        await new Promise((resolve, reject) => {
          const transaction = db.transaction("drives", "readwrite");
          const store = transaction.objectStore("drives");
          drives.forEach((drive) => store.put(drive));
          transaction.oncomplete = resolve;
          transaction.onabort = () => reject(transaction.error);
          transaction.onerror = () => reject(transaction.error);
        });
        indexedDB.deleteDatabase(OLD_DATABASE);
      }
      try {
        localStorage.setItem(MOVED_KEY, "1");
      } catch (_error) {
        // Then the old database, now deleted, is looked for again next time.
      }
    } catch (_error) {
      // Left as it is, to try again next time. The old drives are still there.
    }
  }

  async function inStore(mode, work) {
    const db = await database();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction("drives", mode);
      const request = work(transaction.objectStore("drives"));
      transaction.oncomplete = () => resolve(request?.result);
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });
  }

  const put = (drive) => inStore("readwrite", (store) => store.put(drive));
  const erase = (id) => inStore("readwrite", (store) => store.delete(id));

  // Every drive and quote, for resetting the app. Not while one is being recorded.
  async function eraseAll() {
    await inStore("readwrite", (store) => store.clear());
    indexedDB.deleteDatabase(OLD_DATABASE); // in case it couldn't be deleted when it was moved
    finished = [];
  }

  function isPoint(point) {
    return Array.isArray(point) && point.slice(0, 3).length === 3 && point.every(Number.isFinite) &&
      Math.abs(point[0]) <= 90 && Math.abs(point[1]) <= 180 && point[2] >= 0;
  }

  function isDrive(drive) {
    return Boolean(drive) && typeof drive.id === "string" && Number.isFinite(drive.started) &&
      Number.isFinite(drive.ended) && drive.ended >= drive.started &&
      Array.isArray(drive.points) && drive.points.length >= 2 && drive.points.every(isPoint);
  }

  // A gas-only car's trip has battery_kwh 0: no battery level, charger or electricity, and
  // a battery_end of 0 once there are readings at the end.
  const isGasOnly = (trip) => trip.battery_kwh === 0;

  function isTrip(trip) {
    if (!(Boolean(trip) && typeof trip.car === "string" && typeof trip.charger === "string" && trip.kwh_price >= 0 &&
      ["battery", "battery_kwh", "ev_range_km", "fuel_economy_l100", "kwh_price", "gas_price"].every((key) => Number.isFinite(trip[key])) &&
      trip.fuel_economy_l100 > 0 && trip.gas_price > 0)) {
      return false;
    }
    return isGasOnly(trip)
      ? trip.battery === 0 && trip.ev_range_km === 0
      : trip.battery >= 0 && trip.battery <= 100 && trip.battery_kwh > 0 && trip.ev_range_km > 0;
  }

  const isPercent = (value) => Number.isFinite(value) && value >= 0 && value <= 100;

  // What the car's own gauges say was used, or null without a full set of readings.
  // A battery that gained charge on the way counts as no electricity used. A gas-only car
  // needs only the fuel.
  function used(trip) {
    if (!isTrip(trip) || ![isGasOnly(trip) ? 0 : trip.battery_end, trip.fuel_start, trip.fuel_end].every(isPercent) ||
      !(Number.isFinite(trip.fuel_tank_l) && trip.fuel_tank_l > 0) || trip.fuel_end > trip.fuel_start) {
      return null;
    }
    return {
      kwh: isGasOnly(trip) ? 0 : Math.max(0, trip.battery - trip.battery_end) / 100 * trip.battery_kwh,
      litres: (trip.fuel_start - trip.fuel_end) / 100 * trip.fuel_tank_l
    };
  }

  // Null if the drive has no battery level to work from. Measured is true if it comes
  // from readings, and false if it's an estimate from the car's rated range.
  function cost(drive) {
    const trip = drive.trip;
    if (!isTrip(trip)) {
      return null;
    }
    const km = distance(drive) / 1000;
    return measuredCost(trip, km) || estimatedCost(trip, km);
  }

  // The readings give the kWh and litres, but not how far each one took the car. If both
  // were used, the distance is shared in proportion to how far each should have gone by
  // the car's ratings. So both economies come out better or worse than rated by the same
  // amount (fit). If only one was used, its economy is exact.
  function measuredCost(trip, km) {
    const amounts = used(trip);
    if (!amounts) {
      return null;
    }
    const { kwh, litres } = amounts;
    const ratedElectricKm = kwh > 0 ? kwh / trip.battery_kwh * trip.ev_range_km : 0;
    const ratedKm = ratedElectricKm + litres / trip.fuel_economy_l100 * 100;
    if (!(ratedKm > 0 && km > 0)) {
      return null; // the gauges didn't move
    }
    const electricKm = litres > 0 ? km * ratedElectricKm / ratedKm : km;
    const gasKm = km - electricKm;
    const electric = kwh * trip.kwh_price;
    const gas = litres * trip.gas_price;
    return {
      measured: true,
      electricKm, gasKm, electric, gas, kwh, litres,
      total: electric + gas,
      batteryLeft: trip.battery_end,
      kmPerKwh: kwh > 0 ? electricKm / kwh : null,
      litresPer100: litres > 0 ? litres / gasKm * 100 : null,
      fit: km / ratedKm
    };
  }

  // The economy over all the drives that have readings, or null if none do. It's total
  // distance over total use, so a long drive counts for more than a short one.
  function average(drives) {
    const costs = drives.map(cost).filter((result) => result?.measured);
    if (!costs.length) {
      return null;
    }
    const sum = (key) => costs.reduce((total, result) => total + result[key], 0);
    const [kwh, litres] = [sum("kwh"), sum("litres")];
    return {
      drives: costs.length,
      km: sum("electricKm") + sum("gasKm"),
      km_per_kwh: kwh > 0 ? sum("electricKm") / kwh : null,
      litres_per_100: litres > 0 ? litres / sum("gasKm") * 100 : null
    };
  }

  // What a set of drives used and cost in all, from readings where a drive has them and
  // estimates where it doesn't. Null if none of them has a cost.
  function totals(drives) {
    const costs = drives.map(cost).filter(Boolean);
    if (!costs.length) {
      return null;
    }
    const sum = (key) => costs.reduce((total, result) => total + result[key], 0);
    const [litres, gasKm] = [sum("litres"), sum("gasKm")];
    return {
      drives: costs.length,
      measured: costs.filter((result) => result.measured).length,
      km: sum("electricKm") + gasKm,
      kwh: sum("kwh"),
      electric: sum("electric"),
      litres,
      gas: sum("gas"),
      litres_per_100: litres > 0 && gasKm > 0 ? litres / gasKm * 100 : null
    };
  }

  // Electricity first, then gas for whatever the battery couldn't cover. All gas without one.
  function estimatedCost(trip, km) {
    const gasOnly = isGasOnly(trip);
    const electricKm = gasOnly ? 0 : Math.min(km, trip.ev_range_km * trip.battery / 100);
    const kwh = gasOnly ? 0 : electricKm / trip.ev_range_km * trip.battery_kwh;
    const gasKm = km - electricKm;
    const electric = kwh * trip.kwh_price;
    const gas = gasKm * trip.fuel_economy_l100 / 100 * trip.gas_price;
    return {
      measured: false,
      electricKm, gasKm, electric, gas,
      kwh,
      litres: gasKm * trip.fuel_economy_l100 / 100,
      total: electric + gas,
      batteryLeft: gasOnly ? 0 : Math.max(0, trip.battery - electricKm / trip.ev_range_km * 100)
    };
  }

  // The route cut into stretches of one kind: { power, gap, spots }. Power is
  // "electric" until the battery would run out, then "gas", or "unknown" if the
  // drive has no estimate, and "ferry" for ferries. Gap is true where GPS was lost.
  function stretches(drive) {
    const estimate = cost(drive);
    const limit = estimate ? estimate.electricKm * 1000 : 0;
    const result = [];
    const add = (power, gap, from, to) => {
      const last = result.at(-1);
      if (last && last.power === power && last.gap === gap) {
        last.spots.push(to);
      } else {
        result.push({ power, gap, spots: [from, to] });
      }
    };
    let travelledSoFar = 0;
    for (let i = 1; i < drive.points.length; i += 1) {
      const from = drive.points[i - 1].slice(0, 2);
      const to = drive.points[i].slice(0, 2);
      const gap = drive.points[i][3] === 1;
      if (drive.points[i][3] === 2) {
        add("ferry", false, from, to);
        continue;
      }
      const length = metres(from, to);
      const left = limit - travelledSoFar;
      travelledSoFar += length;
      if (!estimate) {
        add("unknown", gap, from, to);
      } else if (left >= length - 0.5) {
        add("electric", gap, from, to);
      } else if (left <= 0.5) {
        add("gas", gap, from, to);
      } else {
        const part = left / length;
        const switchOver = [from[0] + (to[0] - from[0]) * part, from[1] + (to[1] - from[1]) * part];
        add("electric", gap, from, switchOver);
        add("gas", gap, switchOver, to);
      }
    }
    return result;
  }

  const setTrip = (id, trip) => update(id, (drive) => ({
    ...drive, trip, ...(drive.quote && { quote: { ...drive.quote, total: null } }) // worked out again when opened
  }));

  // An empty name takes it away again.
  const setName = (id, name) => update(id, ({ name: _old, ...drive }) => name ? { ...drive, name } : drive);

  // What Google said this time: its place IDs and the price.
  const setQuote = (id, changes) => update(id, (drive) => ({ ...drive, quote: { ...drive.quote, ...changes } }));

  async function update(id, change) {
    await updateMany([id], change);
  }

  // The same change to several drives, saved together: all of them, or none if the
  // browser can't. Kept newest first, in case a start time changed.
  async function updateMany(ids, change) {
    const changed = finished.filter((drive) => ids.includes(drive.id)).map(change);
    await inStore("readwrite", (store) => { changed.forEach((drive) => store.put(drive)); });
    const byId = new Map(changed.map((drive) => [drive.id, drive]));
    finished = finished.map((drive) => byId.get(drive.id) ?? drive).sort(newestFirst);
  }

  const newestFirst = (a, b) => b.started - a.started;

  async function load() {
    const all = await inStore("readonly", (store) => store.getAll());
    finished = all.filter((record) => record.quote ? isQuote(record) : isDrive(record))
      .map((record) => record.quote ? slimQuote(record) : record).sort(newestFirst);
    const open = all.find((drive) => drive.ended === null && Array.isArray(drive.points) && drive.points.every(isPoint));
    if (!open || await recordingElsewhere()) {
      return;
    }
    if (open.points.length < 2) {
      await erase(open.id);
      return;
    }
    current = open;
    state = "interrupted";
  }

  function isQuote(record) {
    return Boolean(record?.quote) && typeof record.id === "string" && Number.isFinite(record.started) && isTrip(record.trip) &&
      ["from", "to"].every((key) => typeof record.quote[key] === "string" && record.quote[key] !== "");
  }

  // Only what may be kept, whatever else the record came with.
  const slimQuote = ({ id, started, trip, quote: { from, to, fromId, toId, total } }) => ({
    id, started, ended: started, points: [], trip,
    quote: {
      from, to,
      fromId: typeof fromId === "string" ? fromId : null,
      toId: typeof toId === "string" ? toId : null,
      total: Number.isFinite(total) && total >= 0 ? total : null
    }
  });

  async function remove(id) {
    await removeMany([id]);
  }

  // Several at once, together: all of them go, or none.
  async function removeMany(ids) {
    await inStore("readwrite", (store) => { ids.forEach((id) => store.delete(id)); });
    finished = finished.filter((drive) => !ids.includes(drive.id));
  }

  // Adds drives from an exported file. Ones already here are left alone.
  async function add(drives) {
    const fresh = drives.filter((drive) => !finished.some((other) => other.id === drive.id));
    if (fresh.length) {
      await inStore("readwrite", (store) => { fresh.forEach((drive) => store.put(drive)); });
      finished = [...finished, ...fresh].sort(newestFirst);
    }
    return fresh.length;
  }

  // ---------------------------------------------------------------- Distance

  function metres(a, b) {
    const rad = Math.PI / 180;
    const x = Math.sin((b[0] - a[0]) * rad / 2) ** 2 +
      Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin((b[1] - a[1]) * rad / 2) ** 2;
    return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(x)));
  }

  const measure = (drive, onFerry) => drive.points.reduce((sum, point, i) =>
    i && (point[3] === 2) === onFerry ? sum + metres(drive.points[i - 1], point) : sum, 0);
  const distance = (drive) => measure(drive, false); // driving only
  const ferryDistance = (drive) => measure(drive, true);

  // ---------------------------------------------------------------- Recording

  // idle, starting, recording, interrupted (the page closed mid-drive), unsaved
  let state = "idle";
  let current = null;
  let travelled = 0;
  let problem = ""; // "", denied, unsupported, insecure, elsewhere
  let signal = { status: "waiting", accuracy: null }; // waiting, weak, good
  let watch = null;
  let lastFix = null; // latest usable position, even if too close to keep as a point
  let mayHaveGap = false;
  let lastSaved = 0;
  let wakeLock = null;
  let releaseTab = null;
  let onchange = () => {};

  async function recordingElsewhere() {
    if (!navigator.locks || releaseTab) {
      return false;
    }
    return (await navigator.locks.query()).held.some((lock) => lock.name === LOCK_NAME);
  }

  // Only one tab records at a time.
  function claimTab() {
    if (!navigator.locks) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      navigator.locks.request(LOCK_NAME, { ifAvailable: true }, (lock) => {
        resolve(Boolean(lock));
        return lock ? new Promise((release) => { releaseTab = release; }) : null;
      }).catch(() => resolve(true));
    });
  }

  async function keepScreenOn() {
    if (!("wakeLock" in navigator) || document.visibilityState !== "visible" || (wakeLock && !wakeLock.released)) {
      return;
    }
    try {
      const lock = await navigator.wakeLock.request("screen");
      if (watch === null) {
        lock.release(); // stopped while we were asking
      } else {
        wakeLock = lock;
      }
    } catch (_error) {
      // Battery saver can refuse this, and then the screen locks as usual.
    }
  }

  // The trip is ignored when carrying on with an interrupted drive, which has its own.
  async function start(trip = null) {
    if (state !== "idle" && state !== "interrupted") {
      return;
    }
    const before = state;
    problem = !window.isSecureContext ? "insecure" : !("geolocation" in navigator) ? "unsupported" : "";
    if (problem) {
      onchange();
      return;
    }
    state = "starting";
    if (!await claimTab()) {
      state = before;
      problem = "elsewhere";
      onchange();
      return;
    }
    if (before === "interrupted") {
      travelled = distance(current);
      mayHaveGap = true;
    } else {
      current = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8), started: Date.now(), ended: null, points: [], trip };
      travelled = 0;
      mayHaveGap = false;
    }
    lastFix = null;
    lastSaved = 0;
    signal = { status: "waiting", accuracy: null };
    state = "recording";
    watch = navigator.geolocation.watchPosition(onFix, onFixError, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
    keepScreenOn();
    onchange();
  }

  function onFix({ coords, timestamp }) {
    if (state !== "recording") {
      return;
    }
    if (coords.accuracy > GOOD_ACCURACY_M) {
      signal = { status: "weak", accuracy: coords.accuracy };
      onchange("progress");
      return;
    }
    signal = { status: "good", accuracy: coords.accuracy };
    const now = Date.now();
    const time = timestamp > current.started && timestamp <= now ? timestamp : now;
    const point = [
      Number(coords.latitude.toFixed(5)),
      Number(coords.longitude.toFixed(5)),
      Math.round((time - current.started) / 1000)
    ];
    const previous = current.points.at(-1);
    if (!previous) {
      keep(point);
    } else {
      const moved = metres(previous, point);
      if (moved / Math.max(1, point[2] - previous[2]) > MAX_SPEED_MS) {
        return;
      }
      if (mayHaveGap || (lastFix && point[2] - lastFix[2] > GAP_S)) {
        mayHaveGap = false;
        if (moved > GAP_MOVE_M) {
          point.push(1);
        }
      }
      if (moved >= Math.max(MIN_MOVE_M, coords.accuracy)) {
        keep(point);
      }
    }
    lastFix = point;
    onchange("progress");
  }

  function keep(point) {
    const previous = current.points.at(-1);
    travelled += previous ? metres(previous, point) : 0;
    current.points.push(point);
    if (Date.now() - lastSaved > SAVE_EVERY_MS) {
      saveProgress();
    }
  }

  // So a closed tab or a flat battery only loses the last few seconds.
  function saveProgress() {
    if (state === "recording" && current.points.length) {
      lastSaved = Date.now();
      put(current).catch(() => {}); // stop() reports it if saving really doesn't work
    }
  }

  function onFixError(error) {
    if (state !== "recording") {
      return;
    }
    if (error.code === error.PERMISSION_DENIED) {
      stop().then(() => {
        problem = "denied";
        onchange();
      });
      return;
    }
    signal = { status: "waiting", accuracy: null };
    onchange("progress");
  }

  function stopWatching() {
    if (watch !== null) {
      navigator.geolocation.clearWatch(watch);
      watch = null;
    }
    wakeLock?.release().catch(() => {});
    wakeLock = null;
  }

  // Returns the saved drive, or null if there was no route to save.
  async function stop() {
    if (!["recording", "interrupted", "unsaved"].includes(state)) {
      return null;
    }
    const drive = current;
    if (state === "recording") {
      stopWatching();
      const previous = drive.points.at(-1);
      if (lastFix && previous && lastFix !== previous && metres(previous, lastFix) >= MIN_MOVE_M) {
        drive.points.push(lastFix);
      }
      drive.ended = Math.max(Date.now(), drive.started);
    } else if (state === "interrupted") {
      drive.ended = drive.started + drive.points.at(-1)[2] * 1000;
    }
    state = "unsaved";
    const worthKeeping = drive.points.length >= 2;
    try {
      await (worthKeeping ? put(drive) : erase(drive.id));
    } catch (_error) {
      if (worthKeeping) {
        onchange(); // still here in memory: the page offers to try again
        return null;
      }
    }
    if (worthKeeping) {
      finished = [drive, ...finished].sort(newestFirst);
      navigator.storage?.persist?.().catch(() => {}); // ask the browser not to clear it
    }
    current = null;
    state = "idle";
    releaseTab?.();
    releaseTab = null;
    return worthKeeping ? drive : null;
  }

  document.addEventListener("visibilitychange", () => {
    if (state !== "recording") {
      return;
    }
    if (document.visibilityState === "visible") {
      keepScreenOn();
    } else {
      saveProgress();
    }
  });
  window.addEventListener("pagehide", saveProgress);

  return {
    load, remove, removeMany, update, updateMany, eraseAll, add, start, stop, setTrip, setName, setQuote, isDrive, isQuote, slimQuote, isTrip, distance, ferryDistance, used, cost, average, totals, stretches,
    list: () => finished.filter((drive) => !drive.quote),
    quotes: () => finished.filter(isQuote),
    find: (id) => finished.find((drive) => drive.id === id) || null,
    status: () => ({ state, problem, signal, started: current?.started ?? null, travelled, current }),
    clearProblem: () => { problem = ""; },
    // Called with "progress" for a new position, and with nothing when the state changes.
    listen: (callback) => { onchange = callback; }
  };
})();
