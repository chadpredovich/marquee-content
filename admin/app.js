// Marquee featured-lists admin.
// A static page: reads/writes featured.json through the GitHub Contents API and
// uses TMDB for search and posters. Tokens live only in this browser's localStorage.

const SETTINGS_KEY = "marquee-admin-settings";
const DEFAULTS = { githubToken: "", repo: "chadpredovich/marquee-content", branch: "main", path: "featured.json", tmdbToken: "" };
const IMG = (path, size = "w92") => (path ? `https://image.tmdb.org/t/p/${size}${path}` : "");

const state = {
  settings: { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") },
  manifest: { version: 1, lists: [] },
  sha: null,          // blob sha of featured.json, required by GitHub to update it
  readOnly: true,
  selected: null,     // index of the selected list
  dirty: false,
  info: new Map(),    // "movie:123" -> { title, year, poster }
};

// ---------- tiny DOM helper ----------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "style") el.style.cssText = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : String(c));
  return el;
}
const $ = (sel) => document.querySelector(sel);

// ---------- UTF-8 safe base64 ----------
function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}
function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// ---------- GitHub ----------
function contentsURL() {
  const { repo, path, branch } = state.settings;
  return `https://api.github.com/repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`;
}
async function gh(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${state.settings.githubToken}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const msg = (await res.json().catch(() => ({}))).message || res.statusText;
    const err = new Error(`GitHub ${res.status}: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// ---------- TMDB ----------
async function tmdb(path, params = {}) {
  if (!state.settings.tmdbToken) throw new Error("Add a TMDB token in Settings to search.");
  const qs = new URLSearchParams({ language: "en-US", ...params });
  const res = await fetch(`https://api.themoviedb.org/3/${path}?${qs}`, {
    headers: { Authorization: `Bearer ${state.settings.tmdbToken}` },
  });
  if (!res.ok) throw new Error(`TMDB ${res.status}`);
  return res.json();
}
function describe(raw, kind) {
  const date = raw.release_date || raw.first_air_date || "";
  return {
    title: raw.title || raw.name || "Untitled",
    year: date.slice(0, 4),
    poster: kind === "person" ? raw.profile_path : raw.poster_path,
  };
}
async function itemInfo(kind, id) {
  const key = `${kind}:${id}`;
  if (state.info.has(key)) return state.info.get(key);
  const promise = tmdb(`${kind}/${id}`).then((raw) => describe(raw, kind)).catch(() => null);
  state.info.set(key, promise);
  return promise;
}

// ---------- Load / save ----------
async function load() {
  setStatus("Loading…");
  const { githubToken, repo } = state.settings;
  try {
    if (githubToken && repo) {
      const file = await gh("GET", contentsURL());
      state.manifest = JSON.parse(b64decode(file.content));
      state.sha = file.sha;
      state.readOnly = false;
      hideBanner();
    } else {
      // No token: show the published file read-only (works on Pages and locally).
      const res = await fetch("../featured.json", { cache: "no-store" });
      state.manifest = await res.json();
      state.readOnly = true;
      showBanner("Read-only preview. Add a GitHub token in Settings to edit and publish.");
    }
  } catch (e) {
    state.manifest = { version: 1, lists: [] };
    showBanner(e.status === 404
      ? `No ${state.settings.path} in ${repo} yet — your first Publish will create it.`
      : `Couldn't load: ${e.message}`);
    state.readOnly = !githubToken;
    if (e.status === 404) state.sha = null;
  }
  state.manifest.lists ||= [];
  state.selected = state.manifest.lists.length ? 0 : null;
  setDirty(false);
  render();
}

function validate() {
  const ids = new Set();
  for (const list of state.manifest.lists) {
    if (!list.title?.trim()) return `A list is missing a title.`;
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(list.id || "")) return `“${list.title}” needs an ID of lowercase letters, numbers and dashes.`;
    if (ids.has(list.id)) return `Two lists share the ID “${list.id}”.`;
    ids.add(list.id);
    if (list.startDate && list.endDate && list.startDate > list.endDate) return `“${list.title}” ends before it starts.`;
    if (!list.tmdbListID && !(list.items?.length)) return `“${list.title}” has no titles.`;
  }
  return null;
}

