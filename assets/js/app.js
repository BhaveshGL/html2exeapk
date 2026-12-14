// Html2ExeApk converter page. Everything runs in this browser; nothing is uploaded.
import * as E from "../engine/h2e-engine.js";
import { loadPicture, exeIcons, androidIcons, previewUrl } from "./icons.js";

const $ = (id) => document.getElementById(id);
const MB = 1024 * 1024;
const SKIP = /(^|\/)(\.[^/]*|thumbs\.db|desktop\.ini)$/i;
const LS = { key: "h2e.key.pem", backed: "h2e.key.backedUp", created: "h2e.key.created" };
const SETTINGS_KEY = "h2e.settings";
const state = { mode: "files", files: [], isFolder: false, icon: null, key: null, autoId: "", urls: [] };

const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); return true; } catch { return false; } },
  del: (k) => { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};

const fmt = (n) => (n < 1024 ? n + " bytes" : n < MB ? (n / 1024).toFixed(0) + " KB" : (n / MB).toFixed(1) + " MB");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const radio = (name) => document.querySelector(`input[name="${name}"]:checked`).value;
const safeFile = (s) => s.replace(/[<>:"/\\|?*\x00-\x1f]/g, "").replace(/^[\s.]+|[\s.]+$/g, "") || "My App";

// ------------------------------------------------------------------ browser check
const supported = "CompressionStream" in window && "DecompressionStream" in window && !!(window.crypto && crypto.subtle);
if (!supported) {
  $("unsupported").classList.remove("hidden");
  $("make").disabled = true;
}

// ------------------------------------------------------------------ status / errors
function setStatus(text, busy = true) {
  $("status").innerHTML = text ? (busy ? '<span class="spinner" aria-hidden="true"></span>' : "") + `<span>${esc(text)}</span>` : "";
}
function showError(msg) { const el = $("error"); el.innerHTML = msg; el.classList.remove("hidden"); el.scrollIntoView({ block: "nearest", behavior: "smooth" }); }
function hideError() { $("error").classList.add("hidden"); }
function showPageNote(html, isError) {
  const el = $("pageNote");
  el.innerHTML = html;
  el.className = "note " + (isError ? "err" : "warn");
}
function hidePageNote() { $("pageNote").className = "note warn hidden"; }
function clearResults() {
  for (const u of state.urls) URL.revokeObjectURL(u);
  state.urls = [];
  $("results").innerHTML = "";
  $("afterNote").classList.add("hidden");
}

// ------------------------------------------------------------------ step 1: files or website link
function setMode(mode) {
  state.mode = mode;
  $("tabFiles").setAttribute("aria-selected", String(mode === "files"));
  $("tabLink").setAttribute("aria-selected", String(mode === "link"));
  $("panelFiles").classList.toggle("hidden", mode !== "files");
  $("panelLink").classList.toggle("hidden", mode !== "link");
  clearResults();
  hideError();
  if (!$("bgColor").dataset.edited) $("bgColor").value = mode === "link" ? "#ffffff" : "#000000";
  if (mode === "link") { nameFromUrl(); $("webUrl").focus(); } else if (state.files.length) onEntryChange();
}
$("tabFiles").onclick = () => setMode("files");
$("tabLink").onclick = () => setMode("link");

const SLD = new Set(["co", "com", "org", "net", "gov", "ac", "edu", "or", "ne", "go", "gob", "nic"]);
function nameFromUrl() {
  if ($("appName").dataset.edited) return;
  const c = E.checkWebUrl($("webUrl").value);
  if (!c.url) return;
  const parts = new URL(c.url).hostname.replace(/^www\./, "").split(".");
  let i = Math.max(0, parts.length - 2);
  if (i > 0 && SLD.has(parts[i]) && parts[parts.length - 1].length === 2) i--;
  const words = (parts[i] || "app").split(/[-_]+/).filter(Boolean);
  $("appName").value = safeFile(words.map((w) => w[0].toUpperCase() + w.slice(1)).join(" ")).slice(0, 60);
  updateAppId();
}
$("webUrl").addEventListener("input", nameFromUrl);
$("webUrl").addEventListener("change", () => {
  const c = E.checkWebUrl($("webUrl").value);
  if (c.url) $("webUrl").value = c.url;
});

$("pickFile").onclick = () => $("fileInput").click();
$("pickFolder").onclick = () => $("folderInput").click();
$("fileInput").onchange = async (e) => {
  const f = e.target.files[0];
  e.target.value = "";
  if (f) await useFiles([{ path: f.name, file: f }], false);
};
$("folderInput").onchange = async (e) => {
  const list = [...e.target.files].map((f) => {
    const p = f.webkitRelativePath || f.name;
    const i = p.indexOf("/");
    return { path: i >= 0 ? p.slice(i + 1) : p, file: f };
  });
  e.target.value = "";
  if (list.length) await useFiles(list, true);
};

const drop = $("drop");
for (const ev of ["dragenter", "dragover"]) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); });
for (const ev of ["dragleave", "drop"]) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); });
drop.addEventListener("drop", async (e) => {
  const entries = [...(e.dataTransfer.items || [])].map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  if (entries.length === 1 && entries[0].isDirectory) {
    const list = [];
    await readDir(entries[0], "", list);
    await useFiles(list, true);
    return;
  }
  const f = [...e.dataTransfer.files].find((x) => /\.html?$/i.test(x.name));
  if (f) await useFiles([{ path: f.name, file: f }], false);
  else showPageNote("Please drop an <b>.html</b> file or a folder.", true);
});
async function readDir(dir, prefix, out) {
  const reader = dir.createReader();
  for (;;) {
    const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
    if (!batch.length) break;
    for (const ent of batch) {
      const p = prefix + ent.name;
      if (ent.isDirectory) await readDir(ent, p + "/", out);
      else out.push({ path: p, file: await new Promise((res, rej) => ent.file(res, rej)) });
    }
  }
}

