// Shared by every page: support button and (optional) Google AdSense.
import { SITE } from "./site-config.js";

if (SITE.supportUrl) {
  for (const el of document.querySelectorAll("[data-support]")) {
    const a = document.createElement("a");
    a.href = SITE.supportUrl;
    a.target = "_blank";
    a.rel = "noopener";
    a.className = "btn";
    a.textContent = SITE.supportLabel || "Support this site";
    el.appendChild(a);
    el.classList.remove("hidden");
  }
}

if (SITE.adsenseClient) {
  // Google "Auto ads": Google decides where ads go. Turn on Google's own consent message
  // (AdSense > Privacy & messaging) so visitors from Europe/UK are asked first.
  const s = document.createElement("script");
  s.async = true;
  s.crossOrigin = "anonymous";
  s.src = "https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=" + encodeURIComponent(SITE.adsenseClient);
  document.head.appendChild(s);
  document.body.classList.add("ads-on");
}

if (SITE.contactEmail) {
  for (const el of document.querySelectorAll("[data-contact]")) {
    const a = document.createElement("a");
    a.href = "mailto:" + SITE.contactEmail;
    a.textContent = SITE.contactEmail;
    el.replaceChildren(a);
  }
}

const y = document.getElementById("year");
if (y) y.textContent = new Date().getFullYear();