function cleaned() {
  // Drop empty optional fields so the published JSON stays tidy.
  const lists = state.manifest.lists.map((l) => {
    const out = { id: l.id, title: l.title.trim() };
    if (l.subtitle?.trim()) out.subtitle = l.subtitle.trim();
    if (l.startDate) out.startDate = l.startDate;
    if (l.endDate) out.endDate = l.endDate;
    if (l.countdownTo) out.countdownTo = l.countdownTo;
    if (l.tmdbListID) out.tmdbListID = Number(l.tmdbListID);
    else out.items = l.items || [];
    return out;
  });
  return { version: 1, lists };
}

async function publish() {
  if (state.readOnly || !state.dirty) return;
  const problem = validate();
  if (problem) return toast(problem, true);
  const json = JSON.stringify(cleaned(), null, 2) + "\n";
  $("#save").disabled = true;
  setStatus("Publishing…");
  try {
    const res = await gh("PUT", contentsURL().split("?")[0], {
      message: "Update featured lists",
      content: b64encode(json),
      branch: state.settings.branch,
      ...(state.sha ? { sha: state.sha } : {}),
    });
    state.sha = res.content.sha;
    setDirty(false);
    toast("Published — live in the app within ~10 minutes");
  } catch (e) {
    setDirty(true);
    toast(e.status === 409
      ? "Someone else changed the file. Reload to get the latest, then redo your edits."
      : e.message, true);
  }
}

