(function () {
  "use strict";

  // ---------------------------------------------------------------- Saved data

  const DEFAULTS_PATH = "ev_gas_defaults.conf?v=2";
  const GARAGE_KEY = "evGas.garage.v1";
  const CHARGERS_KEY = "evGas.chargers.v1";
  const GAS_PRICE_KEY = "evGas.gasPrice.v1";
  const OLD_SAVED_KEY = "evGasCompare.savedConfigs.v1";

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

  function read(key) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? (memory[key] ?? null) : JSON.parse(raw);
    } catch (_error) {
      return memory[key] ?? null;
    }
  }

  function write(key, value) {
    memory[key] = value;
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (_error) {
      // Storage is blocked or full: keep working from memory for this visit.
    }
  }

  function newId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  const isPositive = (value) => Number.isFinite(value) && value > 0;
  const isPrice = (value) => Number.isFinite(value) && value >= 0;

  function isCar(car) {
    return Boolean(car && car.id && car.name) &&
      CAR_FIELDS.every((field) => field.type === "text" || isPositive(car[field.key]));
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

  const money = (value) => `$${value.toFixed(2)}`;
  const plain = (value) => String(Number(value.toFixed(4)));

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
  // Nothing is picked until the person picks it, on every visit.
  const answers = { carId: null, chargerId: null, gasPrice: null };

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
    node.append(...children.flat().filter((child) => child !== null && child !== undefined));
    return node;
  }

  const go = (path) => { location.hash = `#/${path}`; };

  function nextStep() {
    if (!answers.carId) {
      go("car");
    } else if (!answers.chargerId) {
      go("charger");
    } else {
      go(answers.gasPrice === null ? "gas" : "result");
    }
  }

  function title(text) {
    return h("h1", { tabindex: "-1" }, text);
  }

  function progress(step) {
    return h("div", { class: "progress" },
      h("span", {}, `Question ${step} of 3`),
      h("div", { class: "lane", "aria-hidden": "true" },
        [1, 2, 3].map((n) => h("i", { class: n <= step ? "done" : "" }))));
  }

  function backLink(path) {
    return h("a", { class: "back", href: `#/${path}` }, "Back");
  }

  function choice({ name, detail, selected, onpick, editPath }) {
    return h("li", { class: selected ? "choice selected" : "choice" },
      h("button", { type: "button", class: "pick", "aria-pressed": selected ? "true" : "false", onclick: onpick },
        h("strong", {}, name), h("span", {}, detail)),
      h("a", { class: "edit", href: `#/${editPath}`, "aria-label": `Edit ${name}` }, "Edit"));
  }

  function numberField({ key, label, unit, hint, value, prefix }) {
    const describedBy = [hint ? `${key}-hint` : "", `${key}-error`].filter(Boolean).join(" ");
    return h("div", { class: "field" },
      h("label", { for: key }, label),
      hint ? h("small", { id: `${key}-hint` }, hint) : null,
      h("div", { class: "entry" },
        prefix ? h("span", { class: "unit" }, prefix) : null,
        h("input", { id: key, name: key, inputmode: "decimal", autocomplete: "off", value: value ?? "", "aria-describedby": describedBy }),
        unit ? h("span", { class: "unit" }, unit) : null),
      h("p", { class: "error", id: `${key}-error` }));
  }

  function textField({ key, label, hint, value }) {
    return h("div", { class: "field" },
      h("label", { for: key }, label),
      hint ? h("small", { id: `${key}-hint` }, hint) : null,
      h("div", { class: "entry" },
        h("input", { id: key, name: key, autocomplete: "off", maxlength: "40", value: value ?? "", "aria-describedby": `${key}-error` })),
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
    } else {
      value = text ? Number(text.replace(",", ".").replace(/^\$/, "")) : NaN;
      if (kind === "price" ? !isPrice(value) : !isPositive(value)) {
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

  function removeButton(key, item, backPath) {
    return h("button", {
      type: "button",
      class: "quiet danger",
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
    }, "Remove");
  }

  // ---------------------------------------------------------------- Screens

  function carScreen() {
    const cars = list(GARAGE_KEY);
    return [
      progress(1),
      title("Which car are you driving?"),
      h("h2", {}, "My Garage"),
      cars.length
        ? h("ul", { class: "choices" }, cars.map((car) => choice({
          name: car.name,
          detail: `${plain(car.ev_range_km)} km electric range`,
          selected: car.id === answers.carId,
          editPath: `car/edit/${car.id}`,
          onpick: () => { answers.carId = car.id; nextStep(); }
        })))
        : h("p", { class: "empty" }, "Your garage is empty. Add your car to start."),
      h("a", { class: "add", href: "#/car/add" }, "Add a car")
    ];
  }

  function carForm(id) {
    const car = id ? find(GARAGE_KEY, id) : null;
    if (id && !car) {
      return null;
    }
    const form = h("form", { novalidate: true, onsubmit: (event) => {
      event.preventDefault();
      const values = readForm(form, CAR_FIELDS.map((field) => [field.key, field.type || "number"]));
      if (!values) {
        return;
      }
      const saved = { id: car ? car.id : newId(), ...values };
      saveItem(GARAGE_KEY, saved);
      if (car) {
        go("car");
      } else {
        answers.carId = saved.id;
        nextStep();
      }
    } },
    CAR_FIELDS.flatMap((field) => [
      field.group ? h("h2", {}, field.group) : null,
      field.type === "text"
        ? textField({ ...field, value: car?.name })
        : numberField({ ...field, value: car ? plain(car[field.key]) : "" })
    ]),
    h("div", { class: "actions" },
      h("button", { type: "submit" }, car ? "Save changes" : "Save to My Garage"),
      car ? removeButton(GARAGE_KEY, car, "car") : null));
    return [backLink("car"), title(car ? `Edit ${car.name}` : "Add a car"), form];
  }

  function chargerScreen() {
    if (!answers.carId) {
      return null;
    }
    const chargers = list(CHARGERS_KEY);
    return [
      backLink("car"),
      progress(2),
      title("Where are you charging?"),
      h("h2", {}, "My Chargers"),
      chargers.length
        ? h("ul", { class: "choices" }, chargers.map((charger) => choice({
          name: charger.name,
          detail: rateText(charger),
          selected: charger.id === answers.chargerId,
          editPath: `charger/edit/${charger.id}`,
          onpick: () => { answers.chargerId = charger.id; nextStep(); }
        })))
        : h("p", { class: "empty" }, "No chargers saved yet. Add the one you’re using."),
      h("a", { class: "add", href: "#/charger/add" }, "Add a charger")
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
      if (charger) {
        go("charger");
      } else {
        answers.chargerId = saved.id;
        nextStep();
      }
    } },
    textField({ key: "name", label: "Name", hint: "Where it is, such as “Work” or “Mall”", value: charger?.name }),
    numberField({ key: "charger_kw", label: "Charger speed", unit: "kW", hint: "Usually printed on the charger or shown in its app", value: charger ? plain(charger.charger_kw) : "" }),
    h("fieldset", { class: "toggle" }, h("legend", {}, "How do you pay?"), radio("hourly", "By the hour"), radio("kwh", "By the kWh")),
    rateField,
    h("div", { class: "actions" },
      h("button", { type: "submit" }, charger ? "Save changes" : "Save charger"),
      charger ? removeButton(CHARGERS_KEY, charger, "charger") : null));

    function setUnit() {
      const chosen = form.elements.billing_mode.value;
      rateField.querySelector(".unit:last-child").textContent = chosen === "hourly" ? "per hour" : "per kWh";
    }
    setUnit();
    return [backLink("charger"), title(charger ? `Edit ${charger.name}` : "Add a charger"), form];
  }

  function gasScreen() {
    if (!answers.carId || !answers.chargerId) {
      return null;
    }
    const last = read(GAS_PRICE_KEY);
    const value = answers.gasPrice ?? (isPositive(last) ? last : DEFAULTS.gas_price);
    const form = h("form", { novalidate: true, class: "big", onsubmit: (event) => {
      event.preventDefault();
      const values = readForm(form, [["gas_price", "number"]]);
      if (values) {
        answers.gasPrice = values.gas_price;
        write(GAS_PRICE_KEY, values.gas_price);
        go("result");
      }
    } },
    numberField({ key: "gas_price", label: "Price per litre, tax included", prefix: "$", unit: "per L", value: plain(value) }),
    h("div", { class: "actions" }, h("button", { type: "submit" }, "Compare")));
    return [backLink("charger"), progress(3), title("What does gas cost today?"), form];
  }

  function resultScreen() {
    const car = find(GARAGE_KEY, answers.carId);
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
    const bar = (label, cost, kind) => h("div", { class: `bar ${kind}` },
      h("span", {}, label),
      h("div", { class: "track" }, h("i", { style: `width:${Math.max(cost / most * 100, 1).toFixed(1)}%` })),
      h("strong", {}, money(cost)));
    const recap = (label, value, path) => h("li", {},
      h("span", {}, label), h("strong", {}, value),
      h("a", { href: `#/${path}`, "aria-label": `Change ${label.toLowerCase()}` }, "Change"));
    const fact = (label, value) => h("div", {}, h("dt", {}, label), h("dd", {}, value));

    return [
      h("div", { class: `sign ${winner}` }, title(headline), h("p", {}, reason)),
      h("section", { class: "bars" },
        h("h2", {}, `Cost to drive ${km}`),
        bar("Charging", r.chargeCost, "charge"),
        bar("Gas", r.gasCost, "gas"),
        tipping ? h("p", {}, tipping) : null),
      h("ul", { class: "recap" },
        recap("Car", car.name, "car"),
        recap("Charger", charger.name, "charger"),
        recap("Gas price", `${price(answers.gasPrice)} per L`, "gas")),
      h("details", {},
        h("summary", {}, "More details"),
        h("dl", {},
          fact("Time for a full charge", timeText(r.hours)),
          fact("Charging speed", `${plain(r.speed)} kW${charger.charger_kw > car.car_max_kw ? " (your car’s limit)" : ""}`),
          fact("Charging, per 100 km", money(r.chargePer100)),
          fact("Gas, per 100 km", money(r.gasPer100)),
          fact(`Filling the ${plain(car.fuel_tank_l)} L tank`, money(r.tankCost)),
          fact("Distance on a full tank", `${Math.round(r.tankRange)} km`))),
      h("button", { type: "button", class: "quiet start-over", onclick: startOver }, "Start over")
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
      return action === "add" ? carForm(null) : action === "edit" ? carForm(id) : carScreen();
    }
    if (area === "charger") {
      return action === "add" ? chargerForm(null) : action === "edit" ? chargerForm(id) : chargerScreen();
    }
    if (area === "gas") {
      return gasScreen();
    }
    return area === "result" ? resultScreen() : null;
  }

  function render() {
    const screen = screenFor(location.hash.replace(/^#\//, ""));
    if (!screen) {
      // An unknown page, or one that needs an earlier answer first.
      history.replaceState(null, "", "#/car");
      app.replaceChildren(...carScreen());
      return;
    }
    app.replaceChildren(...screen.filter(Boolean));
    window.scrollTo(0, 0);
    app.querySelector("h1").focus({ preventScroll: true });
  }

  document.getElementById("homeLink").addEventListener("click", (event) => {
    event.preventDefault();
    startOver();
  });
  window.addEventListener("hashchange", render);

  loadDefaults().then(() => {
    seed();
    render();
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("service-worker.js").catch(() => {});
  }
})();
