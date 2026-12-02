# marquee-content

Featured lists for the Marquee iOS app, served by GitHub Pages.

- **`featured.json`**: the lists the app shows. Served at
  `https://chadpredovich.github.io/marquee-content/featured.json`.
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