// ---------- Status / UI chrome ----------
function setStatus(text, cls = "") {
  const el = $("#status");
  el.textContent = text;
  el.className = `status ${cls}`;
}
function setDirty(dirty) {
  state.dirty = dirty;
  $("#save").disabled = !dirty || state.readOnly;
  const repo = state.settings.repo || "no repo";
  setStatus(state.readOnly ? `Read-only · ${repo}` : dirty ? "Unpublished changes" : `Up to date · ${repo}`, dirty ? "dirty" : "");
}
function touch() { setDirty(true); }
function showBanner(text) { const b = $("#banner"); b.textContent = text; b.hidden = false; }
function hideBanner() { $("#banner").hidden = true; }
let toastTimer;
function toast(text, error = false) {
  const t = $("#toast");
  t.textContent = text;
  t.className = `toast${error ? " error" : ""}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), error ? 6000 : 3500);
}

function today() { return new Date().toISOString().slice(0, 10); }
function listStatus(list) {
  const t = today();
  if (!list.startDate && !list.endDate) return ["always", "Always"];
  if (list.startDate && t < list.startDate) return ["scheduled", "Scheduled"];
  if (list.endDate && t > list.endDate) return ["ended", "Ended"];
  return ["live", "Live"];
}
function slugify(s) {
  return s.toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-").slice(0, 60);
}

// ---------- Drag & drop reordering (shared) ----------
function makeSortable(li, index, array, onChange) {
  li.draggable = true;
  li.addEventListener("dragstart", (e) => { e.dataTransfer.setData("text/plain", String(index)); e.dataTransfer.effectAllowed = "move"; });
  li.addEventListener("dragover", (e) => { e.preventDefault(); li.classList.add("drag-over"); });
  li.addEventListener("dragleave", () => li.classList.remove("drag-over"));
  li.addEventListener("drop", (e) => {
    e.preventDefault();
    li.classList.remove("drag-over");
    const from = Number(e.dataTransfer.getData("text/plain"));
    if (Number.isNaN(from) || from === index) return;
    const [moved] = array.splice(from, 1);
    array.splice(index, 0, moved);
    onChange(from, index);
  });
}

// ---------- Sidebar ----------
function renderSidebar() {
  const ol = $("#lists");
  ol.replaceChildren();
  state.manifest.lists.forEach((list, i) => {
    const [cls, label] = listStatus(list);
    const count = list.tmdbListID ? "TMDB list" : `${list.items?.length || 0} titles`;
    const li = h("li", { class: i === state.selected ? "selected" : "", onclick: () => { state.selected = i; render(); } },
      h("span", { class: "grip", "aria-hidden": "true" }, "⋮⋮"),
      h("div", { class: "meta" },
        h("div", { class: "name" }, list.title || "Untitled list"),
        h("div", { class: "sub" }, count)),
      h("span", { class: `badge ${cls}` }, label));
    if (!state.readOnly) makeSortable(li, i, state.manifest.lists, (from, to) => {
      if (state.selected === from) state.selected = to;
      touch(); render();
    });
    ol.append(li);
  });
  $("#addList").hidden = state.readOnly;
}

// ---------- Editor ----------
function field(label, value, oninput, attrs = {}) {
  return h("label", {}, label,
    h("input", { value: value ?? "", disabled: state.readOnly, oninput: (e) => { oninput(e.target.value); touch(); }, ...attrs }));
}

function renderEditor() {
  const ed = $("#editor");
  const list = state.manifest.lists[state.selected];
  if (!list) {
    ed.replaceChildren(h("div", { class: "empty" },
      state.manifest.lists.length ? "Select a list." : "No featured lists yet. Create one to get started."));
    return;
  }
  const useTMDBList = list.tmdbListID != null;
  const [cls, label] = listStatus(list);

  const titleInput = field("Title", list.title, (v) => {
    // Keep the ID in sync with the title until someone edits the ID by hand.
    const autoID = !list.id || list.id === slugify(list.title || "");
    list.title = v;
    if (autoID) { list.id = slugify(v); idInput.querySelector("input").value = list.id; }
    $("#lists").children[state.selected].querySelector(".name").textContent = v || "Untitled list";
  }, { placeholder: "Road to Doomsday" });
  const idInput = field("ID", list.id, (v) => { list.id = v; },
    { placeholder: "road-to-doomsday", spellcheck: "false", pattern: "[a-z0-9-]+" });

  const sections = [
    h("h2", {}, list.title || "Untitled list", " ", h("span", { class: `badge ${cls}` }, label)),
    h("div", { class: "section" },
      titleInput,
      field("Subtitle", list.subtitle, (v) => { list.subtitle = v; }, { placeholder: "The Avengers saga so far" }),
      idInput),
    h("div", { class: "section" },
      h("h3", {}, "Schedule"),
      h("div", { class: "row" },
        field("Show from", list.startDate, (v) => { list.startDate = v || undefined; renderSidebar(); }, { type: "date" }),
        field("Until", list.endDate, (v) => { list.endDate = v || undefined; renderSidebar(); }, { type: "date" })),
      h("small", { class: "hint" }, "Leave both empty to always show it. The app hides lists outside these dates.")),
    h("div", { class: "section" },
      h("h3", {}, "Countdown"),
      renderCountdown(list)),
    h("div", { class: "section" },
      h("h3", {}, "Titles"),
      h("div", { class: "segmented", role: "tablist" },
        h("button", { class: useTMDBList ? "" : "on", disabled: state.readOnly, onclick: () => {
          if (!useTMDBList) return; list.items = list.items || []; delete list.tmdbListID; touch(); renderEditor();
        } }, "Pick titles"),
        h("button", { class: useTMDBList ? "on" : "", disabled: state.readOnly, onclick: () => {
          if (useTMDBList) return; list.tmdbListID = ""; touch(); renderEditor();
        } }, "Use a TMDB list")),
      useTMDBList ? renderTMDBListSource(list) : renderItems(list)),
    state.readOnly ? null : h("div", { class: "footer-actions" },
      h("button", { class: "danger", onclick: () => {
        if (!confirm(`Delete “${list.title || "this list"}”? It disappears from the app after you publish.`)) return;
        state.manifest.lists.splice(state.selected, 1);
        state.selected = state.manifest.lists.length ? Math.max(0, state.selected - 1) : null;
        touch(); render();
      } }, "Delete list"),
      h("span", { class: "hint" }, "Changes go live when you Publish.")),
  ];
  // replaceChildren would print a skipped (null) section as the text "null".
  ed.replaceChildren(...sections.filter(Boolean));
}

function renderCountdown(list) {
  const target = list.countdownTo;
  const what = h("div", { class: "what" }, target
    ? [h("strong", {}, target.title || `${target.kind} ${target.tmdbID}`), h("div", { class: "hint" }, "Shown as a countdown chip on the list in the app.")]
    : h("span", { class: "hint" }, list.tmdbListID != null
      ? "Search below to pick a title to count down to."
      : "Tap ★ on a title below to count down to it, or search."));
  const box = h("div", { class: "countdown" }, h("span", { "aria-hidden": "true" }, "⏱"), what,
    target && !state.readOnly ? h("button", { class: "ghost", onclick: () => { delete list.countdownTo; touch(); renderEditor(); } }, "Clear") : null);
  if (list.tmdbListID == null || state.readOnly) return box;
  return h("div", {}, box, searchBox((r) => { list.countdownTo = r; touch(); renderEditor(); }, () => new Set()));
}

function renderTMDBListSource(list) {
  const preview = h("div", { class: "preview" });
  const note = h("small", { class: "hint" }, "Paste the number from a public list URL, e.g. themoviedb.org/list/8512345.");
  const loadPreview = async () => {
    preview.replaceChildren();
    if (!list.tmdbListID) return;
    try {
      const data = await tmdb(`list/${list.tmdbListID}`);
      note.textContent = `“${data.name}” · ${data.item_count} titles`;
      for (const item of data.items.slice(0, 12)) {
        preview.append(h("div", { class: "thumb", title: item.title || item.name, style: `background-image:url(${IMG(item.poster_path)})` }));
      }
    } catch (e) { note.textContent = `Couldn't load that list (${e.message}). It must be public.`; }
  };
  const wrapper = h("div", {},
    field("TMDB list ID", list.tmdbListID, (v) => { list.tmdbListID = v.replace(/\D/g, ""); }, {
      inputmode: "numeric", placeholder: "8512345", onchange: loadPreview,
    }),
    note, preview);
  loadPreview();
  return wrapper;
}

