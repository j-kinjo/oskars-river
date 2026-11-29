# Oskar's River - 

T1D glycaemic companion — zenful void river with CGM integration.

## Project structure

```
river/
├── .github/
│   └── workflows/
│       └── deploy.yml      ← GitHub Actions: push to main → auto deploy
├── src/
│   ├── app.js              ← all app code (~144KB, no embedded data)
│   ├── style.css           ← all styles (~7KB)
│   └── index.template.html ← HTML shell (no inline data or script)
├── data/
│   ├── history.json        ← CGM history (267KB, committed to git)
│   └── foods.json          ← food database (65 items)
├── build.js                ← build script (inlines data → dist/index.html)
├── package.json
└── README.md
```

## How it works

`build.js` reads the template + app code + data files and produces a single
`dist/index.html` that GitHub Pages serves. The build is triggered automatically
by the GitHub Actions workflow on every push to `main`.

## Local development

```bash
node build.js          # build once → dist/index.html
open dist/index.html   # open in browser

# Or with live reload (requires npm i -g serve):
npm run dev
```

## Deploying manually

```bash
# Push any change to main and GitHub Actions deploys automatically
git add -A
git commit -m "your message"
git push origin main
# → workflow runs → dist/ deployed → live in ~30 seconds
```

## GitHub Pages setup (one-time)

1. Go to repo Settings → Pages
2. Source: **GitHub Actions** (not "Deploy from branch")
3. That's it — the workflow handles the rest

## Adding new CGM history

The `data/history.json` file is the committed historical record. New entries
logged via the app are stored in `localStorage` (`river_session`, `river_logged`)
and merged at runtime. A future Supabase migration will replace this.

## File size breakdown

| File | Size | Notes |
|------|------|-------|
| `src/app.js` | ~144KB | Pure app code, no data |
| `src/style.css` | ~7KB | All styles |
| `data/history.json` | ~267KB | 5108 CGM readings (17 Mar–27 Mar) |
| `data/foods.json` | ~7KB | 65 food items |
| **dist/index.html** | **~495KB** | Final single file (inline build) |

## School app (TA phone) — `school/`

A simple companion for the teaching assistant, served at `<site>/school/`.
`build.js` inlines `school/index.html` + `school.css` + `school.js` into
`dist/school/index.html`.

- Big BG (CGM, or the latest finger prick), IOB / COB and a small river line
  (last 3h + 1h rough forecast, insulin tide from the top, carbs from below).
- Tiles: **Finger prick**, **Break snack**, **Jelly beans?** (pre-lunch check),
  **Lunch** (pre-packed from home), **Low / hypo**.
- Dose advice uses the same maths as the River app (time-of-day I:C / ISF /
  target from the latest `therapy_history` row, IOB offset, 0.5u rounding,
  same eat-wait rule) and starts a countdown to "time to eat".
- Orb menu (✦): new snack / food / hypo item (merged into the shared
  `food_library`), pack lunch, settings, call parent.
- Lunch is stored in `library` as `school_lunch_YYYY-MM-DD`; school settings
  as `school_settings`. Pack it from the River orb menu → **school**, or from
  the school app's orb menu.
- TA phone setup: River orb menu → **school** → *TA phone setup link* (contains
  the Nightscout URL + token). Open it on the TA's phone, then
  Share → **Add to Home Screen** for the "Oskar School" icon.

## Offline / no signal

Both apps work with no signal:

- `sw.js` (service worker) caches the app files so they open offline;
  network-first, so updates still arrive when online.
- River: any Supabase write that fails for lack of signal is kept in the
  `river_outbox` (localStorage) and replayed in order on reconnect / every
  sync. The sync indicator shows `⇡N` while changes are waiting. Therapy
  settings are cached locally so offline dose advice uses the real ratios.
- School: every entry is saved on the phone first and sent from its own
  outbox when there is signal; the header shows what is still waiting.
