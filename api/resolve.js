const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

async function fetchText(url, referer = null) {
  const headers = { "User-Agent": CHROME_UA };
  if (referer) headers["Referer"] = referer;
  const res = await fetch(url, { headers, redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return { finalUrl: res.url, html: await res.text() };
}

async function followSingleRedirect(url, referer = null) {
  const headers = { "User-Agent": CHROME_UA };
  if (referer) headers["Referer"] = referer;
  const res = await fetch(url, { headers, redirect: "manual" });
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get("Location");
    if (loc) return new URL(loc, url).toString();
  }
  if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
  return url;
}

async function isReachable(url) {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": CHROME_UA, Range: "bytes=0-0" },
      redirect: "follow",
    });
    return res.status === 200 || res.status === 206;
  } catch {
    return false;
  }
}

async function fetchHubCloudMirrorHtml(filesdlHtml) {
  const hcM = filesdlHtml.match(/<a[^>]+href=["'](https?:\/\/[^"']*hubcloud[^"']+)["']/i);
  if (!hcM) throw new Error("HubCloud link not found");
  const hcUrl = hcM[1].replace(/&amp;/g, "&");
  const { html: hcHtml } = await fetchText(hcUrl);
  const gM = hcHtml.match(/https?:\/\/gamerxyt\.com\/[^"'\s<>]+/i);
  if (gM) {
    const { html: gHtml } = await fetchText(gM[0].replace(/&amp;/g, "&"), hcUrl);
    return gHtml;
  }
  const lower = hcHtml.toLowerCase();
  if (
    lower.includes("pixelserver") ||
    lower.includes("pixeldrain") ||
    lower.includes("iwebp.store") ||
    lower.includes("r2.cloudflarestorage.com") ||
    lower.includes("hbplay.pages.dev") ||
    lower.includes("play4u.pages.dev")
  ) {
    return hcHtml;
  }
  throw new Error("HubCloud mirror page not found");
}

async function resolveFsl(mirrorPromise) {
  const gHtml = await mirrorPromise;
  const candidates = [];
  for (const m of gHtml.matchAll(/<a[^>]+href=["'](https?:\/\/[^"']*r2\.cloudflarestorage\.com[^"']+)["']/gi)) {
    const u = m[1].replace(/&amp;/g, "&");
    if (!candidates.includes(u)) candidates.push(u);
  }
  for (const m of gHtml.matchAll(/href=["']https?:\/\/(?:hbplay|play4u)\.pages\.dev\/\?u=([^"']+)["']/gi)) {
    try {
      const u = Buffer.from(m[1], "base64").toString("utf8").trim();
      if (u && !candidates.includes(u)) candidates.push(u);
    } catch {}
  }
  for (const cand of candidates) {
    if (await isReachable(cand)) return cand;
  }
  throw new Error("FSL Server unavailable");
}

async function resolvePixeldrain(filesdlHtml, mirrorPromise) {
  const pdPat = /https?:\/\/[^"'\s<>]*(?:pixeldrain\.[a-z]+|iwebp\.store)\/(?:u|api\/file)\/([A-Za-z0-9_-]+)/gi;
  for (const m of filesdlHtml.matchAll(pdPat)) {
    const apiUrl = `https://pixeldrain.dev/api/file/${m[1]}`;
    if (await isReachable(apiUrl)) return apiUrl;
  }
  const gHtml = await mirrorPromise;
  for (const m of gHtml.matchAll(pdPat)) {
    const apiUrl = `https://pixeldrain.dev/api/file/${m[1]}`;
    if (await isReachable(apiUrl)) return apiUrl;
  }
  throw new Error("Pixeldrain unavailable");
}

async function resolve10Gbps(filesdlHtml, curUrl, mirrorPromise) {
  const zm = filesdlHtml.match(/<a[^>]+href=["']([^"']*zdownload\.php[^"']*)["']/i);
  if (zm) {
    try {
      return await followSingleRedirect(zm[1].replace(/&amp;/g, "&"), curUrl);
    } catch {}
  }
  const gHtml = await mirrorPromise;
  const gp = gHtml.match(/<a[^>]+href=["']([^"']*gpdl\.php[^"']*)["']/i);
  if (gp) {
    return await followSingleRedirect(gp[1].replace(/&amp;/g, "&"), "https://gamerxyt.com/");
  }
  const btn = gHtml.match(/<a[^>]+href=["'](https?:\/\/[^"']+)["'][^>]*>[^<]*10Gbps[^<]*<\/a>/i);
  if (btn) {
    return await followSingleRedirect(btn[1].replace(/&amp;/g, "&"), "https://gamerxyt.com/");
  }
  throw new Error("10Gbps link unavailable");
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  const target = req.query?.url;
  const preferred = String(req.query?.source || "AUTO").toUpperCase();

  if (!target) {
    return res.status(400).json({ error: "Missing url parameter" });
  }

  try {
    const { finalUrl: curUrl, html: htmlStr } = await fetchText(target);
    const available = {};

    const r2Match = htmlStr.match(/<a[^>]+href=["'](https?:\/\/[^"']*\.r2\.dev\/[^"']*)["']/i);
    const r2Candidate = r2Match ? r2Match[1].replace(/&amp;/g, "&") : null;

    if (preferred === "CLOUD") {
      if (!r2Candidate) {
        return res.status(404).json({ error: "Cloud Direct (r2.dev) not available" });
      }
      return res.status(200).json({ url: r2Candidate, source: "CLOUD", available: { CLOUD: r2Candidate } });
    }

    const mirrorPromise = fetchHubCloudMirrorHtml(htmlStr).catch(() => "");

    const [cloudRes, fslRes, pdRes, zRes] = await Promise.allSettled([
      r2Candidate ? isReachable(r2Candidate).then((ok) => { if (!ok) throw new Error("r2.dev unreachable"); return r2Candidate; }) : Promise.reject(new Error("no r2")),
      resolveFsl(mirrorPromise),
      resolvePixeldrain(htmlStr, mirrorPromise),
      resolve10Gbps(htmlStr, curUrl, mirrorPromise),
    ]);

    if (cloudRes.status === "fulfilled") available.CLOUD = cloudRes.value;
    if (fslRes.status === "fulfilled") available.FSL = fslRes.value;
    if (pdRes.status === "fulfilled") available.PIXELDRAIN = pdRes.value;
    if (zRes.status === "fulfilled") available.ZDOWNLOAD = zRes.value;

    let chosenSource = null;
    if (preferred !== "AUTO" && available[preferred]) {
      chosenSource = preferred;
    } else if (preferred === "AUTO") {
      for (const s of ["FSL", "CLOUD", "PIXELDRAIN", "ZDOWNLOAD"]) {
        if (available[s]) {
          chosenSource = s;
          break;
        }
      }
    }

    if (!chosenSource) {
      return res.status(404).json({
        error: "No playable browser stream found for this movie",
        available,
      });
    }

    return res.status(200).json({
      url: available[chosenSource],
      source: chosenSource,
      available,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Resolve failed" });
  }
};
