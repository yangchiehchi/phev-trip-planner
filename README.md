# Trip Tracker

Live page: https://yangchiehchi.github.io/trip-tracker/

This repository includes the original Bash calculator and a static PWA version that can be hosted on GitHub Pages.

## Run the PWA Locally

Serve the folder with any static web server:

```sh
python3 -m http.server 8000
```

Then open:

```text
http://localhost:8000/
```

The page is laid out like an iOS app: a floating tab bar (Garage, Quote, Track, Results, Settings), large titles, inset grouped lists and Apple's system colours, in light and dark mode. On iPhone the text follows the size chosen in Settings. It opens on the Track tab. The Garage lists every vehicle and charger, with a way to add more. A vehicle's page has its details and what it really uses, and works out its costs: for a plug-in hybrid, after two questions, one at a time (which charger, and the gas price), it shows whether charging or gas is cheaper.

A vehicle is a plug-in hybrid, a gas car or a motorcycle. A motorcycle is gas only, and is saved with `vehicle: "motorcycle"`; a car has no `vehicle`. Its fuel is asked on a drawing of the 8 bars most motorcycles show, lit up to the level, in place of the car's fuel gauge.

A gas car or motorcycle has no battery size, electric range or charging speed (all saved as 0), and needs no charger. Its page skips the charger question and shows what driving it costs: per 100 km, per km, a full tank and how far a tank goes, at what the car really uses once 3 drives with readings cover 15 km and agree with its rating to within half or double, and at its rating until then. Its drives ask only for the fuel level, on the fuel gauge alone, and their cost is all gas. A drive's trip from a gas-only car has `battery_kwh` 0, no charger, and a `battery_end` of 0 once there are readings at the end.

Cars (My Garage) and chargers are saved in the browser, on that device only. On the first visit they start with one car from `ev_gas_defaults.conf` and three chargers from `STARTER_CHARGERS` in `app.js`. Later changes to those defaults don't affect people who already have a garage.

The Track tab records a drive with the device's GPS between Start and Stop. The Results tab draws every recorded drive on a map, with the totals under it, and opens the list of drives from one row. Swipe a drive or quote left for Delete, which asks first. In the list, Select picks several drives, to delete them or give them a new car, charger or gas price together; each keeps its battery and fuel readings. Edit, on a drive, changes everything about it but its GPS route: its name (without one it shows its date), its start and end times, the car and charger, the prices and car details saved with it, and the battery and fuel readings. The route, and the distance measured from it, stay as recorded, so the start can't be moved after the first GPS position nor the end before the last. Until there is one, it shows made-up examples. Before and after each drive it asks for the battery level and the fuel level together, on one screen, under a drawing of the whole dial of the Mazda CX-90 PHEV as measured from photos of the car: its high voltage battery gauge on the left, with a mark every 10%, and its fuel gauge on the right, with a mark every eighth, each filled in purple up to the needle. Each has its own slider, which moves in whole percents, and − and + buttons that move by 0.1 kWh or 0.1 L, repeating while held, for matching the needle closely. The battery's percentage can also be tapped and typed exactly. When correcting a drive, a switch adds the readings at the end. From those it works out the kWh and litres used, the cost, and the economy in km/kWh and L/100 km. If a drive used both, the readings can't say how far each one took the car, so the distance is shared in proportion to the car's rated range and gas use. Without the readings after a drive, the cost is an estimate: electricity for as far as the battery would go by its rated range, and gas for the rest. Each car in My Garage keeps its average economy over every drive with readings, as total distance over total use. It's worked out again whenever a drive is added, corrected or deleted. Filling up during a drive isn't supported, because the gauge then can't show what was used. On the map, the electric part is green and the gas part is blue. The car, charger and prices are saved with the drive, so later edits don't change old estimates. Charging losses are not included. Drives are stored in the browser's IndexedDB (database `tripTracker`), not sent anywhere. The map comes from Google, which sees which area is being viewed. Location needs `https` or `localhost`, and phones pause it when the screen is locked or another app is in front.

The Quote tab estimates a drive before you take it, from two addresses and the battery level. Quotes are listed in Results, under Quotes. A saved quote keeps what was typed, Google's place IDs and the price. The route is asked for again when it's opened, because Google's terms don't allow keeping it.

Maps, addresses and routes come from Google Maps, which needs a key. **The key is never part of this website or repository.** Each person enters their own under Settings, and it stays in that browser. Without one, everything except maps and quotes still works. To make a key:

1. In Google Cloud, make a project with billing turned on, and enable the Maps JavaScript API, the Geocoding API and the Routes API.
2. Make an API key. Limit it to those three APIs, and to the websites `https://yangchiehchi.github.io/*` and `http://localhost:8000/*`.
3. On a paid account, give each API a daily limit that stays inside the free monthly amount, and set a budget alert.

Opening a quote uses two address lookups, one route and one map. Every other map uses one map.

The Settings tab saves the cars, chargers, last gas price, drives and quotes to a `.json` file and loads them back. Importing replaces the cars and chargers in the browser, after asking, and adds the drives and quotes to the ones already there. If saved data turns out to be damaged, the page keeps what it can read, says so, and leaves the original under `<key>.damaged` in local storage.

Opened in a browser tab, the page shows a bar at the top with an Install App button, which leads to steps for iPhone and Android, with pictures. Opened from the Home Screen, it doesn't. The version number is under Settings > About, which also checks the website for a newer one. If there is one, Update reloads the app without its saved offline copy. The data isn't touched. Reset App, at the bottom of Settings, deletes everything saved on that device (local storage keys starting `tripTracker` and the `tripTracker` database) after asking, and starts again as on a first visit. On iPhone, an installed web app keeps its own storage, apart from Safari, so the steps say to export and import the data.

The Results tab shows totals for all the drives: the electricity in kWh and what it cost, and the gas in L/100 km and what it cost. Drives with battery and fuel readings count what they really used. The rest count the estimate.

## Host on GitHub Pages

1. Push this folder to a GitHub repository.
2. In the repository, open `Settings > Pages`.
3. Choose `Deploy from a branch`.
4. Select the branch and the repository root.
5. Save the Pages settings.

GitHub Pages will serve `index.html` directly. The included `.nojekyll` file keeps the static assets unchanged.

## Run the Bash CLI

```sh
./ev_gas_compare.sh
```

Smoke tests:

```sh
bash -n ev_gas_compare.sh
printf 'q\n' | bash ./ev_gas_compare.sh
printf '6\n1\n\n\n\n\nq\n' | EV_GAS_CONFIG_DIR=/tmp/ev-gas-test bash ./ev_gas_compare.sh
```
