(function () {
  "use strict";

  // ---------------------------------------------------------------- Saved data

  // Shown under Settings > About. Raise it with each change to the live page. Keep it
  // on one line like this: Settings finds the live version by reading it from app.js.
  const APP_VERSION = "2.11.1";

  const DEFAULTS_PATH = "ev_gas_defaults.conf?v=2";
  const GARAGE_KEY = "tripTracker.garage.v1";
  const CHARGERS_KEY = "tripTracker.chargers.v1";
  const GAS_PRICE_KEY = "tripTracker.gasPrice.v1";
  const TRIP_KEY = "tripTracker.trip.v1"; // the car and charger used for the last drive
  const OLD_SAVED_KEY = "evGasCompare.savedConfigs.v1";

  // Until version 2.10.0 these names started with evGas, not tripTracker. Move anything
  // saved under the old names before it's read. drives.js moves the drives.
  for (const storage of [localStorage, sessionStorage]) {
    try {
      for (const key of Object.keys(storage).filter((name) => name.startsWith("evGas."))) {
        const renamed = `tripTracker.${key.slice("evGas.".length)}`;
        if (storage.getItem(renamed) === null) {
          storage.setItem(renamed, storage.getItem(key));
        }
        storage.removeItem(key); // only once it's copied: setItem throws if it can't
      }
    } catch (_error) {
      // Storage is blocked or full: what's left is moved next time.
    }
  }

  // Used only if ev_gas_defaults.conf can't be loaded. Keep the two the same.
  const DEFAULTS = {
    gas_price: 1.819,
    fuel_economy_l100: 9.6,
    battery_kwh: 14.36,
    ev_range_km: 42,
    fuel_tank_l: 70,
    car_max_kw: 7.2
  };

  const STARTER_CHARGERS = [
    { name: "Apartment", charger_kw: 6.79, billing_mode: "kwh", rate: 0.336 },
    { name: "Public", charger_kw: 7, billing_mode: "hourly", rate: 1.25 },
    { name: "Public, faster", charger_kw: 7.68, billing_mode: "hourly", rate: 1.25 }
  ];

  const CAR_FIELDS = [
    { key: "name", label: "Name", type: "text", hint: "Anything you like, such as the model" },
    { key: "fuel_economy_l100", label: "Gas use", unit: "L/100 km", group: "Gas" },
    { key: "fuel_tank_l", label: "Tank size", unit: "L" },
    { key: "battery_kwh", label: "Battery size", unit: "kWh", group: "Electric" },
    { key: "ev_range_km", label: "Electric range", unit: "km" },
    { key: "car_max_kw", label: "Fastest home or public (AC) charging", unit: "kW", hint: "Listed as “onboard charger” in the specs" }
  ];

  const memory = {};
  let damaged = false;

  function read(key) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? (memory[key] ?? null) : JSON.parse(raw);
    } catch (_error) {
      return memory[key] ?? null;
    }
  }

  // Returns false if the browser refused to keep it.
  function write(key, value) {
    memory[key] = value;
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (_error) {
      // Storage is blocked or full: keep working from memory for this visit.
      return false;
    }
  }

  function newId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  const isPositive = (value) => Number.isFinite(value) && value > 0;
  const isPrice = (value) => Number.isFinite(value) && value >= 0;

  // A car without a plug has no battery: its battery size, electric range and charging
  // speed are all 0, and it needs no charger. A trip from one has battery_kwh 0 too.
  const isGasOnly = (item) => item?.battery_kwh === 0;
  const ELECTRIC_KEYS = ["battery_kwh", "ev_range_km", "car_max_kw"];

  // Vehicle is "motorcycle", or missing for a car. A motorcycle is gas only.
  const isMotorcycle = (car) => car?.vehicle === "motorcycle";
  const kindName = (car) => isMotorcycle(car) ? "Motorcycle" : isGasOnly(car) ? "Gas car" : "Plug-in hybrid";

  function isCar(car) {
    return Boolean(car && car.id && car.name) &&
      (car.vehicle === undefined || (isMotorcycle(car) && isGasOnly(car))) &&
      CAR_FIELDS.every((field) => field.type === "text" || isPositive(car[field.key]) ||
        (isGasOnly(car) && ELECTRIC_KEYS.includes(field.key) && car[field.key] === 0));
  }

  function isCharger(charger) {
    return Boolean(charger && charger.id && charger.name) &&
      isPositive(charger.charger_kw) && isPrice(charger.rate) &&
      (charger.billing_mode === "hourly" || charger.billing_mode === "kwh");
  }

  function list(key) {
    const items = read(key);
    return Array.isArray(items) ? items.filter(key === GARAGE_KEY ? isCar : isCharger) : [];
  }

  function saveItem(key, item) {
    const items = list(key);
    const index = items.findIndex((other) => other.id === item.id);
    if (index === -1) {
      items.push(item);
    } else {
      items[index] = item;
    }
    write(key, items);
  }

  const find = (key, id) => list(key).find((item) => item.id === id) || null;

  // Which car in the garage a drive was in. By name if its ID isn't here any more, such
  // as when a car was removed and added again.
  const carOf = (trip, cars = list(GARAGE_KEY)) =>
    cars.find((car) => car.id === trip?.car_id) || cars.find((car) => car.name === trip?.car) || null;

  // Each car keeps its average economy: { drives, km, km_per_kwh, litres_per_100 }, or
  // null. Call this whenever drives or cars change. It's always worked out again from
  // the drives, so correcting or deleting one corrects the average too.
  let drivesLoaded = false; // if they couldn't be read, the saved averages are left alone
  function updateAverages() {
    if (!drivesLoaded) {
      return;
    }
    const cars = list(GARAGE_KEY);
    const updated = cars.map((car) => ({
      ...car, average: Drives.average(Drives.list().filter((drive) => carOf(drive.trip, cars) === car))
    }));
    if (JSON.stringify(updated) !== JSON.stringify(cars)) {
      write(GARAGE_KEY, updated);
    }
  }

  async function loadDefaults() {
    try {
      const response = await fetch(DEFAULTS_PATH);
      if (!response.ok) {
        return;
      }
      for (const line of (await response.text()).split(/\r?\n/)) {
        const match = line.replace(/#.*$/, "").match(/^\s*(\w+)\s*=\s*["']?([\d.]+)/);
        if (match && match[1] in DEFAULTS && isPositive(Number(match[2]))) {
          DEFAULTS[match[1]] = Number(match[2]);
        }
      }
    } catch (_error) {
      // Offline on the very first visit: the built-in defaults are fine.
    }
  }

  // Damaged data: keep whatever is still readable, set the original text aside
  // under "<key>.damaged", and say so instead of quietly starting over.
  function setAsideDamaged() {
    for (const [key, isValid] of [[GARAGE_KEY, isCar], [CHARGERS_KEY, isCharger]]) {
      let raw = null;
      let items = null;
      try {
        raw = localStorage.getItem(key);
        items = raw === null ? [] : JSON.parse(raw);
      } catch (_error) {
        // Not readable at all: items stays null.
      }
      if (raw === null || (Array.isArray(items) && items.every(isValid))) {
        continue;
      }
      damaged = true;
      try {
        localStorage.setItem(`${key}.damaged`, raw);
        localStorage.removeItem(key);
      } catch (_error) {
        // No room for a copy. The readable part is still kept below.
      }
      const good = Array.isArray(items) ? items.filter(isValid) : [];
      if (good.length) {
        write(key, good);
      }
    }
  }

  // ---------------------------------------------------------------- Backup file

  const BACKUP_APP = "trip-tracker";
  const OLD_BACKUP_APP = "ev-gas-calculator"; // in files exported before version 2.11.0: keep it, so they still import

  function backupText() {
    return JSON.stringify({
      app: BACKUP_APP,
      version: 1,
      saved: new Date().toISOString(),
      cars: list(GARAGE_KEY),
      chargers: list(CHARGERS_KEY),
      gas_price: read(GAS_PRICE_KEY),
      drives: Drives.list(),
      quotes: Drives.quotes()
    });
  }

  const DRIVE_NAME_LENGTH = 60;
  const isId = (id) => typeof id === "string" && /^[a-z0-9]{8,40}$/.test(id);
  const READINGS = ["battery_end", "fuel_start", "fuel_end", "fuel_tank_l"]; // not on every trip

  const copyTrip = ({ car, charger, battery, battery_kwh, ev_range_km, fuel_economy_l100, kwh_price, gas_price, ...rest }) => ({
    car: car.slice(0, 40), charger: charger.slice(0, 40), battery, battery_kwh, ev_range_km, fuel_economy_l100, kwh_price, gas_price,
    ...(isId(rest.car_id) ? { car_id: rest.car_id } : {}),
    ...Object.fromEntries(READINGS.filter((key) => Number.isFinite(rest[key])).map((key) => [key, rest[key]]))
  });

  // Takes only the known fields, so a damaged or edited file can't add anything odd.
  function readBackup(text) {
    let data = null;
    try {
      data = JSON.parse(text);
    } catch (_error) {
      // Handled by the check below.
    }
    if (!data || ![BACKUP_APP, OLD_BACKUP_APP].includes(data.app) || !Array.isArray(data.cars) || !Array.isArray(data.chargers)) {
      return { error: "That file wasn’t exported from this page, or it’s damaged." };
    }
    if (data.version !== 1) {
      return { error: "That file was made by a newer version. Refresh this page and try again." };
    }
    const base = (item) => ({ id: newId(), name: typeof item?.name === "string" ? item.name.trim().slice(0, 40) : "" });
    const carIds = new Set();
    const cars = data.cars.map((item) => {
      const car = base(item);
      if (isId(item?.id) && !carIds.has(item.id)) {
        car.id = item.id; // the drives in the file refer to it
      }
      carIds.add(car.id);
      for (const field of CAR_FIELDS.slice(1)) {
        car[field.key] = item?.[field.key];
      }
      if (item?.vehicle === "motorcycle") {
        car.vehicle = "motorcycle";
      }
      return car;
    }).filter(isCar);
    const chargers = data.chargers.map((item) => ({
      ...base(item),
      charger_kw: item?.charger_kw,
      billing_mode: item?.billing_mode,
      rate: item?.rate
    })).filter(isCharger);
    // Files exported before drives existed don't have this list.
    const savedDrives = Array.isArray(data.drives) ? data.drives : [];
    const savedQuotes = Array.isArray(data.quotes) ? data.quotes : [];
    const copyDrive = (item) => ({
      id: isId(item?.id) ? item.id : newId(),
      started: item?.started,
      ended: item?.ended,
      points: Array.isArray(item?.points) ? item.points.map((point) => Array.isArray(point) ? point.slice(0, 4) : null) : null,
      trip: Drives.isTrip(item?.trip) ? copyTrip(item.trip) : null,
      ...(typeof item?.name === "string" && item.name.trim() ? { name: item.name.trim().slice(0, DRIVE_NAME_LENGTH) } : {})
    });
    const drives = savedDrives.map(copyDrive).filter(Drives.isDrive);
    const quotes = savedQuotes.filter(Drives.isQuote).map((item) => Drives.slimQuote({
      ...copyDrive(item),
      quote: { ...item.quote, from: item.quote.from.slice(0, 200), to: item.quote.to.slice(0, 200) }
    }));
    if (!cars.length && !chargers.length && !drives.length && !quotes.length) {
      return { error: "There are no usable cars, chargers, drives or quotes in that file." };
    }
    return {
      cars,
      chargers,
      drives,
      quotes,
      gasPrice: isPositive(data.gas_price) ? data.gas_price : null,
      skipped: data.cars.length + data.chargers.length + savedDrives.length + savedQuotes.length -
        cars.length - chargers.length - drives.length - quotes.length,
      saved: new Date(data.saved)
    };
  }

  // ---------------------------------------------------------------- First visit

  // First visit: start with one car and the usual chargers, and carry over
  // anything saved in the previous version of this page.
  function seed() {
    if (read(GARAGE_KEY) === null) {
      const { gas_price: _unused, ...car } = DEFAULTS;
      const cars = [{ id: newId(), name: "My car", ...car }];
      for (const [name, old] of oldConfigs()) {
        const moved = { id: newId(), name };
        for (const field of CAR_FIELDS.slice(1)) {
          moved[field.key] = Number(old[field.key]);
        }
        if (isCar(moved)) {
          cars.push(moved);
        }
      }
      write(GARAGE_KEY, cars);
    }
    if (read(CHARGERS_KEY) === null) {
      const chargers = STARTER_CHARGERS.map((charger) => ({ id: newId(), ...charger }));
      for (const [name, old] of oldConfigs()) {
        const mode = old.billing_mode === "kwh" ? "kwh" : "hourly";
        const moved = {
          id: newId(),
          name,
          charger_kw: Number(old.charger_kw),
          billing_mode: mode,
          rate: Number(mode === "kwh" ? old.charge_rate_kwh : old.charge_rate_hr)
        };
        if (isCharger(moved)) {
          chargers.push(moved);
        }
      }
      write(CHARGERS_KEY, chargers);
    }
  }

  function oldConfigs() {
    const saved = read(OLD_SAVED_KEY);
    return saved && typeof saved === "object" ? Object.entries(saved).filter(([, value]) => value) : [];
  }

  // ---------------------------------------------------------------- The math

  function compare(car, charger, gasPrice) {
    const speed = Math.min(charger.charger_kw, car.car_max_kw);
    const hours = car.battery_kwh / speed;
    const litres = car.fuel_economy_l100 * car.ev_range_km / 100;
    const chargeCost = charger.billing_mode === "hourly" ? hours * charger.rate : car.battery_kwh * charger.rate;
    const gasCost = litres * gasPrice;
    return {
      speed,
      hours,
      chargeCost,
      gasCost,
      savings: gasCost - chargeCost,
      breakEven: chargeCost / litres,
      chargePer100: chargeCost / car.ev_range_km * 100,
      gasPer100: car.fuel_economy_l100 * gasPrice,
      tankCost: car.fuel_tank_l * gasPrice,
      tankRange: car.fuel_tank_l / car.fuel_economy_l100 * 100
    };
  }

  // ---------------------------------------------------------------- Formatting

  // The minus goes before the dollar sign: -$1.93. A value that rounds to 0 has none.
  const money = (value) => {
    const digits = Math.abs(value).toFixed(2);
    return value < 0 && digits !== "0.00" ? `-$${digits}` : `$${digits}`;
  };
  const plain = (value) => String(Number(value.toFixed(4)));
  // A gauge level, to a tenth of a percent: 90%, 90.5%.
  const percentText = (value) => `${plain(Math.round(value * 10) / 10)}%`;
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

  // At least two decimals, more only if needed: $1.50, $1.819
  function price(value) {
    const digits = plain(value);
    return `$${(digits.split(".")[1] || "").length < 2 ? value.toFixed(2) : digits}`;
  }

  function rateText(charger) {
    if (charger.rate === 0) {
      return "Free";
    }
    return `${price(charger.rate)} per ${charger.billing_mode === "hourly" ? "hour" : "kWh"}`;
  }

  function timeText(hours) {
    const minutes = Math.round(hours * 60);
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return [h ? `${h} h` : "", m || !h ? `${m} min` : ""].filter(Boolean).join(" ");
  }

  // ---------------------------------------------------------------- Page helpers

  const app = document.getElementById("app");
  const navBar = document.getElementById("navBar");
  const navLeft = document.getElementById("navLeft");
  const navRight = document.getElementById("navRight");
  const navTitle = document.getElementById("navTitle");
  const tabs = document.querySelectorAll(".tab-bar a");
  const liveDot = document.getElementById("liveDot");
  let titleWatch = null; // shows the title in the navigation bar once the large one scrolls away
  const installBar = document.getElementById("installBar");
  let cameFrom = "backup"; // where Back goes from the install instructions
  let updateTrack = null; // refreshes the numbers while recording
  let ticking = 0;
  let lastBattery = null; // these two, so they aren't asked twice if recording couldn't start
  let lastFuel = null;
  // Nothing is picked until the person picks it, on every visit.
  const answers = { carId: null, chargerId: null, gasPrice: null };
  let notice = ""; // shown once, on the next screen that has a place for it

  function h(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === null || value === undefined || value === false) {
        continue;
      }
      if (key === "class") {
        node.className = value;
      } else if (key.startsWith("on")) {
        node.addEventListener(key.slice(2), value);
      } else {
        node.setAttribute(key, value === true ? "" : value);
      }
    }
    node.append(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false));
    return node;
  }

  const go = (path) => { location.hash = `#/${path}`; };

  // A gas-only car skips the charger.
  function nextStep() {
    if (!answers.carId) {
      go("car");
    } else if (isGasOnly(find(GARAGE_KEY, answers.carId))) {
      go(answers.gasPrice === null ? "gas" : "result");
    } else if (!answers.chargerId) {
      go("charger");
    } else {
      go(answers.gasPrice === null ? "gas" : "result");
    }
  }

  function title(text) {
    return h("h1", { tabindex: "-1" }, text);
  }

  function progress(step, of = 3) {
    return h("div", { class: "progress" },
      h("span", {}, `Question ${step} of ${of}`),
      h("div", { class: "lane", "aria-hidden": "true" },
        Array.from({ length: of }, (_, n) => h("i", { class: n < step ? "done" : "" }))));
  }

  // Shown in the navigation bar by render(), as a round button with a chevron.
  function backLink(path, label) {
    return h("a", { class: "back", href: `#/${path}` }, h("span", { class: "visually-hidden" }, `Back to ${label}`));
  }

  // A button for the right of the navigation bar.
  const navAction = (text, onclick) => h("button", { type: "button", class: "nav-action", onclick }, text);

  // An inset grouped list, as in the Settings app: a header, rounded rows, and notes under
  // them. Footer is one paragraph, or a list of them; a paragraph can be a list of nodes.
  function group({ header, footer, cls } = {}, ...rows) {
    const paragraphs = Array.isArray(footer) ? footer : [footer];
    return h("section", { class: cls ? `list ${cls}` : "list" },
      header ? h("h2", { class: "list-header" }, header) : null,
      h("div", { class: "list-body" }, rows),
      paragraphs.filter(Boolean).map((text) => h("p", { class: "list-footer" }, text)));
  }

  // A row that leads to another screen: a label, and its value in grey.
  const linkRow = (href, label, value, props = {}) => h("a", { class: "row", href, ...props },
    h("span", {}, label), value ? h("span", { class: "value" }, value) : null);

  // Two lines: a title, and smaller grey ones under it.
  const stack = (main, ...lines) => h("span", { class: "stack" },
    h("strong", {}, main), lines.filter(Boolean).map((line) => h("span", {}, line)));

  const plusRow = (href, text) => h("a", { class: "row add plain", href }, h("span", { class: "plus", "aria-hidden": "true" }), text);

  const INFO_ICON = () => svg("svg", { viewBox: "0 0 24 24", "aria-hidden": "true" },
    svg("circle", { cx: "12", cy: "12", r: "10.2" }), svg("path", { d: "M12 10.6v6.4" }), svg("circle", { cx: "12", cy: "7.4", r: "1.25", class: "dot" }));

  // Tap the row to pick it; the ⓘ edits it, as in Wi-Fi settings.
  function choice({ name, detail, more, selected, onpick, editPath }) {
    return h("li", { class: "row choice" },
      h("button", { type: "button", class: "pick", "aria-pressed": selected ? "true" : "false", onclick: onpick },
        h("span", { class: "check", "aria-hidden": "true" }), stack(name, detail, more)),
      h("a", { class: "edit", href: `#/${editPath}`, "aria-label": `Edit ${name}` }, INFO_ICON()));
  }

  function svg(tag, props = {}, ...children) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(props)) {
      node.setAttribute(key, value);
    }
    node.append(...children.flat());
    return node;
  }

  // The gauges of a Mazda CX-90 PHEV, measured from photos of the car's display: one round
  // dial, with the fuel gauge on its right side and the high voltage battery power gauge on
  // its left. E at the bottom, F at the top, 55.7° either side of the middle, with fine
  // ticks every 2% and purple from E up to the needle. The fuel gauge has a mark every
  // eighth, heavier at the quarters; the battery gauge has one every 10%, heavier at half.
  // In the middle, the pump with an arrow to the fuel door (left side of the car), or the
  // battery with an arrow to the charging port (right side). The manual's blue pointer,
  // the lowest level EV mode can use, isn't drawn: it moves with the battery's temperature
  // and condition.
  const GAUGE_SWEEP = 55.7; // degrees from the middle to E or F
  let gauges = 0; // for each gauge's own gradient id
  const gaugeAngle = (level) => (level / 50 - 1) * GAUGE_SWEEP;

  // One side of the dial, round (0, 0). Kind is "fuel" or "battery".
  function gaugeParts(kind) {
    const side = kind === "fuel" ? 1 : -1; // the right of the dial, or the left
    const at = (degrees, r) => {
      const a = degrees * Math.PI / 180;
      return [side * r * Math.cos(a), -r * Math.sin(a)].map((n) => n.toFixed(1));
    };
    const ray = (degrees, from, to, name) => {
      const [x1, y1] = at(degrees, from);
      const [x2, y2] = at(degrees, to);
      return svg("line", { x1, y1, x2, y2, class: name });
    };
    const arc = (degrees, r) => svg("path", { d: `M${at(-degrees, r)}A${r} ${r} 0 0 ${side === 1 ? 0 : 1} ${at(degrees, r)}`, class: "rim" });
    const letter = (text, degrees) => {
      const [x, y] = at(degrees, 280);
      return svg("text", { x, y }, text);
    };
    const fine = Array.from({ length: 49 }, (_, i) => ray(gaugeAngle((i + 1) * 2), 336, 347, "fine"));
    // The marks sit inside the ring of fine ticks, apart from it.
    const marks = (kind === "fuel"
      ? [1, 2, 3, 4, 5, 6, 7].map((n) => [n * 12.5, n % 2 === 0])
      : [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [n * 10, n === 5]))
      .map(([level, heavy]) => ray(gaugeAngle(level), heavy ? 298 : 300, heavy ? 318 : 312, heavy ? "major" : "minor"));
    const needle = svg("line", { x1: side * 206, y1: 0, x2: side * 308, y2: 0, class: "needle" });
    // From E round the rim to the level, then back along the inside.
    const fill = svg("path", { class: "level", style: `fill: url(#gauge-fill-${++gauges})` });
    const fillTo = (level) => {
      const top = gaugeAngle(level);
      const sweep = side === 1 ? 0 : 1; // anticlockwise on the right, as arc does
      fill.setAttribute("d", `M${at(-GAUGE_SWEEP, 356)}A356 356 0 0 ${sweep} ${at(top, 356)}` +
        `L${at(top, 204)}A204 204 0 0 ${1 - sweep} ${at(-GAUGE_SWEEP, 204)}Z`);
    };
    const gradient = svg("radialGradient", { id: `gauge-fill-${gauges}`, gradientUnits: "userSpaceOnUse", cx: 0, cy: 0, r: 356 },
      svg("stop", { offset: (204 / 356).toFixed(3), "stop-color": "#342b81" }),
      svg("stop", { offset: 1, "stop-color": "#8076cd" }));
    const parts = [svg("defs", {}, gradient), fill,
      arc(72, 357), arc(GAUGE_SWEEP, 204), fine, marks,
      [-1, 1].flatMap((side) => [ray(side * GAUGE_SWEEP, 297, 345, "end"), ray(side * GAUGE_SWEEP, 204, 242, "rim")]),
      letter("F", GAUGE_SWEEP), letter("E", -GAUGE_SWEEP),
      svg("path", { d: kind === "fuel" ? PUMP : BATTERY, class: "pump" }),
      needle].flat();
    return {
      parts,
      show: (level) => {
        needle.setAttribute("transform", `rotate(${-side * gaugeAngle(level)})`);
        fillTo(level);
      }
    };
  }

  // One gauge alone.
  function gaugeDrawing(kind) {
    const { parts, show } = gaugeParts(kind);
    const node = svg("svg", { viewBox: `${kind === "fuel" ? 55 : -385} -345 330 690`, class: "gauge", "aria-hidden": "true" }, parts);
    return { node, show };
  }

  // A motorcycle's fuel gauge: 8 bars, E at the bottom and F at the top, lit up to the level,
  // as on most motorcycle displays. A bar goes out once the fuel drops below it, so any fuel
  // at all keeps the bottom one lit. Drawn in the same box as one side of the car's dial.
  const BAR_COUNT = 8;
  const litBars = (level) => level <= 0 ? 0 : Math.min(BAR_COUNT, Math.ceil(level / 100 * BAR_COUNT));
  function barDrawing() {
    const [top, bottom, gap] = [120, 590, 10];
    const height = (bottom - top - gap * (BAR_COUNT - 1)) / BAR_COUNT;
    // From the dial's dark purple at E to its light purple at F.
    const shade = (index) => {
      const t = index / (BAR_COUNT - 1);
      const mix = (a, b) => Math.round(a + (b - a) * t);
      return `rgb(${mix(0x34, 0x80)}, ${mix(0x2b, 0x76)}, ${mix(0x81, 0xcd)})`;
    };
    const bars = Array.from({ length: BAR_COUNT }, (_, index) => {
      const width = 120 + index * 14; // wider towards F
      const y = bottom - (index + 1) * height - index * gap;
      return svg("rect", { x: (165 - width / 2).toFixed(1), y: y.toFixed(1), width, height: height.toFixed(1), rx: 6 });
    });
    const node = svg("svg", { viewBox: "0 0 330 690", class: "gauge bars", "aria-hidden": "true" },
      bars, svg("text", { x: 165, y: 70 }, "F"), svg("text", { x: 165, y: 640 }, "E"));
    const show = (level) => bars.forEach((bar, index) => {
      bar.style.cssText = index < litBars(level)
        ? `fill: ${shade(index)}; stroke: none;`
        : "fill: none; stroke: rgba(214, 214, 214, 0.35); stroke-width: 3;";
    });
    return { node, show };
  }

  // The whole dial, as in the car: the battery gauge on the left and the fuel gauge on the
  // right, round the same middle, with the rings all the way round.
  function dialDrawing() {
    const battery = gaugeParts("battery");
    const fuel = gaugeParts("fuel");
    const node = svg("svg", { viewBox: "-385 -345 770 690", class: "gauge dial", "aria-hidden": "true" },
      battery.parts, fuel.parts, [357, 204].map((r) => svg("circle", { r, class: "rim" })));
    return { node, battery: battery.show, fuel: fuel.show };
  }

  // The gauge's own picture, small, to say which slider is which.
  const gaugeIcon = (kind) => svg("svg", { viewBox: kind === "fuel" ? "238 -24 68 46" : "-308 -24 70 46", class: "slider-symbol", "aria-hidden": "true" },
    svg("path", { d: kind === "fuel" ? PUMP : BATTERY }));

  const PUMP = "M242 0l10 -7v14zM264 18V-17q0 -3 3 -3h16q3 0 3 3V18M260 18h30M264 -2h22M286 2h4q4 0 4 4v5q0 4 4 4t4 -4V-8l-9 -10";
  // The arrow, then the battery: a box with two terminals on top, and one behind it.
  const BATTERY = "M-242 0l-10 -7v14zM-301 -12h30q3 0 3 3v18q0 3 -3 3h-30q-3 0 -3 -3v-18q0 -3 3 -3zM-298 -12v-5h6v5M-280 -12v-5h6v5M-268 -4h6v22h-36v-6";

  // The controls for one level: the readout with its − and + buttons, and the slider, apart
  // from the drawing, which show moves. Kind is "fuel" or "battery". Capacity is the tank's
  // litres or the battery's kWh, as a function, since the car can change. Note, if given,
  // makes the line under the level. Symbol, if given, goes before the slider, to say which
  // gauge it moves. The battery's percentage can be tapped and typed, as the car shows it
  // exactly; the fuel gauge has only a needle.
  // The slider moves in whole percents. The − and + buttons add or take away 0.1 L of fuel
  // or 0.1 kWh of charge, for matching the needle closely, and keep going while held.
  function levelControls({ kind = "fuel", key, label, value, capacity, note, show, symbol }) {
    const unit = kind === "fuel" ? "L" : "kWh";
    const typed = kind === "battery"
      ? h("input", {
        class: "percent-input", inputmode: "decimal", enterkeyhint: "done", autocomplete: "off",
        "aria-label": `${label}, in percent`
      })
      : null;
    const percent = h("strong", {}, typed, typed ? h("span", { class: "percent-sign", "aria-hidden": "true" }, "%") : null);
    // As wide as what's in it: digits are 1ch each, and a point is much narrower.
    const fit = () => {
      const points = (typed.value.match(/[.,]/g) || []).length;
      typed.style.width = `${Math.max(1, typed.value.length - points) + points * 0.35 + 0.1}ch`;
    };
    const litres = h("span", {});
    const extra = h("span", {});
    let level = Math.min(100, Math.max(0, Number(value) || 0));
    // Step "any", so a level between whole percents isn't rounded off.
    const slider = h("input", {
      type: "range", id: key, name: key, min: "0", max: "100", step: "any", value: level, "aria-describedby": `${key}-error`
    });
    let nudging = false;
    const step = (direction) => {
      const size = capacity();
      if (!(size > 0)) return;
      // To the next tenth that way, so an amount between tenths lands on one first.
      const tenths = level / 100 * size * 10;
      const amount = (direction > 0 ? Math.floor(tenths + 1e-6) + 1 : Math.ceil(tenths - 1e-6) - 1) / 10;
      level = Math.min(100, Math.max(0, amount / size * 100));
      slider.value = level;
      nudging = true;
      slider.dispatchEvent(new Event("input", { bubbles: true }));
      nudging = false;
    };
    const nudge = (direction, text, name) => {
      // Held down: after a moment, again every 80 ms until let go.
      let wait = null;
      let repeat = null;
      let repeated = false;
      const stop = () => {
        clearTimeout(wait);
        clearInterval(repeat);
        wait = repeat = null;
      };
      return h("button", {
        type: "button", "aria-label": name,
        onpointerdown: (event) => {
          if (event.button !== 0) return;
          repeated = false;
          stop();
          wait = setTimeout(() => {
            repeated = true;
            step(direction);
            repeat = setInterval(() => step(direction), 80);
          }, 400);
        },
        onpointerup: stop, onpointerleave: stop, onpointercancel: stop,
        oncontextmenu: (event) => event.preventDefault(),
        onclick: () => {
          if (repeated) {
            repeated = false; // the hold already stepped
            return;
          }
          step(direction);
        }
      }, text);
    };
    const error = h("p", { class: "error list-footer", id: `${key}-error`, role: "alert" });
    const readout = h("div", { class: "stack" }, percent, litres, extra,
      h("div", { class: "stepper" }, nudge(-1, "−", `${label}: 0.1 ${unit} less`), nudge(1, "+", `${label}: 0.1 ${unit} more`)));
    const sliderRow = h("div", { class: "fuel-slider" },
      symbol ?? null,
      h("span", { "aria-hidden": "true" }, "E"), slider, h("span", { "aria-hidden": "true" }, "F"));
    const refresh = () => {
      show(level);
      slider.style.setProperty("--fill-to", `${level}%`);
      if (!typed) {
        percent.textContent = percentText(level);
      } else if (document.activeElement !== typed) {
        typed.value = plain(Math.round(level * 10) / 10);
        fit();
      }
      litres.textContent = `about ${(level / 100 * capacity()).toFixed(1)} ${unit}`;
      extra.textContent = note ? note(level) : "";
      slider.setAttribute("aria-valuetext", `${percentText(level)}, ${litres.textContent}`);
    };
    // With step "any", the browser's own key steps are tiny: whole percents instead.
    slider.addEventListener("keydown", (event) => {
      const moves = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 10, PageDown: -10 };
      let to = null;
      if (event.key in moves) to = Math.round(level) + moves[event.key];
      if (event.key === "Home") to = 0;
      if (event.key === "End") to = 100;
      if (to === null) return;
      event.preventDefault();
      slider.value = Math.min(100, Math.max(0, to));
      slider.dispatchEvent(new Event("input", { bubbles: true }));
    });
    slider.addEventListener("input", () => {
      if (!nudging) {
        // Dragged, or moved with the keyboard: whole percents.
        level = Math.round(Number(slider.value));
        slider.value = level;
      }
      error.textContent = "";
      refresh();
    });
    // What was typed, kept between 0 and 100; anything else leaves the level as it was.
    if (typed) {
      typed.addEventListener("focus", () => typed.select());
      typed.addEventListener("input", fit);
      typed.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault(); // not sending the form
          typed.blur();
        }
      });
      typed.addEventListener("blur", () => {
        const value = Number(typed.value.trim().replace(",", ".").replace(/%$/, ""));
        if (typed.value.trim() && Number.isFinite(value)) {
          level = Math.min(100, Math.max(0, value));
        }
        // As the buttons do, so the rest of the form hears of it and it isn't rounded.
        slider.value = level;
        nudging = true;
        slider.dispatchEvent(new Event("input", { bubbles: true }));
        nudging = false;
      });
    }
    refresh();
    return { readout, sliderRow, error, refresh, level: () => level, fail: (text) => {
      error.textContent = text;
      slider.focus();
    } };
  }

  // The gauge with its controls under it, alone in its group.
  // Bars, if given, says whether to draw a motorcycle's fuel gauge instead of the car's. It's
  // asked again each time the field is refreshed.
  function levelField({ kind = "fuel", key, label, value, capacity, note, bars = () => false }) {
    const gauge = gaugeDrawing(kind);
    const barGauge = barDrawing();
    const show = (level) => {
      gauge.show(level);
      barGauge.show(level);
      // SVG has no hidden property, so the attribute is set.
      gauge.node.toggleAttribute("hidden", bars());
      barGauge.node.toggleAttribute("hidden", !bars());
    };
    const controls = levelControls({ kind, key, label, value, capacity, note, show });
    const node = h("section", { class: "list fuel" },
      h("label", { class: "list-header", for: key }, label),
      h("div", { class: "list-body fuel-card" },
        h("div", { class: "fuel-level" }, h("div", {}, gauge.node, barGauge.node), controls.readout),
        controls.sliderRow),
      controls.error);
    return { ...controls, node };
  }

  // The battery and the fuel, asked together on the whole dial as the car shows them: the
  // battery on the left and the fuel on the right, each with its readout and slider under
  // its side. When is "at the start" or "at the end"; battery and fuel each take key,
  // value, capacity and note, as levelField does. Hint, if given, goes under them.
  function levelsField({ when, battery, fuel, hint }) {
    const dial = dialDrawing();
    const batteryControls = levelControls({ ...battery, kind: "battery", label: `Battery ${when}`, show: dial.battery, symbol: gaugeIcon("battery") });
    const fuelControls = levelControls({ ...fuel, kind: "fuel", label: `Fuel ${when}`, show: dial.fuel, symbol: gaugeIcon("fuel") });
    const node = h("section", { class: "list fuel" },
      h("p", { class: "list-header" }, `Battery and fuel ${when}`),
      h("div", { class: "list-body fuel-card levels" },
        dial.node,
        h("div", { class: "levels-readouts" }, batteryControls.readout, fuelControls.readout),
        batteryControls.sliderRow, fuelControls.sliderRow),
      batteryControls.error, fuelControls.error,
      hint ? h("p", { class: "list-footer" }, hint) : null);
    return {
      node,
      battery: batteryControls,
      fuel: fuelControls,
      refresh: () => {
        batteryControls.refresh();
        fuelControls.refresh();
      }
    };
  }

  const fuelUsedText = (start, end, tank) => end > start ? "more than at the start" : `${((start - end) / 100 * tank).toFixed(1)} L used`;
  const batteryUsedText = (start, end, kwh) => end > start ? "more than at the start" : `${((start - end) / 100 * kwh).toFixed(1)} kWh used`;
  const FUEL_WENT_UP = "This is higher than at the start. If you filled up on the way, the gauge can’t show how much the drive used.";

  // A row of a form: its name on the left and the number on the right, with a hint and
  // any error under them. Big puts a large number under its name, alone in its group.
  function numberField({ key, label, unit, hint, value, prefix, big = false, placeholder }) {
    const describedBy = [hint ? `${key}-hint` : "", `${key}-error`].filter(Boolean).join(" ");
    // As wide as what's typed, so "$" and the unit stay next to the number.
    const fit = big || Boolean(prefix);
    const input = h("input", {
      id: key, name: key, inputmode: "decimal", autocomplete: "off", enterkeyhint: "done", class: fit ? "fit" : null,
      placeholder: placeholder ?? (fit ? (prefix ? "0.00" : "0") : "Required"), value: value ?? "", "aria-describedby": describedBy
    });
    const size = () => { input.style.width = `${Math.max((input.value || input.placeholder).length, 1) + 0.3}ch`; };
    if (fit) {
      input.addEventListener("input", size);
      size();
    }
    return h("div", { class: big ? "row field big" : "row field", onclick: focusInput },
      h("label", { for: key }, label),
      h("div", { class: "entry" },
        prefix ? h("span", { class: "unit" }, prefix) : null,
        input,
        unit ? h("span", { class: "unit" }, unit) : null),
      hint ? h("small", { id: `${key}-hint` }, hint) : null,
      h("p", { class: "error", id: `${key}-error` }));
  }

  // A tap anywhere on a field's row goes to its box, as in iOS.
  function focusInput(event) {
    if (!event.target.closest("input, select, a, button, label")) {
      event.currentTarget.querySelector("input, select")?.focus();
    }
  }

  // Wide puts the label above, for addresses.
  function textField({ key, label, hint, value, longest = "40", wide = false, placeholder = "Required" }) {
    const describedBy = [hint ? `${key}-hint` : "", `${key}-error`].filter(Boolean).join(" ");
    return h("div", { class: wide ? "row field wide" : "row field text", onclick: focusInput },
      h("label", { for: key }, label),
      h("div", { class: "entry" },
        h("input", { id: key, name: key, autocomplete: "off", maxlength: longest, placeholder, value: value ?? "", "aria-describedby": describedBy })),
      hint ? h("small", { id: `${key}-hint` }, hint) : null,
      h("p", { class: "error", id: `${key}-error` }));
  }

  // Reads one field. Shows a message under it and returns null if it isn't usable.
  function readField(form, key, kind) {
    const input = form.elements[key];
    const text = input.value.trim();
    let value = text;
    let error = "";
    if (kind === "text") {
      error = text ? "" : "Give it a name";
    } else if (kind === "address") {
      error = text ? "" : "Enter an address or place";
    } else {
      value = text ? Number(text.replace(",", ".").replace(/^\$/, "").replace(/\s*%$/, "")) : NaN;
      if (kind === "percent") {
        error = value >= 0 && value <= 100 ? "" : "Enter a number from 0 to 100";
      } else if (kind === "price" ? !isPrice(value) : !isPositive(value)) {
        error = kind === "price" ? "Enter a price, such as 1.25" : "Enter a number above 0";
      }
    }
    input.setAttribute("aria-invalid", error ? "true" : "false");
    form.querySelector(`#${key}-error`).textContent = error;
    return error ? null : value;
  }

  function readForm(form, fields) {
    const result = {};
    for (const [key, kind] of fields) {
      result[key] = readField(form, key, kind);
    }
    const bad = fields.find(([key]) => result[key] === null);
    if (bad) {
      form.elements[bad[0]].focus();
      return null;
    }
    return result;
  }

  // A red row of its own, set apart at the end, as iOS does for deleting.
  const destroyRow = (button) => h("div", { class: "list destroy" }, h("div", { class: "list-body" }, button));

  function removeButton(key, item, backPath) {
    return destroyRow(h("button", {
      type: "button",
      class: "row danger",
      onclick: () => {
        if (!confirm(`Remove “${item.name}”?`)) {
          return;
        }
        write(key, list(key).filter((other) => other.id !== item.id));
        if (answers.carId === item.id) {
          answers.carId = null;
        }
        if (answers.chargerId === item.id) {
          answers.chargerId = null;
        }
        go(backPath);
      }
    }, `Remove ${key === GARAGE_KEY ? (isMotorcycle(item) ? "motorcycle" : "car") : "charger"}`));
  }

  // ---------------------------------------------------------------- Screens

  function averageText(average) {
    const parts = [
      average?.km_per_kwh ? `${average.km_per_kwh.toFixed(1)}\u00a0km/kWh` : "",
      average?.litres_per_100 ? `${average.litres_per_100.toFixed(1)}\u00a0L/100\u00a0km` : ""
    ].filter(Boolean);
    return parts.length ? `Average ${parts.join(", ")}` : "";
  }

  // Only the gas for a gas-only car.
  const economyReadout = (kmPerKwh, litresPer100, none, gasOnly = false) => h("div", { class: "readout economy" },
    [gasOnly ? null : ["Electric", kmPerKwh, "km/kWh"], ["Gas", litresPer100, "L/100 km"]].filter(Boolean).map(([label, value, unit]) => h("div", {},
      h("span", {}, label), h("strong", {}, value === null ? "–" : value.toFixed(1)), h("span", {}, value === null ? none : unit))));

  // A notice: a rounded card with a symbol. Warning makes the symbol a triangle.
  const noticeCard = (props, ...text) => h("div", { ...props, class: props.class ? `notice ${props.class}` : "notice" }, h("div", {}, text));

  function averageBlock(car) {
    const { average } = car;
    const levels = isGasOnly(car) ? "fuel" : "battery and fuel";
    return h("section", { class: "list average" },
      h("h2", { class: "list-header" }, "Average from your drives"),
      average
        ? [
          economyReadout(average.km_per_kwh, average.litres_per_100, "not used yet", isGasOnly(car)),
          h("p", { class: "list-footer" }, `From ${average.drives} drive${average.drives === 1 ? "" : "s"} with ${levels} readings, ${distanceText(average.km * 1000)} in all.`)
        ]
        : noticeCard({}, "Nothing yet. ", h("a", { href: "#/track" }, "Track a drive"), ` and enter the ${levels} levels to see what it really uses.`));
  }

  // The Garage: every vehicle and charger, and a way to add more.
  let chargerBack = "car"; // where a charger's form goes back to: the Garage, or the question
  function carScreen() {
    const cars = list(GARAGE_KEY);
    const chargers = list(CHARGERS_KEY);
    chargerBack = "car";
    return [
      title("Garage"),
      notice ? noticeCard({ role: "status" }, notice) : null,
      damaged
        ? noticeCard({ class: "warning", role: "status" },
          h("p", {}, "Some of your saved vehicles or chargers were damaged and couldn’t be read. ",
            h("a", { href: "#/backup" }, "Import a backup")))
        : null,
      group({ header: "Vehicles" },
        cars.length
          ? h("ul", {}, cars.map((car) => h("li", {},
            h("a", { class: "row", href: `#/car/${car.id}` },
              stack(car.name,
                isGasOnly(car) ? `${kindName(car)}, ${plain(car.fuel_economy_l100)} L/100 km` : `${kindName(car)}, ${plain(car.ev_range_km)} km electric range`,
                averageText(car.average))))))
          : h("p", { class: "row empty" }, "Your garage is empty. Add your car or motorcycle to start."),
        plusRow("#/car/add", "Add a vehicle")),
      group({ header: "Chargers" },
        chargers.length
          ? h("ul", {}, chargers.map((charger) => h("li", {},
            h("a", { class: "row", href: `#/charger/edit/${charger.id}` }, stack(charger.name, rateText(charger))))))
          : h("p", { class: "row empty" }, "No chargers saved yet. Plug-in hybrids need one for their costs."),
        plusRow("#/charger/add", "Add a charger"))
    ].filter(Boolean);
  }

  // One vehicle: what it costs to drive, what it really uses, and its details.
  function vehicleScreen(id) {
    const car = find(GARAGE_KEY, id);
    if (!car) {
      return null;
    }
    const gas = isGasOnly(car);
    // Working out its costs keeps the charger picked before.
    const workOut = () => {
      Object.assign(answers, { carId: car.id, gasPrice: null });
      go(gas ? "gas" : "charger");
    };
    const heading = title(car.name);
    return [
      backLink("car", "Garage"),
      h("a", { class: "nav-action", href: `#/car/edit/${car.id}` }, "Edit"),
      heading,
      h("p", { class: "subtitle" }, kindName(car)),
      group({
        footer: gas
          ? "Per 100 km, for a full tank, and how far a tank goes, at today’s gas price."
          : "Which is cheaper for a full battery’s worth of driving: charging, or gas at today’s price."
      }, h("button", { type: "button", class: "row tinted plain", onclick: workOut }, gas ? "What driving costs" : "Charge or gas?")),
      averageBlock(car),
      group({ header: "Details" },
        h("dl", {},
          fact("Gas use", `${plain(car.fuel_economy_l100)} L/100 km`),
          fact("Tank size", `${plain(car.fuel_tank_l)} L`),
          gas ? null : fact("Battery size", `${plain(car.battery_kwh)} kWh`),
          gas ? null : fact("Electric range", `${plain(car.ev_range_km)} km`),
          gas ? null : fact("Fastest AC charging", `${plain(car.car_max_kw)} kW`)))
    ];
  }

  const count = (items, word) => `${items.length} ${word}${items.length === 1 ? "" : "s"}`;
  function contents(cars, chargers, drives = [], quotes = []) {
    const parts = [count(cars, "car"), count(chargers, "charger")];
    if (drives.length) {
      parts.push(count(drives, "drive"));
    }
    if (quotes.length) {
      parts.push(count(quotes, "quote"));
    }
    return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  }

  function backupScreen() {
    const cars = list(GARAGE_KEY);
    const chargers = list(CHARGERS_KEY);
    const drives = Drives.list();
    const quotes = Drives.quotes();
    const noSetup = !cars.length && !chargers.length;
    const noPlaces = !drives.length && !quotes.length;
    const nothing = noSetup && noPlaces;
    const outcome = h("div", { role: "status" });

    const saveFile = () => {
      // The local date and time to the second, such as 2026-12-16-14-30-05, so exports on
      // one day don't clash.
      const now = new Date();
      const stamp = [now.getFullYear(), now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds()]
        .map((n) => String(n).padStart(2, "0")).join("-");
      const url = URL.createObjectURL(new Blob([backupText()], { type: "application/json" }));
      const link = h("a", { href: url, download: `trip-tracker-backup-${stamp}.json` });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    };

    const openFile = async (event) => {
      const input = event.target;
      const file = input.files[0];
      if (!file) {
        return;
      }
      let backup;
      try {
        backup = file.size > 50000000
          ? { error: "That file is too big to be from this page." }
          : readBackup(await file.text());
      } catch (_error) {
        backup = { error: "That file couldn’t be opened." };
      }
      input.value = ""; // so the same file can be picked again
      outcome.replaceChildren(...(backup.error
        ? [noticeCard({ class: "warning" }, backup.error)]
        : [confirmRestore(backup)]));
    };

    const confirmRestore = (backup) => {
      const when = Number.isNaN(backup.saved.getTime())
        ? ""
        : ` from ${backup.saved.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" })}`;
      return noticeCard({},
        h("p", {}, `This file${when} has ${contents(backup.cars, backup.chargers, backup.drives, backup.quotes)}.`),
        backup.skipped ? h("p", {}, `${backup.skipped} damaged ${backup.skipped === 1 ? "entry" : "entries"} will be left out.`) : null,
        noSetup || !hasSetup(backup) ? null : h("p", {}, `It will replace the ${contents(cars, chargers)} saved here now.`),
        (backup.drives.length || backup.quotes.length) && !noPlaces
          ? h("p", {}, "Its drives and quotes will be added to the ones already here.")
          : null,
        h("div", { class: "actions" },
          h("button", { type: "button", class: "quiet", onclick: () => outcome.replaceChildren() }, "Cancel"),
          h("button", { type: "button", onclick: () => restore(backup) }, "Import")));
    };

    return [
      title("Settings"),
      updatedNotice(),
      group({
        header: "Export",
        footer: [
          nothing
            ? "There’s nothing to export yet."
            : `Save your ${contents(cars, chargers, drives, quotes)} to a file. Keep it somewhere safe, or open it on another device.`,
          noPlaces
            ? "Drives you record and quotes you get will be included too, with their routes and costs."
            : "The file shows everywhere you recorded driving and the addresses in your quotes, so be careful who you share it with."
        ]
      }, h("button", { type: "button", class: "row", disabled: nothing, onclick: saveFile }, "Export to a file")),
      group({ header: "Import", footer: "Lost your data, or moved to a new device? Open a file you exported to get it back." },
        h("label", { class: "row file" },
          h("input", { type: "file", id: "backupFile", accept: ".json,application/json", onchange: openFile }),
          "Import from a file")),
      outcome,
      group({ header: "Maps", footer: GoogleMaps.key() ? "Saved on this device. It’s never exported." : "Needed on each device for maps and quotes. It’s never exported." },
        linkRow("#/key", "Google Maps key", GoogleMaps.key() ? "Saved" : "Not added")),
      aboutGroup(),
      group({
        cls: "destroy",
        footer: "Deletes everything this app saved on this device: cars, chargers, drives, quotes, the gas price and the Google Maps key. It then starts again as new. Export first to keep a copy."
      }, h("button", { type: "button", class: "row danger", onclick: resetApp }, "Reset App"))
    ];
  }

  // ---------------------------------------------------------------- Reset

  const RESET_KEY = "tripTracker.wasReset"; // in sessionStorage, across the reload

  async function resetApp() {
    if (Drives.status().state !== "idle") {
      alert("A drive is being recorded. Stop it on the Track tab first.");
      return;
    }
    if (!confirm("Reset the app? This deletes all your cars, chargers, drives and quotes on this device, and the Google Maps key. It can’t be undone.")) {
      return;
    }
    try {
      await Drives.eraseAll();
    } catch (_error) {
      alert("Your browser couldn’t delete the drives, so nothing was reset. Please try again.");
      return;
    }
    try {
      for (const storage of [localStorage, sessionStorage]) {
        Object.keys(storage).filter((key) => key.startsWith("tripTracker") || key.startsWith("evGas")).forEach((key) => storage.removeItem(key));
      }
      sessionStorage.setItem(RESET_KEY, "1");
    } catch (_error) {
      // Storage is blocked, so nothing else was kept anyway.
    }
    Object.keys(memory).forEach((key) => delete memory[key]);
    location.replace(location.pathname); // starts again from the beginning, like a first visit
  }

  // Once, after a reset: say that it worked.
  function wasReset() {
    try {
      const reset = sessionStorage.getItem(RESET_KEY) === "1";
      sessionStorage.removeItem(RESET_KEY);
      return reset;
    } catch (_error) {
      return false;
    }
  }

  function aboutGroup() {
    const update = updateRow();
    return group({ header: "About", footer: [[update.note]] },
        h("div", { class: "row" }, h("span", {}, "Name"), h("span", { class: "value" }, "Trip Tracker")),
        h("div", { class: "row" }, h("span", {}, "Version"), h("span", { class: "value" }, APP_VERSION)),
        update.row,
        installed()
          ? h("div", { class: "row" }, h("span", {}, "Installed"), h("span", { class: "value" }, "Yes"))
          : linkRow("#/install", "Install App", "Not installed"));
  }

  // ---------------------------------------------------------------- Updates

  // An installed app can keep running an old copy for days, or open one saved for
  // offline use. Settings checks the live version, and offers to load it.
  const UPDATED_KEY = "tripTracker.updatedFrom"; // in sessionStorage, across the reload

  // Whether version a ("2.1.0") is later than version b.
  function isLater(a, b) {
    const [x, y] = [a, b].map((version) => version.split(".").map(Number));
    for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
      const gap = (x[i] || 0) - (y[i] || 0);
      if (gap) {
        return gap > 0;
      }
    }
    return false;
  }

  // The version on the website now. The check= part keeps it out of the offline copy.
  async function liveVersion() {
    const response = await fetch(`app.js?check=${Date.now()}`, { cache: "no-store" });
    const match = response.ok && (await response.text()).match(/const APP_VERSION = "(\d+(?:\.\d+)*)";/);
    if (!match) {
      throw new Error("No version found");
    }
    return match[1];
  }

  // Throws away the saved copy of the app, not the data, and loads it again.
  async function loadLatest() {
    try {
      sessionStorage.setItem(UPDATED_KEY, APP_VERSION);
    } catch (_error) {
      // Only the message after the reload is lost.
    }
    try {
      const registration = await navigator.serviceWorker?.getRegistration();
      await registration?.update();
      await Promise.all((await caches.keys()).map((name) => caches.delete(name)));
    } catch (_error) {
      // The reload still asks the network first.
    }
    location.reload();
  }

  // Checks when Settings opens. Tap it to check again, or to update once there's one.
  function updateRow() {
    const label = h("span", {}, "Software Update");
    const value = h("span", { class: "value" });
    const note = h("span", { role: "status" });
    let found = null;
    const row = h("button", { type: "button", class: "row setting", onclick: () => (found ? update() : check()) }, label, value);
    const update = () => {
      row.disabled = true;
      value.textContent = "Updating…";
      loadLatest();
    };
    const check = async () => {
      row.disabled = true;
      value.textContent = "Checking…";
      note.textContent = "";
      try {
        const live = await liveVersion();
        if (isLater(live, APP_VERSION)) {
          found = live;
          row.classList.add("tinted");
          label.textContent = `Update to Version ${live}`;
          value.textContent = "";
          note.textContent = `Version ${live} is out. Updating reloads the app. Your cars, drives and settings stay.`;
        } else {
          value.textContent = "Up to date";
        }
      } catch (_error) {
        value.textContent = "Couldn’t check";
        note.textContent = "Check your connection, then tap Software Update to try again.";
      }
      row.disabled = false;
    };
    check();
    return { row, note };
  }

  // After an update, once: whether it worked.
  function updatedNotice() {
    let from = null;
    try {
      from = sessionStorage.getItem(UPDATED_KEY);
      sessionStorage.removeItem(UPDATED_KEY);
    } catch (_error) {
      return null;
    }
    if (!from) {
      return null;
    }
    return from === APP_VERSION
      ? noticeCard({ class: "warning", role: "status" }, `Still on version ${APP_VERSION}. A new version can take a few minutes to reach every phone, so try again soon.`)
      : noticeCard({ role: "status" }, `Updated to version ${APP_VERSION}.`);
  }

  const hasSetup = (backup) => backup.cars.length > 0 || backup.chargers.length > 0;

  async function restore(backup) {
    const kept = !hasSetup(backup) || [
      write(GARAGE_KEY, backup.cars),
      write(CHARGERS_KEY, backup.chargers),
      backup.gasPrice === null || write(GAS_PRICE_KEY, backup.gasPrice)
    ].every(Boolean);
    let drivesKept = true;
    try {
      await Drives.add([...backup.drives, ...backup.quotes]);
    } catch (_error) {
      drivesKept = false;
    }
    updateAverages();
    damaged = damaged && !hasSetup(backup);
    notice = `Imported ${contents(backup.cars, backup.chargers, ...(drivesKept ? [backup.drives, backup.quotes] : []))}.` +
      (kept ? "" : " Your browser isn’t letting this page save, so they’ll be gone when you close it.") +
      (drivesKept ? "" : " Your browser couldn’t save the drives and quotes.");
    startOver();
  }

  function carForm(id) {
    const car = id ? find(GARAGE_KEY, id) : null;
    if (id && !car) {
      return null;
    }
    // A gas car or motorcycle has no electric details to ask for.
    const kind = isMotorcycle(car) ? "motorcycle" : car && isGasOnly(car) ? "gas" : "plugin";
    const kindRadio = (value, label) => h("label", {},
      h("input", { type: "radio", name: "car_kind", value, checked: value === kind, onchange: showKind }),
      h("span", {}, label));
    const kindGroup = group({ footer: " " },
      h("fieldset", { class: "row segmented" }, h("legend", {}, "Kind of vehicle"),
        h("div", { class: "segments" }, kindRadio("plugin", "Plug-in hybrid"), kindRadio("gas", "Gas car"), kindRadio("motorcycle", "Motorcycle"))));
    const groups = CAR_FIELDS.reduce((all, field) => {
      if (field.group || !all.length) {
        all.push({ header: field.group, rows: [] });
      }
      const blank = car && isGasOnly(car) && ELECTRIC_KEYS.includes(field.key);
      all.at(-1).rows.push(field.type === "text"
        ? textField({ ...field, value: car?.name })
        : numberField({ ...field, value: car && !blank ? plain(car[field.key]) : "" }));
      return all;
    }, []).map(({ header, rows }) => group({ header }, rows));
    const electricGroup = groups.find((node) => node.querySelector("#battery_kwh"));
    const gasChosen = () => form.elements.car_kind.value !== "plugin";
    function showKind() {
      electricGroup.hidden = gasChosen();
      kindGroup.querySelector(".list-footer").textContent = {
        plugin: "A car with a plug and a battery, as well as a gas tank.",
        gas: "A car without a plug. Drives ask only for the fuel, and need no charger.",
        motorcycle: "Gas only. Drives ask only for the fuel, on bars like a motorcycle’s fuel gauge."
      }[form.elements.car_kind.value];
    }

    const form = h("form", { novalidate: true, onsubmit: (event) => {
      event.preventDefault();
      const gas = gasChosen();
      const values = readForm(form, CAR_FIELDS
        .filter((field) => !(gas && ELECTRIC_KEYS.includes(field.key)))
        .map((field) => [field.key, field.type || "number"]));
      if (!values) {
        return;
      }
      if (gas) {
        ELECTRIC_KEYS.forEach((key) => { values[key] = 0; });
      }
      const { vehicle: _old, ...kept } = car ? find(GARAGE_KEY, car.id) : { id: newId() }; // keeps its average
      const saved = { ...kept, ...values, ...(form.elements.car_kind.value === "motorcycle" ? { vehicle: "motorcycle" } : {}) };
      saveItem(GARAGE_KEY, saved);
      updateAverages();
      go(`car/${saved.id}`);
    } },
    // A new group starts at each field with a group name, as in Settings.
    groups[0], kindGroup, groups.slice(1),
    h("div", { class: "actions" },
      h("button", { type: "submit" }, car ? "Save changes" : "Save to My Garage")),
    car ? removeButton(GARAGE_KEY, car, "car") : null);
    showKind();
    return [car ? backLink(`car/${car.id}`, car.name) : backLink("car", "Garage"), title(car ? `Edit ${car.name}` : "Add a vehicle"), form];
  }

  function chargerScreen() {
    if (!answers.carId) {
      return null;
    }
    const chargers = list(CHARGERS_KEY);
    chargerBack = "charger";
    const car = find(GARAGE_KEY, answers.carId);
    return [
      backLink(`car/${answers.carId}`, car?.name ?? "Garage"),
      progress(1, 2),
      title("Where are you charging?"),
      group({ header: "My Chargers" },
        chargers.length
          ? h("ul", { class: "choices" }, chargers.map((charger) => choice({
            name: charger.name,
            detail: rateText(charger),
            selected: charger.id === answers.chargerId,
            editPath: `charger/edit/${charger.id}`,
            onpick: () => { answers.chargerId = charger.id; nextStep(); }
          })))
          : h("p", { class: "row empty" }, "No chargers saved yet. Add the one you’re using."),
        plusRow("#/charger/add", "Add a charger"))
    ];
  }

  function chargerForm(id) {
    const charger = id ? find(CHARGERS_KEY, id) : null;
    if (id && !charger) {
      return null;
    }
    const mode = charger ? charger.billing_mode : "hourly";
    const radio = (value, label) => h("label", {},
      h("input", { type: "radio", name: "billing_mode", value, checked: value === mode, onchange: setUnit }),
      h("span", {}, label));
    const rateField = numberField({ key: "rate", label: "Price", prefix: "$", unit: " ", value: charger ? plain(charger.rate) : "" });

    const form = h("form", { novalidate: true, onsubmit: (event) => {
      event.preventDefault();
      const values = readForm(form, [["name", "text"], ["charger_kw", "number"], ["rate", "price"]]);
      if (!values) {
        return;
      }
      const saved = { id: charger ? charger.id : newId(), ...values, billing_mode: form.elements.billing_mode.value };
      saveItem(CHARGERS_KEY, saved);
      if (!charger && chargerBack === "charger") {
        answers.chargerId = saved.id; // added while working out a vehicle's costs
        nextStep();
      } else {
        go(chargerBack);
      }
    } },
    group({},
      textField({ key: "name", label: "Name", hint: "Where it is, such as “Work” or “Mall”", value: charger?.name }),
      numberField({ key: "charger_kw", label: "Charger speed", unit: "kW", hint: "Usually printed on the charger or shown in its app", value: charger ? plain(charger.charger_kw) : "" })),
    group({ header: "Price" },
      h("fieldset", { class: "row segmented" }, h("legend", {}, "How do you pay?"),
        h("div", { class: "segments" }, radio("hourly", "By the hour"), radio("kwh", "By the kWh"))),
      rateField),
    h("div", { class: "actions" },
      h("button", { type: "submit" }, charger ? "Save changes" : "Save charger")),
    charger ? removeButton(CHARGERS_KEY, charger, "charger") : null);

    function setUnit() {
      const chosen = form.elements.billing_mode.value;
      rateField.querySelector(".unit:last-child").textContent = chosen === "hourly" ? "per hour" : "per kWh";
    }
    setUnit();
    return [backLink(chargerBack, chargerBack === "car" ? "Garage" : "Chargers"), title(charger ? `Edit ${charger.name}` : "Add a charger"), form];
  }

  function gasScreen() {
    const gasCar = isGasOnly(find(GARAGE_KEY, answers.carId));
    if (!answers.carId || (!gasCar && !answers.chargerId)) {
      return null;
    }
    const last = read(GAS_PRICE_KEY);
    const value = answers.gasPrice ?? (isPositive(last) ? last : DEFAULTS.gas_price);
    const form = h("form", { novalidate: true, onsubmit: (event) => {
      event.preventDefault();
      const values = readForm(form, [["gas_price", "number"]]);
      if (values) {
        answers.gasPrice = values.gas_price;
        write(GAS_PRICE_KEY, values.gas_price);
        go("result");
      }
    } },
    group({}, numberField({ key: "gas_price", label: "Price per litre, tax included", prefix: "$", unit: "per L", value: plain(value), big: true })),
    h("div", { class: "actions" }, h("button", { type: "submit" }, gasCar ? "See the cost" : "Compare")));
    return [gasCar ? backLink(`car/${answers.carId}`, find(GARAGE_KEY, answers.carId).name) : backLink("charger", "Chargers"),
      gasCar ? null : progress(2, 2), title("What does gas cost today?"), form].filter(Boolean);
  }

  const recapRow = (label, value, path) => h("li", { class: "recap" },
    linkRow(`#/${path}`, label, value, { "aria-label": `${label}: ${value}. Change it` }));

  function resultScreen() {
    const car = find(GARAGE_KEY, answers.carId);
    if (isGasOnly(car) && answers.gasPrice !== null) {
      return gasResult(car);
    }
    const charger = find(CHARGERS_KEY, answers.chargerId);
    if (!car || !charger || answers.gasPrice === null) {
      return null;
    }
    const r = compare(car, charger, answers.gasPrice);
    const km = `${plain(car.ev_range_km)} km`;
    const gap = Math.round(Math.abs(r.savings) * 100) / 100;
    const winner = gap === 0 ? "tie" : r.savings > 0 ? "charge" : "gas";
    const headline = { charge: "Charge", gas: "Get gas", tie: "Either one" }[winner];
    const reason = {
      charge: `You save ${money(gap)} every ${km}.`,
      gas: `Charging here costs ${money(gap)} more every ${km}.`,
      tie: `They cost the same for ${km}.`
    }[winner];
    const tipping = charger.rate === 0
      ? "Charging here is free, so gas can’t beat it."
      : winner === "gas"
        ? `Charging here wins once gas is above ${money(r.breakEven)} per litre.`
        : winner === "charge"
          ? `Gas only wins if it drops below ${money(r.breakEven)} per litre.`
          : null;
    const most = Math.max(r.chargeCost, r.gasCost) || 1;
    const bar = (label, cost, kind) => h("div", { class: `row bar ${kind}` },
      h("span", {}, label),
      h("div", { class: "track" }, h("i", { style: `width:${Math.max(cost / most * 100, 1).toFixed(1)}%` })),
      h("strong", {}, money(cost)));
    const recap = recapRow;
    const sign = title(headline);
    sign.dataset.nav = "Result";

    return [
      backLink("gas", "Gas price"),
      h("div", { class: `sign ${winner}` }, sign, h("p", {}, reason)),
      group({ header: `Cost to drive ${km}`, footer: tipping },
        bar("Charging", r.chargeCost, "charge"),
        bar("Gas", r.gasCost, "gas")),
      group({ header: "Your answers" },
        h("ul", {},
          recap(isMotorcycle(car) ? "Motorcycle" : "Car", car.name, `car/${car.id}`),
          recap("Charger", charger.name, "charger"),
          recap("Gas price", `${price(answers.gasPrice)} per L`, "gas"))),
      group({},
        h("details", {},
          h("summary", { class: "row" }, "More details"),
          h("dl", {},
            fact("Time for a full charge", timeText(r.hours)),
            fact("Charging speed", `${plain(r.speed)} kW${charger.charger_kw > car.car_max_kw ? " (your car’s limit)" : ""}`),
            fact("Charging, per 100 km", money(r.chargePer100)),
            fact("Gas, per 100 km", money(r.gasPer100)),
            fact(`Filling the ${plain(car.fuel_tank_l)} L tank`, money(r.tankCost)),
            fact("Distance on a full tank", `${Math.round(r.tankRange)} km`)))),
      h("div", { class: "actions" }, h("button", { type: "button", class: "quiet", onclick: startOver }, "Back to Garage"))
    ];
  }

  // For a gas-only car, what driving it costs: at what it really uses, if drives with
  // readings say, or else at its rating. The readings need to cover 3 drives and 15 km,
  // and not be far from the rating, as one short drive read from the gauge can be far off.
  function gasResult(car) {
    const found = car.average;
    const litres = found?.litres_per_100;
    const average = found && found.drives >= 3 && found.km >= 15 &&
      litres >= car.fuel_economy_l100 / 2 && litres <= car.fuel_economy_l100 * 2 ? litres : null;
    const economy = average ?? car.fuel_economy_l100;
    const per100 = economy * answers.gasPrice;
    const sign = title(money(per100));
    sign.dataset.nav = "Result";
    return [
      backLink("gas", "Gas price"),
      h("div", { class: "sign gas" }, sign, h("p", {}, "for every 100 km on gas.")),
      group({
        header: "What driving costs",
        footer: average !== null
          ? `At ${average.toFixed(1)} L/100 km, what it has used on drives with fuel readings. It’s rated for ${plain(car.fuel_economy_l100)} L/100 km.`
          : `At ${plain(economy)} L/100 km, its rating. Track drives with fuel readings to use what it really uses.`
      },
      h("dl", {},
        fact("Per km", money(per100 / 100)),
        fact(`Filling the ${plain(car.fuel_tank_l)} L tank`, money(car.fuel_tank_l * answers.gasPrice)),
        fact("Distance on a full tank", `${Math.round(car.fuel_tank_l / economy * 100)} km`))),
      group({ header: "Your answers" },
        h("ul", {},
          recapRow(isMotorcycle(car) ? "Motorcycle" : "Car", car.name, `car/${car.id}`),
          recapRow("Gas price", `${price(answers.gasPrice)} per L`, "gas"))),
      h("div", { class: "actions" }, h("button", { type: "button", class: "quiet", onclick: startOver }, "Back to Garage"))
    ];
  }

  // ---------------------------------------------------------------- Drives

  const distanceText = (m) => m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`;
  const driveTime = (drive) => drive.ended - drive.started < 60000
    ? "under 1 min"
    : timeText((drive.ended - drive.started) / 3600000);

  function costText(drive) {
    const cost = Drives.cost(drive);
    return cost ? `about ${money(cost.total)}` : "";
  }

  function driveDate(drive) {
    const date = new Date(drive.started);
    const year = date.getFullYear() === new Date().getFullYear() ? undefined : "numeric";
    return date.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", year, hour: "numeric", minute: "2-digit" });
  }

  const driveTitle = (drive) => drive.name || driveDate(drive);

  function clockText(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const two = (n) => String(n).padStart(2, "0");
    return `${s >= 3600 ? `${Math.floor(s / 3600)}:` : ""}${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
  }

  const TRACK_PROBLEMS = {
    denied: "Location is turned off for this page. Allow it in your browser’s site settings, then press Start again.",
    insecure: "Browsers only share your location with secure (https) pages. Open the published page instead.",
    unsupported: "This browser can’t share your location.",
    elsewhere: "A drive is already being recorded in another tab."
  };

  function signalText({ status, accuracy }) {
    if (status === "good") {
      return "GPS is working.";
    }
    if (status === "weak") {
      return accuracy > 500
        ? `Your location is only known to about ${distanceText(accuracy)}, too rough to record. Use a phone, and allow precise location.`
        : "The GPS signal is weak. Waiting for a better one.";
    }
    return "Looking for GPS…";
  }

  async function stopDrive() {
    const drive = await Drives.stop();
    const { state, problem } = Drives.status();
    if (drive) {
      notice = "Drive saved.";
      lastBattery = null;
      lastFuel = null;
      go(readingsPath(drive) || `drives/${drive.id}`);
    } else {
      if (state === "idle" && !problem) {
        notice = "Nothing was saved, because no movement was picked up.";
      }
      render();
    }
  }

  // Most browsers let a recording keep the screen awake (see keepScreenOn in drives.js).
  const KEEPS_SCREEN_ON = "wakeLock" in navigator;

  function trackScreen() {
    const { state, problem, started, travelled, current } = Drives.status();
    const warning = problem ? noticeCard({ class: "warning", role: "alert" }, TRACK_PROBLEMS[problem]) : null;

    if (state === "interrupted") {
      const until = new Date(started + current.points.at(-1)[2] * 1000)
        .toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
      return [
        title("Your last drive was cut off"),
        warning,
        h("p", { class: "subtitle" }, `The page closed while it was recording. It has ${distanceText(Drives.distance(current))}, up to ${until}.`),
        h("div", { class: "actions" },
          h("button", { type: "button", onclick: stopDrive }, "Save it"),
          h("button", { type: "button", class: "quiet", onclick: () => { Drives.start(); } }, "Keep recording"))
      ];
    }
    if (state === "unsaved") {
      return [
        title("This drive isn’t saved yet"),
        noticeCard({ class: "warning", role: "alert" }, "Your browser couldn’t save it. Keep this page open, free up some space, then try again."),
        h("div", { class: "actions" }, h("button", { type: "button", onclick: stopDrive }, "Try again"))
      ];
    }
    if (state === "recording") {
      const far = h("strong", {}, distanceText(travelled));
      const time = h("strong", {}, clockText(Date.now() - started));
      const signal = h("p", { class: "signal", role: "status" }, signalText(Drives.status().signal));
      updateTrack = () => {
        const now = Drives.status();
        far.textContent = distanceText(now.travelled);
        time.textContent = clockText(Date.now() - started);
        const text = signalText(now.signal);
        if (signal.textContent !== text) {
          signal.textContent = text;
        }
      };
      ticking = setInterval(() => updateTrack(), 1000);
      return [
        title("Recording your drive"),
        h("div", { class: "readout clock" },
          h("div", {}, h("span", {}, "Distance"), far),
          h("div", {}, h("span", {}, "Time"), time)),
        h("button", { type: "button", class: "round stop", onclick: stopDrive }, "Stop"),
        signal,
        h("p", { class: "hint" }, KEEPS_SCREEN_ON
          ? "The screen stays on by itself. Locking the phone or switching apps pauses GPS."
          : "Keep this page open with the screen on.")
      ];
    }
    return [
      title("Track a drive"),
      warning,
      notice ? noticeCard({ role: "status" }, notice) : null,
      h("button", { type: "button", class: "round", onclick: () => go("track/start") }, "Start"),
      h("p", { class: "hint" }, KEEPS_SCREEN_ON
        ? "While it records, the screen stays on by itself until you press Stop. Locking the phone or switching apps pauses GPS until you come back."
        : "Keep this page open with the screen on until you press Stop. Phones pause GPS when you lock them or switch apps."),
      h("p", { class: "hint" }, "Your drives are saved only in this browser.")
    ];
  }

  // Examples stand in until there's a real drive. They are never saved or exported.
  const examples = () => Drives.list().length ? [] : (window.EXAMPLE_DRIVES || []);
  const findDrive = (id) => Drives.find(id) || examples().find((drive) => drive.id === id) || null;

  // Where to enter what the gauges said after a drive, or null if it has no trip. Drives
  // from before the fuel level was asked need the form with everything on it.
  function readingsPath(drive) {
    if (!Drives.isTrip(drive.trip)) {
      return null;
    }
    return `drives/${drive.id}/${Number.isFinite(drive.trip.fuel_start) ? "battery" : "cost"}`;
  }

  // Asked before each drive, and again if you correct a drive afterwards. Readings adds
  // the fuel at the start, and a switch for the battery and fuel at the end.
  // Fuel, given before a drive, asks for the fuel at the start beside the battery. A
  // gas-only car asks only for the fuel, and needs no charger. Heading, if given, is the
  // screen's title, worded for the car chosen.
  function tripForm({ trip, battery, fuel, submit, onsave, remember = true, places = [], readings = false, heading = null }) {
    const asksFuel = Number.isFinite(fuel);
    const cars = list(GARAGE_KEY);
    const chargers = list(CHARGERS_KEY);
    const used = read(TRIP_KEY) || {};
    const pickOne = (items, name, ids) => items.find((item) => item.name === name)
      || ids.map((id) => items.find((item) => item.id === id)).find(Boolean) || items[0];
    const car = carOf(trip, cars) || pickOne(cars, null, [answers.carId, used.carId]);
    const charger = pickOne(chargers, trip?.charger, [answers.chargerId, used.chargerId]);
    const lastPrice = read(GAS_PRICE_KEY);
    const gasPrice = trip?.gas_price ?? answers.gasPrice ?? (isPositive(lastPrice) ? lastPrice : DEFAULTS.gas_price);

    const select = (key, label, items, chosen) => h("div", { class: "row field menu" },
      h("label", { for: key }, label),
      h("div", { class: "entry" },
        h("select", { id: key, name: key, onchange: summarise },
          items.map((item) => h("option", { value: item.id, selected: item === chosen }, item.name)))));
    const summary = h("span", {});
    const form = h("form", { novalidate: true, oninput: summarise, onsubmit: async (event) => {
      event.preventDefault();
      const finished = readings && withEnd.checked;
      const values = readForm(form, [
        ...places.map(({ key }) => [key, "address"]),
        ["gas_price", "number"]
      ]);
      if (!values) {
        if (form.elements.gas_price.getAttribute("aria-invalid") === "true") {
          more.open = true;
        }
        form.querySelector("[aria-invalid=\"true\"]").focus();
        return;
      }
      const chosenCar = chosen();
      const gas = isGasOnly(chosenCar);
      const chosenCharger = gas ? null : chargers.find((item) => item.id === form.elements.trip_charger.value);
      if (!gas && !chosenCharger) {
        return;
      }
      const startFuel = gas ? onlyFuelStart : fuelStart;
      const endFuel = gas ? onlyFuelEnd : fuelEnd;
      values.battery = level.level();
      if (finished && endFuel.level() > startFuel.level()) {
        endFuel.fail(FUEL_WENT_UP);
        return;
      }
      if (remember) {
        write(TRIP_KEY, { carId: chosenCar.id, chargerId: chosenCharger?.id ?? used.chargerId ?? null });
      }
      if (!trip) {
        write(GAS_PRICE_KEY, values.gas_price);
      }
      const button = form.querySelector("button[type=submit]");
      button.disabled = true; // until it's done, so it can't be sent twice
      await onsave({
        ...tripDetails(chosenCar, chosenCharger, values.gas_price),
        battery: gas ? 0 : values.battery,
        ...(finished || asksFuel || (readings && Number.isFinite(trip?.fuel_start)) ? { fuel_start: startFuel.level() } : {}),
        ...(finished ? { battery_end: gas ? 0 : batteryEnd.level(), fuel_end: endFuel.level() } : {})
      }, values);
      button.disabled = false;
    } });
    // Opened the first time, so nobody gets a charger they didn't choose.
    const moreTitle = h("strong", {}, "Vehicle, charger and gas price");
    const chargerRow = select("trip_charger", "Where you last charged", chargers, charger);
    const more = h("details", { class: "list-body", open: !trip && !used.chargerId },
      h("summary", { class: "row" }, h("span", { class: "stack" }, moreTitle, summary)),
      select("trip_car", "Vehicle", cars, car),
      chargerRow,
      numberField({ key: "gas_price", label: "Gas price, tax included", prefix: "$", unit: "per L", value: plain(gasPrice) }));
    const chosen = () => cars.find((item) => item.id === form.elements.trip_car?.value) ?? car;
    const tank = () => chosen().fuel_tank_l;
    const kwh = () => chosen().battery_kwh;
    const startBattery = battery ?? trip?.battery ?? usualBattery();
    const startLevel = fuel ?? trip?.fuel_start ?? usualFuel();
    // With the fuel, both on the whole dial, as the car shows them.
    const starts = readings || asksFuel
      ? levelsField({
        when: "at the start", hint: asksFuel ? LEVELS_HINT : null,
        battery: { key: "battery", value: startBattery, capacity: kwh },
        fuel: { key: "fuel_start", value: startLevel, capacity: tank }
      })
      : null;
    const level = starts?.battery ?? levelField({ kind: "battery", key: "battery", label: "Battery at the start", value: startBattery, capacity: kwh });
    if (!starts) {
      level.node.append(batteryHint());
    }
    const fuelStart = starts?.fuel ?? null;
    // A gas-only car: only the fuel, on its own gauge.
    const onlyFuelStart = readings || asksFuel
      ? levelField({ kind: "fuel", key: "fuel_start_only", label: "Fuel at the start", value: startLevel, capacity: tank, bars: () => isMotorcycle(chosen()) })
      : null;
    const startHint = fuelHint(false);
    if (onlyFuelStart && asksFuel) {
      onlyFuelStart.node.append(startHint);
    }
    const onlyFuelEnd = readings
      ? levelField({
        kind: "fuel", key: "fuel_end_only", label: "Fuel at the end", value: trip?.fuel_end ?? startLevel, capacity: tank, bars: () => isMotorcycle(chosen()),
        note: (end) => fuelUsedText(onlyFuelStart.level(), end, tank())
      })
      : null;
    // The readings at the end: shown once the switch is on, and only used then.
    const withEnd = h("input", { type: "checkbox", role: "switch", id: "with_end", checked: Number.isFinite(trip?.battery_end) });
    const endNote = h("p", { class: "list-footer" });
    const ends = readings
      ? levelsField({
        when: "at the end",
        battery: { key: "battery_end", value: trip?.battery_end ?? startBattery, capacity: kwh, note: (end) => batteryUsedText(level.level(), end, kwh()) },
        fuel: { key: "fuel_end", value: trip?.fuel_end ?? startLevel, capacity: tank, note: (end) => fuelUsedText(fuelStart.level(), end, tank()) }
      })
      : null;
    const batteryEnd = ends?.battery ?? null;
    const fuelEnd = ends?.fuel ?? null;
    const showEnd = () => {
      const gas = isGasOnly(chosen());
      ends.node.hidden = !withEnd.checked || gas;
      onlyFuelEnd.node.hidden = !withEnd.checked || !gas;
      endNote.textContent = endReadingsText(withEnd.checked, gas);
    };
    withEnd.addEventListener("change", showEnd);
    form.append(...[
      places.length
        ? group({ footer: places.map((field) => field.hint) },
          places.map(({ hint: _hint, ...field }) => textField({ ...field, longest: "200", wide: true, placeholder: "Address or place" })))
        : null,
      starts ? starts.node : level.node,
      onlyFuelStart?.node,
      readings
        ? [
          h("section", { class: "list" },
            h("div", { class: "list-body" }, h("label", { class: "row switch", for: "with_end" }, h("span", {}, "Readings at the end"), withEnd)),
            endNote),
          ends.node,
          onlyFuelEnd.node
        ]
        : null,
      h("section", { class: "list" }, more),
      h("div", { class: "actions" }, h("button", { type: "submit" }, submit))
    ].flat().filter(Boolean));

    function summarise() {
      const name = (key) => form.elements[key].selectedOptions[0]?.textContent ?? "no charger";
      const typed = Number(form.elements.gas_price.value.trim().replace(",", ".").replace(/^\$/, ""));
      const gas = isGasOnly(chosen());
      summary.textContent = (gas ? `${name("trip_car")}, gas only.` : `${name("trip_car")}, last charged at ${name("trip_charger")}.`) +
        (isPositive(typed) ? ` Gas at ${price(typed)} per L.` : "");
      moreTitle.textContent = gas ? "Vehicle and gas price" : "Vehicle, charger and gas price";
      startHint.textContent = fuelHint(isMotorcycle(chosen())).textContent;
      chargerRow.hidden = gas;
      (starts ?? level).node.hidden = gas;
      if (onlyFuelStart) {
        onlyFuelStart.node.hidden = !gas;
        onlyFuelStart.refresh();
      }
      if (heading) {
        heading.textContent = gas ? "How full is the tank?" : "How full are the battery and tank?";
      }
      (starts ?? level).refresh();
      ends?.refresh();
      onlyFuelEnd?.refresh();
      if (readings) {
        showEnd();
      }
    }
    summarise();
    if (readings) {
      showEnd();
    }
    return form;
  }

  // What a drive's cost is worked out with, from a car and a charger as they are now: the
  // car's details, and the price of a kWh from that charger. A gas-only car has no battery
  // or charger, so the battery level is 0 and there's no electricity to price.
  const tripDetails = (car, charger, gasPrice) => ({
    car: car.name,
    car_id: car.id,
    charger: isGasOnly(car) ? "" : charger.name,
    ...(isGasOnly(car) ? { battery: 0 } : {}),
    battery_kwh: car.battery_kwh,
    ev_range_km: car.ev_range_km,
    fuel_economy_l100: car.fuel_economy_l100,
    kwh_price: isGasOnly(car) ? 0 : compare(car, charger, gasPrice).chargeCost / car.battery_kwh,
    gas_price: gasPrice,
    fuel_tank_l: car.fuel_tank_l
  });

  // A gas-only car needs no charger.
  const canEstimate = () => list(GARAGE_KEY).some(isGasOnly) || (list(GARAGE_KEY).length > 0 && list(CHARGERS_KEY).length > 0);
  const needsSetup = () => noticeCard({}, "To estimate what a drive costs, first add a vehicle in ",
    h("a", { href: "#/car" }, "Garage"), ", and a charger if it’s a plug-in hybrid.");

  function startScreen() {
    if (Drives.status().state !== "idle") {
      return trackScreen();
    }
    const heading = title("How full are the battery and tank?");
    return [
      backLink("track", "Track"),
      heading,
      canEstimate()
        ? tripForm({ battery: lastBattery, fuel: usualFuel(), submit: "Start recording", heading, onsave: async (trip) => {
          lastBattery = trip.battery;
          lastFuel = trip.fuel_start;
          await begin(trip);
        } })
        : needsSetup(),
      h("button", { type: "button", class: "quiet", onclick: () => begin(null) }, "Start without a cost estimate")
    ];
  }

  async function begin(trip) {
    await Drives.start(trip);
    location.replace("#/track");
  }

  // The battery level to start from: what it was at the start of the last drive, since it's
  // usually charged back up to that. Full if there's no drive yet.
  const usualBattery = () => Drives.list().find((drive) => Drives.isTrip(drive.trip))?.trip.battery ?? 100;

  // What the gauge most likely says now: the same as after the last drive.
  const usualFuel = () => lastFuel ?? Drives.list().find((drive) => Number.isFinite(drive.trip?.fuel_end))?.trip.fuel_end ?? 50;
  const LEVELS_HINT = "Match the needles to your car’s dial, parked on level ground: the battery on the left, the fuel on the right. It’s drawn like the one in a Mazda CX-90 plug-in hybrid. Tap the battery’s percentage to type it exactly.";
  const fuelHint = (motorcycle) => h("p", { class: "list-footer" }, motorcycle
    ? "Match the bars to your motorcycle’s fuel gauge, upright on level ground."
    : "Match the needle to your car’s fuel gauge, parked on level ground.");
  const endReadingsText = (on, gas) => on
    ? (gas ? "The fuel used gives the real cost and economy." : "The battery and fuel used give the real cost and economy.")
    : `Turn it on to enter the ${gas ? "fuel level" : "battery and fuel levels"} at the end. Without ${gas ? "it" : "them"}, the cost is only an estimate.`;
  const batteryHint = () => h("p", { class: "list-footer" }, "Match the needle to your car’s battery gauge, on the left of the same dial as the fuel gauge. It’s drawn like the one in a Mazda CX-90 plug-in hybrid. Tap the percentage to type it exactly.");

  async function saveReadings(drive, readings, next) {
    try {
      await Drives.setTrip(drive.id, { ...drive.trip, ...readings });
      updateAverages();
      go(next);
    } catch (_error) {
      alert("Your browser couldn’t save it. Please try again.");
    }
  }

  // After a drive: the battery and the fuel, together as on the car's dial.
  function endScreen(id) {
    const drive = Drives.find(id);
    if (!drive || !Drives.isTrip(drive.trip) || !Number.isFinite(drive.trip.fuel_start)) {
      return null;
    }
    const { trip } = drive;
    const page = `drives/${id}`;
    const skip = h("a", { class: "skip", href: `#/${page}` }, "Skip, and only estimate the cost");
    const saved = notice ? noticeCard({ role: "status" }, notice) : null;
    const tank = trip.fuel_tank_l;
    if (isGasOnly(trip)) {
      const fuelLevel = levelField({
        kind: "fuel", key: "fuel_end", label: "Fuel at the end", value: trip.fuel_end ?? trip.fuel_start, capacity: () => tank,
        bars: () => isMotorcycle(carOf(trip)),
        note: (end) => fuelUsedText(trip.fuel_start, end, tank)
      });
      fuelLevel.node.append(h("p", { class: "list-footer" }, `At the start, the fuel was ${percentText(trip.fuel_start)}.`), fuelHint(isMotorcycle(carOf(trip))));
      const fuelForm = h("form", { novalidate: true, onsubmit: (event) => {
        event.preventDefault();
        if (fuelLevel.level() > trip.fuel_start) {
          fuelLevel.fail(FUEL_WENT_UP);
        } else {
          saveReadings(drive, { battery_end: 0, fuel_end: fuelLevel.level() }, page);
        }
      } },
      fuelLevel.node, h("div", { class: "actions" }, h("button", { type: "submit" }, "See what it cost")));
      return [saved, title("How full is the tank now?"), fuelForm, skip];
    }
    // Both start where they were at the start.
    const levels = levelsField({
      when: "at the end",
      hint: `At the start, the battery was ${percentText(trip.battery)} and the fuel ${percentText(trip.fuel_start)}. ${LEVELS_HINT}`,
      battery: {
        key: "battery_end", value: trip.battery_end ?? trip.battery, capacity: () => trip.battery_kwh,
        note: (end) => batteryUsedText(trip.battery, end, trip.battery_kwh)
      },
      fuel: {
        key: "fuel_end", value: trip.fuel_end ?? trip.fuel_start, capacity: () => tank,
        note: (end) => fuelUsedText(trip.fuel_start, end, tank)
      }
    });
    const form = h("form", { novalidate: true, onsubmit: (event) => {
      event.preventDefault();
      if (levels.fuel.level() > trip.fuel_start) {
        levels.fuel.fail(FUEL_WENT_UP);
      } else {
        saveReadings(drive, { battery_end: levels.battery.level(), fuel_end: levels.fuel.level() }, page);
      }
    } },
    levels.node, h("div", { class: "actions" }, h("button", { type: "submit" }, "See what it cost")));
    return [saved, title("How full are the battery and tank now?"), form, skip];
  }

  function tripScreen(id) {
    const drive = findDrive(id);
    if (!drive) {
      return null;
    }
    const trip = Drives.isTrip(drive.trip) ? drive.trip : null;
    const page = `${drive.quote ? "quotes" : "drives"}/${id}`;
    return [
      backLink(page, drive.quote ? "Quote" : "Drive"),
      title(drive.quote ? "Change this quote" : "What did this drive cost?"),
      canEstimate()
        // A quote asks for both levels on the whole dial too, though only the battery
        // changes its estimate.
        ? tripForm({ trip, battery: trip?.battery, fuel: drive.quote ? trip?.fuel_start ?? usualFuel() : null,
          submit: "Save", remember: !drive.route, readings: !drive.quote, onsave: async (changed) => {
          if (drive.route) {
            drive.trip = changed; // an example: only until the page closes
            go(page);
            return;
          }
          try {
            await Drives.setTrip(id, changed);
            updateAverages();
            go(page);
          } catch (_error) {
            alert("Your browser couldn’t save it. Please try again.");
          }
        } })
        : needsSetup()
    ];
  }

  const fact = (label, value) => h("div", { class: "row" }, h("dt", {}, label), h("dd", {}, value));

  function costBlock(drive) {
    const cost = Drives.cost(drive);
    const link = `#/${drive.quote ? "quotes" : "drives"}/${drive.id}/cost`;
    // A recorded drive is changed all at once, on its edit screen.
    const change = drive.quote || drive.route ? link : `#/drives/${drive.id}/edit`;
    if (!cost) {
      return group({}, h("a", { class: "row tinted plain", href: link }, "Estimate what this drive cost"));
    }
    const { trip } = drive;
    const { measured } = cost;
    const used = Drives.used(trip);
    const gas = isGasOnly(trip);
    const levels = gas ? "fuel levels" : "battery and fuel levels";
    return [
      drive.quote
        ? null
        : group({
          header: measured ? "Cost, from your readings" : "Estimated cost",
          footer: measured
            ? null
            : used
              ? (gas
                ? "Your readings show no gas used, so this is worked out from your car’s rated gas use instead."
                : "Your readings show no battery or gas used, so this is worked out from your car’s rated range instead.")
              : `Enter the ${levels} to get the real cost and economy.`
        },
        h("p", { class: "row cost-total" }, money(cost.total)),
        measured || used ? null : h("a", { class: "row tinted plain", href: `#/${readingsPath(drive)}` }, `Enter the ${levels}`)),
      measured ? economyReadout(cost.kmPerKwh, cost.litresPer100, "not used", gas) : null,
      group({ footer: measured ? measuredNotes(trip, cost) : null },
        h("dl", {},
          gas ? null : fact(`Electric, ${distanceText(cost.electricKm * 1000)}`, money(cost.electric)),
          fact(`Gas, ${distanceText(cost.gasKm * 1000)}`, money(cost.gas)),
          gas
            ? (measured ? null : fact("Gas used", `about ${cost.litres.toFixed(1)} L`))
            : fact("Battery", measured
              ? `${percentText(trip.battery)} to ${percentText(trip.battery_end)}, ${cost.kwh.toFixed(1)} kWh`
              : `${percentText(trip.battery)} to about ${Math.round(cost.batteryLeft)}%`),
          measured ? fact("Fuel", `${percentText(trip.fuel_start)} to ${percentText(trip.fuel_end)}, ${cost.litres.toFixed(1)} L`) : null)),
      group({ header: "Worked out with" },
        h("a", { class: "row", href: change, "aria-label": `${trip.car}, ${gas ? "" : `last charged at ${trip.charger}, `}gas at ${price(trip.gas_price)} per L. Change` },
          gas
            ? stack(trip.car, `Gas at ${price(trip.gas_price)} per L`)
            : stack(trip.car, `Last charged at ${trip.charger}`, `Gas at ${price(trip.gas_price)} per L`),
          h("span", { class: "value" }, "Change")))
    ];
  }

  // How far to trust the numbers.
  function measuredNotes(trip, { kwh, litres, fit }) {
    const notes = [];
    if (fit > 2 || fit < 0.5) {
      notes.push(`These readings are far ${fit > 2 ? "less" : "more"} than this distance should take. Check them, or the car’s battery and tank size.`);
    }
    if (trip.battery_end > trip.battery) {
      notes.push("The battery gained charge on the way, so the gas figure includes charging it.");
    }
    if (kwh > 0 && litres > 0) {
      notes.push("Your car used both, so the distance on each is an estimate, split by your car’s ratings.");
    }
    if (litres > 0 && litres < trip.fuel_tank_l / 10) {
      notes.push(`One small mark on the fuel gauge is about ${(trip.fuel_tank_l / 50).toFixed(1)} L, so the gas numbers are rough on a drive this short.`);
    }
    return notes;
  }

  // Swipe a drive or quote row left for Delete, as on iPhone: the row slides over a red
  // button, which asks before deleting. Swiping most of the way across asks at once.
  // Tabbing to the button opens the row too. Example drives aren't passed in.
  let openSwipe = null; // the row slid open, to close when another is touched
  const SWIPE_BUTTON = 88;
  function swipeToDelete(record, label, row) {
    const word = record.quote ? "quote" : "drive";
    const item = h("li", { class: "swipe" }, row);
    let offset = 0;
    const slide = (to) => {
      offset = to;
      row.style.transform = to ? `translateX(${to}px)` : "";
      if (to) {
        if (openSwipe && openSwipe !== close) openSwipe();
        openSwipe = close;
      } else if (openSwipe === close) {
        openSwipe = null;
      }
    };
    function close() { slide(0); }
    const ask = async () => {
      slide(-SWIPE_BUTTON);
      if (!confirm(`Delete this ${word}?\n${label}`)) {
        close();
        return;
      }
      try {
        await Drives.remove(record.id);
        updateAverages();
        render();
      } catch (_error) {
        close();
        alert("Your browser couldn’t delete it. Please try again.");
      }
    };
    const button = h("button", { type: "button", class: "swipe-delete", "aria-label": `Delete this ${word}: ${label}`,
      onclick: ask, onfocus: () => slide(-SWIPE_BUTTON), onblur: (event) => {
        if (!item.contains(event.relatedTarget)) close();
      } }, "Delete");
    item.append(button);
    // A mouse dragging a link would start dragging the link instead.
    row.setAttribute("draggable", "false");
    row.addEventListener("dragstart", (event) => event.preventDefault());
    let start = null;
    let sideways = null;
    let swiped = false;
    row.addEventListener("pointerdown", (event) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      if (openSwipe && openSwipe !== close) openSwipe();
      start = { x: event.clientX, y: event.clientY, from: offset };
      sideways = null;
    });
    row.addEventListener("pointermove", (event) => {
      if (!start) return;
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      if (sideways === null && Math.max(Math.abs(dx), Math.abs(dy)) > 8) {
        sideways = Math.abs(dx) > Math.abs(dy);
        if (sideways) {
          item.classList.add("dragging");
          row.setPointerCapture(event.pointerId);
        }
      }
      if (sideways) {
        row.style.transform = `translateX(${Math.min(0, Math.max(-item.offsetWidth, start.from + dx))}px)`;
      }
    });
    const end = (event) => {
      if (!start) return;
      if (sideways) {
        swiped = true;
        item.classList.remove("dragging");
        const moved = Math.min(0, start.from + event.clientX - start.x);
        if (event.type === "pointercancel") slide(start.from);
        else if (moved < -item.offsetWidth * 0.6) ask();
        else slide(moved < -SWIPE_BUTTON / 2 ? -SWIPE_BUTTON : 0);
      }
      start = null;
    };
    row.addEventListener("pointerup", end);
    row.addEventListener("pointercancel", end);
    // A swipe isn't a tap, and a tap on an open row closes it instead of opening it.
    row.addEventListener("click", (event) => {
      if (swiped) {
        event.preventDefault(); // the click a swipe ends with
        swiped = false;
      } else if (offset) {
        event.preventDefault();
        close();
      }
    });
    return item;
  }
  document.addEventListener("pointerdown", (event) => {
    if (openSwipe && !event.target.closest?.(".swipe")) openSwipe();
  });

  function deleteButton(drive) {
    const word = drive.quote ? "quote" : "drive";
    return destroyRow(h("button", { type: "button", class: "row danger", onclick: async () => {
      if (!confirm(`Delete this ${word}?`)) {
        return;
      }
      try {
        await Drives.remove(drive.id);
        updateAverages();
        go(`${word}s`);
      } catch (_error) {
        alert("Your browser couldn’t delete it. Please try again.");
      }
    } }, `Delete this ${word}`));
  }

  // ---------------------------------------------------------------- Google Maps key

  // What to show when Google Maps can't be used.
  // Turns a status line into a warning about it.
  function showProblem(status, error) {
    status.className = "notice warning";
    status.replaceChildren(h("div", {}, mapsProblem(error)));
  }

  function mapsProblem(error) {
    const { message, aboutKey } = GoogleMaps.explain(error);
    return aboutKey
      ? [`${message} `, h("a", { href: "#/key" }, GoogleMaps.key() ? "Change the key" : "Add a key")]
      : [message];
  }

  function keyScreen() {
    const has = Boolean(GoogleMaps.key());
    const save = (value) => {
      if (!GoogleMaps.setKey(value)) {
        alert("Your browser couldn’t save that.");
        return;
      }
      location.hash = value ? "#/quote" : "#/key";
      location.reload(); // Google Maps can only be loaded with one key at a time
    };
    const input = h("input", {
      id: "mapsKey", name: "mapsKey", type: "password", autocomplete: "off", spellcheck: "false", placeholder: "Paste it here", "aria-describedby": "mapsKey-error"
    });
    const error = h("p", { class: "error", id: "mapsKey-error" });
    return [
      backLink("backup", "Settings"),
      title("Google Maps key"),
      h("p", { class: "subtitle" }, has ? "This device has a key saved." : "Maps and quotes come from Google, which needs a key from your own Google account."),
      h("form", { novalidate: true, onsubmit: (event) => {
        event.preventDefault();
        const value = input.value.trim();
        if (!/^[\w-]{30,100}$/.test(value)) {
          input.setAttribute("aria-invalid", "true");
          error.textContent = "That doesn’t look like a key. Copy the whole key from Google Cloud.";
          input.focus();
          return;
        }
        save(value);
      } },
      group({ footer: "The key is saved only in this browser and sent only to Google. It isn’t part of this website, and it’s left out of exports. Enter it again on each device you use." },
        h("div", { class: "row field text" }, h("label", { for: "mapsKey" }, has ? "New key" : "Key"), h("div", { class: "entry" }, input), error)),
      h("div", { class: "actions" },
        h("button", { type: "submit" }, has ? "Replace the key" : "Save the key")),
      has ? destroyRow(h("button", { type: "button", class: "row danger", onclick: () => {
        if (confirm("Remove the key from this device?")) {
          save("");
        }
      } }, "Remove the key")) : null)
    ];
  }

  // ---------------------------------------------------------------- Quotes

  const lastQuote = { from: "", to: "", battery: null, fuel: null }; // what was entered, for this visit

  function quoteScreen() {
    const status = h("div", { class: "signal", role: "status" });
    return [
      title("Where are you going?"),
      GoogleMaps.key() ? null : noticeCard({}, "Quotes need a Google Maps key on this device. ", h("a", { href: "#/key" }, "Add a key")),
      canEstimate()
        ? tripForm({
          places: [
            { key: "from", label: "From", hint: "An address or place, with the city", value: lastQuote.from },
            { key: "to", label: "To", value: lastQuote.to }
          ],
          // Both levels on the whole dial, as for a drive. Only the battery changes the estimate.
          battery: lastQuote.battery,
          fuel: lastQuote.fuel ?? usualFuel(),
          submit: "Get a quote",
          onsave: async (trip, { from, to, battery }) => {
            Object.assign(lastQuote, { from, to, battery, fuel: trip.fuel_start ?? null });
            status.className = "signal";
            status.textContent = "Working out your route…";
            try {
              const quote = await makeQuote(from, to, trip);
              if (status.isConnected) { // unless they've moved to another page
                go(`quotes/${quote.id}`);
              }
            } catch (error) {
              showProblem(status, error);
            }
          }
        })
        : needsSetup(),
      status,
      h("p", { class: "hint centred" }, "The two addresses are sent to Google Maps to find the route. Google’s ",
        h("a", { href: "https://maps.google.com/help/terms_maps/", target: "_blank", rel: "noopener" }, "terms"),
        " and ", h("a", { href: "https://policies.google.com/privacy", target: "_blank", rel: "noopener" }, "privacy policy"),
        " apply.")
    ];
  }

  const routesFound = new Map(); // Google's answers, for this visit only

  async function makeQuote(from, to, trip) {
    const answer = await GoogleMaps.directions({ from, to });
    const now = Date.now();
    const record = {
      id: newId(), started: now, ended: now, points: [], trip,
      quote: { from, to, fromId: answer.start.id, toId: answer.end.id, total: Drives.cost({ points: answer.points, trip }).total }
    };
    try {
      await Drives.add([record]);
    } catch (_error) {
      throw new GoogleMaps.MapsError("Your browser couldn’t save the quote. Free up some space, then try again.");
    }
    routesFound.set(record.id, answer);
    notice = "Saved under Results, in Quotes.";
    return record;
  }

  const resultsSwitch = (showing) => h("nav", { class: "segments", "aria-label": "Results" },
    [["drives", "Drives"], ["quotes", "Quotes"]].map(([path, label]) =>
      h("a", { href: `#/${path}`, "aria-current": path === showing ? "page" : null }, label)));

  function quotesScreen(id) {
    if (!id) {
      const quotes = Drives.quotes();
      return [
        title("Results"),
        resultsSwitch("quotes"),
        group({},
          quotes.length
            ? h("ul", {}, quotes.map((item) => swipeToDelete(item, `${item.quote.from} to ${item.quote.to}`,
              h("a", { class: "row", href: `#/quotes/${item.id}` },
                stack(`${item.quote.from} to ${item.quote.to}`,
                  `${item.quote.total === null ? "" : `about ${money(item.quote.total)}, `}quoted ${driveDate(item)}`)))))
            : h("p", { class: "row empty" }, "No quotes yet."),
          plusRow("#/quote", "Get a quote"))
      ];
    }
    const saved = Drives.quotes().find((other) => other.id === id);
    if (!saved) {
      return null;
    }
    const answer = routesFound.get(id);
    if (!answer) {
      return routeLoading(saved);
    }
    const item = { ...saved, points: answer.points, ended: saved.started + answer.ms };
    const cost = Drives.cost(item);
    const before = saved.quote.total;
    const changed = before !== null && money(before) !== money(cost.total);
    if (before === null || changed) {
      Drives.setQuote(id, { total: cost.total }).catch(() => {});
    }
    const ferry = Drives.ferryDistance(item);
    const block = routeMap([item], `Map from ${item.quote.from} to ${item.quote.to}`);
    const sign = title(money(cost.total));
    sign.dataset.nav = "Quote";
    return [
      backLink("quotes", "Quotes"),
      notice ? noticeCard({ role: "status" }, notice) : null,
      h("div", { class: `sign quote ${cost.gasKm > cost.electricKm ? "gas" : ""}` },
        sign,
        h("p", {}, `${item.quote.from} to ${item.quote.to}`),
        h("p", {}, `${distanceText(Drives.distance(item))}, about ${driveTime(item)} in current traffic`)),
      changed ? h("p", { class: "hint" }, `It was ${money(before)} last time. Google may have picked a different route.`) : null,
      block,
      ferry ? h("p", { class: "hint" }, `Includes a ${distanceText(ferry)} ferry crossing. The fare isn’t in the price.`) : null,
      costBlock(item),
      group({ header: "Places", footer: [["Wrong place? ", h("a", { href: "#/quote", onclick: () => {
        Object.assign(lastQuote, { from: item.quote.from, to: item.quote.to, battery: item.trip.battery, fuel: item.trip.fuel_start ?? null });
      } }, "Ask again"), " with a fuller address."]] },
        h("dl", { class: "place" },
          h("div", { class: "row" }, h("dt", {}, "From"), h("dd", {}, answer.start.address)),
          h("div", { class: "row" }, h("dt", {}, "To"), h("dd", {}, answer.end.address)))),
      deleteButton(item)
    ];
  }

  // A saved quote being opened: ask Google for its route again.
  function routeLoading(saved) {
    const { id, quote } = saved;
    const status = h("div", { class: "signal", role: "status" }, "Getting the route…");
    const retry = h("div", { class: "actions", hidden: true }, h("button", { type: "button", onclick: () => render() }, "Try again"));
    GoogleMaps.directions(quote).then((answer) => {
      routesFound.set(id, answer);
      Drives.setQuote(id, { fromId: answer.start.id, toId: answer.end.id }).catch(() => {});
      if (status.isConnected) {
        render();
      }
    }).catch((error) => {
      showProblem(status, error);
      retry.hidden = false;
    });
    return [
      backLink("quotes", "Quotes"),
      title(`${quote.from} to ${quote.to}`),
      quote.total === null ? null : h("p", { class: "subtitle" }, `You were quoted about ${money(quote.total)} on ${driveDate(saved)}.`),
      status,
      retry,
      deleteButton(saved)
    ];
  }

  function drivesScreen(id) {
    const drives = Drives.list().length ? Drives.list() : examples();
    if (id) {
      const drive = findDrive(id);
      if (!drive) {
        return null;
      }
      const metres = Drives.distance(drive);
      const hours = (drive.ended - drive.started) / 3600000;
      return [
        backLink("drives/all", "All drives"),
        drive.route ? null : h("a", { class: "nav-action", href: `#/drives/${id}/edit` }, "Edit"),
        title(driveTitle(drive)),
        drive.name ? h("p", { class: "subtitle" }, driveDate(drive)) : null,
        notice ? noticeCard({ role: "status" }, notice) : null,
        drive.route ? noticeCard({}, `This is an example, not a real drive: ${drive.route}.`) : null,
        routeMap([drive], drive.name ? `Map of ${drive.name}` : `Map of your drive on ${driveDate(drive)}`),
        group({
          header: "Drive",
          footer: drive.points.some((point) => point[3]) ? "GPS was lost along the dashed part, so it’s drawn and measured as a straight line." : null
        },
        h("dl", {},
          fact("Distance", distanceText(metres)),
          fact("Time", driveTime(drive)),
          hours > 0 ? fact("Average speed", `${Math.round(metres / 1000 / hours)} km/h`) : null)),
        costBlock(drive),
        drive.route ? null : deleteButton(drive)
      ];
    }
    if (!drives.length) {
      return [
        title("Results"),
        resultsSwitch("drives"),
        group({}, h("p", { class: "row empty" }, "No drives recorded yet."), plusRow("#/track", "Track a drive"))
      ];
    }
    return [
      title("Results"),
      resultsSwitch("drives"),
      drives[0].route ? examplesNotice() : null,
      routeMap(drives, drives[0].route ? "Map of the example drives" : "Map of all your drives"),
      totalsBlock(drives),
      group({}, linkRow("#/drives/all", drives[0].route ? "All example drives" : "All drives", String(drives.length)))
    ];
  }

  const examplesNotice = () => noticeCard({}, "These are made up, to show how your drives will look. They disappear once you ",
    h("a", { href: "#/track" }, "record one"), ".");

  // One drive in a list: its name or date, and its distance, time and cost.
  const driveStack = (drive) => stack(driveTitle(drive),
    drive.name ? driveDate(drive) : null,
    [distanceText(Drives.distance(drive)), driveTime(drive), costText(drive)].filter(Boolean).join(", "));

  // Every drive, newest first. Select picks several, to delete them or to change their
  // car, charger or gas price together. The made-up examples can only be looked at.
  let selecting = false;
  const selected = new Set(); // kept while choosing what to change

  // Drawn again where it was, not back at the top.
  function renderInPlace() {
    const y = window.scrollY;
    render();
    window.scrollTo(0, y);
  }

  function allDrivesScreen() {
    const real = Drives.list();
    const drives = real.length ? real : examples();
    if (!real.length) {
      selecting = false;
    }
    for (const id of [...selected]) {
      if (!real.some((drive) => drive.id === id)) selected.delete(id); // deleted elsewhere
    }
    document.body.classList.toggle("selecting", selecting);
    const footer = h("p", { class: "list-footer" });
    const all = h("button", { type: "button" });
    const change = h("button", { type: "button", onclick: () => go("drives/all/change") }, "Vehicle and prices");
    const remove = h("button", { type: "button", class: "danger", onclick: removeSelected }, "Delete");
    const update = () => {
      const count = selected.size;
      footer.textContent = count ? `${plural(count, "drive")} selected.` : "Tap drives to select them.";
      all.textContent = count === real.length ? "Deselect All" : "Select All";
      change.disabled = remove.disabled = !count;
    };
    all.addEventListener("click", () => {
      const every = selected.size === real.length;
      selected.clear();
      if (!every) real.forEach((drive) => selected.add(drive.id));
      list.querySelectorAll("[aria-pressed]").forEach((row) => row.setAttribute("aria-pressed", String(!every)));
      update();
    });
    const list = h("ul", {}, drives.map((drive) => {
      if (selecting) {
        return h("li", {}, h("button", {
          type: "button", class: "row select-row", "aria-pressed": String(selected.has(drive.id)),
          onclick: (event) => {
            const on = !selected.has(drive.id);
            if (on) selected.add(drive.id); else selected.delete(drive.id);
            event.currentTarget.setAttribute("aria-pressed", String(on));
            update();
          }
        }, h("span", { class: "select-mark", "aria-hidden": "true" }), driveStack(drive)));
      }
      const row = h("a", { class: "row", href: `#/drives/${drive.id}` }, driveStack(drive));
      return drive.route ? h("li", {}, row) : swipeToDelete(drive, driveTitle(drive), row);
    }));
    update();
    return [
      backLink("drives", "Results"),
      real.length ? navAction(selecting ? "Done" : "Select", () => {
        selecting = !selecting;
        selected.clear();
        renderInPlace();
      }) : null,
      title(real.length ? "All drives" : "Example drives"),
      notice ? noticeCard({ role: "status" }, notice) : null,
      real.length ? null : examplesNotice(),
      h("section", { class: "list" }, h("div", { class: "list-body" }, list), selecting ? footer : null),
      selecting ? h("div", { class: "select-bar glass", role: "toolbar", "aria-label": "Selected drives" }, all, change, remove) : null
    ];
  }

  async function removeSelected() {
    const ids = [...selected];
    if (!ids.length || !confirm(`Delete ${plural(ids.length, "drive")}?\nThis can’t be undone.`)) {
      return;
    }
    try {
      await Drives.removeMany(ids);
      updateAverages();
      selected.clear();
      selecting = false;
      notice = `${plural(ids.length, "drive")} deleted.`;
      render();
    } catch (_error) {
      alert("Your browser couldn’t delete them. Please try again.");
    }
  }

  // A new car, charger or gas price for the selected drives. Anything left as it is stays
  // as each drive has it, and each keeps its battery and fuel readings.
  function batchChangeScreen() {
    const ids = [...selected].filter((id) => Drives.find(id));
    if (!ids.length) {
      history.replaceState(null, "", "#/drives/all");
      return allDrivesScreen();
    }
    const cars = list(GARAGE_KEY);
    const chargers = list(CHARGERS_KEY);
    const select = (key, label, items) => h("div", { class: "row field menu" },
      h("label", { for: key }, label),
      h("div", { class: "entry" },
        h("select", { id: key, name: key },
          h("option", { value: "" }, "Keep as it is"),
          items.map((item) => h("option", { value: item.id }, item.name)))));
    const form = h("form", { novalidate: true, onsubmit: async (event) => {
      event.preventDefault();
      const typed = form.elements.gas_price.value.trim();
      const gas = typed ? readField(form, "gas_price", "number") : null;
      if (typed && gas === null) {
        form.elements.gas_price.focus();
        return;
      }
      const car = cars.find((item) => item.id === form.elements.batch_car.value) || null;
      const charger = chargers.find((item) => item.id === form.elements.batch_charger.value) || null;
      if (!car && !charger && gas === null) {
        go("drives/all");
        return;
      }
      const trips = new Map();
      let skipped = 0;
      for (const drive of Drives.list().filter((item) => ids.includes(item.id))) {
        const { trip } = drive;
        if (!Drives.isTrip(trip)) {
          skipped += 1;
          continue;
        }
        if (!car && !charger) {
          trips.set(drive.id, { ...trip, gas_price: gas });
          continue;
        }
        // A gas-only car needs no charger.
        const useCar = car || carOf(trip, cars);
        const useCharger = isGasOnly(useCar) ? null : charger || chargers.find((item) => item.name === trip.charger);
        if (!useCar || (!isGasOnly(useCar) && !useCharger)) {
          skipped += 1;
          continue;
        }
        // The readings and battery stay, from the trip under the new details.
        const made = { ...trip, ...tripDetails(useCar, useCharger, gas ?? trip.gas_price) };
        if (isGasOnly(useCar) && Number.isFinite(trip.battery_end)) {
          made.battery_end = 0;
        }
        trips.set(drive.id, made);
      }
      try {
        await Drives.updateMany([...trips.keys()], (drive) => ({ ...drive, trip: trips.get(drive.id) }));
        updateAverages();
        selected.clear();
        selecting = false;
        notice = `${plural(trips.size, "drive")} changed.` + (skipped
          ? ` ${plural(skipped, "drive")} left as ${skipped === 1 ? "it was" : "they were"}: no cost estimate, or its vehicle or charger is no longer saved.`
          : "");
        go("drives/all");
      } catch (_error) {
        alert("Your browser couldn’t save it. Please try again.");
      }
    } },
    group({
      header: `For ${plural(ids.length, "drive")}`,
      footer: "Each drive keeps its battery and fuel readings. A new vehicle or charger works out the price of electricity again; a gas car or motorcycle needs no charger. Drives without a cost estimate are left as they are."
    },
    select("batch_car", "Vehicle", cars),
    select("batch_charger", "Where you last charged", chargers),
    numberField({ key: "gas_price", label: "Gas price, tax included", prefix: "$", unit: "per L", placeholder: "Keep" })),
    h("div", { class: "actions" }, h("button", { type: "submit" }, "Save")));
    return [backLink("drives/all", "All drives"), title("Vehicle and prices"), form];
  }

  // Everything about a recorded drive that can be changed: its name and times, and all its
  // cost is worked out with, down to the car's details as saved with the drive and the
  // gauge readings. The GPS route, and the distance measured from it, stay as recorded.
  function driveEditScreen(id) {
    const drive = Drives.find(id);
    if (!drive || drive.quote) {
      return null;
    }
    const page = `drives/${id}`;
    const trip = Drives.isTrip(drive.trip) ? drive.trip : null;
    // When the first and last GPS positions were taken: the start can't be after the
    // first, nor the end before the last.
    const firstFix = drive.started + drive.points[0][2] * 1000;
    const lastFix = drive.started + drive.points.at(-1)[2] * 1000;
    const local = (ms) => {
      const date = new Date(ms);
      const two = (n) => String(n).padStart(2, "0");
      return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}:${two(date.getMinutes())}`;
    };
    const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const timeField = (key, label, value, limits) => h("div", { class: "row field", onclick: focusInput },
      h("label", { for: key }, label),
      h("div", { class: "entry" }, h("input", { type: "datetime-local", id: key, name: key, value, step: "60", ...limits, "aria-describedby": `${key}-error` })),
      h("p", { class: "error", id: `${key}-error` }));
    const startText = local(drive.started);
    const endText = local(drive.ended);
    const cars = list(GARAGE_KEY);
    const chargers = list(CHARGERS_KEY);
    const number = (value) => plain(Math.round(value * 1000) / 1000);
    let form = null; // made last, as it holds everything below
    const positive = (key, fallback) => {
      const value = Number(form?.elements[key]?.value.trim().replace(",", "."));
      return isPositive(value) ? value : fallback;
    };
    const kwh = () => positive("battery_kwh", trip?.battery_kwh ?? 1);
    const tank = () => positive("fuel_tank_l", trip?.fuel_tank_l ?? 70);

    let starts = null;
    let ends = null;
    let withEnd = null;
    // A gas-only car has no battery, so no charger or electricity, and only the fuel gauge.
    let gasOnly = isGasOnly(trip);
    let onlyStart = null;
    let onlyEnd = null;
    let electricRows = [];
    let showKind = () => {};
    let costPart = group({ footer: "This drive was recorded without a cost estimate." },
      h("a", { class: "row tinted plain", href: `#/${page}/cost` }, "Estimate what this drive cost"));
    if (trip) {
      const known = carOf(trip, cars);
      const knownCharger = chargers.find((item) => item.name === trip.charger);
      const menu = (key, label, items, chosen, saved) => h("div", { class: "row field menu" },
        h("label", { for: key }, label),
        h("div", { class: "entry" },
          h("select", { id: key, name: key },
            chosen ? null : h("option", { value: "", selected: true }, saved),
            items.map((item) => h("option", { value: item.id, selected: item === chosen }, item.name)))));
      starts = levelsField({
        when: "at the start",
        battery: { key: "battery", value: trip.battery, capacity: kwh },
        fuel: { key: "fuel_start", value: trip.fuel_start ?? usualFuel(), capacity: tank }
      });
      withEnd = h("input", { type: "checkbox", role: "switch", id: "with_end", checked: Number.isFinite(trip.battery_end) });
      ends = levelsField({
        when: "at the end",
        battery: { key: "battery_end", value: trip.battery_end ?? trip.battery, capacity: kwh, note: (end) => batteryUsedText(starts.battery.level(), end, kwh()) },
        fuel: { key: "fuel_end", value: trip.fuel_end ?? trip.fuel_start ?? usualFuel(), capacity: tank, note: (end) => fuelUsedText(starts.fuel.level(), end, tank()) }
      });
      // A motorcycle's fuel is shown as bars: the one picked, or else the drive's own.
      const bars = () => isMotorcycle(cars.find((item) => item.id === form?.elements.edit_car?.value) || known);
      onlyStart = levelField({ kind: "fuel", key: "fuel_start_only", label: "Fuel at the start", value: trip.fuel_start ?? usualFuel(), capacity: tank, bars });
      onlyEnd = levelField({
        kind: "fuel", key: "fuel_end_only", label: "Fuel at the end", value: trip.fuel_end ?? trip.fuel_start ?? usualFuel(), capacity: tank, bars,
        note: (end) => fuelUsedText(onlyStart.level(), end, tank())
      });
      const endNote = h("p", { class: "list-footer" });
      const costNote = h("p", { class: "list-footer" });
      const chargerMenu = menu("edit_charger", "Where you last charged", chargers, knownCharger, trip.charger);
      const kwhRow = numberField({ key: "kwh_price", label: "Electricity", prefix: "$", unit: "per kWh", value: number(trip.kwh_price) });
      const batteryRow = numberField({ key: "battery_kwh", label: "Battery", unit: "kWh", value: number(trip.battery_kwh) });
      const rangeRow = numberField({ key: "ev_range_km", label: "Electric range", unit: "km", value: number(trip.ev_range_km) });
      electricRows = [chargerMenu, kwhRow, batteryRow, rangeRow];
      showKind = () => {
        electricRows.forEach((row) => { row.hidden = gasOnly; });
        starts.node.hidden = gasOnly;
        onlyStart.node.hidden = !gasOnly;
        ends.node.hidden = !withEnd.checked || gasOnly;
        onlyEnd.node.hidden = !withEnd.checked || !gasOnly;
        onlyStart.refresh(); // a motorcycle's bars, or a car's needle
        onlyEnd.refresh();
        endNote.textContent = endReadingsText(withEnd.checked, gasOnly);
        costNote.textContent = gasOnly
          ? "Choosing another vehicle fills in its details."
          : "Choosing another vehicle or charger fills in its details and the price of electricity.";
      };
      withEnd.addEventListener("change", () => showKind());
      costPart = [
        h("section", { class: "list" },
          h("h2", { class: "list-header" }, "Cost worked out with"),
          h("div", { class: "list-body" },
            menu("edit_car", "Vehicle", cars, known, trip.car),
            chargerMenu,
            kwhRow,
            numberField({ key: "gas_price", label: "Gas, tax included", prefix: "$", unit: "per L", value: number(trip.gas_price) })),
          costNote),
        group({ header: "The vehicle, as saved with this drive", footer: "Changing these changes only this drive, not the vehicle in your Garage." },
          batteryRow,
          rangeRow,
          numberField({ key: "fuel_economy_l100", label: "Gas use", unit: "L/100 km", value: number(trip.fuel_economy_l100) }),
          numberField({ key: "fuel_tank_l", label: "Tank", unit: "L", value: number(trip.fuel_tank_l ?? known?.fuel_tank_l ?? 70) })),
        starts.node,
        onlyStart.node,
        h("section", { class: "list" },
          h("div", { class: "list-body" }, h("label", { class: "row switch", for: "with_end" }, h("span", {}, "Readings at the end"), withEnd)),
          endNote),
        ends.node,
        onlyEnd.node
      ];
      showKind();
    }

    const setValue = (key, value) => {
      const input = form.elements[key];
      input.value = number(value);
      input.dispatchEvent(new Event("input", { bubbles: true })); // resizes it
    };
    const chosenCar = () => cars.find((item) => item.id === form.elements.edit_car?.value) || null;
    const chosenCharger = () => chargers.find((item) => item.id === form.elements.edit_charger?.value) || null;
    const priceAgain = () => {
      const car = chosenCar() || carOf(trip, cars);
      const charger = chosenCharger();
      if (car && (charger || isGasOnly(car))) {
        setValue("kwh_price", tripDetails(car, charger, trip.gas_price).kwh_price);
      }
    };

    form = h("form", { novalidate: true,
      oninput: () => {
        starts?.refresh();
        ends?.refresh();
        onlyStart?.refresh();
        onlyEnd?.refresh();
      },
      onchange: (event) => {
        if (event.target.id === "edit_car" && chosenCar()) {
          const car = chosenCar();
          gasOnly = isGasOnly(car);
          // From a gas-only car to one with a battery, the charger is the last one used.
          if (!gasOnly && !chosenCharger() && chargers.length) {
            const usedCharger = chargers.find((item) => item.id === (read(TRIP_KEY) || {}).chargerId) || chargers[0];
            form.elements.edit_charger.value = usedCharger.id;
          }
          showKind();
          setValue("battery_kwh", car.battery_kwh);
          setValue("ev_range_km", car.ev_range_km);
          setValue("fuel_economy_l100", car.fuel_economy_l100);
          setValue("fuel_tank_l", car.fuel_tank_l);
          priceAgain();
        } else if (event.target.id === "edit_charger") {
          priceAgain();
        }
      },
      onsubmit: async (event) => {
        event.preventDefault();
        const fail = (key, text) => {
          form.querySelector(`#${key}-error`).textContent = text;
          form.elements[key].setAttribute("aria-invalid", "true");
          form.elements[key].focus();
        };
        ["started", "ended"].forEach((key) => {
          form.querySelector(`#${key}-error`).textContent = "";
          form.elements[key].setAttribute("aria-invalid", "false");
        });
        // Unchanged times stay exact; changed ones are to the minute.
        const startTyped = form.elements.started.value;
        const endTyped = form.elements.ended.value;
        const started = startTyped === startText ? drive.started : new Date(startTyped).getTime();
        const ended = endTyped === endText ? drive.ended : new Date(endTyped).getTime();
        if (!Number.isFinite(started) || started > firstFix) {
          fail("started", `It can’t start after the first GPS position, at ${clock(firstFix)}.`);
          return;
        }
        if (!Number.isFinite(ended) || ended < lastFix) {
          fail("ended", `It can’t end before the last GPS position, at ${clock(lastFix)}.`);
          return;
        }
        let changedTrip = null;
        if (trip) {
          const values = readForm(form, [
            ...(gasOnly ? [] : [["kwh_price", "price"], ["battery_kwh", "number"], ["ev_range_km", "number"]]),
            ["gas_price", "number"], ["fuel_economy_l100", "number"], ["fuel_tank_l", "number"]]);
          if (!values) {
            return;
          }
          if (gasOnly) {
            Object.assign(values, { kwh_price: 0, battery_kwh: 0, ev_range_km: 0 });
          }
          const finished = withEnd.checked;
          const startFuel = gasOnly ? onlyStart : starts.fuel;
          const endFuel = gasOnly ? onlyEnd : ends.fuel;
          if (finished && endFuel.level() > startFuel.level()) {
            endFuel.fail(FUEL_WENT_UP);
            return;
          }
          const car = chosenCar();
          const charger = chosenCharger();
          const { battery_end: _end, fuel_start: _fuelStart, fuel_end: _fuelEnd, ...base } = trip;
          changedTrip = {
            ...base,
            ...(car ? { car: car.name, car_id: car.id } : {}),
            ...(gasOnly ? { charger: "" } : charger ? { charger: charger.name } : {}),
            ...values,
            battery: gasOnly ? 0 : starts.battery.level(),
            // Drives from before the fuel was asked keep none, unless the end is entered.
            ...(finished || Number.isFinite(trip.fuel_start) ? { fuel_start: startFuel.level() } : {}),
            ...(finished ? { battery_end: gasOnly ? 0 : ends.battery.level(), fuel_end: endFuel.level() } : {})
          };
          if (!Drives.isTrip(changedTrip)) {
            alert("Something in it doesn’t add up. Please check the numbers.");
            return;
          }
        }
        // A new start moves each GPS position's seconds the other way, so they stay at
        // the times they were taken.
        const shift = Math.round((drive.started - started) / 1000);
        const name = form.elements.name.value.trim().slice(0, DRIVE_NAME_LENGTH);
        try {
          await Drives.update(id, ({ name: _old, ...rest }) => ({
            ...rest,
            ...(name ? { name } : {}),
            started: drive.started - shift * 1000,
            ended: Math.max(ended, drive.started - shift * 1000),
            points: shift ? rest.points.map(([lat, lng, t, ...flag]) => [lat, lng, t + shift, ...flag]) : rest.points,
            ...(changedTrip ? { trip: changedTrip } : {})
          }));
          updateAverages();
          go(page);
        } catch (_error) {
          alert("Your browser couldn’t save it. Please try again.");
        }
      } },
    group({
      header: "Drive",
      footer: `The route and its distance come from the GPS, so they stay as recorded. The start can’t be after the first GPS position, at ${clock(firstFix)}, nor the end before the last, at ${clock(lastFix)}.`
    },
    textField({ key: "name", label: "Name", value: drive.name, longest: String(DRIVE_NAME_LENGTH), placeholder: "Optional" }),
    timeField("started", "Started", startText, { max: local(firstFix) }),
    timeField("ended", "Ended", endText, { min: local(Math.ceil(lastFix / 60000) * 60000) }),
    h("dl", {}, fact("Distance", distanceText(Drives.distance(drive))))),
    costPart,
    h("div", { class: "actions" }, h("button", { type: "submit" }, "Save")));
    return [
      backLink(page, "Drive"),
      title("Change this drive"),
      h("p", { class: "subtitle" }, driveDate(drive)),
      form
    ];
  }

  // What all the drives used and cost: the electricity in kWh, and the gas as L/100 km.
  function totalsBlock(drives) {
    const sum = Drives.totals(drives);
    if (!sum) {
      return null;
    }
    const tile = (label, value, unit, amount) => h("div", {},
      h("span", {}, label), h("strong", {}, value), h("span", {}, unit), h("span", { class: "amount" }, amount));
    const left = drives.length - sum.drives;
    return h("section", { class: "list" },
      h("h2", { class: "list-header" }, "Totals"),
      h("div", { class: "readout totals" },
        tile("Electric", sum.kwh.toFixed(1), "kWh", money(sum.electric)),
        sum.litres_per_100 === null
          ? tile("Gas", "–", "not used", money(sum.gas))
          : tile("Gas", sum.litres_per_100.toFixed(1), "L/100 km", money(sum.gas))),
      h("p", { class: "list-footer" },
        `${money(sum.electric + sum.gas)} in all, for ${plural(sum.drives, "drive")} and ${distanceText(sum.km * 1000)}` +
        (sum.litres > 0 ? `, using ${sum.litres.toFixed(1)} L of gas. ` : ". ") +
        (sum.measured === sum.drives
          ? "All from battery and fuel readings."
          : sum.measured
            ? `${plural(sum.measured, "drive")} from battery and fuel readings, the rest estimated from your car’s ratings.`
            : "Estimated from your car’s ratings, since no drive has battery and fuel readings yet.")),
      left ? h("p", { class: "list-footer" }, `${plural(left, "drive")} without a cost estimate ${left === 1 ? "isn’t" : "aren’t"} included.`) : null);
  }

  const POWER = {
    electric: { name: "Electric", color: "#16883f" },
    gas: { name: "Gas", color: "#2563eb" },
    unknown: { name: "No estimate", color: "#5b6670" },
    ferry: { name: "Ferry", color: "#9a4fc4" }
  };

  function mapKey(drives) {
    const used = new Set(drives.flatMap((drive) => Drives.stretches(drive).map((part) => part.power)));
    return h("ul", { class: "key", "aria-label": "Route colours" },
      Object.entries(POWER).filter(([power]) => used.has(power))
        .map(([, { name, color }]) => h("li", {}, h("i", { style: `background:${color}` }), name)));
  }

  function routeMap(drives, label) {
    const box = h("div", { class: "map", role: "region", "aria-label": label });
    const message = h("p", { class: "hint", role: "status" });
    const alone = drives.length === 1;
    const lines = drives.flatMap((drive) => {
      const parts = Drives.stretches(drive);
      const onclick = alone ? null : () => go(`drives/${drive.id}`);
      return [
        ...parts.filter((part) => !part.gap).map(({ spots }) => ({ spots, color: "#ffffff", width: 9, onclick })),
        ...parts.map(({ spots, power, gap }) => ({ spots, color: POWER[power].color, width: 5, dashed: gap, onclick }))
      ];
    });
    const [first] = drives;
    const marks = alone
      ? [
        { spot: first.points[0], text: first.quote ? "From" : "Start", color: "#ffffff" },
        { spot: first.points.at(-1), text: first.quote ? "To" : "Stop", color: "#f0c040" }
      ]
      : [];
    const fail = (error) => {
      box.hidden = true;
      message.replaceChildren(...mapsProblem(error));
    };
    GoogleMaps.whenRefused(fail);
    GoogleMaps.draw(box, lines, marks).catch(fail);
    return h("div", { class: "map-block" }, box, mapKey(drives), message);
  }

  // ---------------------------------------------------------------- Installing

  // Opened from the Home Screen, not in a browser tab.
  const installed = () => matchMedia("(display-mode: standalone)").matches ||
    matchMedia("(display-mode: fullscreen)").matches || navigator.standalone === true;
  const isAndroid = /android/i.test(navigator.userAgent);
  const BAR_CLOSED_KEY = "tripTracker.installBarClosed"; // for this visit only, in sessionStorage
  let installPrompt = null; // Chrome and Edge on Android offer their own install dialog

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault(); // the bar at the top asks instead
    installPrompt = event;
    if (location.hash === "#/install") {
      render();
    }
  });

  window.addEventListener("appinstalled", () => {
    installPrompt = null;
    showInstallBar();
  });

  // Shown at the top, like a Smart App Banner, unless it's installed or was closed.
  function showInstallBar() {
    let closed = false;
    try {
      closed = sessionStorage.getItem(BAR_CLOSED_KEY) === "1";
    } catch (_error) {
      // Storage is blocked: show it.
    }
    installBar.hidden = installed() || closed || location.hash === "#/install";
  }

  document.getElementById("installClose").addEventListener("click", () => {
    try {
      sessionStorage.setItem(BAR_CLOSED_KEY, "1");
    } catch (_error) {
      // Hidden until the page is opened again anyway.
    }
    installBar.hidden = true;
  });

  const b = (text) => h("strong", {}, text);

  // The steps for each kind of phone, around simplified pictures of the screens.
  const INSTALL_GUIDES = {
    ios: {
      label: "iPhone",
      note: ["On iPhone, the installed app keeps its own copy of your data, apart from Safari. If you’ve saved cars or drives here, ",
        h("a", { href: "#/backup" }, "export them"), " first, then import the file in the app. The Google Maps key needs entering again too."],
      pictures: [
        {
          src: "install/ios-1.svg", alt: "Safari, with the More button at the bottom right ringed, and Share ringed in the menu it opens",
          steps: [
            ["In Safari, tap ", b("⋯"), " at the bottom right. On iOS 18 and earlier, tap ", b("Share"), " (the square with an arrow) in the bar at the bottom, and go on from step 3."],
            ["Tap ", b("Share"), "."]
          ]
        },
        {
          src: "install/ios-2.svg", alt: "The share sheet, with Add to Home Screen ringed near the bottom",
          steps: [["Scroll down and tap ", b("Add to Home Screen"), ". If it isn’t in the list, tap ", b("View More"), " first."]]
        },
        {
          src: "install/ios-3.svg", alt: "The Add to Home Screen screen, with the Open as Web App switch on and the Add button ringed",
          steps: [
            ["Leave ", b("Open as Web App"), " on, so it opens full screen."],
            ["Tap ", b("Add"), ". From now on, open it from its icon on the Home Screen."]
          ]
        }
      ],
      footer: "Chrome and Edge on iPhone can add it too, from their Share button."
    },
    android: {
      label: "Android",
      note: null,
      pictures: [
        {
          src: "install/android-1.svg", alt: "Chrome, with the menu button at the top right ringed",
          steps: [["In Chrome, tap ", b("⋮"), " at the top right."]]
        },
        {
          src: "install/android-2.svg", alt: "Chrome’s menu, with Add to Home screen ringed",
          steps: [["Tap ", b("Add to Home screen"), ". In some versions it’s called ", b("Install app"), "."]]
        },
        {
          src: "install/android-3.svg", alt: "The Install app dialog, with the Install button ringed",
          steps: [["Tap ", b("Install"), ". The app appears on your Home screen and in your list of apps."]]
        }
      ],
      footer: "Other browsers, such as Samsung Internet, have a similar choice in their menu."
    }
  };

  function installGuide(kind) {
    const guide = INSTALL_GUIDES[kind];
    let number = 0;
    return [
      guide.note ? noticeCard({}, guide.note) : null,
      guide.pictures.map(({ src, alt, steps }) => group({},
        h("div", { class: "guide-card" },
          h("img", { class: "guide-picture", src, alt, width: "300", height: "400" }),
          h("ol", { class: "steps" }, steps.map((text) => {
            number += 1;
            return h("li", {}, h("span", { class: "step-number", "aria-hidden": "true" }, String(number)),
              h("span", {}, h("span", { class: "visually-hidden" }, `Step ${number}: `), text));
          }))))),
      h("p", { class: "hint" }, guide.footer)
    ];
  }

  function installScreen() {
    let kind = isAndroid ? "android" : "ios";
    const shown = h("div", {}, installGuide(kind));
    const radio = (value) => h("label", {},
      h("input", { type: "radio", name: "platform", value, checked: value === kind, onchange: () => {
        kind = value;
        shown.replaceChildren(...installGuide(kind).flat(Infinity).filter(Boolean));
      } }),
      h("span", {}, INSTALL_GUIDES[value].label));
    return [
      backLink(cameFrom, "Back"),
      title("Install the app"),
      h("p", { class: "subtitle" }, "Add Trip Tracker to your Home Screen. It opens full screen like any other app, and works without a connection."),
      installed() ? noticeCard({ role: "status" }, "It’s installed: you opened it from your Home Screen.") : null,
      installPrompt
        ? h("div", { class: "actions install-now" }, h("button", { type: "button", onclick: async () => {
          const offer = installPrompt;
          installPrompt = null;
          await offer.prompt();
          render();
        } }, "Install now"))
        : null,
      h("fieldset", { class: "segmented guide-switch" }, h("legend", { class: "visually-hidden" }, "Your phone"),
        h("div", { class: "segments" }, radio("ios"), radio("android"))),
      shown
    ];
  }

  function startOver() {
    Object.assign(answers, { carId: null, chargerId: null, gasPrice: null });
    if (location.hash === "#/car") {
      render();
    } else {
      go("car");
    }
  }

  // ---------------------------------------------------------------- Routing

  function screenFor(path) {
    const [area, action, id] = path.split("/");
    if (area === "car") {
      return action === "add" ? carForm(null) : action === "edit" ? carForm(id) : action ? vehicleScreen(action) : carScreen();
    }
    if (area === "charger") {
      return action === "add" ? chargerForm(null) : action === "edit" ? chargerForm(id) : chargerScreen();
    }
    if (area === "gas") {
      return gasScreen();
    }
    if (area === "backup") {
      return backupScreen();
    }
    if (area === "key") {
      return keyScreen();
    }
    if (area === "install") {
      return installScreen();
    }
    if (area === "track") {
      return action === "start" || action === "fuel" ? startScreen() : trackScreen();
    }
    if (area === "drives") {
      if (action === "all") {
        return id === "change" ? batchChangeScreen() : allDrivesScreen();
      }
      return id === "cost" ? tripScreen(action) : id === "edit" || id === "name" ? driveEditScreen(action)
        : id === "battery" || id === "fuel" ? endScreen(action) : drivesScreen(action);
    }
    if (area === "quotes") {
      return id === "cost" ? tripScreen(action) : quotesScreen(action);
    }
    if (area === "quote") {
      return quoteScreen();
    }
    return area === "result" ? resultScreen() : null;
  }

  function markTab(path) {
    const area = path.split("/")[0];
    const tab = area === "quotes" ? "drives" : area === "key" || area === "install" ? "backup" : ["quote", "track", "drives", "backup"].includes(area) ? area : "garage";
    for (const link of tabs) {
      if (link.dataset.tab === tab) {
        link.setAttribute("aria-current", "page");
      } else {
        link.removeAttribute("aria-current");
      }
      if (tab === "garage" && link.dataset.tab === "garage") {
        link.href = `#/${path || "car"}`; // the tab brings you back to where you were in it
      }
    }
    liveDot.hidden = Drives.status().state !== "recording";
  }

  // The back button and any action go up into the navigation bar, and the title shows
  // there too once the large one has scrolled under it, as in iOS.
  function showScreen(nodes) {
    const items = nodes.flat(Infinity).filter(Boolean);
    const inBar = (name) => items.find((node) => node.classList?.contains(name)) || null;
    const back = inBar("back");
    const action = inBar("nav-action");
    navLeft.replaceChildren(...[back].filter(Boolean));
    navRight.replaceChildren(...[action].filter(Boolean));
    app.replaceChildren(...items.filter((node) => node !== back && node !== action));
    const heading = app.querySelector("h1");
    navTitle.textContent = heading ? heading.dataset.nav || heading.textContent : "";
    titleWatch?.disconnect();
    navBar.classList.remove("scrolled");
    if (heading && "IntersectionObserver" in window) {
      titleWatch = new IntersectionObserver(([entry]) => {
        navBar.classList.toggle("scrolled", entry.boundingClientRect.top < navBar.offsetHeight && !entry.isIntersecting);
      }, { rootMargin: `-${navBar.offsetHeight}px 0px 0px 0px` });
      titleWatch.observe(heading);
    }
  }

  function render() {
    clearInterval(ticking);
    updateTrack = null;
    document.body.classList.remove("selecting"); // the list's Select puts it back
    if (!location.hash.replace(/^#\/?/, "")) {
      // Opening the app, with no page asked for: start on Track.
      history.replaceState(null, "", "#/track");
    }
    const path = location.hash.replace(/^#\//, "");
    if (!path.startsWith("drives/all")) {
      selecting = false; // Select ends on leaving the list, but not for its change screen
      selected.clear();
    }
    const screen = screenFor(path);
    markTab(screen ? path : "car");
    showInstallBar();
    if (path !== "install") {
      cameFrom = screen ? path : "car";
    }
    if (!screen) {
      // An unknown page, or one that needs an earlier answer first.
      history.replaceState(null, "", "#/car");
      showScreen(carScreen());
      return;
    }
    showScreen(screen);
    window.scrollTo(0, 0);
    app.querySelector("h1").focus({ preventScroll: true });
    notice = "";
    if (path !== "track") {
      Drives.clearProblem();
    }
  }

  Drives.listen((what) => {
    if (what === "progress") {
      updateTrack?.();
    } else if (location.hash === "#/track") {
      render();
    } else {
      liveDot.hidden = Drives.status().state !== "recording";
    }
  });

  window.addEventListener("hashchange", render);
  // Safari only shows a pressed row as pressed if something listens for touches.
  document.addEventListener("touchstart", () => {}, { passive: true });

  Promise.all([loadDefaults(), Drives.load().then(() => { drivesLoaded = true; }, () => {})]).then(() => {
    setAsideDamaged();
    seed();
    updateAverages();
    if (wasReset()) {
      notice = "The app was reset. It starts again with one car and the usual chargers.";
    }
    if (Drives.status().state === "interrupted") {
      history.replaceState(null, "", "#/track");
    }
    render();
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("service-worker.js").catch(() => {});
  }
})();
