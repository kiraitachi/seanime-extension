/// <reference path="../_external/.onlinestream-provider.d.ts" />
/// <reference path="../_external/core.d.ts" />

// Eporner (https://www.eporner.com) provider for Seanime.
// Search + metadata use Eporner's official webmaster API (JSON, /api/v2/video/...).
// The stream URL comes from the video page's player endpoint (/xhr/video/<id>).
// Eporner has no series/episodes: every video is exposed as a one-episode "series".
// Use Seanime's manual match to search by your own keywords. Every stage logs with the [EP] prefix.

const BASE_URL = "https://www.eporner.com";
const API_URL = `${BASE_URL}/api/v2/video`;
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// Optional FlareSolverr (reachable from the Seanime host), used when plain requests get 403 / a challenge.
// Example: "http://127.0.0.1:8191/v1". Empty = disabled.
const FLARESOLVERR_URL = "";

// ---------- State ----------
let chromeMissing = false;
let blockedUntil = 0;
const BLOCK_COOLDOWN_MS = 2 * 60 * 1000; // restarting Seanime / reloading the extension resets it
let lastFetchBlocked = false;
let blockReason = ""; // why the last block happened, repeated in every cooldown message
const searchCache = new Map<string, { until: number; results: SearchResult[] }>();

// ---------- Utilities ----------
function log(...args: any[]) {
    console.log("[EP]", ...args);
}

function headersFor(referer?: string, json = false): Record<string, string> {
    const h: Record<string, string> = {
        "User-Agent": UA,
        "Accept": json ? "application/json, text/plain, */*" : "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Sec-Ch-Ua": '"Chromium";v="131", "Not_A Brand";v="24", "Google Chrome";v="131"',
        "Sec-Ch-Ua-Mobile": "?0",
        "Sec-Ch-Ua-Platform": '"Linux"',
    };
    if (json) {
        h["X-Requested-With"] = "XMLHttpRequest";
        h["Sec-Fetch-Dest"] = "empty";
        h["Sec-Fetch-Mode"] = "cors";
        h["Sec-Fetch-Site"] = "same-origin";
    } else {
        h["Upgrade-Insecure-Requests"] = "1";
        h["Sec-Fetch-Dest"] = "document";
        h["Sec-Fetch-Mode"] = "navigate";
        h["Sec-Fetch-Site"] = referer ? "same-origin" : "none";
    }
    if (referer) h["Referer"] = referer;
    return h;
}

