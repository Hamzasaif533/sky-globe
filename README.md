# Sky Tracker

A personal live flight map, similar in idea to a flight-tracking app, built only on free data.

## Run it on your PC

```
node server.js
```

Then open http://localhost:8080 (on your phone too, using your PC's local IP, when both are on the same Wi-Fi).

## Files

- `www/` is the app itself (`index.html`, `style.css`, `app.js`). This folder will go into the APK.
- `server.js` is for browser testing only. It serves `www/` and passes API calls through, because the flight APIs block direct browser calls (no CORS).

## Data sources (free, no key)

- **OpenSky Network** (whole world in one call, free account): used when zoomed out. Keys go in `config.local.js` (not in `www/`); the server logs in for the browser. Each world call costs 4 of the 4,000 daily credits, about 1 MB.
- **adsb.fi open data** (main source when zoomed in): live aircraft, limited to 1 request per second. The app spaces its calls to respect that.
- **adsb.lol** (backup): about 500 requests a day per IP, so it's only used when adsb.fi fails.
- **planespotters.net**: aircraft photos (by hex, then by registration).
- **Wikipedia**: a photo of the aircraft type when there's no photo of the exact plane (labelled "Same type, not this aircraft").
- Map: a dotted 3D globe drawn with d3 from the free world-atlas land shapes (no map tiles needed).

## Features

- Whole world on the globe (about 8,000 aircraft) in one call; zoom in for live detail every 5 s.
- Colours: red aircraft, **yellow military** (adsb.fi's worldwide military feed, refreshed each minute), grey on the ground, control-tower badges for airports.
- Military aircraft get icons shaped like the real type when close up: fighter, delta, trainer, four-engine heavy, AWACS with radome, twin jet, four- and two-engine props, helicopter, tandem-rotor, tilt-rotor, drone and flying wing.
- No labels on the map: tap a plane or airport for its details.
- Filters (funnel button): all / military / helicopters, airline, aircraft type and an altitude range. A red dot on the button shows a filter is on. Aircraft type only works for planes near where you're looking, since the worldwide feed has no types.
- Live stats (tap the bar at the bottom): in view, worldwide, military, emergencies, altitude mix, top airlines and aircraft types (tap to filter), busiest airports (tap to open), and records (highest, fastest, climbing fastest).
- Timeline (clock button above the zoom buttons): replay the whole map for the last hour (OpenSky only keeps 1 hour). Play, pause, 30/60/120x speed, or drag to any time; planes glide between 2-minute snapshots. Each snapshot costs 4 OpenSky credits (a full hour is about 120 of the 4,000 daily). Live updates pause during replay; "Live" goes back.
- Recent emergencies (options menu, or the Emergencies tile in stats): every 7700/7600/7500 worldwide from adsb.fi, checked each minute, kept on the phone for 48 hours. Tap one for its timeline (code set, started descending, below 10,000 ft, on the ground, code cleared, last seen) and to show it on the map.
- Safety records and incidents (in each plane's details, tap to open): links to this exact aircraft's records on Aviation Safety Network and Aviation Herald (by registration), the FAA registry and FAA service difficulty reports for US (N-) aircraft, and recent incidents for its type. Also shows Wikipedia's "Accidents and incidents" summary and latest events for the aircraft type.
- More stats: averages (altitude, speed, share with a known type), flight phase (climbing/cruising/descending), aircraft size, country of registration (from the aircraft's ICAO address), flying now by world region, military by country, and a worldwide traffic graph for the last 24 hours (recorded while the app is open).
- Light, dark or automatic (follows the phone) theme in the options menu.
- Airports (about 3,300 bigger airports from OurAirports, downloaded once and kept for 30 days). Tap one for arrivals, departures and planes on the ground nearby.
- Flight panel: photo, airline, route with progress and estimated arrival (checked against where the plane actually took off), live tiles (altitude, climb rate, speeds, Mach, wind, outside temperature, autopilot altitude, squawk), altitude graph and flight path from take-off.
- Emergency alerts (squawk 7500/7600/7700 or the transponder's emergency flag, from adsb.fi only) with a pulsing ring on the map. The flight panel explains each code in plain words (emergency, radio failure, hijack, low fuel, medical), and tapping the Squawk tile explains any code. An Emergency details box shows when it started, altitude and speed change since then, whether it is climbing or descending, the 3 nearest airports with distance and time, and what usually happens next.
- Animations: intro swing of the globe, sheet slide-up with staggered tiles, numbers that roll, route bar and plane gliding to position, path drawing itself in, altitude graph drawing, new planes fading in. All off in battery saver or when the phone's "reduce motion" setting is on.

Extra data sources: **adsbdb.com** (routes, airlines, aircraft type and owner; free, no key) and **OurAirports** (airport list).

## How it stays fast

- The globe is drawn with WebGL: the dots are cached once as 3D points and the graphics chip turns them each frame. If WebGL is missing it falls back to Canvas (`?renderer=canvas` forces this).
- Plane icons are pre-drawn images (sprites), and are only stamped, not redrawn, each frame.
- Nothing is drawn when nothing moves; the countdown ring and selected-plane pulse are CSS animations.
- Data: refresh rate depends on zoom; a big jump loads the centre plus 6 surrounding circles at once, and loading starts as soon as a fly-to begins. Planes are trimmed to the fields the app uses, responses are gzipped, and the last view is saved so the next start shows planes instantly.
- Battery saver (in the options menu) halves refresh rates, turns off spin and inertia, and redraws less often.

## Tests

With the server running, open the app and run in the browser console:

```
await import('/tests/perf-test.js'); await __T.fps()
```

Other tests: `__T.startup()`, `__T.idle()`, `__T.relocation()`, `__T.relocationGlobe()`, `__T.data(ppd, seconds)`, `__T.functional()`. Results before and after the speed work are in `tests/results-before.json` and `tests/results-after.json`.

## Android app (APK)

GitHub builds the APK on every push to `main` (`.github/workflows/android.yml`) and publishes it under **Releases**. To install it, open the latest release on your phone, download `SkyGlobe-0.1.N.apk`, open it, and allow installing from that source if Android asks. Newer builds install over older ones because every build is signed with the same key (`android/app/ci-debug.keystore`).

- `www/` is wrapped with Capacitor 9 (`capacitor.config.json`). `CapacitorHttp` makes the app's web requests native, so no proxy server is needed on the phone.
- OpenSky login: the build writes `www/config.js` from two repository secrets, `OPENSKY_CLIENT_ID` and `OPENSKY_CLIENT_SECRET` (Settings > Secrets and variables > Actions). The app then logs in itself. Without them the APK still works, but uses adsb.fi only (no whole-world view or timeline). Note: anyone with the APK can read these keys out of it.
- The Android Back button closes the open panel, then goes to the home screen.
- App icon and splash screen: `python tools/make-icons.py`.
- Building on your own PC instead needs JDK 21 and the Android SDK: `npm ci`, `npx cap sync android`, then `cd android` and `gradlew assembleDebug`.
