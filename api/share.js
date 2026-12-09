// Share pages for Bacon: /movie/<id>, /tv/<id> and /person/<id> (see the
// rewrites in vercel.json). Each returns a small HTML page whose Open Graph
// tags give Messages, Slack and others a rich preview: the poster (or
// profile photo) with the title. With the app installed, the same URLs open
// Bacon as Universal Links (.well-known/apple-app-site-association).
//
// Needs the TMDB_ACCESS_TOKEN env var (the v4 API Read Access Token).
// Optional: APP_STORE_ID, for the Smart App Banner and the App Store link.
//
// ?poster=<file> (a TMDB image file name, like abc123.jpg) uses that poster
// instead of TMDB's primary one: the app sends it when the sharer picked
// their own poster for the page.

const TMDB = "https://api.themoviedb.org/3";
const IMG = "https://image.tmdb.org/t/p";
const KINDS = new Set(["movie", "tv", "person"]);

export default async function handler(req, res) {
  const kind = String(req.query.kind ?? "");
  const id = parseInt(String(req.query.id ?? ""), 10);
  if (!KINDS.has(kind) || !Number.isFinite(id) || id <= 0) {
    return notFound(res);
  }

  const token = process.env.TMDB_ACCESS_TOKEN?.trim();
  if (!token) {
    res.statusCode = 500;
    return res.end("TMDB_ACCESS_TOKEN is not set");
  }

  const tmdb = await fetch(`${TMDB}/${kind}/${id}?language=en-US`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (tmdb.status === 404) return notFound(res);
  if (!tmdb.ok) {
    res.statusCode = 502;
    res.setHeader("Cache-Control", "no-store");
    return res.end("TMDB request failed");
  }

  const poster = kind === "person" ? null : posterFile(req.query.poster);
  const page = describe(kind, await tmdb.json(), poster);
  page.url = `https://${req.headers.host}/${kind}/${id}${poster ? `?poster=${poster}` : ""}`;
  page.appStoreID = process.env.APP_STORE_ID?.trim() || null;

  res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  // A day at the edge; details rarely change and previews are cached anyway.
  res.setHeader("Cache-Control", "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800");
  res.end(render(page));
}

/** The fields a page needs, from a TMDB movie, show or person. */
function describe(kind, d, poster) {
  if (kind === "person") {
    return {
      title: d.name,
      subtitle: [d.known_for_department, lifespan(d)].filter(Boolean).join(" · "),
      description: truncate(d.biography, 300),
      image: d.profile_path ? { url: `${IMG}/h632${d.profile_path}`, width: 421, height: 632 } : null,
    };
  }
  const title = kind === "movie" ? d.title : d.name;
  const date = kind === "movie" ? d.release_date : d.first_air_date;
  const year = date ? date.slice(0, 4) : null;
  const genres = (d.genres ?? []).slice(0, 2).map((g) => g.name);
  return {
    title,
    subtitle: [year, kind === "tv" ? "TV Series" : null, ...genres].filter(Boolean).join(" · "),
    description: truncate(d.overview, 300),
    // Portrait art gives Messages its large card; fall back to the backdrop.
    image: poster || d.poster_path
      ? { url: `${IMG}/w780${poster ? `/${poster}` : d.poster_path}`, width: 780, height: 1170 }
      : d.backdrop_path
        ? { url: `${IMG}/w1280${d.backdrop_path}`, width: 1280, height: 720 }
        : null,
  };
}

/** A TMDB image file name from ?poster=, or null if it isn't one. */
function posterFile(value) {
  const file = String(value ?? "").replace(/^\//, "");
  return /^[A-Za-z0-9_-]{1,64}\.(jpg|jpeg|png|webp)$/.test(file) ? file : null;
}

function lifespan(d) {
  const born = d.birthday?.slice(0, 4);
  const died = d.deathday?.slice(0, 4);
  if (born && died) return `${born}–${died}`;
  return born ? `Born ${born}` : null;
}

function render(p) {
  const meta = [
    ["og:type", "website"],
    ["og:site_name", "Bacon"],
    ["og:title", p.title],
    ["og:description", p.subtitle || p.description],
    ["og:url", p.url],
    ...(p.image
      ? [
          ["og:image", p.image.url],
          ["og:image:width", p.image.width],
          ["og:image:height", p.image.height],
          ["og:image:alt", p.title],
        ]
      : []),
  ]
    .map(([k, v]) => `<meta property="${k}" content="${esc(v)}">`)
    .join("\n  ");

  const appStore = p.appStoreID ? `https://apps.apple.com/app/id${p.appStoreID}` : null;
  const banner = p.appStoreID
    ? `<meta name="apple-itunes-app" content="app-id=${esc(p.appStoreID)}, app-argument=${esc(p.url)}">`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(p.title)}</title>
  <meta name="description" content="${esc(p.description || p.subtitle)}">
  <link rel="canonical" href="${esc(p.url)}">
  ${meta}
  <meta name="twitter:card" content="summary_large_image">
  ${banner}
  <style>
    :root { color-scheme: light dark; }
    body { margin: 0; font: 17px/1.5 -apple-system, system-ui, sans-serif; background: #111; color: #eee; }
    main { max-width: 34rem; margin: 0 auto; padding: 2rem 1.25rem 3rem; text-align: center; }
    img { width: min(16rem, 70vw); border-radius: 12px; box-shadow: 0 12px 40px #0008; }
    h1 { font-size: 1.75rem; margin: 1.25rem 0 0.25rem; }
    .sub { color: #aaa; margin: 0 0 1rem; }
    p.desc { text-align: left; color: #ccc; }
    a.button { display: inline-block; margin-top: 1rem; padding: 0.7rem 1.4rem; border-radius: 999px;
               background: #fff; color: #000; font-weight: 600; text-decoration: none; }
    footer { margin-top: 2.5rem; font-size: 0.8rem; color: #777; }
    footer a { color: inherit; }
  </style>
</head>
<body>
  <main>
    ${p.image ? `<img src="${esc(p.image.url)}" alt="${esc(p.title)}">` : ""}
    <h1>${esc(p.title)}</h1>
    ${p.subtitle ? `<p class="sub">${esc(p.subtitle)}</p>` : ""}
    ${p.description ? `<p class="desc">${esc(p.description)}</p>` : ""}
    ${appStore ? `<a class="button" href="${esc(appStore)}">Get Bacon</a>` : ""}
    <footer>Shared from Bacon. Data and images from <a href="https://www.themoviedb.org">TMDB</a>.
      This product uses the TMDB API but is not endorsed or certified by TMDB.</footer>
  </main>
</body>
</html>`;
}

function notFound(res) {
  res.statusCode = 404;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "public, s-maxage=3600");
  res.end("Not found");
}

function truncate(text, max) {
  if (!text) return "";
  if (text.length <= max) return text;
  return text.slice(0, max).replace(/\s+\S*$/, "") + "…";
}

function esc(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
