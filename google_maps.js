// Everything that talks to Google Maps. No page code in here.
//
// Google's terms (https://cloud.google.com/maps-platform/terms/maps-service-terms):
// - Its routes and addresses may not be kept, only place IDs. So a saved quote keeps
//   what the person typed, and the route is asked for again when it's opened.
// - They may not be shown on another company's map.
window.GoogleMaps = (function () {
  "use strict";

  // The key is never part of this website. Each person enters their own, and it stays
  // in their browser. It must not be added to any file here, or to exported files.
  const KEY = "tripTracker.googleMapsKey.v1";

  function key() {
    try {
      return localStorage.getItem(KEY) || "";
    } catch (_error) {
      return "";
    }
  }

  // An empty key removes it. Returns false if the browser wouldn't save it.
  function setKey(value) {
    try {
      if (value) {
        localStorage.setItem(KEY, value);
      } else {
        localStorage.removeItem(KEY);
      }
      return true;
    } catch (_error) {
      return false;
    }
  }

  // An error whose message can be shown as it is. aboutKey: entering a key may fix it.
  class MapsError extends Error {
    constructor(message, aboutKey = false) {
      super(message);
      this.aboutKey = aboutKey;
    }
  }

  const OFFLINE = "Couldn’t reach Google Maps. Check your connection and try again.";
  const NO_KEY = "Maps and quotes need a Google Maps key on this device.";
  const REFUSED = "Google Maps refused the key saved on this device.";

  let loading = null;
  let refused = false;
  let onrefused = () => {};
  window.gm_authFailure = () => {
    refused = true;
    onrefused(new MapsError(REFUSED, true));
  };

  function load() {
    if (window.google?.maps?.importLibrary) {
      return Promise.resolve();
    }
    if (!key()) {
      return Promise.reject(new MapsError(NO_KEY, true));
    }
    loading ??= new Promise((resolve, reject) => {
      window.googleMapsLoaded = resolve;
      const script = document.createElement("script");
      script.src = `https://maps.googleapis.com/maps/api/js?${new URLSearchParams({
        key: key(), v: "weekly", loading: "async", callback: "googleMapsLoaded"
      })}`;
      script.onerror = () => {
        script.remove();
        loading = null; // so it can be tried again
        reject(new MapsError(OFFLINE));
      };
      document.head.append(script);
    });
    return loading;
  }

  async function library(name) {
    await load();
    if (refused) {
      throw new MapsError(REFUSED, true);
    }
    return window.google.maps.importLibrary(name);
  }

  // Google's errors have a code, such as REQUEST_DENIED or OVER_QUERY_LIMIT.
  function explain(error) {
    if (error instanceof MapsError) {
      return error;
    }
    const code = `${error?.code ?? ""} ${error?.message ?? ""}`;
    if (/DENIED|API.?KEY|not authorized/i.test(code)) {
      return new MapsError(REFUSED, true);
    }
    if (/EXHAUSTED|OVER_|QUOTA/i.test(code)) {
      return new MapsError("This key has used up its Google Maps requests for now. Please try again tomorrow.");
    }
    return new MapsError(navigator.onLine ? "Google Maps couldn’t answer that. Please try again in a minute." : OFFLINE);
  }

  // ---------------------------------------------------------------- Addresses

  const withoutUnit = (text) => text
    .replace(/^\s*(?:(?:unit|suite|apt\.?|apartment)\s*#?|#)\s*\w+\s*[-,]?\s*/i, "")
    .replace(/^\s*\w+\s*-\s*(?=\d)/, "")
    .trim();

  // A street can be found without the house number, which could be far off.
  // Returns the number if it's missing from the match.
  function missingNumber(text, address) {
    const [, number] = withoutUnit(text).match(/^(\d+)[a-z]?\s+\S/i) || [];
    return number && !new RegExp(`\\b${number}\\b`).test(address) ? number : null;
  }

  function homeRegion() {
    try {
      return new Intl.Locale(navigator.language).region?.toLowerCase();
    } catch (_error) {
      return undefined;
    }
  }

  // near: prefer matches around this place. id: from an earlier quote, if any.
  async function place(text, id, near) {
    const { Geocoder } = await library("geocoding");
    const request = { address: text, region: homeRegion() };
    if (near) {
      const [lat, lng] = near;
      request.bounds = { south: lat - 1.5, north: lat + 1.5, west: lng - 2, east: lng + 2 };
    }
    let match;
    try {
      match = (await new Geocoder().geocode(id ? { placeId: id } : request)).results[0];
    } catch (error) {
      if (/ZERO_RESULTS|NOT_FOUND|INVALID_REQUEST/.test(`${error?.code} ${error?.message}`)) {
        if (id) {
          return place(text, null, near); // Google retires place IDs now and then
        }
      } else {
        throw explain(error);
      }
    }
    if (!match) {
      throw new MapsError(`Couldn’t find “${text}”. Check the spelling and include the city.`);
    }
    const number = missingNumber(text, match.formatted_address);
    if (number) {
      throw new MapsError(`Found the street for “${text}”, but not number ${number}, so the quote could be well off. Check the address, or enter a nearby corner.`);
    }
    return {
      id: match.place_id,
      address: match.formatted_address,
      spot: [match.geometry.location.lat(), match.geometry.location.lng()]
    };
  }

  // ---------------------------------------------------------------- Routes

  // Points are [latitude, longitude, 0], with a fourth value of 2 for the ferry parts.
  async function route(from, to) {
    const { Route } = await library("routes");
    const at = ([lat, lng]) => ({ lat, lng });
    let best;
    try {
      const { routes } = await Route.computeRoutes({
        origin: at(from.spot),
        destination: at(to.spot),
        travelMode: "DRIVING",
        routingPreference: "TRAFFIC_AWARE",
        polylineQuality: "HIGH_QUALITY",
        fields: ["path", "legs", "durationMillis", "distanceMeters"]
      });
      best = routes?.[0];
    } catch (error) {
      throw explain(error);
    }
    if (!best) {
      throw new MapsError("There’s no driving route between those two places.");
    }
    const points = [];
    for (const step of best.legs.flatMap((leg) => leg.steps)) {
      const ferry = /ferry/i.test(step.maneuver || "");
      step.path.forEach(({ lat, lng }, i) => {
        const last = points.at(-1);
        if (!last || last[0] !== lat || last[1] !== lng) {
          points.push(i && ferry ? [lat, lng, 0, 2] : [lat, lng, 0]);
        }
      });
    }
    if (points.length < 2 || best.distanceMeters < 20) {
      throw new MapsError("Those two addresses are the same place.");
    }
    return { points, ms: best.durationMillis };
  }

  // Both places and the route between them.
  async function directions({ from, to, fromId, toId }) {
    const start = await place(from, fromId);
    const end = await place(to, toId, start.spot);
    return { start, end, ...await route(start, end) };
  }

  // ---------------------------------------------------------------- Maps

  // lines: { spots, color, width, dashed, casing, onclick }. marks: { spot, text, color }.
  async function draw(box, lines, marks) {
    const { Map, Polyline, OverlayView } = await library("maps");
    const { LatLngBounds } = await library("core");
    if (!box.isConnected) {
      return; // moved to another screen before the map was ready
    }
    const map = new Map(box, {
      mapTypeControl: false, streetViewControl: false, fullscreenControl: false, cameraControl: false,
      zoomControl: true, clickableIcons: false, gestureHandling: "cooperative", maxZoom: 19
    });
    const bounds = new LatLngBounds();
    lines.forEach(({ spots, color, width, dashed, onclick }, i) => {
      const path = spots.map(([lat, lng]) => ({ lat, lng }));
      path.forEach((spot) => bounds.extend(spot));
      const line = new Polyline({
        map, path, strokeColor: color, strokeWeight: width, zIndex: i, clickable: Boolean(onclick),
        strokeOpacity: dashed ? 0 : 1,
        icons: dashed
          ? [{ icon: { path: "M 0,-1 0,1", strokeOpacity: 1, strokeColor: color, scale: width / 2 }, offset: "0", repeat: "13px" }]
          : []
      });
      if (onclick) {
        line.addListener("click", onclick);
      }
    });

    class Mark extends OverlayView {
      constructor({ spot: [lat, lng], text, color }) {
        super();
        this.spot = new window.google.maps.LatLng(lat, lng);
        this.node = document.createElement("div");
        this.node.className = "map-mark";
        this.node.style.setProperty("--mark", color);
        this.node.textContent = text;
      }

      onAdd() { this.getPanes().markerLayer.append(this.node); }

      draw() {
        const { x, y } = this.getProjection().fromLatLngToDivPixel(this.spot);
        this.node.style.left = `${x}px`;
        this.node.style.top = `${y}px`;
      }

      onRemove() { this.node.remove(); }
    }
    marks.forEach((mark) => new Mark(mark).setMap(map));
    map.fitBounds(bounds, 40);
  }

  return {
    key, setKey, directions, draw, missingNumber, MapsError, explain,
    whenRefused: (callback) => { onrefused = callback; }
  };
})();
