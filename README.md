# OSM2LowPoly

> This project was fully vibe-coded with Antigravity and Claude to use up some leftover weekly usage. Fully experimental.

Ride a scooter through any real place on Earth. Type a place name or coordinates and the game builds a
1 km × 1 km playable world from open data: real terrain height, every OpenStreetMap road, building,
park, beach and cafe, the coastline and sea, and satellite imagery, then fills it with traffic,
pedestrians and sound. It runs in the browser with [three.js](https://threejs.org).

![Güngören, Istanbul: a street at rider height](docs/screenshots/07_gungoren_street.jpg)

---

## Real place vs. game

Left: real satellite imagery of the area. Right: the same square rendered straight down from the game, without the retro filter.
Nothing is hand-placed: roads, buildings, roundabouts, parks and the pool all come from OpenStreetMap at
their real positions. Real roofs vary more in colour than the game's.

![Ataşehir: satellite vs. game](docs/screenshots/cmp_atasehir.jpg)

![Güngören: satellite vs. game](docs/screenshots/cmp_gungoren.jpg)

The same idea from the player's point of view: the in-game City View at Yıldız Technical University, next to
the satellite image of that area turned to face the same way as the camera.

![Yıldız Technical University: satellite vs. in-game City View](docs/screenshots/cmp_ytu.jpg)

---

## Gallery

All shots are straight from the game at its retro look: rendered at 35% resolution and stretched, with
dithering, film grain and vignette, on High detail.

### Marmaris

The seafront road with the bay on one side and traffic on the other, beach clubs with parasols and sunbeds
on the sand (from OSM beaches), and the harbour from above with the lighthouse on its breakwater.

![Marmaris seafront](docs/screenshots/04_marmaris_seafront.jpg)

| | |
|---|---|
| ![Marmaris beach clubs](docs/screenshots/05_marmaris_beach.jpg) | ![Marmaris harbour from above](docs/screenshots/06_marmaris_aerial.jpg) |

### Güngören, Istanbul

Dense apartment blocks along straight streets, at ground level and from City View.

| | |
|---|---|
| ![Güngören street](docs/screenshots/07_gungoren_street.jpg) | ![Güngören from above](docs/screenshots/08_gungoren_aerial.jpg) |

### Yıldız Technical University, Davutpaşa campus

Faculty buildings, campus roads with traffic and crosswalks, and the green campus grounds.

| | |
|---|---|
| ![YTU campus from above](docs/screenshots/09_ytu_aerial.jpg) | ![YTU faculty buildings](docs/screenshots/10_ytu_campus_road.jpg) |

### Kadıköy, Istanbul

Every OSM cafe, restaurant and bar gets a street terrace with tables, parasols and seated guests who chat,
look around and gesture; their real names appear on the shop signs. Kadıköy has over 500 of them.

![Kadıköy cafe terraces](docs/screenshots/11_kadikoy_cafe_terraces.jpg)

### Ataşehir, Istanbul

The residential towers and offices around the finance district, from City View.

![Ataşehir from above](docs/screenshots/12_atasehir_user_scene.jpg)

---

## What's in the world

- **Terrain and sea**: real elevation tiles; OSM coastlines decide land and sea, and the sea sits at real sea level.
- **Roads**: every OSM road with lanes, markings, sidewalks, crosswalks and roundabouts. Untagged residential
  streets are narrowed to fit the gap between buildings; divided roads get medians without sidewalks.
- **Buildings**: OSM footprints and heights with varied styles, shopfronts with real shop names, and garden
  walls (plaster, metal gates) around small houses.
- **Traffic**: NPC cars drive random routes at the posted speed limit (or a sensible default by road type and
  urban/rural area), reserve junctions, keep their distance, overtake on multi-lane roads and never crash
  into each other. Left-hand traffic in countries that drive on the left.
- **People**: pedestrians walk sidewalks and cross at crosswalks, waiting for traffic; seated guests at cafes.
- **Beaches and cafes**: beach clubs on OSM beaches; terraces at every cafe, restaurant and bar.
- **Sound**: scooter engine, nearby car engines and tyres, wind, sea surf, birds, crowd murmur, cafe clinks,
  crashes, and background music.
- **Day and night**: time-of-day presets and an automatic cycle, with lit windows and headlights at night.

## Riding

- **Boost meter** (100 points): earn 10 per second by wheeling, spend 20 per second by ducking.
- **Wheelie** (Q): balance the front wheel; past about 70° you loop out and crash. Steering is limited and
  the bike is 30% narrower while wheeling.
- **Boost** (Shift): the rider ducks, acceleration doubles, top speed rises by 30 km/h and the field of view
  widens to 90°.
- **Crashes**: any hit that changes your speed by more than 20 km/h throws you off. Rider and bike ragdoll;
  walk back to the bike and press F to pick it up.

## Controls

| Key | Action |
| --- | --- |
| W A S D | Ride / walk |
| Mouse | Look around (click the view first) |
| Q | Wheelie |
| Shift | Boost (riding) / sprint (on foot) |
| Space | Drift / jump |
| F | Get off / on the scooter, pick it up after a crash |
| C | Cycle camera |
| V | First person |
| B | City View (aerial) |
| L | Headlights |
| T | Traffic density (off, light, normal, heavy) |
| M | Music on/off |
| R | Reset the scooter onto the road |
| Esc | Pause |

The ⚙ Menu holds quick spots, time of day, satellite layers, detail level, render resolution, the retro
filter, sound and music switches, and the local map cache.

## Running it

```bash
npm install
npm run dev
```

Then open the printed local address (usually http://localhost:5173) and search for a place.
`npm run build` makes a production build in `dist/`.

Background music is optional: put any MP3 named `song.mp3` in the project folder and it plays on loop (and is
copied into builds). Without it the game runs normally with sound effects only.

Map data downloads take 10 to 60 seconds for a new place, and the public OpenStreetMap servers sometimes
refuse busy periods. If that happens the game falls back to a small demo city; try again a little later.
Places you have visited are cached in the browser and load in seconds.

## Data and credits

- Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors (ODbL), via the Overpass API.
- Satellite imagery: Esri World Imagery (Esri, Maxar, Earthstar Geographics, and the GIS User Community).
- Elevation: Terrarium tiles from the AWS Terrain Tiles open dataset.
