# Cruise

Plan a car cruise: the organiser draws a route on a real street map, drops stops along it, and shares a
link. Everyone who joins shows up live on the map. The screen is kept awake while the app is open.

No dependencies. Needs Node 18 or newer.

## Run it on your computer

    node server.js
    # open http://localhost:3000

GPS works on `localhost`. To try it on a phone you need HTTPS (browsers only allow GPS and
screen-wake on secure pages). Quick way: a tunnel.

    npx cloudflared tunnel --url http://localhost:3000     # or: ngrok http 3000

Open the https link it prints on your phone.

## Put it online (so friends can join)

Any host that runs Node and gives you HTTPS works. Easiest options:

- **Render**: New > Web Service > connect this folder from GitHub. Build command: leave empty.
  Start command: `node server.js`.
- **Railway** or **Fly.io**: deploy the folder (a Dockerfile is included).
- **Your own server**: `node server.js` behind Caddy or nginx for HTTPS.

Notes:
- Cruises are held in memory and forgotten after 48 hours idle. To keep routes across restarts, set
  `DATA_FILE=/some/persistent/path/cruises.json` (needs a persistent disk on the host).
- Photos are held in server memory only (up to 80 per cruise, about 40 MB) and are lost when the server
  restarts or the cruise expires. Anyone with the cruise code can add photos; the organiser can remove them.
- Run a single instance. Live state is in that one process.
- Free hosting tiers often sleep when idle, so the first open can take ~30 seconds.

## Running a big cruise (100+ cars)

Live updates are compact (only cars that moved are sent, and parked phones check in less often), so a
phone downloads roughly 2 KB/s with 120 cars. Simulated tests with 250 cars ran smoothly on one small
server. For a big event:

- Use a paid host plan on the day. Free plans sleep when idle and have very little CPU.
- Don't rely on OpenStreetMap's free tile server for a crowd. Get a key from a tile provider (MapTiler,
  Stadia, Thunderforest) and put its URL in `public/config.js` (`tileUrl`).
- Road snapping and "get me to the route" use a free public routing server meant for light use. Drawing
  the route is fine. If many people far from the route press Start at once, host your own OSRM or use an
  OSRM-compatible service and set `osrmUrl`.
- Name tags on other drivers hide when the map is zoomed out, so a large convoy stays readable.
- Do a test run with a handful of people first.

## Accounts, saved routes and Discover

People can create an account with an email and password (**Profile > Sign in or create account**).

- **Sign-in**: passwords are never stored. The server keeps a salted scrypt hash, signs people in with a
  secure cookie (HttpOnly, SameSite, Secure over https), limits repeated wrong passwords, and lets people
  delete their account (and everything they saved) themselves.
- **My routes** (home screen): save a route from a cruise (**Save to my routes**), or you're asked when you
  finish driving one. Name it, rename it, delete it, and use it to start a new cruise on any phone. A saved
  route is the route you planned and drove, not a GPS recording of your drive.
- **Public routes**: tick "Public" and people near the route's start can find it. A route's popularity is how
  many different signed-in drivers have used it.
- **Discover** (home screen): search an area (or tap **Near me**) to see cruises starting nearby and the most
  used public routes around that place, within 10 to 250 km.
- **List a cruise**: the organiser (signed in) ticks "List this cruise" in the Share tab. Anyone nearby can then
  see its name, start area, date and meet time and join it with the code, so only list cruises you're happy
  for anyone to join. Up to 3 listed cruises per account at a time.
- Limits: 30 saved routes and 15 public routes per account.

**Keeping accounts between updates**: accounts and routes are saved in the file named by the `DB_FILE`
setting. If it isn't set, they live in memory and are wiped whenever the server restarts or updates (the
sign-up screen warns about this). On a host with a persistent disk, attach the disk (for example at `/data`)
and set `DB_FILE=/data/cruise-db.json`. Free hosting plans usually don't have a persistent disk.

Not included yet: email verification and "forgot password" emails (these need an email-sending service).
Because you're holding people's emails, tell them what you keep and add a short privacy note to wherever you
share the app.

## Install on a phone

Open the site, then:
- iPhone: Share > Add to Home Screen.
- Android: browser menu > Install app / Add to Home screen.

It then opens full screen like a normal app.

## The map

