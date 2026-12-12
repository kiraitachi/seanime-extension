/// <reference path="../_external/.onlinestream-provider.d.ts" />
/// <reference path="../_external/core.d.ts" />

// Hentaila (https://hentaila.io) provider for Seanime.
// Site layout: series at /serie/<slug>/, episodes at /ver/<slug>-episodio-<n>/.
// The player markup is extracted generically (iframes, base64 blobs, packed JS, direct m3u8/mp4,
// ChromeDP network sniffing as a last resort). Every stage logs with the [HL] prefix.

const BASE_URL = "https://hentaila.io";
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const IGNORED_HOSTS = /google|gstatic|facebook|twitter|histats|doubleclick|hentaihub|theporndude|cloudflare\.com\/cdn-cgi|adsterra|exoclick|juicyads|disqus/i;
const NON_MEDIA_EXT = /\.(?:js|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|vtt|srt|ass|json)(?:\?|$)/i;

// ---------- Utilities ----------
function log(...args: any[]) {
    console.log("[HL]", ...args);
}

function absUrl(href: string, base: string = BASE_URL): string {
    if (!href) return "";
    href = href.trim();
    if (/^https?:\/\//i.test(href)) return href;
    if (href.startsWith("//")) return "https:" + href;
    if (href.startsWith("/")) return new URL(base).origin + href;
    return base.replace(/\/[^\/]*$/, "/") + href;
}

function originOf(url: string): string {
    try { return new URL(url).origin; } catch (e) { return BASE_URL; }
}

function unescapeJs(s: string): string {
    return s
        .replace(/\\u0026/gi, "&")
        .replace(/\\u002F/gi, "/")
        .replace(/\\\//g, "/")
        .replace(/&amp;/g, "&");
}

function isChallenge(html: string): boolean {
    if (!html || html.length < 1500) return true;
    return /<title>\s*Just a moment|cf-challenge|Checking your browser|cf-turnstile/i.test(html.slice(0, 6000));
}

function b64decode(s: string): string {
    let t = s.replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
    while (t.length % 4) t += "=";
    if (typeof Buffer !== "undefined") return Buffer.from(t, "base64").toString("utf8");
    return atob(t);
}

function slugToTitle(slug: string): string {
    return slug.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

// Collapse "Drop Out Drop Out — portada Drop Out 6" style anchor text into "Drop Out".
function cleanAnchorTitle(raw: string, slug: string): string {
    let t = (raw || "").replace(/\s+/g, " ").split(/\s[—-]\s*portada/i)[0].trim();
    const w = t.split(" ");
    if (w.length >= 2 && w.length % 2 === 0) {
        const a = w.slice(0, w.length / 2).join(" ");
        const b = w.slice(w.length / 2).join(" ");
        if (a.toLowerCase() === b.toLowerCase()) t = a;
    }
    return t && t.length > 1 ? t : slugToTitle(slug);
}

// Dean Edwards p.a.c.k.e.r unpacker (many embed hosts hide their sources in it).
function unpackAll(text: string): string {
    const out: string[] = [];
    const re = /\}\('((?:[^'\\]|\\.)*)',\s*(\d+),\s*(\d+),\s*'((?:[^'\\]|\\.)*)'\.split\('\|'\)/g;
    const alpha = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
        try {
            const payload = m[1].replace(/\\'/g, "'").replace(/\\\\/g, "\\");
            const base = parseInt(m[2], 10);
            const keys = m[4].split("|");
            const decodeToken = (tok: string): string => {
                let n = 0;
                for (const ch of tok) {
                    const d = alpha.indexOf(ch);
                    if (d < 0 || d >= base) return tok;
                    n = n * base + d;
                }
                return keys[n] ? keys[n] : tok;
            };
            out.push(payload.replace(/\b\w+\b/g, decodeToken));
        } catch (e) { }
    }
    return out.join("\n");
}

// Pulls every plausible media URL out of a blob of html/js.
function findMediaUrls(raw: string): string[] {
    const text = unescapeJs(raw + "\n" + unpackAll(raw));
    const found = new Set<string>();

    for (const m of text.matchAll(/https?:\/\/[^\s"'<>\\)\]]+?\.(?:m3u8|mp4)(?:\?[^\s"'<>\\)\]]*)?/gi)) {
        found.add(m[0]);
    }
    // hentaiplayer.com style: videoReady="https://cdn.../x.mp4"
    for (const m of text.matchAll(/(?:videoReady|fileUrl|videoUrl|video_url)\s*=\s*["'](https?:\/\/[^"']+)["']/gi)) {
        found.add(m[1]);
    }
    // extensionless sources: file:"https://...", "src":"https://..."
    for (const m of text.matchAll(/(?:file|source|src|video_url|hls)["']?\s*[:=]\s*["'](https?:\/\/[^"']+)["']/gi)) {
        if (!NON_MEDIA_EXT.test(m[1]) && !IGNORED_HOSTS.test(m[1])) found.add(m[1]);
    }
    return Array.from(found);
}

// Finds iframe URLs, including ones hidden in base64 attribute values / atob() calls.
function findEmbedUrls(html: string, pageUrl: string): string[] {
    const found: string[] = [];
    const push = (u: string) => {
        u = unescapeJs(u || "").trim();
        if (!u || u.startsWith("about:") || u.startsWith("javascript:") || u.startsWith("data:") || /[+{}$]/.test(u)) return;
        const full = absUrl(u, pageUrl);
        if (IGNORED_HOSTS.test(full) || NON_MEDIA_EXT.test(full)) return;
        if (!found.includes(full)) found.push(full);
    };

    for (const m of html.matchAll(/<iframe[^>]+?(?:data-src|data-lazy-src|src)=["']([^"']+)["']/gi)) push(m[1]);

    // base64 blobs: data-* attributes, option values, atob("...")
    let tries = 0;
    const blobs = [
        ...Array.from(html.matchAll(/data-[\w-]+=["']([A-Za-z0-9+\/=_-]{24,})["']/g)).map(m => m[1]),
        ...Array.from(html.matchAll(/<option[^>]+value=["']([A-Za-z0-9+\/=_-]{24,})["']/gi)).map(m => m[1]),
        ...Array.from(html.matchAll(/atob\(\s*["']([A-Za-z0-9+\/=_-]{16,})["']\s*\)/g)).map(m => m[1]),
    ];
    for (const b of blobs) {
        if (tries++ > 60) break;
        try {
            const dec = b64decode(b);
            if (/^https?:\/\//i.test(dec)) push(dec);
            else {
                const ifr = dec.match(/<iframe[^>]+src=["']([^"']+)["']/i);
                if (ifr) push(ifr[1]);
            }
        } catch (e) { }
    }

    // known player host: catch its URLs wherever they appear (inline JS, JSON, escaped strings)
    const flat = unescapeJs(html);
    for (const m of flat.matchAll(/https?:\/\/(?:www\.)?hentaiplayer\.com\/[^"'\s<>\\)]+/gi)) push(m[0]);

    // plain data-* attributes holding URLs and JS arrays like videos[0] = "https://..."
    for (const m of html.matchAll(/data-(?:src|video|url|player|embed|iframe|link)[\w-]*=["'](https?:\/\/[^"']+)["']/gi)) push(m[1]);
    for (const m of html.matchAll(/videos?\s*(?:\[\d+\])?\s*=\s*\[?\s*\[?\s*["'](https?:\/\/[^"']+)["']/gi)) push(m[1]);

    return found;
}

// Set when the site answered 403/503 and no browser fallback could run (stops pointless retries).
let lastFetchBlocked = false;
// Set once ChromeDP failed because Chrome isn't installed on the Seanime host.
let chromeMissing = false;

function browserHeaders(ua: string, referer?: string): Record<string, string> {
    const h: Record<string, string> = {
        "User-Agent": ua,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language": "es-ES,es;q=0.9,en;q=0.8",
        "Upgrade-Insecure-Requests": "1",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": referer ? "cross-site" : "none",
        "Sec-Fetch-User": "?1",
    };
    if (/Chrome\//.test(ua)) {
        h["Sec-Ch-Ua"] = '"Chromium";v="131", "Not_A Brand";v="24", "Google Chrome";v="131"';
        h["Sec-Ch-Ua-Mobile"] = "?0";
        h["Sec-Ch-Ua-Platform"] = /Windows/.test(ua) ? '"Windows"' : '"Linux"';
    }
    if (referer) h["Referer"] = referer;
    return h;
}

const UA_LIST = [
    UA,
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
];

async function getHtml(url: string, referer?: string, waitMs = 6000): Promise<string> {
    lastFetchBlocked = false;
    let html = "";
    let blockedStatus = 0;

    for (const ua of UA_LIST) {
        try {
            const res = await fetch(url, { headers: browserHeaders(ua, referer) });
            if (res.ok) {
                html = await res.text();
                if (!isChallenge(html)) return html;
                break; // challenge page: other UAs won't help
            }
            blockedStatus = res.status;
            log(`fetch ${url} -> HTTP ${res.status} (UA ${ua.slice(0, 40)}...)`);
            if (res.status !== 403 && res.status !== 503) break;
        } catch (e) {
            log(`fetch ${url} threw:`, String(e));
            break;
        }
    }

    if (chromeMissing) {
        lastFetchBlocked = true;
        return html;
    }

    log(`Challenge/blocked page for ${url}, falling back to ChromeDP`);
    let browser: any;
    try {
        browser = await ChromeDP.newBrowser({ timeout: 60000 });
        await browser.navigate(url);
        for (let i = 0; i < 15; i++) {
            const title = await browser.evaluate("document.title");
            if (title && !/just a moment/i.test(title)) break;
            await browser.sleep(2000);
        }
        await browser.sleep(waitMs / 2);
        html = await browser.evaluate("document.documentElement.outerHTML");
    } catch (e) {
        const msg = String(e);
        log("ChromeDP failed:", msg);
        if (/executable file not found|failed to start browser/i.test(msg)) {
            chromeMissing = true;
            log(`>>> The site blocks plain requests (HTTP ${blockedStatus || "?"}) and Chrome is not installed on the Seanime host. Install chromium (see instructions) or fix the server's access to hentaila.io.`);
        }
    } finally {
        if (browser) await browser.close();
    }
    if (!html || isChallenge(html)) lastFetchBlocked = true;
    return html || "";
}

// ---------- Provider ----------
class Provider {
    getSettings(): Settings {
        return { episodeServers: ["Hentaila"], supportsDub: false };
    }

    private queryVariants(query: string): string[] {
        const q = query.replace(/\s+/g, " ").trim();
        const variants = [q];
        const beforeColon = q.split(/\s*[:\-–]\s*/)[0];
        if (beforeColon && beforeColon !== q) variants.push(beforeColon);
        const noSeason = q.replace(/\b(season|temporada|part|parte)\s*\d+\b/gi, "").replace(/\s+/g, " ").trim();
        if (noSeason && !variants.includes(noSeason)) variants.push(noSeason);
        const firstWords = q.split(" ").slice(0, 2).join(" ");
        if (firstWords.length > 3 && !variants.includes(firstWords)) variants.push(firstWords);
        return variants;
    }

    private async parseSeriesLinks(html: string): Promise<SearchResult[]> {
        const $ = await LoadDoc(html);
        const results: SearchResult[] = [];
        const seen = new Set<string>();

        $("a[href*='/serie/']").each((_, el) => {
            const href = el.attr("href") || "";
            const m = href.match(/\/serie\/([^\/?#]+)\/?/);
            if (!m || seen.has(m[1])) return;
            const slug = m[1];
            seen.add(slug);
            const raw = el.attr("title") || el.text() || el.find("img").attr("alt") || "";
            results.push({ id: slug, title: cleanAnchorTitle(raw, slug), url: absUrl(href), subOrDub: "sub" });
        });

        // result pages that only link episodes (/ver/<slug>-episodio-N/): derive the series slug
        if (results.length === 0) {
            $("a[href*='/ver/']").each((_, el) => {
                const href = el.attr("href") || "";
                const m = href.match(/\/ver\/(.+?)-episodio-\d+\/?/);
                if (!m || seen.has(m[1])) return;
                seen.add(m[1]);
                results.push({ id: m[1], title: slugToTitle(m[1]), url: `${BASE_URL}/serie/${m[1]}/`, subOrDub: "sub" });
            });
        }
        return results;
    }

    async search(opts: SearchOptions): Promise<SearchResult[]> {
        for (const q of this.queryVariants(opts.query)) {
            const enc = encodeURIComponent(q);
            for (const url of [`${BASE_URL}/search/?s=${enc}`, `${BASE_URL}/?s=${enc}`, `${BASE_URL}/search/?q=${enc}`]) {
                log("search:", url);
                const html = await getHtml(url, undefined, 8000);
                if (!html && lastFetchBlocked) {
                    log("search aborted: site is blocking requests (no point retrying other URLs)");
                    return [];
                }
                if (!html) continue;
                const results = await this.parseSeriesLinks(html);
                if (results.length) {
                    log(`search found ${results.length} results for "${q}"`);
                    return results;
                }
            }
        }

        // Fallback: the site's directory, filtered locally.
        log("search: falling back to directory filter");
        const html = await getHtml(`${BASE_URL}/directorio-hentai/`);
        if (html) {
            const all = await this.parseSeriesLinks(html);
            // "Dropout" must match "Drop Out": compare with spaces/punctuation removed
            const norm = (x: string) => x.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
            const nq = norm(opts.query);
            const words = opts.query.toLowerCase().split(/\s+/).filter(w => w.length > 2);
            const filtered = all.filter(r => {
                const nt = norm(r.title);
                return (nq && (nt.includes(nq) || nq.includes(nt))) || words.some(w => r.title.toLowerCase().includes(w));
            });
            log(`directory fallback: ${filtered.length} matches`);
            return filtered;
        }
        return [];
    }

    async findEpisodes(id: string): Promise<EpisodeDetails[]> {
        const url = `${BASE_URL}/serie/${id}/`;
        log("episodes:", url);
        const html = await getHtml(url);
        if (!html) return [];
        const $ = await LoadDoc(html);

        const episodes: EpisodeDetails[] = [];
        const seen = new Set<string>();

        $("a[href*='/ver/']").each((_, el) => {
            const href = el.attr("href") || "";
            const m = href.match(/\/ver\/([^\/?#]+?-episodio-(\d+))\/?/i);
            if (!m || seen.has(m[1])) return;
            seen.add(m[1]);
            const number = parseInt(m[2], 10);
            episodes.push({
                id: m[1],
                number,
                url: absUrl(href),
                title: `Episodio ${number}`,
            });
        });

        episodes.sort((a, b) => a.number - b.number);
        log(`found ${episodes.length} episodes`);
        return episodes;
    }

    async findEpisodeServer(episode: EpisodeDetails, server: string): Promise<EpisodeServer> {
        const pageUrl = episode.url || `${BASE_URL}/ver/${episode.id}/`;
        log("sources for:", pageUrl);

        type Found = { url: string; referer: string };
        const media: Found[] = [];
        const addMedia = (urls: string[], referer: string) => {
            for (const u of urls) {
                if (!media.some(m => m.url === u)) media.push({ url: u, referer });
            }
        };

        try {
            const pageHtml = await getHtml(pageUrl);

            // 1. media straight in the episode page
            addMedia(findMediaUrls(pageHtml), pageUrl);

            // 2. embeds (iframes / base64 blobs), followed up to two levels deep
            const embeds = findEmbedUrls(pageHtml, pageUrl);
            log("embeds:", JSON.stringify(embeds));
            const visited = new Set<string>();
            const queue: { url: string; referer: string; depth: number }[] =
                embeds.slice(0, 6).map(u => ({ url: u, referer: pageUrl, depth: 0 }));

            while (queue.length && media.length < 8) {
                const item = queue.shift()!;
                if (visited.has(item.url)) continue;
                visited.add(item.url);

                // an embed URL may itself be a media file
                if (/\.(?:m3u8|mp4)(?:\?|$)/i.test(item.url)) {
                    addMedia([item.url], item.referer);
                    continue;
                }

                const html = await getHtml(item.url, item.referer, 4000);
                if (!html) continue;
                const urls = findMediaUrls(html);
                log(`embed ${item.url} -> ${urls.length} media urls`);
                addMedia(urls, item.url);

                if (item.depth < 1) {
                    findEmbedUrls(html, item.url).slice(0, 3).forEach(u =>
                        queue.push({ url: u, referer: item.url, depth: item.depth + 1 }));
                }
                if (urls.length === 0 && html.length > 0) {
                    log("no media in embed; html head:", html.slice(0, 200).replace(/\s+/g, " "));
                }
            }

            // 3. last resort: real browser, read network entries
            if (media.length === 0) {
                log("last resort: ChromeDP network sniff on", pageUrl);
                let browser: any;
                try {
                    browser = await ChromeDP.newBrowser({ timeout: 60000 });
                    await browser.navigate(pageUrl);
                    await browser.sleep(8000);
                    await browser.evaluate(`(() => {
                        const click = s => { const e = document.querySelector(s); if (e && e.click) e.click(); };
                        ['.play','.jw-icon-display','.vjs-big-play-button','#play','[class*=play]','video'].forEach(click);
                        document.querySelectorAll('video').forEach(v => { v.muted = true; v.play().catch(()=>{}); });
                    })()`);
                    await browser.sleep(6000);
                    const raw = await browser.evaluate(`JSON.stringify([
                        ...performance.getEntries().map(e => e.name),
                        ...Array.from(document.querySelectorAll('video, source')).map(e => e.currentSrc || e.src),
                        ...Array.from(document.querySelectorAll('iframe')).map(e => e.src)
                    ].filter(u => u && !u.startsWith('blob:')))`);
                    const all: string[] = JSON.parse(raw || "[]");
                    addMedia(all.filter(u => /\.(?:m3u8|mp4)(?:\?|$)/i.test(u)), pageUrl);

                    // a nested iframe the static scan missed: check inside it too
                    if (media.length === 0) {
                        for (const f of all.filter(u => /^https?:/i.test(u) && !IGNORED_HOSTS.test(u) && !NON_MEDIA_EXT.test(u) && !u.startsWith(BASE_URL)).slice(0, 3)) {
                            const html = await getHtml(f, pageUrl, 4000);
                            addMedia(findMediaUrls(html), f);
                        }
                    }
                } catch (e) {
                    log("ChromeDP sniff failed:", String(e));
                } finally {
                    if (browser) await browser.close();
                }
            }
        } catch (e: any) {
            log("findEpisodeServer error:", e?.message || String(e));
        }

        // m3u8 first, then mp4
        media.sort((a, b) => Number(/\.m3u8/i.test(b.url)) - Number(/\.m3u8/i.test(a.url)));

        const videoSources: VideoSource[] = media.map((m) => {
            const q = m.url.match(/(\d{3,4})p/);
            let host = "";
            try { host = new URL(m.url).hostname.replace(/^www\./, ""); } catch (e) { }
            return {
                url: m.url,
                type: /\.m3u8/i.test(m.url) ? "m3u8" : "mp4",
                quality: q ? `${q[1]}p` : (host || "auto"),
                subtitles: [],
            } as VideoSource;
        });

        const referer = media.length ? media[0].referer : pageUrl;
        log(`returning ${videoSources.length} sources`, JSON.stringify(videoSources.map(v => v.url)));
        return {
            server: "Hentaila",
            headers: {
                "Referer": originOf(referer) + "/",
                "Origin": originOf(referer),
                "User-Agent": UA,
            },
            videoSources,
        };
    }
}