const depth = (p) => p.split("/").length;

async function useFiles(list, isFolder) {
  clearResults();
  hideError();
  list = list.filter((x) => !SKIP.test(x.path));
  const html = list.filter((x) => /\.html?$/i.test(x.path)).map((x) => x.path)
    .sort((a, b) => depth(a) - depth(b) || (/(^|\/)index\.html?$/i.test(b) - /(^|\/)index\.html?$/i.test(a)) || a.localeCompare(b));
  if (!html.length) { showPageNote("There is no <b>.html</b> page in what you chose.", true); return; }
  const total = list.reduce((s, x) => s + x.file.size, 0);
  if (total > 1024 * MB) {
    showPageNote(`That is ${fmt(total)} of files, which is too much for one app. Put your page and only its own files in a folder of their own.`, true);
    return;
  }
  state.files = list;
  state.isFolder = isFolder;
  const sel = $("entry");
  sel.innerHTML = html.map((p) => `<option>${esc(p)}</option>`).join("");
  $("entryRow").classList.toggle("hidden", html.length < 2);
  $("picked").classList.remove("hidden");
  $("picked").innerHTML = isFolder
    ? `📁 Folder with <strong>${list.length}</strong> file(s), ${fmt(total)} in total.`
    : `📄 <strong>${esc(list[0].path)}</strong> (${fmt(total)})`;
  await onEntryChange();
  if (total > 200 * MB) showPageNote(`Your page and its files are ${fmt(total)}. The apps will be big. If the folder contains things your page doesn't need, leave them out.`, false);
}
$("entry").onchange = onEntryChange;

