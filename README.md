# EV vs Gas Calculator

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

The page asks three questions, one at a time: which car, which charger, and the gas price. Then it shows which is cheaper. Nothing is compared until a car is picked.

Cars (My Garage) and chargers are saved in the browser, on that device only. On the first visit they start with one car from `ev_gas_defaults.conf` and three chargers from `STARTER_CHARGERS` in `app.js`. Later changes to those defaults don't affect people who already have a garage.

"Back up or restore", under My Garage, saves the cars, chargers and last gas price to a `.json` file and loads them back. Restoring replaces what's in the browser, after asking. If saved data turns out to be damaged, the page keeps what it can read, says so, and leaves the original under `<key>.damaged` in local storage.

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