function renderItems(list) {
  list.items ||= [];
  const ul = h("ul", { class: "items" });
  list.items.forEach((item, i) => {
    const thumb = h("div", { class: `thumb ${item.kind === "person" ? "person" : ""}` });
    const sub = h("div", { class: "sub" }, item.kind === "tv" ? "TV" : item.kind === "person" ? "Person" : "Movie");
    itemInfo(item.kind, item.tmdbID).then((info) => {
      if (!info) return;
      thumb.style.backgroundImage = info.poster ? `url(${IMG(info.poster)})` : "";
      sub.textContent = [item.kind === "tv" ? "TV" : item.kind === "person" ? "Person" : "Movie", info.year].filter(Boolean).join(" · ");
    });
    const isTarget = list.countdownTo && list.countdownTo.kind === item.kind && list.countdownTo.tmdbID === item.tmdbID;
    const move = (to) => { if (to < 0 || to >= list.items.length) return; const [m] = list.items.splice(i, 1); list.items.splice(to, 0, m); touch(); renderEditor(); };
    const li = h("li", { class: "item" },
      h("span", { class: "grip", "aria-hidden": "true" }, "⋮⋮"),
      thumb,
      h("div", {}, h("div", { class: "title" }, item.title || `#${item.tmdbID}`), sub),
      state.readOnly ? h("span") : h("div", { class: "tools" },
        item.kind !== "person" ? h("button", { class: `icon star${isTarget ? " on" : ""}`, title: "Count down to this", "aria-label": "Count down to this", onclick: () => {
          list.countdownTo = isTarget ? undefined : { kind: item.kind, tmdbID: item.tmdbID, title: item.title };
          if (!list.countdownTo) delete list.countdownTo;
          touch(); renderEditor();
        } }, isTarget ? "★" : "☆") : null,
        h("button", { class: "icon", title: "Move up", "aria-label": "Move up", disabled: i === 0, onclick: () => move(i - 1) }, "↑"),
        h("button", { class: "icon", title: "Move down", "aria-label": "Move down", disabled: i === list.items.length - 1, onclick: () => move(i + 1) }, "↓"),
        h("button", { class: "icon", title: "Remove", "aria-label": "Remove", onclick: () => { list.items.splice(i, 1); touch(); renderEditor(); renderSidebar(); } }, "✕")));
    if (!state.readOnly) makeSortable(li, i, list.items, () => { touch(); renderEditor(); });
    ul.append(li);
  });
  if (!list.items.length) ul.append(h("li", { class: "hint", style: "padding:8px" }, "No titles yet. Search to add some."));
  const added = () => new Set(list.items.map((x) => `${x.kind}:${x.tmdbID}`));
  return h("div", {}, ul, state.readOnly ? null : searchBox((r) => {
    if (added().has(`${r.kind}:${r.tmdbID}`)) return toast("Already in this list");
    list.items.push(r); touch(); renderEditor(); renderSidebar();
  }, added));
}