function blockedBody(text: string, json: boolean): boolean {
    if (!text) return true;
    if (json) return !/^\s*[\[{]/.test(text);
    return text.length < 1500 || /<title>\s*Just a moment|cf-challenge|Checking your browser|cf-turnstile/i.test(text.slice(0, 6000));
}

// One plain request, then FlareSolverr (if configured), then ChromeDP. Never retries the same URL in a loop.
async function getText(url: string, opts: { referer?: string; json?: boolean; waitMs?: number } = {}): Promise<string> {
    const json = !!opts.json;
    lastFetchBlocked = false;
    if (Date.now() < blockedUntil) {
        lastFetchBlocked = true;
        log(`cooling down (${Math.ceil((blockedUntil - Date.now()) / 1000)}s left), not requesting ${url} | last block: ${blockReason}`);
        return "";
    }

    let text = "";
    let status = 0;
    let challengeSeen = false;
    try {
        const res = await fetch(url, { headers: headersFor(opts.referer, json) });
        if (res.ok) {
            text = await res.text();
            if (!blockedBody(text, json)) return text;
            challengeSeen = true;
            log(`HTTP ${res.status} but unexpected body for ${url} | head: ${text.slice(0, 160).replace(/\s+/g, " ")}`);
        } else {
            status = res.status;
            log(`fetch ${url} -> HTTP ${res.status}`);
        }
    } catch (e) {
        log(`fetch ${url} threw:`, String(e));
    }

    if (FLARESOLVERR_URL) {
        try {
            log("trying FlareSolverr for", url);
            const res = await fetch(FLARESOLVERR_URL, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ cmd: "request.get", url, maxTimeout: 60000 }),
                timeout: 75,
            } as any);
            const j: any = await res.json();
            let solved: string = j?.solution?.response || "";
            if (json) {
                const pre = solved.match(/<pre[^>]*>([\s\S]*?)<\/pre>/i);
                if (pre) solved = pre[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
            }
            if (j?.status === "ok" && !blockedBody(solved, json)) return solved;
            log("FlareSolverr gave no usable response:", String(j?.message || j?.status || "").slice(0, 150));
        } catch (e) {
            log("FlareSolverr failed:", String(e));
        }
    }

    if (!chromeMissing) {
        log(`blocked/challenge for ${url}, falling back to ChromeDP`);
        let browser: any;
        try {
            browser = await ChromeDP.newBrowser({ timeout: 60000 });
            await browser.navigate(url);
            for (let i = 0; i < 15; i++) {
                const title = await browser.evaluate("document.title");
                if (title && !/just a moment/i.test(title)) break;
                await browser.sleep(2000);
            }
            await browser.sleep((opts.waitMs || 4000) / 2);
            text = await browser.evaluate(json ? "document.body.innerText" : "document.documentElement.outerHTML");
            if (!blockedBody(text, json)) return text;
        } catch (e) {
            const msg = String(e);
            log("ChromeDP failed:", msg);
            if (/executable file not found|failed to start browser/i.test(msg)) {
                chromeMissing = true;
                log(`>>> blocked (HTTP ${status || "?"}) and Chrome is not installed on the Seanime host: install chromium or set FLARESOLVERR_URL.`);
            }
        } finally {
            if (browser) await browser.close();
        }
    } else {
        log(">>> still blocked: install chromium on the Seanime host or set FLARESOLVERR_URL.");
    }

    lastFetchBlocked = true;
    const realBlock = [403, 429, 503].includes(status) || challengeSeen || chromeMissing;
    blockReason = `HTTP ${status || "?"}${challengeSeen ? " + challenge/unexpected body" : ""}${chromeMissing ? ", Chrome not installed" : ""} on ${url}`;
    log(`FAILED: ${blockReason}${realBlock ? "" : " (not a block: no cooldown)"}`);
    if (realBlock) blockedUntil = Date.now() + BLOCK_COOLDOWN_MS;
    return "";
}

async function getJson(url: string, referer?: string): Promise<any> {
    const text = await getText(url, { referer, json: true });
    if (!text) return null;
    try {
        return JSON.parse(text.trim());
    } catch (e) {
        log("JSON parse failed:", String(e), "| head:", text.slice(0, 150));
        return null;
    }
}

// base-N encoder used by the player's request hash (same scheme as the site's own JS)
function encodeBase36(n: number): string {
    const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
    if (n === 0) return "0";
    let out = "";
    while (n > 0) {
        out = alphabet[n % 36] + out;
        n = Math.floor(n / 36);
    }
    return out;
}

// 32 hex chars -> four 8-char chunks, each converted from base 16 to base 36
function calcHash(hex: string): string {
    let out = "";
    for (let i = 0; i < 32; i += 8) out += encodeBase36(parseInt(hex.slice(i, i + 8), 16));
    return out;
}

