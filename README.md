# marquee-content

Featured lists and the release calendar for the Bacon iOS app, served by
Vercel at `https://marquee-content.vercel.app` (project `marquee-content`;
every push to `main` deploys). GitHub Pages also still serves the repo for
older app builds.

- **`featured.json`**: the lists the app shows. Served at
  `https://marquee-content.vercel.app/featured.json`.
- **`bacon.json`**: the Bacon number index: Kevin Bacon's movies, everyone
  in them, and every movie those people acted in, so the app can place
  anyone within two steps of him without extra TMDB requests. Rebuilt weekly
  by `.github/workflows/bacon.yml` (`scripts/build-bacon.mjs`, about 2,700
  TMDB requests; run it locally with `TMDB_ACCESS_TOKEN=… node
  scripts/build-bacon.mjs`).
- **`admin/`**: a small web app for editing it. Open
  `https://chadpredovich.github.io/marquee-content/admin/`.

Changes go live in the app within about 10 minutes of publishing (Pages deploy
plus GitHub's 10-minute cache). The app checks at launch and whenever it comes
back to the foreground, and keeps the last copy for offline use.

## Admin setup (once per browser)

1. Create a **fine-grained personal access token** at
   GitHub → Settings → Developer settings → Fine-grained tokens:
   - Repository access: **Only select repositories → marquee-content**
   - Permissions: **Contents → Read and write** (nothing else)
2. Open the admin, tap **Settings**, and paste the GitHub token and your TMDB
   API Read Access Token. They're stored only in that browser's local storage.

Without a GitHub token the admin opens read-only.

## featured.json format

```json
{
  "version": 1,
  "lists": [
    {
      "id": "road-to-doomsday",          // lowercase-with-dashes, unique, stable
      "title": "Road to Doomsday",
      "subtitle": "The Avengers saga so far",   // optional
      "startDate": "2026-11-15",          // optional: show from this day
      "endDate": "2026-12-31",            // optional: through this day
      "countdownTo": { "kind": "movie", "tmdbID": 1003596, "title": "Avengers: Doomsday" },  // optional
      "items": [ { "kind": "movie", "tmdbID": 1726, "title": "Iron Man" } ]
      // …or instead of items: "tmdbListID": 8512345  (a public TMDB list)
    }
  ]
}
```

`kind` is `movie`, `tv` or `person`. `title` on items is only for readability;
the app loads current details from TMDB. Changing a list's `id` makes it a new
row in the app (users' hide/reorder choices are keyed by it).

## Release calendar (`releases/`)

Built daily from TMDB by `scripts/build-releases.mjs`, run by the
**Release calendar** GitHub Action (`.github/workflows/releases.yml`). It
needs a repo secret `TMDB_ACCESS_TOKEN` (the v4 API Read Access Token). Run it
by hand from the Actions tab (Run workflow) or locally:

```sh
TMDB_ACCESS_TOKEN=... node scripts/build-releases.mjs          # writes releases/
DRY_RUN=1 DAYS_AHEAD=14 TMDB_ACCESS_TOKEN=... node scripts/build-releases.mjs
```

Options (env): `DAYS_BACK` (30), `DAYS_AHEAD` (180), `MIN_MOVIE_POPULARITY` (1),
`MIN_TV_POPULARITY` (5), `MIN_STREAMING_POPULARITY` (5), `MIN_RENT_POPULARITY`
(10), `CONCURRENCY` (20), `DRY_RUN=1`.

| File | Contents |
| --- | --- |
| `releases/index.json` | `schemaVersion`, `generatedAt`, `window`, and every TMDB country with its release `count` |
| `releases/movies.json` | `movies`: TMDB id → `title`, `originalTitle`, `posterPath`, `backdropPath`, … |
| `releases/movies/XX.json` | one per country (ISO 3166-1): `releases: [{ id, date, type, kind, certification?, note? }]`, sorted by date then popularity |
| `releases/tv.json` | `shows` (id → name, poster, networks, originCountry) and `episodes: [{ id, date, season, episode, kind }]` |

`type` is TMDB's release type: `premiere`, `limited`, `theatrical`, `digital`,
`physical` or `tv`. `kind` says which of the app's two calendars the release is
on, judged against every release the movie has in that country; releases that
fit neither are left out:

| List | `kind` | Rule |
| --- | --- | --- |
| In Theaters | `limited` | its first limited release, before any wide release |
| In Theaters | `theatrical` | its first wide release |
| In Theaters | `rerelease` | back in theaters a year or more after its first run |
| Streaming | `streaming` | its first digital release, with no earlier theatrical release (a streaming original); popularity ≥ `MIN_STREAMING_POPULARITY` |
| Streaming | `rent` | its first digital release, within six months of a theatrical run; popularity ≥ `MIN_RENT_POPULARITY` |

The app's Streaming list adds TV season premieres from `tv.json`. For digital
releases, `note` is usually the service ("Netflix").
Countries with no releases in the window have no file (their `count` is 0).
TMDB doesn't have per-country TV air dates, so TV is a single file.

Only `index.json` changes on every run; the Action commits only when the
other files change. `vercel.json` sets cache headers if this repo is also
deployed on Vercel.

## Share pages (`api/share.js`)

`/movie/<id>`, `/tv/<id>` and `/person/<id>` (TMDB ids) are what the app's
**Share** button sends. `vercel.json` rewrites them to `api/share.js`, which
returns a small page with Open Graph tags, so Messages, Slack and others show
the poster (or profile photo) and title as a rich link. Pages are cached at the
edge for a day.

- Needs the Vercel env var `TMDB_ACCESS_TOKEN` (the v4 API Read Access Token).
  Optional `APP_STORE_ID` adds a Smart App Banner and a "Get Bacon" button.
- `.well-known/apple-app-site-association` makes the same URLs open the app
  (Universal Links) for anyone who has it installed.
- Messages caches previews by URL; add `?v=2` to see a changed page.
