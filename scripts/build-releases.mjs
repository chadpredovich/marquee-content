#!/usr/bin/env node
// Builds the release calendar for the Marquee app from the TMDB API.
//
//   TMDB_ACCESS_TOKEN=... node scripts/build-releases.mjs
//
// Writes (relative to the repo root):
//   releases/index.json     countries, title counts, window, generatedAt
//   releases/movies.json    id → title, poster, etc. for every movie referenced
//   releases/movies/XX.json one file per country: [{ id, date, type, kind, … }]
//   releases/tv.json        upcoming episodes / season premieres (TV has no per-country dates)
//
// Each movie release gets a `kind` that says which of the app's two lists it
// belongs on (releases that fit neither are left out):
//   In Theaters: "limited" (a limited run before any wide release), "theatrical"
//                (the first wide release) or "rerelease" (back in theaters a year
//                or more after its first run)
//   Streaming:   "streaming" (a digital release with no earlier theatrical
//                release there: a streaming original) or "rent" (on digital
//                stores within six months of its theatrical run)
//
// Only index.json carries generatedAt, so the other files change in git
// only when their data does. Needs Node 18+ (global fetch). No dependencies.

import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "releases");
const SCHEMA_VERSION = 1;

const config = {
  token: process.env.TMDB_ACCESS_TOKEN?.trim().replace(/^["']|["']$/g, ""),
  daysBack: int(process.env.DAYS_BACK, 30),
  daysAhead: int(process.env.DAYS_AHEAD, 180),
  // Drops the long tail of obscure entries. Popularity for unreleased films is low,
  // so keep this modest; raise it if the files get too big.
  minMoviePopularity: num(process.env.MIN_MOVIE_POPULARITY, 1),
  minTVPopularity: num(process.env.MIN_TV_POPULARITY, 5),
  // Digital releases have a long tail of tiny titles; theatrical ones keep
  // only the floor above, so anything opening in theaters is listed.
  minStreamingPopularity: num(process.env.MIN_STREAMING_POPULARITY, 5),
  minRentPopularity: num(process.env.MIN_RENT_POPULARITY, 10),
  // Cap on discover pages per month-long slice (TMDB allows 500).
  maxPages: int(process.env.MAX_PAGES, 500),
  concurrency: int(process.env.CONCURRENCY, 20),
  dryRun: process.env.DRY_RUN === "1",
};

// TMDB release_dates types.
const RELEASE_TYPES = { 1: "premiere", 2: "limited", 3: "theatrical", 4: "digital", 5: "physical", 6: "tv" };

if (!config.token) {
  console.error("Set TMDB_ACCESS_TOKEN (the v4 API Read Access Token).");
  process.exit(1);
}

// MARK: - TMDB

const API = "https://api.themoviedb.org/3";
let requestCount = 0;

async function tmdb(pathname, query = {}, attempt = 0) {
  const url = new URL(API + pathname);
  for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));
  requestCount++;
  let res;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${config.token}`, Accept: "application/json" },
    });
  } catch (err) {
    if (attempt < 4) return retry(pathname, query, attempt, 1);
    throw err;
  }
  if (res.status === 429 || res.status >= 500) {
    if (attempt < 4) return retry(pathname, query, attempt, Number(res.headers.get("retry-after")) || 1);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`TMDB ${res.status} for ${url.pathname}: ${await res.text()}`);
  return res.json();
}

async function retry(pathname, query, attempt, seconds) {
  await sleep(seconds * 1000 * 2 ** attempt);
  return tmdb(pathname, query, attempt + 1);
}

/** Runs `fn` over `items` with at most `limit` in flight. */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  let done = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
      if (++done % 250 === 0) log(`  ${done}/${items.length}`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** All pages of a discover query, split into month-long slices so no slice hits the 500-page cap. */
async function discoverAll(kind, dateParam, from, to, extra) {
  const byID = new Map();
  for (const [sliceFrom, sliceTo] of monthSlices(from, to)) {
    let page = 1;
    let totalPages = 1;
    do {
      const data = await tmdb(`/discover/${kind}`, {
        ...extra,
        [`${dateParam}.gte`]: sliceFrom,
        [`${dateParam}.lte`]: sliceTo,
        sort_by: "popularity.desc",
        include_adult: false,
        page,
      });
      totalPages = Math.min(data.total_pages, config.maxPages);
      let belowFloor = false;
      for (const r of data.results) {
        const floor = kind === "movie" ? config.minMoviePopularity : config.minTVPopularity;
        if (r.popularity < floor) { belowFloor = true; continue; }
        if (r.poster_path) byID.set(r.id, r);
      }
      // Sorted by popularity, so once a page dips below the floor the rest will too.
      if (belowFloor) break;
      page++;
    } while (page <= totalPages);
    log(`  ${kind} ${sliceFrom}…${sliceTo}: ${byID.size} so far`);
  }
  return [...byID.values()];
}

// MARK: - Movies

async function buildMovies(from, to) {
  log("Discovering movies…");
  // Without `region`, release_date matches a release of any type in any country.
  const candidates = await discoverAll("movie", "release_date", from, to, {});
  log(`Fetching release dates for ${candidates.length} movies…`);

  const perCountry = new Map(); // "US" → [{…}]
  const movies = {};

  await mapLimit(candidates, config.concurrency, async (movie) => {
    const data = await tmdb(`/movie/${movie.id}/release_dates`);
    if (!data) return;
    let used = false;
    for (const country of data.results ?? []) {
      const all = country.release_dates ?? [];
      for (const rd of all) {
        const date = rd.release_date?.slice(0, 10);
        if (!date || date < from || date > to) continue;
        const kind = releaseKind(rd, date, all, movie.popularity);
        if (!kind) continue;
        const entry = { id: movie.id, date, type: RELEASE_TYPES[rd.type] ?? String(rd.type), kind };
        if (rd.certification) entry.certification = rd.certification;
        if (rd.note) entry.note = rd.note;
        entry._popularity = movie.popularity;
        push(perCountry, country.iso_3166_1, entry);
        used = true;
      }
    }
    if (used) {
      movies[movie.id] = compact({
        title: movie.title,
        originalTitle: movie.original_title !== movie.title ? movie.original_title : undefined,
        originalLanguage: movie.original_language,
        posterPath: movie.poster_path,
        backdropPath: movie.backdrop_path,
        genreIDs: movie.genre_ids?.length ? movie.genre_ids : undefined,
      });
    }
  });

  for (const [code, entries] of perCountry) {
    // One row per (movie, kind); TMDB sometimes repeats them with different notes.
    const seen = new Set();
    const unique = entries.filter((e) => {
      const key = `${e.id}|${e.kind}`;
      return seen.has(key) ? false : seen.add(key);
    });
    unique.sort((a, b) => a.date.localeCompare(b.date) || b._popularity - a._popularity || a.id - b.id);
    unique.forEach((e) => delete e._popularity);
    perCountry.set(code, unique);
  }
  return { perCountry, movies };
}

/**
 * Which list a release belongs on, judged against every release the movie has
 * in that country (not just those in the window), or null for neither.
 */
function releaseKind(rd, date, all, popularity) {
  const dates = (types) => all.filter((r) => types.includes(r.type)).map((r) => r.release_date.slice(0, 10)).sort();
  const theatrical = dates([2, 3]);
  const firstTheatrical = theatrical[0];
  switch (rd.type) {
    case 2: // limited
    case 3: { // theatrical
      if (firstTheatrical && daysBetween(firstTheatrical, date) >= 365) return "rerelease";
      if (rd.type === 3) return date === dates([3])[0] ? "theatrical" : null;
      // A limited run counts only before the movie goes wide.
      const firstWide = dates([3])[0];
      return date === dates([2])[0] && (!firstWide || date < firstWide) ? "limited" : null;
    }
    case 4: { // digital
      if (date !== dates([4])[0]) return null;
      if (!firstTheatrical || firstTheatrical > date) {
        return popularity >= config.minStreamingPopularity ? "streaming" : null;
      }
      const sinceTheaters = daysBetween(theatrical.filter((d) => d <= date).at(-1), date);
      return sinceTheaters <= 183 && popularity >= config.minRentPopularity ? "rent" : null;
    }
    default: // premieres, discs and TV airings fit neither list
      return null;
  }
}

// MARK: - TV

async function buildTV(from, to) {
  log("Discovering TV…");
  // air_date matches shows with any episode airing in the window.
  const candidates = await discoverAll("tv", "air_date", from, to, {});
  log(`Fetching details for ${candidates.length} shows…`);

  const shows = {};
  const episodes = [];
  await mapLimit(candidates, config.concurrency, async (show) => {
    const d = await tmdb(`/tv/${show.id}`);
    if (!d) return;
    const rows = [];
    for (const ep of [d.last_episode_to_air, d.next_episode_to_air]) {
      if (ep?.air_date && ep.air_date >= from && ep.air_date <= to) {
        rows.push(compact({
          id: d.id, date: ep.air_date, season: ep.season_number, episode: ep.episode_number,
          name: ep.name || undefined, kind: ep.episode_number === 1 ? "premiere" : "episode",
        }));
      }
    }
    for (const s of d.seasons ?? []) {
      if (s.season_number > 0 && s.air_date && s.air_date >= from && s.air_date <= to &&
          !rows.some((r) => r.season === s.season_number && r.episode === 1)) {
        rows.push({ id: d.id, date: s.air_date, season: s.season_number, episode: 1, kind: "premiere" });
      }
    }
    if (!rows.length) return;
    rows.forEach((r) => (r._popularity = d.popularity));
    episodes.push(...rows);
    shows[d.id] = compact({
      name: d.name,
      originalName: d.original_name !== d.name ? d.original_name : undefined,
      originalLanguage: d.original_language,
      posterPath: d.poster_path,
      backdropPath: d.backdrop_path,
      originCountry: d.origin_country?.length ? d.origin_country : undefined,
      networks: d.networks?.length ? d.networks.map((n) => n.name) : undefined,
    });
  });

  episodes.sort((a, b) => a.date.localeCompare(b.date) || b._popularity - a._popularity || a.id - b.id);
  episodes.forEach((e) => delete e._popularity);
  return { shows, episodes };
}

// MARK: - Main

async function main() {
  const today = new Date();
  const from = isoDate(addDays(today, -config.daysBack));
  const to = isoDate(addDays(today, config.daysAhead));
  log(`Window ${from} … ${to}`);

  const countries = (await tmdb("/configuration/countries", { language: "en-US" }))
    .map((c) => ({ code: c.iso_3166_1, name: c.english_name }))
    .sort((a, b) => a.code.localeCompare(b.code));

  const { perCountry, movies } = await buildMovies(from, to);
  const { shows, episodes } = await buildTV(from, to);

  const index = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    window: { from, to },
    movieCount: Object.keys(movies).length,
    tvCount: Object.keys(shows).length,
    countries: countries.map((c) => ({ ...c, count: perCountry.get(c.code)?.length ?? 0 })),
  };

  log(`${index.movieCount} movies, ${index.tvCount} shows, ` +
      `${index.countries.filter((c) => c.count).length}/${countries.length} countries with releases, ` +
      `${requestCount} requests`);
  if (config.dryRun) {
    const top = [...index.countries].sort((a, b) => b.count - a.count).slice(0, 10);
    log("Top countries: " + top.map((c) => `${c.code} ${c.count}`).join(", "));
    return;
  }

  await mkdir(path.join(OUT, "movies"), { recursive: true });
  const written = new Set();
  for (const c of countries) {
    const entries = perCountry.get(c.code);
    if (!entries?.length) continue;
    const file = `${c.code}.json`;
    await writeJSON(path.join(OUT, "movies", file), { schemaVersion: SCHEMA_VERSION, country: c.code, releases: entries });
    written.add(file);
  }
  // Countries that no longer have releases: remove their stale files.
  for (const file of await readdir(path.join(OUT, "movies"))) {
    if (file.endsWith(".json") && !written.has(file)) await rm(path.join(OUT, "movies", file));
  }

  await writeJSON(path.join(OUT, "movies.json"), { schemaVersion: SCHEMA_VERSION, movies: sortKeys(movies) });
  await writeJSON(path.join(OUT, "tv.json"), { schemaVersion: SCHEMA_VERSION, shows: sortKeys(shows), episodes });
  await writeJSON(path.join(OUT, "index.json"), index);
  log(`Wrote ${written.size} country files to ${path.relative(ROOT, OUT)}/`);
}

// MARK: - Helpers

/** Writes compact JSON (one entry per line for readable diffs), skipping identical content. */
async function writeJSON(file, value) {
  const text = stringify(value) + "\n";
  const existing = await readFile(file, "utf8").catch(() => null);
  if (existing !== text) await writeFile(file, text);
}

/** Top-level keys on their own lines, arrays/objects one item per line, items themselves compact. */
function stringify(value) {
  const lines = ["{"];
  const keys = Object.keys(value);
  keys.forEach((key, i) => {
    const v = value[key];
    const comma = i < keys.length - 1 ? "," : "";
    if (Array.isArray(v) && v.length) {
      lines.push(`  ${JSON.stringify(key)}: [`);
      v.forEach((item, j) => lines.push(`    ${JSON.stringify(item)}${j < v.length - 1 ? "," : ""}`));
      lines.push(`  ]${comma}`);
    } else if (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 3) {
      lines.push(`  ${JSON.stringify(key)}: {`);
      const sub = Object.keys(v);
      sub.forEach((k, j) => lines.push(`    ${JSON.stringify(k)}: ${JSON.stringify(v[k])}${j < sub.length - 1 ? "," : ""}`));
      lines.push(`  }${comma}`);
    } else {
      lines.push(`  ${JSON.stringify(key)}: ${JSON.stringify(v)}${comma}`);
    }
  });
  lines.push("}");
  return lines.join("\n");
}

function monthSlices(from, to) {
  const slices = [];
  let start = from;
  while (start <= to) {
    const d = new Date(start + "T00:00:00Z");
    const end = isoDate(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)));
    slices.push([start, end < to ? end : to]);
    start = isoDate(addDays(new Date(end + "T00:00:00Z"), 1));
  }
  return slices;
}

function push(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}
function compact(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== ""));
}
function sortKeys(obj) {
  return Object.fromEntries(Object.keys(obj).sort((a, b) => a - b).map((k) => [k, obj[k]]));
}
function daysBetween(a, b) { return Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000); }
function addDays(date, days) { return new Date(date.getTime() + days * 86_400_000); }
function isoDate(date) { return date.toISOString().slice(0, 10); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function int(v, d) { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; }
function num(v, d) { const n = parseFloat(v); return Number.isFinite(n) ? n : d; }
function log(msg) { console.log(msg); }

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