function findMediaUrls(raw: string): string[] {
    const text = raw.replace(/\\u0026/gi, "&").replace(/\\\//g, "/").replace(/&amp;/g, "&");
    const found = new Set<string>();
    for (const m of text.matchAll(/https?:\/\/[^\s"'<>\\)\]]+?\.(?:m3u8|mp4)(?:\?[^\s"'<>\\)\]]*)?/gi)) found.add(m[0]);
    return Array.from(found);
}

// ---------- Provider ----------
class Provider {
    getSettings(): Settings {
        return { episodeServers: ["Eporner"], supportsDub: false };
    }

    async search(opts: SearchOptions): Promise<SearchResult[]> {
        const media: any = (opts as any).media || {};
        const titles: string[] = [];
        for (const t of [opts.query, media.englishTitle, media.romajiTitle]) {
            if (typeof t !== "string") continue;
            const c = t.replace(/\s+/g, " ").trim();
            if (c.length > 1 && !titles.some(x => x.toLowerCase() === c.toLowerCase())) titles.push(c);
        }
        log("candidate queries:", JSON.stringify(titles));

        for (const q of titles.slice(0, 2)) {
            const key = q.toLowerCase();
            const cached = searchCache.get(key);
            if (cached && cached.until > Date.now()) {
                log("search: cache hit");
                if (cached.results.length) return cached.results;
                continue;
            }

            const url = `${API_URL}/search/?query=${encodeURIComponent(q)}&per_page=20&page=1&thumbsize=small&order=most-popular&lq=1&format=json`;
            log("search:", url);
            const data = await getJson(url);
            if (!data) {
                if (lastFetchBlocked) return [];
                continue;
            }

            const videos: any[] = Array.isArray(data.videos) ? data.videos : [];
            const results: SearchResult[] = videos
                .filter(v => v && v.id && v.title)
                .map(v => ({
                    id: String(v.id),
                    title: String(v.title),
                    url: v.url || `${BASE_URL}/embed/${v.id}/`,
                    subOrDub: "sub",
                } as SearchResult));
            log(`search found ${results.length} videos for "${q}" (total ${data.total_count ?? "?"})`);
            searchCache.set(key, { until: Date.now() + (results.length ? 30 : 2) * 60 * 1000, results });
            if (results.length) return results;
        }
        return [];
    }

    // A video is a one-episode series.
    async findEpisodes(id: string): Promise<EpisodeDetails[]> {
        log("episodes for video:", id);
        let url = "";
        let title = "";
        const data = await getJson(`${API_URL}/id/?id=${encodeURIComponent(id)}&thumbsize=small&format=json`);
        if (data) {
            url = data.url || "";
            title = data.title || "";
        } else if (lastFetchBlocked) {
            return [];
        }
        return [{ id, number: 1, url: url || `${BASE_URL}/embed/${id}/`, title: title || "Video" }];
    }

    async findEpisodeServer(episode: EpisodeDetails, server: string): Promise<EpisodeServer> {
        const pageUrl = episode.url || `${BASE_URL}/embed/${episode.id}/`;
        log("sources for:", pageUrl);
        const videoSources: VideoSource[] = [];

        try {
            const html = await getText(pageUrl, { referer: BASE_URL + "/", waitMs: 6000 });
            const hashHex = (html.match(/hash\s*[:=]\s*["']([\da-f]{32})["']/i) || [])[1];
            log(hashHex ? "player hash found" : "no player hash in page; head: " + html.slice(0, 200).replace(/\s+/g, " "));

            if (hashHex) {
                const xhrUrl = `${BASE_URL}/xhr/video/${episode.id}?hash=${calcHash(hashHex)}&device=generic&domain=www.eporner.com&fallback=false&embed=false&supportedFormats=dash,mp4&_=${Date.now()}`;
                log("player endpoint:", xhrUrl);
                const data = await getJson(xhrUrl, pageUrl);
                const sources = data?.sources;
                if (sources && typeof sources === "object") {
                    for (const kind of Object.keys(sources)) {
                        if (kind === "dash") continue; // Seanime plays mp4 / m3u8
                        const group = sources[kind];
                        if (!group || typeof group !== "object") continue;
                        for (const label of Object.keys(group)) {
                            let src: string = group[label]?.src || "";
                            if (!src) continue;
                            if (src.startsWith("//")) src = "https:" + src;
                            videoSources.push({
                                url: src,
                                type: kind === "hls" || /\.m3u8/i.test(src) ? "m3u8" : "mp4",
                                quality: group[label]?.labelShort || label,
                                subtitles: [],
                            } as VideoSource);
                        }
                    }
                } else if (data) {
                    log("player endpoint returned no sources:", JSON.stringify(data).slice(0, 200));
                }
            }

            // fallback: media URLs sitting in the page itself
            if (videoSources.length === 0 && html) {
                for (const u of findMediaUrls(html)) {
                    videoSources.push({ url: u, type: /\.m3u8/i.test(u) ? "m3u8" : "mp4", quality: "auto", subtitles: [] } as VideoSource);
                }
                if (videoSources.length) log(`fallback: ${videoSources.length} media urls in page`);
            }
        } catch (e: any) {
            log("findEpisodeServer error:", e?.message || String(e));
        }

        // highest quality first
        const height = (q: string) => parseInt((q.match(/(\d{3,4})/) || [])[1] || "0", 10);
        videoSources.sort((a, b) => height(b.quality) - height(a.quality));

        log(`returning ${videoSources.length} sources`, JSON.stringify(videoSources.map(v => `${v.quality} ${v.url}`)));
        return {
            server: "Eporner",
            headers: { "Referer": BASE_URL + "/", "Origin": BASE_URL, "User-Agent": UA },
            videoSources,
        };
    }
}