// Files the page itself loads from next to it (only real elements, not text inside scripts).
function localRefs(text) {
  let doc;
  try { doc = new DOMParser().parseFromString(text, "text/html"); } catch { return []; }
  const refs = [];
  const sel = "script[src], link[rel~=stylesheet][href], link[rel~=icon][href], link[rel=manifest][href], img[src], "
    + "audio[src], video[src], video[poster], source[src], track[src], iframe[src], embed[src], object[data], image[href]";
  for (const el of doc.querySelectorAll(sel)) {
    for (const attr of ["src", "href", "poster", "data"]) if (el.hasAttribute(attr)) refs.push(el.getAttribute(attr));
  }
  const css = [...doc.querySelectorAll("style")].map((s) => s.textContent).join("\n")
    + [...doc.querySelectorAll("[style]")].map((e) => e.getAttribute("style")).join("\n");
  for (const m of css.matchAll(/url\(\s*["']?([^"')]+)/gi)) refs.push(m[1]);
  const found = new Set();
  for (let ref of refs) {
    ref = (ref || "").trim().split(/[?#]/)[0];
    if (!ref || /^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith("//") || !/^[\w\-./%@ ()~]+$/.test(ref)) continue;
    found.add(ref);
  }
  return [...found];
}
function guessName(text, path) {
  let t = "";
  try { t = new DOMParser().parseFromString(text.slice(0, 200000), "text/html").title || ""; } catch { /* ignore */ }
  t = t.replace(/\s+/g, " ").trim().split(/\s+[—–|-]\s+/)[0].trim();
  if (!t) t = path.split("/").pop().replace(/\.html?$/i, "").replace(/[_-]+/g, " ").replace(/\s*\(\d+\)$/, "").trim();
  return safeFile(t).slice(0, 60);
}
async function onEntryChange() {
  const entry = $("entry").value;
  const f = state.files.find((x) => x.path === entry);
  const text = await f.file.text();
  if (!$("appName").dataset.edited) {
    $("appName").value = guessName(text, entry);
    updateAppId();
  }
  hidePageNote();
  if (!state.isFolder) {
    const refs = localRefs(text);
    if (refs.length) {
      showPageNote(`This page uses ${refs.length} other file(s), for example “${esc(refs[0])}”. To include them in your app, `
        + `<button type="button" class="btn-link" id="switchToFolder">choose the page's folder instead</button>.`, false);
      $("switchToFolder").onclick = () => $("folderInput").click();
    }
  }
}

// ------------------------------------------------------------------ step 2: name, icon, app id
function updateAppId() {
  const idEl = $("appId");
  if (!idEl.value || idEl.value === state.autoId) {
    state.autoId = E.suggestAppId($("appName").value || "app");
    idEl.value = state.autoId;
  }
}
$("appName").addEventListener("input", () => { $("appName").dataset.edited = "1"; updateAppId(); });

$("pickIcon").onclick = () => $("iconInput").click();
$("iconInput").onchange = async (e) => {
  const f = e.target.files[0];
  e.target.value = "";
  if (!f) return;
  try {
    state.icon = await loadPicture(f);
    $("iconPreview").style.backgroundImage = `url(${previewUrl(state.icon)})`;
    $("clearIcon").classList.remove("hidden");
  } catch {
    showError("That picture could not be opened. Please choose a PNG or JPG picture.");
  }
};
$("clearIcon").onclick = () => {
  state.icon = null;
  $("iconPreview").style.backgroundImage = "url(assets/img/icon-192.png)";
  $("clearIcon").classList.add("hidden");
};

// ------------------------------------------------------------------ step 3: options
$("bgColor").addEventListener("input", () => { $("bgColor").dataset.edited = "1"; });

// remember the visitor's settings (not the page, name or App ID) for next time
const SETTING_IDS = ["wantExe", "wantApk", "wantAab", "bgColor", "zoom", "winW", "winH", "resizable", "onTop", "fullscreen", "keepOn"];
const SETTING_RADIOS = ["winMode", "orient", "links"];
function saveSettings() {
  const s = {};
  for (const id of SETTING_IDS) s[id] = $(id).type === "checkbox" ? $(id).checked : $(id).value;
  for (const n of SETTING_RADIOS) s[n] = radio(n);
  s.bgEdited = !!$("bgColor").dataset.edited;
  store.set(SETTINGS_KEY, JSON.stringify(s));
}
function loadSettings() {
  let s;
  try { s = JSON.parse(store.get(SETTINGS_KEY) || "null"); } catch { s = null; }
  if (!s) return;
  for (const id of SETTING_IDS) {
    if (!(id in s)) continue;
    if ($(id).type === "checkbox") $(id).checked = !!s[id]; else $(id).value = s[id];
  }
  for (const n of SETTING_RADIOS) {
    const r = s[n] && document.querySelector(`input[name="${n}"][value="${CSS.escape(String(s[n]))}"]`);
    if (r) r.checked = true;
  }
  if (s.bgEdited) $("bgColor").dataset.edited = "1";
}
loadSettings();

function syncOptions() {
  const android = $("wantApk").checked || $("wantAab").checked;
  $("andOpts").classList.toggle("hidden", !android);
  $("winOpts").classList.toggle("hidden", !$("wantExe").checked);
}
for (const id of ["wantExe", "wantApk", "wantAab"]) $(id).addEventListener("change", syncOptions);
syncOptions();

// ------------------------------------------------------------------ signing key
function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
function renderKey() {
  const has = !!state.key;
  const created = store.get(LS.created);
  $("keyStatus").innerHTML = has
    ? `Saved in this browser${created ? " (created " + esc(new Date(created).toLocaleDateString()) + ")" : ""}. `
      + (store.get(LS.backed) ? "Backup downloaded ✓" : "<b>⚠️ Not backed up yet. Download the backup and keep it safe!</b>")
    : "No key yet. One is created the first time you make an Android app. Already have a key (from this site or the desktop converter)? Choose “Use my key file…”.";
  $("keyDownload").disabled = !has;
  $("keyForget").classList.toggle("hidden", !has);
}
function downloadKey() {
  saveBlob(new Blob([E.keyToPem(state.key)], { type: "application/x-pem-file" }), "html2exeapk-signing-key.pem");
  store.set(LS.backed, "1");
  renderKey();
}
async function loadStoredKey() {
  const pem = store.get(LS.key);
  if (pem && supported) {
    try { state.key = await E.keyFromPem(pem); } catch { state.key = null; }
  }
  renderKey();
}
$("keyDownload").onclick = downloadKey;
$("keyImport").onclick = () => $("keyInput").click();
$("keyInput").onchange = async (e) => {
  const files = [...e.target.files];
  e.target.value = "";
  if (!files.length) return;
  try {
    const key = await E.keyFromPem(...(await Promise.all(files.map((f) => f.text()))));
    if (state.key && (await E.certFingerprint(state.key)) !== (await E.certFingerprint(key))
        && !confirm("Replace the key saved in this browser with the one from your file?\n\nApps you made with the old key can only be updated with the old key.")) return;
    state.key = key;
    store.set(LS.key, E.keyToPem(key));
    store.set(LS.created, new Date().toISOString());
    store.set(LS.backed, "1");
    renderKey();
    setStatus("Your key file is ready to use.", false);
  } catch (err) {
    showError(esc(err.message));
  }
};
$("keyForget").onclick = () => {
  if (!confirm("Remove your signing key from this browser?\n\nOnly do this if you have downloaded the backup. Without it you can't update your Android apps.")) return;
  state.key = null;
  for (const k of Object.values(LS)) store.del(k);
  renderKey();
};

function keyDialog() {
  return new Promise((resolve) => {
    const dlg = $("keyDialog");
    $("dlgDone").disabled = true;
    $("dlgDownload").onclick = () => { downloadKey(); $("dlgDone").disabled = false; };
    $("dlgDone").onclick = () => { dlg.close(); resolve(); };
    dlg.addEventListener("cancel", (ev) => ev.preventDefault(), { once: true });
    dlg.showModal();
  });
}
async function ensureKey() {
  if (state.key) return;
  setStatus("Creating your personal signing key (one time only)…");
  state.key = await E.createSigningKey();
  const saved = store.set(LS.key, E.keyToPem(state.key));
  store.set(LS.created, new Date().toISOString());
  store.del(LS.backed);
  renderKey();
  if (!saved) console.warn("This browser would not keep the key; the backup file is the only copy.");
  await keyDialog();
}

// ------------------------------------------------------------------ make
async function fetchBytes(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Could not load ${url} (${r.status}). Check your connection and try again.`);
  return new Uint8Array(await r.arrayBuffer());
}

function addResult(icon, what, file, bytes, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  state.urls.push(url);
  const div = document.createElement("div");
  div.className = "result";
  div.innerHTML = `<div><span class="what">${icon} ${esc(what)}</span><br><span class="size">${esc(file)} · ${fmt(bytes.length)}</span></div>`;
  const a = document.createElement("a");
  a.className = "btn";
  a.href = url;
  a.download = file;
  a.textContent = "⬇ Download";
  div.appendChild(a);
  $("results").appendChild(div);
}

let busy = false;
$("make").onclick = async () => {
  if (busy) return;
  hideError();
  clearResults();
  const linkMode = state.mode === "link";
  let url = "";
  if (linkMode) {
    const c = E.checkWebUrl($("webUrl").value);
    if (c.error) return showError(esc(c.error));
    url = c.url;
    $("webUrl").value = url;
  } else if (!state.files.length) {
    return showError("Please choose your web page first (step 1).");
  }
  const want = { exe: $("wantExe").checked, apk: $("wantApk").checked, aab: $("wantAab").checked };
  if (!want.exe && !want.apk && !want.aab) return showError("Please tick at least one thing to make (step 3).");
  const name = $("appName").value.trim() || "My App";
  const android = want.apk || want.aab;
  const appId = $("appId").value.trim();
  const versionCode = Number($("vCode").value);
  if (android) {
    const err = E.checkAppId(appId);
    if (err) { $("andOpts").open = true; return showError(esc(err)); }
    if (!Number.isInteger(versionCode) || versionCode < 1) { $("andOpts").open = true; return showError("The version number must be a whole number, 1 or more."); }
  }
  const width = Number($("winW").value), height = Number($("winH").value);
  if (want.exe && !(width >= 320 && width <= 7680 && height >= 240 && height <= 4320)) {
    $("winOpts").open = true;
    return showError("The window size must be between 320 × 240 and 7680 × 4320.");
  }
  const look = { background: $("bgColor").value, zoom: $("zoom").checked, links: radio("links") };
  saveSettings();
  busy = true;
  $("make").disabled = true;
  const stem = safeFile(name);
  const tips = [];
  try {
    let files = [], entry = "";
    if (!linkMode) {
      setStatus("Reading your files…");
      files = await Promise.all(state.files.map(async (x) => ({ path: x.path, data: new Uint8Array(await x.file.arrayBuffer()) })));
      entry = $("entry").value;
    }
    if (want.exe) {
      setStatus("Loading the Windows app engine (12 MB, first time only)…");
      const player = await fetchBytes("assets/engine/player.exe");
      const icons = state.icon ? await exeIcons(state.icon) : null;
      const exe = await E.buildExe({
        player, files, entry, url, name, window: radio("winMode"), icons, width, height,
        resizable: $("resizable").checked, onTop: $("onTop").checked, ...look, progress: setStatus,
      });
      addResult("🖥️", "Windows app", stem + ".exe", exe, "application/octet-stream");
      tips.push("<b>Windows:</b> your browser may ask you to <i>Keep</i> the file, and Windows may say “Windows protected your PC”. Click <b>More info → Run anyway</b>. <a href=\"guides/html-to-exe.html\">Windows guide</a>");
    }
    if (android) {
      await ensureKey();
      setStatus("Making the Android icons…");
      const icons = state.icon ? await androidIcons(state.icon) : null;
      const common = {
        files, entry, url, name, appId, versionCode, versionName: $("vName").value.trim() || String(versionCode),
        orientation: radio("orient"), fullscreen: $("fullscreen").checked, keepScreenOn: $("keepOn").checked,
        ...look, icons, key: state.key, progress: setStatus,
      };
      if (want.apk) {
        const apk = await E.buildApk({ ...common, template: await fetchBytes("assets/engine/template.apk") });
        addResult("📱", "Android app", stem + ".apk", apk, "application/vnd.android.package-archive");
        tips.push("<b>Android:</b> copy the .apk to your phone and tap it to install. <a href=\"guides/install-apk.html\">How to install an APK</a>");
      }
      if (want.aab) {
        const aab = await E.buildAab({ ...common, template: await fetchBytes("assets/engine/template.aab") });
        addResult("▶️", "Google Play file", stem + ".aab", aab, "application/octet-stream");
        tips.push("<b>Google Play:</b> upload the .aab in Play Console. <a href=\"guides/publish-google-play.html\">Publishing guide</a>");
      }
    }
    if (linkMode) tips.push("<b>Website app:</b> it opens <i>" + esc(url) + "</i> and needs internet. Changes you make to your website show up in the app straight away. No new app is needed.");
    setStatus("Done! Download your files below.", false);
    const note = $("afterNote");
    note.innerHTML = tips.map((t) => `<p>${t}</p>`).join("");
    note.classList.remove("hidden");
    $("results").scrollIntoView({ block: "nearest", behavior: "smooth" });
  } catch (err) {
    console.error(err);
    setStatus("");
    showError("Something went wrong: " + esc(err.message || err));
  } finally {
    busy = false;
    $("make").disabled = !supported;
  }
};

loadStoredKey();

// test hook for automated checks (harmless for visitors)
window.__h2e = { state, useFiles, setMode };