The main map is OpenFreeMap (free, no key or account, drawn by the phone with MapLibre). It has no
uptime guarantee, so the app watches it: if the map code can't run on a phone, or the map doesn't load
within about 12 seconds, or tiles keep failing, it switches to a plain raster map (`tileUrl` in
`public/config.js`, OpenStreetMap by default) and shows "Using the backup map". For a stronger backup, paste
a Stadia or MapTiler tile URL into `tileUrl`. MapLibre and its Leaflet plugin load from a CDN at pinned
versions (see `public/index.html`).

## Settings (public/config.js)

- `vectorStyle`: the main OpenFreeMap style (set it to empty to always use the raster map).
- `tileUrl`: the backup raster map. OpenStreetMap's own server is fine for testing and small groups; for a
  busy public app use a provider with a key (MapTiler, Stadia, Thunderforest) and paste its URL.
- `geocodeUrl`: place search (Nominatim-style). The public server is for light use only.
- `units`: `auto`, `metric` or `imperial` for voice and distances.
- `osrmUrl`: road snapping and turn directions. The public demo server is for light use; host your own OSRM or use an
  OSRM-compatible service for heavy use. Turn "Roads" off in the app to draw straight lines.

## How it works

- `server.js`: serves `public/`, stores cruises, pushes route and car positions with Server-Sent Events.
- `public/app.js`: the app (Leaflet map, route drawing, live cars, wake lock).
- **Place search**: the magnifier button opens a side drawer. Search for a place (cafe, beach, address),
  tap a result to see it on the map, and the organiser can add it as a stop or a route point.
- **Start route (voice guidance)**: anyone can press **Start route** to drive the route. It speaks turn
  instructions like a maps app ("In 500 metres, turn left onto Beach Road"), announces stops and the finish,
  shows the next turn, distance left and arrival time, follows you on the map, and recalculates if you leave
  the route. If you're away from the route it first guides you to the start. **Muted** turns the voice off.
  Turn directions come from the road-snapping service, so the organiser needs **Roads: On** when drawing.
  For a route drawn earlier, the organiser taps **Add turn directions for voice guidance** in the Route tab.
  Units follow the phone (miles in the US, otherwise km); set `units` in `public/config.js` to force one.
  Set it up before you drive, use a phone mount, and keep the phone volume up (voice plays like any other
  audio, so it normally comes through the car speakers if the phone is connected by Bluetooth or cable).
- **Always follows you while driving**: when you start a route, or whenever you're moving at about 18 km/h
  or faster, the map keeps your car centred (lower on screen during a route, so you see the road ahead).
  There's no switch for it. It stays on through traffic lights and stops about a minute after you stop
  moving, so you can pan the map freely when you're parked. Pinch to zoom and it keeps your zoom level.
- **Profile**: tap your name card on the home screen to set your name, your car (for example "2019 Subaru
  WRX") and your marker colour. Other drivers see your car in the People tab and when they tap your marker
  on the map. There are no accounts: the profile is saved on that phone, so it has to be set up again on a
  new phone or browser.
- **Recent routes**: routes you organise or join are saved on your phone (the last 10, after you've left the
  cruise or the route has been stable for about 30 seconds). On the home screen, **Use** starts a new cruise
  with that route, including its turn directions. Delete one with the cross. They are not synced between
  devices and are lost if you clear the browser's data.
- **Nearby places** (magnifier button, **Nearby** tab): popular and nice places within 10 km, each with a
  photo, a short description and how far it is from you (or from the map centre). Switch between **Popular**
  and **Nearest**. The organiser can add a place as a stop or a route point; everyone can tap **Show**. Places,
  photos and descriptions come from Wikipedia (English, CC BY-SA, linked on each card), so only places that
  have a Wikipedia article and a photo appear, and "popular" means most read on Wikipedia in the last month.
- **Info**: the organiser sets the date, meet time, end time and details (parking, rules, what to bring).
  Everyone sees it live, and people who join a cruise with details set land on it first. Times are shown
  as entered (local time), so they suit a cruise where everyone is in the same area.
- **Photos**: everyone can add photos from the Photos tab ("Take photo" opens the camera, "Choose photos" opens the library). Photos taken just now are pinned on the map where
  they were taken. The person who added a photo can delete it, and so can the organiser.
- The organiser gets a secret key when they start a cruise (stored on their device). Only that key can
  change the route. Joiners can only watch and share their own position.
- Anyone with the code can join. There are no accounts.
