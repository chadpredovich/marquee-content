#!/usr/bin/env node
// Builds the Bacon number index for the Bacon app from the TMDB API.
//
//   TMDB_ACCESS_TOKEN=... node scripts/build-bacon.mjs
//
// Writes bacon.json (relative to the repo root) with everything the app
// needs to tell, from a person's own movie credits, whether their Bacon
// number is 0, 1 or 2, and to show the path:
//
//   bacon   Kevin Bacon himself.
//   movies  His movies: [id, title, year, posterPath].
//   people  Everyone in those movies (Bacon number 1):
//           [id, name, profilePath, index into movies of the film they share].
//   links   Every movie with one of those people in it, flattened as
//           [movieID, index into people, movieID, index into people, …].
//           Anyone else in one of these movies has a Bacon number of 2.
//
// What counts as a link: an acting role in a released movie. TV, documentaries,
// adult titles, playing yourself and archive footage don't. The app applies
// the same rules (BaconNumber.swift) to the person it's looking at; keep the
// two in step.
//
// Needs Node 18+ (global fetch). No dependencies.

import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "bacon.json");
const SCHEMA_VERSION = 1;
const KEVIN_BACON = 4724;
const DOCUMENTARY = 99;

const config = {
  token: process.env.TMDB_ACCESS_TOKEN?.trim().replace(/^["']|["']$/g, ""),
  concurrency: Number(process.env.CONCURRENCY) || 20,
  dryRun: process.env.DRY_RUN === "1",
};

if (!config.token) {
  console.error("Set TMDB_ACCESS_TOKEN (the v4 API Read Access Token).");
  process.exit(1);
}

// MARK: - TMDB

const API = "https://api.themoviedb.org/3";
let requestCount = 0;

async function tmdb(pathname, attempt = 0) {
  const url = new URL(API + pathname);
  url.searchParams.set("language", "en-US");
  requestCount++;
  let res;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${config.token}`, Accept: "application/json" },
    });
  } catch (err) {
    if (attempt < 4) return retry(pathname, attempt, 1);
    throw err;
  }
  if ((res.status === 429 || res.status >= 500) && attempt < 4) {
    return retry(pathname, attempt, Number(res.headers.get("retry-after")) || 1);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`TMDB ${res.status} for ${url.pathname}: ${await res.text()}`);
  return res.json();
}

async function retry(pathname, attempt, seconds) {
  await new Promise((r) => setTimeout(r, seconds * 1000 * (attempt + 1)));
  return tmdb(pathname, attempt + 1);
}

/** Runs `fn` over `items`, `limit` at a time, keeping order. */
async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// MARK: - Rules (mirrored in the app's BaconNumber.swift)

const today = new Date().toISOString().slice(0, 10);

/** Playing yourself or appearing through old footage isn't acting with anyone. */
function isActingRole(character) {
  const role = String(character ?? "").trim().toLowerCase();
  if (/^(self|himself|herself|themselves)\b/.test(role)) return false;
  if (role.includes("archive footage")) return false;
  return true;
}

/** A movie credit from person/{id}/movie_credits that counts as a link. */
function countsAsLink(credit) {
  if (credit.adult) return false;
  if ((credit.genre_ids ?? []).includes(DOCUMENTARY)) return false;
  if (!credit.release_date || credit.release_date > today) return false;
  return isActingRole(credit.character);
}

// MARK: - Build

const bacon = await tmdb(`/person/${KEVIN_BACON}`);
const baconCredits = await tmdb(`/person/${KEVIN_BACON}/movie_credits`);
const baconMovies = uniqueBy(baconCredits.cast.filter(countsAsLink), (m) => m.id)
  // Most-seen first, so ties below go to the movie people know.
  .sort((a, b) => (b.vote_count ?? 0) - (a.vote_count ?? 0));
console.log(`${bacon.name}: ${baconMovies.length} movies`);

// Bacon number 1: everyone acting in one of his movies, each tied to the
// best-known one they share with him.
const casts = await pool(baconMovies, config.concurrency, (m) => tmdb(`/movie/${m.id}/credits`));
const people = new Map(); // id → { id, name, profilePath, movie }
baconMovies.forEach((movie, movieIndex) => {
  for (const member of casts[movieIndex]?.cast ?? []) {
    if (member.id === KEVIN_BACON || member.adult || !isActingRole(member.character)) continue;
    if (people.has(member.id)) continue; // already tied to a better-known movie
    people.set(member.id, { id: member.id, name: member.name, profilePath: member.profile_path ?? null, movie: movieIndex });
  }
});
console.log(`Bacon number 1: ${people.size} people`);

// Bacon number 2: every movie one of those people acted in. When several
// of them are in a movie, the one whose movie with Bacon is best known wins.
const peopleList = [...people.values()];
const baconMovieIDs = new Set(baconMovies.map((m) => m.id));
const filmographies = await pool(peopleList, config.concurrency, (p) => tmdb(`/person/${p.id}/movie_credits`));
const links = new Map(); // movieID → index into peopleList
peopleList.forEach((person, personIndex) => {
  for (const credit of filmographies[personIndex]?.cast ?? []) {
    if (baconMovieIDs.has(credit.id) || !countsAsLink(credit)) continue;
    const current = links.get(credit.id);
    if (current === undefined || person.movie < peopleList[current].movie) links.set(credit.id, personIndex);
  }
});
console.log(`Movies linking to Bacon number 2: ${links.size}`);

const index = {
  version: SCHEMA_VERSION,
  bacon: { id: bacon.id, name: bacon.name, profilePath: bacon.profile_path ?? null },
  movies: baconMovies.map((m) => [m.id, m.title, Number(m.release_date.slice(0, 4)), m.poster_path ?? null]),
  people: peopleList.map((p) => [p.id, p.name, p.profilePath, p.movie]),
  // Sorted, so the file only changes in git when the data does.
  links: [...links.entries()].sort((a, b) => a[0] - b[0]).flat(),
};

const json = JSON.stringify(index);
console.log(`${requestCount} TMDB requests; bacon.json is ${(json.length / 1024).toFixed(0)} KB`);
if (!config.dryRun) await writeFile(OUT, json + "\n");

function uniqueBy(items, key) {
  const seen = new Set();
  return items.filter((item) => (seen.has(key(item)) ? false : (seen.add(key(item)), true)));
}
