# Repository Guidelines

## Project Structure & Module Organization

Trip Tracker (formerly PHEV Trip Planner, and before that EV_GAS_COMPARE): a web page for planning, tracking and pricing trips in a plug-in hybrid, plus the original Bash calculator. Storage names start with `tripTracker`. Until version 2.10.0 they started with `evGas`, and `app.js` and `drives.js` move anything still saved under those names when the page opens: keep that code, or people who haven't opened the page since would lose their data. The `ev-gas-calculator` tag in export files keeps the old name on purpose, so files from every version and from the iOS and Android apps still import.

- `ev_gas_compare.sh` is the interactive CLI application.
- `ev_gas_defaults.conf` stores startup defaults, including gas price, fuel economy, battery size, EV range, charger speed, and billing mode.
- `ev_gas_configs/` is created at runtime for saved user configurations. Saved files use the same `key=value` format as the defaults file.
- `AGENTS.md` documents contributor and agent expectations.

- `index.html`, `app.js` and `styles.css` are the web version: a three-question quiz, then the answer. Show one question per screen and keep extra numbers under "More details".
- `drives.js` records and stores GPS drives, with no page code in it. `app.js` draws the Track and Results screens.
- `google_maps.js` is the only file that talks to Google. Read the terms noted at its top first: routes and addresses must not be saved or exported, and no other map may be shown alongside. Never put a Google Maps key in this repository, which is public: people enter their own on the page, and it must stay out of exports.
- `examples.js` has made-up drives for the Results tab, shown only until a real one is recorded.
- `service-worker.js` keeps copies for offline use. If you rename a file or change its `?v=` number, update `APP_SHELL` there too.
- `install/` has the pictures for the install instructions: simplified drawings of Safari and Chrome, not real screenshots.
- `APP_VERSION` at the top of `app.js` is shown under Settings > About. Raise it with each change that goes to `main`: phones only offer an update when the live number is higher. Settings reads it from the live `app.js`, so keep it on one line as `const APP_VERSION = "x.y.z";`.

Keep the project flat unless the script grows enough to justify splitting helpers or tests into separate directories.

## Build, Test, and Development Commands

- `./ev_gas_compare.sh` runs the interactive calculator.
- `bash -n ev_gas_compare.sh` checks Bash syntax without executing the script.
- `printf 'q\n' | bash ./ev_gas_compare.sh` smoke-tests startup and immediate quit behavior.
- `printf '6\n1\n\n\n\n\nq\n' | bash ./ev_gas_compare.sh` smoke-tests the gas price sensitivity table.
- `shellcheck ev_gas_compare.sh` should be run when ShellCheck is installed.

There is no build step and no package manager requirement.

## Coding Style & Naming Conventions

Use Bash with two-space indentation inside functions and control blocks. Quote variable expansions unless intentionally using word splitting. Keep numeric calculations in `awk`, since Bash does not handle decimals safely. Use lowercase snake_case for variables and functions, for example `load_config_file` and `charge_rate_kwh`.

Config files should stay simple: one `key=value` pair per line, optional comments beginning with `#`, and no shell code execution.

## Testing Guidelines

There is no formal test framework. For every behavior change, run `bash -n` and at least one non-interactive smoke test using `printf` input. Test menu paths that were touched, especially save/load, preset loading, defaults reset, and sensitivity tables. Use `EV_GAS_CONFIG_DIR=/tmp/...` when testing saved configurations so local user profiles are not overwritten.

## Commit & Pull Request Guidelines

Use short imperative commit messages, such as `Add saved configuration support`. Work on the `dev` branch: `main` is published as the live page.

Pull requests should summarize the user-visible change, list manual test commands and results, and mention any changes to config file fields or menu numbering.

## Agent-Specific Instructions

Do not overwrite user-created saved configs in `ev_gas_configs/` unless explicitly asked. Keep changes focused on the calculator and its config format, and preserve existing defaults unless the user requests new defaults.