function searchBox(onPick, addedSet) {
  const results = h("div", { class: "results", hidden: true });
  let timer, active = -1, current = [];
  const input = h("input", {
    type: "search", placeholder: "Search TMDB for a movie, show or person…", autocomplete: "off",
    oninput: (e) => { clearTimeout(timer); timer = setTimeout(() => run(e.target.value), 250); },
    onkeydown: (e) => {
      if (results.hidden) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        active = Math.max(0, Math.min(current.length - 1, active + (e.key === "ArrowDown" ? 1 : -1)));
        [...results.children].forEach((c, i) => c.classList.toggle("active", i === active));
      } else if (e.key === "Enter" && current[active]) { e.preventDefault(); pick(current[active]); }
      else if (e.key === "Escape") results.hidden = true;
    },
    onblur: () => setTimeout(() => (results.hidden = true), 150),
  });
  const pick = (r) => { onPick({ kind: r.kind, tmdbID: r.tmdbID, title: r.title }); input.value = ""; results.hidden = true; };
  async function run(q) {
    if (!q.trim()) { results.hidden = true; return; }
    try {
      const data = await tmdb("search/multi", { query: q, include_adult: "false" });
      const added = addedSet();
      current = data.results
        .filter((r) => ["movie", "tv", "person"].includes(r.media_type))
        .slice(0, 12)
        .map((r) => ({ kind: r.media_type, tmdbID: r.id, ...describe(r, r.media_type) }));
      active = current.length ? 0 : -1;
      results.replaceChildren(...current.map((r, i) => h("div", { class: `result${i === 0 ? " active" : ""}`, onmousedown: (e) => { e.preventDefault(); pick(r); } },
        h("div", { class: "thumb", style: r.poster ? `background-image:url(${IMG(r.poster)})` : "" }),
        h("div", {}, h("div", { class: "title" }, r.title),
          h("div", { class: "sub hint" }, [r.kind === "tv" ? "TV" : r.kind === "person" ? "Person" : "Movie", r.year].filter(Boolean).join(" · "))),
        added.has(`${r.kind}:${r.tmdbID}`) ? h("span", { class: "added" }, "Added") : h("span"))));
      if (!current.length) results.replaceChildren(h("div", { class: "hint", style: "padding:8px" }, "No results"));
      results.hidden = false;
    } catch (e) { toast(e.message, true); }
  }
  return h("div", { class: "search" }, input, results);
}

function render() { renderSidebar(); renderEditor(); }

// ---------- Wiring ----------
$("#addList").addEventListener("click", () => {
  state.manifest.lists.unshift({ id: "", title: "", items: [] });
  state.selected = 0; touch(); render();
  $("#editor input")?.focus();
});
$("#save").addEventListener("click", publish);
$("#openSettings").addEventListener("click", () => {
  for (const k of Object.keys(DEFAULTS)) $(`#${k}`).value = state.settings[k] || "";
  $("#settings").showModal();
});
$("#saveSettings").addEventListener("click", () => {
  for (const k of Object.keys(DEFAULTS)) state.settings[k] = $(`#${k}`).value.trim();
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
  state.info.clear();
  load();
});
$("#viewJson").addEventListener("click", () => {
  $("#jsonPreview").textContent = JSON.stringify(cleaned(), null, 2);
  $("#jsonDialog").showModal();
});
$("#copyJson").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("#jsonPreview").textContent);
  toast("Copied");
});
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); publish(); }
});
window.addEventListener("beforeunload", (e) => { if (state.dirty) { e.preventDefault(); e.returnValue = ""; } });

load();
