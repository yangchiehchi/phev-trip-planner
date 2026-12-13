// Turns two addresses into a driving route, using free OpenStreetMap-based services.
// No page code in here: app.js asks for the addresses and shows the quote.
//
// Rules these services set, which this file must keep to:
// - addresses: https://operations.osmfoundation.org/policies/nominatim/
//   At most 1 lookup a second across everyone using the page, only when someone
//   presses the button (never while typing), results reused, and credit shown.
// - routes: https://github.com/Project-OSRM/osrm-backend/wiki/Api-usage-policy
//   Light use only, with credit. No guarantee that it stays available.
window.Quote = (function () {
  "use strict";

  // The only place to change if a service has to be switched.
  const ADDRESS_SERVICE = "https://nominatim.openstreetmap.org/search";
  const ROUTE_SERVICE = "https://router.project-osrm.org/route/v1/driving";
  const LOOKUP_GAP_MS = 1100;
  const NEARBY_DEGREES = 1.5; // prefer matches within about 150 km

  // An error whose message can be shown as it is.
  class QuoteError extends Error {}

  const found = new Map();
  let nextLookup = 0;

  async function ask(url) {
    let response;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(20000) });
    } catch (error) {
      throw new QuoteError(error.name === "TimeoutError"
        ? "The map service is taking too long. Please try again in a minute."
        : "Couldn’t reach the map service. Check your connection and try again.");
    }
    // The route service explains "no route" with a 400 and a message.
    const data = await response.json().catch(() => null);
    if (!data || (!response.ok && !data.code)) {
      throw new QuoteError("The map service is busy or not working right now. Please try again later.");
    }
    return data;
  }

  async function lookUp(text, near) {
    const wait = nextLookup - Date.now();
    nextLookup = Math.max(Date.now(), nextLookup) + LOOKUP_GAP_MS;
    if (wait > 0) {
      await new Promise((resolve) => { setTimeout(resolve, wait); });
    }
    const query = new URLSearchParams({ q: text, format: "jsonv2", limit: "1" });
    if (near) {
      // Rounded, so it only says which region to prefer.
      const [lat, lon] = near.map(Math.round);
      query.set("viewbox", [lon - NEARBY_DEGREES, lat + NEARBY_DEGREES, lon + NEARBY_DEGREES, lat - NEARBY_DEGREES].join());
    }
    const [match] = await ask(`${ADDRESS_SERVICE}?${query}`);
    const spot = match && [Number(match.lat), Number(match.lon)];
    return spot && spot.every(Number.isFinite) ? { name: String(match.display_name).slice(0, 300), spot } : null;
  }

  // "#305 - 4500 Kingsway" and "Unit 5, 4500 Kingsway" aren't understood, the building is.
  const withoutUnit = (text) => text
    .replace(/^\s*(?:(?:unit|suite|apt\.?|apartment)\s*#?|#)\s*\w+\s*[-,]?\s*/i, "")
    .replace(/^\s*\w+\s*-\s*(?=\d)/, "")
    .replace(/,?\s*\b(?:unit|suite|apt\.?|apartment)\s*#?\s*\w+(?=,|$)|,?\s*#\s*\w+(?=,|$)/i, "")
    .trim();

  // The lookup quietly answers with any spot on the street when it doesn't know the
  // house number, which can be far off. Returns the number if it's missing from the match.
  function missingNumber(text, name) {
    const [, number] = withoutUnit(text).match(/^(\d+)[a-z]?\s+\S/i) || [];
    return number && !new RegExp(`\\b${number}\\b`).test(name) ? number : null;
  }

  // near: [latitude, longitude] to prefer, if known.
  async function place(text, near) {
    const key = `${text.toLowerCase()}|${near ? near.map(Math.round) : ""}`;
    if (!found.has(key)) {
      const building = withoutUnit(text);
      const match = await lookUp(text, near) || (building && building !== text ? await lookUp(building, near) : null);
      if (!match) {
        throw new QuoteError(`Couldn’t find “${text}”. Check the spelling and include the city.`);
      }
      const number = missingNumber(text, match.name);
      if (number) {
        throw new QuoteError(`Found the street for “${text}”, but not number ${number}, so the quote could be well off. Enter the nearest street corner, or a landmark close by.`);
      }
      found.set(key, match);
    }
    return found.get(key);
  }

  // Points are [latitude, longitude, 0], with a fourth value of 2 for the ferry parts.
  async function route(from, to) {
    const spots = [from, to].map(([lat, lon]) => `${lon.toFixed(5)},${lat.toFixed(5)}`).join(";");
    const data = await ask(`${ROUTE_SERVICE}/${spots}?overview=false&steps=true&geometries=geojson`);
    const best = data.code === "Ok" ? data.routes?.[0] : null;
    if (!best) {
      throw new QuoteError("There’s no driving route between those two places.");
    }
    const points = [];
    for (const step of best.legs[0].steps) {
      step.geometry.coordinates.forEach(([lon, lat], i) => {
        const last = points.at(-1);
        const point = [Number(lat.toFixed(5)), Number(lon.toFixed(5)), 0];
        if (last && last[0] === point[0] && last[1] === point[1]) {
          return;
        }
        if (i && step.mode === "ferry") {
          point.push(2);
        }
        points.push(point);
      });
    }
    if (points.length < 2 || best.distance < 20) {
      throw new QuoteError("Those two addresses are the same place.");
    }
    return { points, seconds: best.duration };
  }

  return { place, route, missingNumber, QuoteError };
})();
