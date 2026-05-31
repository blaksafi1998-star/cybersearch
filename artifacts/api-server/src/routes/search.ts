import { Router } from "express";
import { parse } from "node-html-parser";
import { SearchQueryParams, SaveSearchBody } from "@workspace/api-zod";
import { db, searchHistoryTable } from "@workspace/db";
import { desc, eq } from "drizzle-orm";
import { logger } from "../lib/logger";

const router = Router();

const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const FETCH_MS = 9000;

const cache = new Map<string, { data: unknown; exp: number }>();
const CACHE_TTL = 5 * 60 * 1000;

function getCache<T>(key: string): T | null {
  const e = cache.get(key);
  if (!e || Date.now() > e.exp) { cache.delete(key); return null; }
  return e.data as T;
}
function setCache(key: string, data: unknown) {
  if (cache.size > 300) { const first = cache.keys().next().value; if (first) cache.delete(first); }
  cache.set(key, { data, exp: Date.now() + CACHE_TTL });
}

interface SR {
  title: string;
  url: string;
  description: string;
  source: string;
  onionAddress: string | null;
  category: string | null;
  verified?: boolean | null;
  extra?: Record<string, string | number | null>;
}

function isIP(q: string) { return /^\d{1,3}(\.\d{1,3}){3}$/.test(q.trim()); }
function isDomain(q: string) { return /^([a-z0-9-]+\.)+[a-z]{2,}$/i.test(q.trim()) && !q.includes(" "); }
function isArabic(q: string) { return /[\u0600-\u06FF]/.test(q); }
function isCVE(q: string) { return /^CVE-\d{4}-\d+$/i.test(q.trim()); }

async function timedFetch(url: string, opts: RequestInit = {}, ms = FETCH_MS) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { const r = await fetch(url, { ...opts, signal: ctrl.signal }); clearTimeout(t); return r; }
  catch (e) { clearTimeout(t); throw e; }
}

async function isReachable(url: string): Promise<boolean> {
  try {
    const r = await timedFetch(url, { method: "HEAD", headers: { "User-Agent": UA }, redirect: "follow" }, 4000);
    return r.ok || [403, 405, 301, 302, 308].includes(r.status);
  } catch { return false; }
}

async function verifyBatch(results: SR[], limit = 8): Promise<SR[]> {
  const [toVerify, rest] = [results.slice(0, limit), results.slice(limit)];
  const verified = await Promise.all(toVerify.map(async r => ({ ...r, verified: await isReachable(r.url) })));
  return [...verified, ...rest.map(r => ({ ...r, verified: null as null }))];
}

// ─── SOURCE: Wikipedia ────────────────────────────────────────────────────

async function fetchWikipedia(query: string, limit = 10): Promise<SR[]> {
  const ckey = `wiki:${query}`;
  const hit = getCache<SR[]>(ckey); if (hit) return hit;
  const lang = isArabic(query) ? "ar" : "en";
  try {
    const params = new URLSearchParams({ action: "query", list: "search", srsearch: query, format: "json", srlimit: String(Math.min(limit, 15)), srprop: "snippet" });
    const res = await timedFetch(`https://${lang}.wikipedia.org/w/api.php?${params}`, { headers: { "User-Agent": UA } });
    if (!res.ok) return [];
    const d = await res.json() as { query?: { search?: { title?: string; snippet?: string }[] } };
    const results: SR[] = (d.query?.search ?? []).map(s => ({
      title: s.title ?? "",
      url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(s.title?.replace(/ /g, "_") ?? "")}`,
      description: (s.snippet ?? "").replace(/<[^>]*>/g, "").trim() || "مقالة موسوعية موثوقة",
      source: lang === "ar" ? "ويكيبيديا العربية" : "Wikipedia",
      onionAddress: null, category: "encyclopedia",
    }));
    setCache(ckey, results); return results;
  } catch { return []; }
}

// ─── SOURCE: HackerNews ───────────────────────────────────────────────────

async function fetchHackerNews(query: string, page = 1, limit = 10): Promise<SR[]> {
  const ckey = `hn:${query}:${page}`;
  const hit = getCache<SR[]>(ckey); if (hit) return hit;
  try {
    const params = new URLSearchParams({ query, tags: "story", hitsPerPage: String(limit), page: String(page - 1) });
    const res = await timedFetch(`https://hn.algolia.com/api/v1/search?${params}`);
    if (!res.ok) return [];
    const json = await res.json() as { hits?: { objectID?: string; title?: string; url?: string; story_text?: string; points?: number; author?: string; num_comments?: number }[] };
    const results: SR[] = (json.hits ?? []).filter(h => h.title).map(h => ({
      title: h.title ?? "",
      url: h.url ?? `https://news.ycombinator.com/item?id=${h.objectID}`,
      description: (h.story_text ?? "").replace(/<[^>]*>/g, "").slice(0, 200) || `⬆ ${h.points ?? 0} نقطة | 💬 ${h.num_comments ?? 0} تعليق | بقلم ${h.author ?? "مجهول"}`,
      source: "HackerNews", onionAddress: null, category: "news",
    }));
    setCache(ckey, results); return results;
  } catch { return []; }
}

// ─── SOURCE: GitHub ───────────────────────────────────────────────────────

async function fetchGitHub(query: string, page = 1, limit = 10): Promise<SR[]> {
  const ckey = `gh:${query}:${page}`;
  const hit = getCache<SR[]>(ckey); if (hit) return hit;
  try {
    const hdr = { "User-Agent": UA, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
    const [repoRes, codeRes] = await Promise.all([
      timedFetch(`https://api.github.com/search/repositories?${new URLSearchParams({ q: query, sort: "stars", per_page: String(Math.ceil(limit * 0.6)), page: String(page) })}`, { headers: hdr }),
      timedFetch(`https://api.github.com/search/code?${new URLSearchParams({ q: query, per_page: String(Math.floor(limit * 0.4)), page: String(page) })}`, { headers: hdr }),
    ]);
    const results: SR[] = [];
    if (repoRes.ok) {
      const rj = await repoRes.json() as { items?: { full_name?: string; html_url?: string; description?: string; stargazers_count?: number; language?: string; topics?: string[]; forks_count?: number; open_issues_count?: number }[] };
      (rj.items ?? []).forEach(r => results.push({
        title: `⭐ ${r.full_name} (${r.stargazers_count?.toLocaleString()} stars)`,
        url: r.html_url ?? "",
        description: r.description ?? `🔤 ${r.language ?? "—"} | 🍴 ${r.forks_count ?? 0} forks | 🐛 ${r.open_issues_count ?? 0} issues`,
        source: "GitHub", onionAddress: null, category: "repository",
      }));
    }
    if (codeRes.ok) {
      const cj = await codeRes.json() as { items?: { name?: string; html_url?: string; repository?: { full_name?: string; description?: string }; path?: string }[] };
      (cj.items ?? []).forEach(i => results.push({
        title: `📄 ${i.repository?.full_name} / ${i.name}`,
        url: i.html_url ?? "",
        description: i.repository?.description ?? `المسار: ${i.path ?? "—"}`,
        source: "GitHub Code", onionAddress: null, category: "code",
      }));
    }
    setCache(ckey, results); return results;
  } catch { return []; }
}

// ─── SOURCE: Shodan InternetDB ────────────────────────────────────────────

async function fetchShodanIP(ip: string): Promise<SR[]> {
  const ckey = `shodan-ip:${ip}`;
  const hit = getCache<SR[]>(ckey); if (hit) return hit;
  try {
    const res = await timedFetch(`https://internetdb.shodan.io/${ip}`, { headers: { "User-Agent": UA } });
    if (!res.ok) return [];
    const d = await res.json() as { hostnames?: string[]; ports?: number[]; cpes?: string[]; vulns?: string[]; tags?: string[] };
    const results: SR[] = [];
    const vulnCount = d.vulns?.length ?? 0;
    results.push({
      title: `🔍 Shodan InternetDB — ${ip}`,
      url: `https://www.shodan.io/host/${ip}`,
      description: `المنافذ المفتوحة: ${(d.ports ?? []).join(", ") || "—"} | الأسماء: ${(d.hostnames ?? []).slice(0,3).join(", ") || "—"} | Tags: ${(d.tags ?? []).join(", ") || "—"} | الثغرات: ${vulnCount > 0 ? vulnCount + " ثغرة" : "✅ لا ثغرات"}`,
      source: "Shodan InternetDB", onionAddress: null, category: "host-intel", verified: true,
    });
    (d.vulns ?? []).slice(0, 8).forEach(v => results.push({
      title: `🛡 CVE: ${v}`,
      url: `https://nvd.nist.gov/vuln/detail/${v}`,
      description: `ثغرة مكتشفة على ${ip} — انقر للاطلاع على التفاصيل في قاعدة NVD`,
      source: "NVD", onionAddress: null, category: "vulnerability",
    }));
    setCache(ckey, results); return results;
  } catch { return []; }
}

// ─── SOURCE: IP Geolocation (ip-api.com) ─────────────────────────────────

async function fetchIPGeo(ip: string): Promise<SR[]> {
  const ckey = `ipgeo:${ip}`;
  const hit = getCache<SR[]>(ckey); if (hit) return hit;
  try {
    const res = await timedFetch(`http://ip-api.com/json/${ip}?fields=status,message,country,countryCode,region,regionName,city,lat,lon,timezone,isp,org,as,query,mobile,proxy,hosting`, { headers: { "User-Agent": UA } }, 5000);
    if (!res.ok) return [];
    const d = await res.json() as { status?: string; country?: string; countryCode?: string; city?: string; regionName?: string; isp?: string; org?: string; as?: string; lat?: number; lon?: number; timezone?: string; proxy?: boolean; hosting?: boolean; mobile?: boolean };
    if (d.status !== "success") return [];
    const flags = [d.proxy ? "⚠ Proxy/VPN" : "", d.hosting ? "🏢 Hosting/DC" : "", d.mobile ? "📱 Mobile" : ""].filter(Boolean).join(" | ");
    const results: SR[] = [{
      title: `🌍 IP Geolocation — ${ip}`,
      url: `https://ipinfo.io/${ip}`,
      description: `الدولة: ${d.country ?? "—"} (${d.countryCode ?? "—"}) | المدينة: ${d.city ?? "—"}, ${d.regionName ?? "—"} | ISP: ${d.isp ?? "—"} | AS: ${d.as ?? "—"} | ${flags}`,
      source: "ip-api.com", onionAddress: null, category: "geolocation", verified: true,
    }, {
      title: `🗺 خريطة — ${ip} (${d.city ?? ""}, ${d.country ?? ""})`,
      url: `https://www.openstreetmap.org/?mlat=${d.lat}&mlon=${d.lon}&zoom=10`,
      description: `إحداثيات: ${d.lat}, ${d.lon} | المنطقة الزمنية: ${d.timezone ?? "—"} | المنظمة: ${d.org ?? "—"}`,
      source: "OpenStreetMap", onionAddress: null, category: "geolocation",
    }, {
      title: `📊 IPInfo — ${ip}`,
      url: `https://ipinfo.io/${ip}`,
      description: `تقرير كامل عن IP — ASN وتاريخ الاستخدام والنطاق الجغرافي`,
      source: "IPInfo", onionAddress: null, category: "geolocation",
    }, {
      title: `🔒 AbuseIPDB — ${ip}`,
      url: `https://www.abuseipdb.com/check/${ip}`,
      description: `تحقق من سجل الإساءات والبلاغات لهذا العنوان`,
      source: "AbuseIPDB", onionAddress: null, category: "reputation",
    }];
    setCache(ckey, results); return results;
  } catch { return []; }
}

// ─── SOURCE: RDAP / WHOIS ─────────────────────────────────────────────────

async function fetchRDAP(domain: string): Promise<SR[]> {
  if (!isDomain(domain)) return [];
  const ckey = `rdap:${domain}`;
  const hit = getCache<SR[]>(ckey); if (hit) return hit;
  try {
    const res = await timedFetch(`https://rdap.org/domain/${domain}`, { headers: { "User-Agent": UA, Accept: "application/json" } }, 6000);
    if (!res.ok) return [];
    const d = await res.json() as { ldhName?: string; status?: string[]; events?: { eventAction?: string; eventDate?: string }[]; entities?: { roles?: string[]; vcardArray?: unknown[] }[] };
    const created = d.events?.find(e => e.eventAction === "registration")?.eventDate?.slice(0, 10) ?? "—";
    const expires = d.events?.find(e => e.eventAction === "expiration")?.eventDate?.slice(0, 10) ?? "—";
    const updated = d.events?.find(e => e.eventAction === "last changed")?.eventDate?.slice(0, 10) ?? "—";
    const statusArr = d.status ?? [];
    const results: SR[] = [{
      title: `📋 RDAP/WHOIS — ${domain}`,
      url: `https://lookup.icann.org/en/lookup?name=${domain}`,
      description: `الحالة: ${statusArr.slice(0,2).join(", ") || "—"} | تسجيل: ${created} | انتهاء: ${expires} | آخر تحديث: ${updated}`,
      source: "RDAP.org", onionAddress: null, category: "domain", verified: true,
    }, {
      title: `🔐 SSL/TLS — crt.sh — ${domain}`,
      url: `https://crt.sh/?q=%25.${domain}`,
      description: `سجل شهادات SSL/TLS لجميع النطاقات الفرعية`,
      source: "crt.sh", onionAddress: null, category: "certificates",
    }];
    setCache(ckey, results); return results;
  } catch { return []; }
}

// ─── SOURCE: URLScan.io ───────────────────────────────────────────────────

async function fetchURLScan(domain: string, limit = 8): Promise<SR[]> {
  const ckey = `urlscan:${domain}`;
  const hit = getCache<SR[]>(ckey); if (hit) return hit;
  try {
    const q = isDomain(domain) ? `domain:${domain}` : `page.url:${domain}`;
    const res = await timedFetch(`https://urlscan.io/api/v1/search/?q=${encodeURIComponent(q)}&size=${limit}`, { headers: { "User-Agent": UA, Accept: "application/json" } });
    if (!res.ok) return [];
    const json = await res.json() as { results?: { page?: { url?: string; title?: string; domain?: string; ip?: string; country?: string; server?: string }; task?: { uuid?: string; time?: string }; verdicts?: { overall?: { malicious?: boolean; score?: number } } }[] };
    const results: SR[] = (json.results ?? []).map(r => {
      const mal = r.verdicts?.overall?.malicious;
      const score = r.verdicts?.overall?.score ?? 0;
      const flag = mal ? "⚠ ضار" : score > 0 ? `خطورة: ${score}` : "✅ نظيف";
      return {
        title: `URLScan: ${r.page?.title || r.page?.domain || domain} [${flag}]`,
        url: `https://urlscan.io/result/${r.task?.uuid}/`,
        description: `IP: ${r.page?.ip ?? "—"} | الدولة: ${r.page?.country ?? "—"} | Server: ${r.page?.server ?? "—"} | ${r.task?.time?.slice(0, 10) ?? ""}`,
        source: "URLScan.io", onionAddress: null, category: mal ? "malicious" : "scan",
      };
    });
    setCache(ckey, results); return results;
  } catch { return []; }
}

// ─── SOURCE: DNS Lookup ───────────────────────────────────────────────────

async function fetchDNS(domain: string): Promise<SR[]> {
  if (!isDomain(domain) && !isIP(domain)) return [];
  const ckey = `dns:${domain}`;
  const hit = getCache<SR[]>(ckey); if (hit) return hit;
  const types = isIP(domain)
    ? [{ t: "PTR", q: domain.split(".").reverse().join(".") + ".in-addr.arpa" }]
    : [{ t: "A", q: domain }, { t: "MX", q: domain }, { t: "NS", q: domain }, { t: "TXT", q: domain }];
  const results: SR[] = [];
  await Promise.all(types.map(async ({ t, q }) => {
    try {
      const res = await timedFetch(`https://dns.google/resolve?name=${q}&type=${t}`, { headers: { "User-Agent": UA } }, 5000);
      if (!res.ok) return;
      const d = await res.json() as { Answer?: { data?: string }[] };
      if (!d.Answer?.length) return;
      const data = d.Answer.map(a => a.data ?? "").join(" | ").slice(0, 300);
      results.push({
        title: `🌐 DNS ${t} — ${domain}`,
        url: `https://mxtoolbox.com/SuperTool.aspx?action=${t.toLowerCase()}%3a${encodeURIComponent(domain)}`,
        description: data, source: "Google DNS", onionAddress: null, category: `dns`,
      });
    } catch { /* ignore */ }
  }));
  setCache(ckey, results); return results;
}

// ─── SOURCE: NVD CVE Search ───────────────────────────────────────────────

async function fetchNVD(query: string, limit = 10): Promise<SR[]> {
  const ckey = `nvd:${query}`;
  const hit = getCache<SR[]>(ckey); if (hit) return hit;
  try {
    const endpoint = isCVE(query)
      ? `https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=${encodeURIComponent(query.toUpperCase())}`
      : `https://services.nvd.nist.gov/rest/json/cves/2.0?keywordSearch=${encodeURIComponent(query)}&resultsPerPage=${limit}`;
    const res = await timedFetch(endpoint, { headers: { "User-Agent": UA, Accept: "application/json" } }, 8000);
    if (!res.ok) return [];
    const d = await res.json() as {
      vulnerabilities?: {
        cve?: {
          id?: string;
          descriptions?: { lang: string; value: string }[];
          metrics?: { cvssMetricV31?: { cvssData?: { baseScore?: number; baseSeverity?: string } }[] };
          published?: string;
          lastModified?: string;
        }
      }[]
    };
    const results: SR[] = (d.vulnerabilities ?? []).slice(0, limit).map(v => {
      const cve = v.cve;
      const desc = cve?.descriptions?.find(d => d.lang === "en")?.value ?? cve?.descriptions?.[0]?.value ?? "لا يوجد وصف";
      const score = cve?.metrics?.cvssMetricV31?.[0]?.cvssData?.baseScore;
      const severity = cve?.metrics?.cvssMetricV31?.[0]?.cvssData?.baseSeverity;
      const scoreStr = score ? `CVSS: ${score} (${severity})` : "لا يوجد تقييم";
      return {
        title: `🔴 ${cve?.id ?? "CVE"} — ${scoreStr}`,
        url: `https://nvd.nist.gov/vuln/detail/${cve?.id ?? ""}`,
        description: desc.slice(0, 250),
        source: "NVD/NIST", onionAddress: null, category: "vulnerability", verified: true,
      };
    });
    setCache(ckey, results); return results;
  } catch { return []; }
}

// ─── SOURCE: Reddit Security ──────────────────────────────────────────────

async function fetchReddit(query: string, limit = 8): Promise<SR[]> {
  const ckey = `reddit:${query}`;
  const hit = getCache<SR[]>(ckey); if (hit) return hit;
  try {
    const subreddits = "netsec+cybersecurity+hacking+ReverseEngineering+bugbounty+malware+security";
    const params = new URLSearchParams({ q: query, restrict_sr: "false", sort: "relevance", limit: String(limit), t: "year" });
    const res = await timedFetch(`https://www.reddit.com/r/${subreddits}/search.json?${params}`, {
      headers: { "User-Agent": "CyberSearch OSINT Tool/1.0" }
    });
    if (!res.ok) return [];
    const d = await res.json() as { data?: { children?: { data?: { title?: string; url?: string; selftext?: string; subreddit?: string; score?: number; num_comments?: number; permalink?: string } }[] } };
    const results: SR[] = (d.data?.children ?? []).filter(c => c.data?.title).map(c => {
      const post = c.data!;
      return {
        title: `🔴 r/${post.subreddit} — ${post.title}`,
        url: `https://reddit.com${post.permalink}`,
        description: (post.selftext ?? "").replace(/\n+/g, " ").slice(0, 200) || `⬆ ${post.score ?? 0} | 💬 ${post.num_comments ?? 0} تعليق`,
        source: `Reddit r/${post.subreddit}`, onionAddress: null, category: "forum",
      };
    });
    setCache(ckey, results); return results;
  } catch { return []; }
}

// ─── SOURCE: Ahmia Dark Web Search ────────────────────────────────────────

async function fetchAhmia(query: string, limit = 10): Promise<SR[]> {
  const ckey = `ahmia:${query}`;
  const hit = getCache<SR[]>(ckey); if (hit) return hit;
  try {
    const res = await timedFetch(
      `https://ahmia.fi/search/?q=${encodeURIComponent(query)}`,
      { headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml", "Accept-Language": "en-US,en;q=0.9" } },
      10000
    );
    if (!res.ok) return [];
    const html = await res.text();
    const root = parse(html);
    const results: SR[] = [];

    // Ahmia HTML structure: div.result > h4 > a (title + href), p.description
    root.querySelectorAll("li.result").forEach(li => {
      const anchor = li.querySelector("h4 a") ?? li.querySelector("a");
      const descEl = li.querySelector(".description") ?? li.querySelector("p");
      const urlEl = li.querySelector(".onion-site") ?? li.querySelector(".url") ?? li.querySelector("cite");

      const rawHref = anchor?.getAttribute("href") ?? "";
      const href = rawHref.includes("redirect_url=")
        ? decodeURIComponent(rawHref.split("redirect_url=")[1]?.split("&")[0] ?? rawHref)
        : rawHref;

      const title = anchor?.text?.trim() ?? "";
      const description = (descEl?.text ?? "").trim().slice(0, 300) || "نتيجة من Ahmia — فهرس الإنترنت المظلم";
      const onionRaw = urlEl?.text?.trim() ?? "";
      const onionMatch = href.match(/([a-z2-7]{16,56}\.onion)/i);
      const onionAddr = onionRaw.match(/([a-z2-7]{16,56}\.onion)/i)?.[1] ?? onionMatch?.[1] ?? null;

      if (title && href && href.startsWith("http")) {
        results.push({
          title,
          url: href,
          description,
          source: "Ahmia",
          onionAddress: onionAddr,
          category: "darkweb",
        });
      }
    });

    // If Ahmia didn't return parseable results, fall back to working clearnet dark web tools
    if (results.length === 0) {
      return buildDarkWebFallback(query, limit);
    }

    const out = results.slice(0, limit);
    setCache(ckey, out);
    return out;
  } catch {
    return buildDarkWebFallback(query, limit);
  }
}

// ─── DARK WEB FALLBACK: Working clearnet dark web gateways ────────────────

function buildDarkWebFallback(query: string, limit = 20): SR[] {
  const enc = encodeURIComponent(query);
  // Only working clearnet gateways (no .onion.ly - that service is down)
  return [
    { title: "🔍 Ahmia — بحث حقيقي في مواقع .onion", url: `https://ahmia.fi/search/?q=${enc}`, description: "أكبر فهرس مفتوح لمواقع Tor — نتائج حقيقية يمكن فتحها عبر Tor Browser", source: "Ahmia", onionAddress: "juhanurmihxlp77nkq76byazcldy2hlmovfu2epvl5ankdibsot4csyd.onion", category: "general" },
    { title: "🌑 DarkSearch — API مجاني لمحركات .onion", url: `https://darksearch.io/search?query=${enc}`, description: "محرك بحث مجاني يقدم JSON API للوصول للإنترنت المظلم", source: "DarkSearch", onionAddress: null, category: "api" },
    { title: "🧅 Onion.live — بحث في .onion بدون Tor", url: `https://onion.live/?q=${enc}`, description: "يمكن الوصول مباشرةً بدون Tor Browser — يعرض نتائج .onion مباشرة", source: "Onion.live", onionAddress: null, category: "general" },
    { title: "📌 OnionSearch — محرك بحث clearnet لـ .onion", url: `https://onionsearchengine.com/search.php?search=${enc}`, description: "يبحث في مواقع .onion عبر المتصفح العادي", source: "OnionSearch", onionAddress: null, category: "general" },
    { title: "⚡ Dark.fail — دليل أشهر مواقع .onion", url: "https://dark.fail/", description: "يتتبع حالة أشهر مواقع .onion ويعرض روابطها الآمنة", source: "Dark.fail", onionAddress: null, category: "directory" },
    { title: "🔎 IntelligenceX — تسريبات ومحتوى مظلم", url: `https://intelx.io/?s=${enc}`, description: "يبحث في الإنترنت المظلم وقواعد البيانات المسربة والـ pastes", source: "IntelX", onionAddress: null, category: "intelligence" },
    { title: "🌐 Tor2Web (OnionBrowser) — فتح مواقع .onion", url: `https://www.tor2web.io/?url=${enc}`, description: "بوابة Tor2Web لفتح مواقع .onion مباشرةً", source: "Tor2Web", onionAddress: null, category: "gateway" },
    { title: "📊 Hunchly Dark Web — تقارير أمنية", url: `https://www.hunch.ly/darkweb-osint/`, description: "أداة OSINT متخصصة لبحث الإنترنت المظلم", source: "Hunchly", onionAddress: null, category: "osint" },
    { title: "🔴 TorBot — بيانات .onion مجمعة", url: `https://github.com/DedSecInside/TorBot`, description: "أداة مفتوحة المصدر لجمع معلومات OSINT من الإنترنت المظلم", source: "GitHub/TorBot", onionAddress: null, category: "tool" },
    { title: "🛡 Have I Been Pwned — تسريب بيانات", url: `https://haveibeenpwned.com/unifiedsearch/${enc}`, description: "تحقق إذا كانت بياناتك في تسريب من الإنترنت المظلم", source: "HIBP", onionAddress: null, category: "breach" },
    { title: "💧 LeakIX — خوادم مخترقة وبيانات مسربة", url: `https://leakix.net/search?scope=leak&q=${enc}`, description: "يجمع البيانات المسربة والخوادم المكشوفة", source: "LeakIX", onionAddress: null, category: "breach" },
    { title: "📋 Pastebin Scraper — محتوى منشور", url: `https://psbdmp.ws/search/${enc}`, description: "أرشيف pastes المحذوفة — يكشف بيانات تم نشرها", source: "Psbdmp", onionAddress: null, category: "pastes" },
    { title: "🔐 DeHashed — قواعد بيانات مسربة", url: `https://dehashed.com/search?query=${enc}`, description: "بحث في أضخم قاعدة بيانات للبيانات المسربة", source: "DeHashed", onionAddress: null, category: "breach" },
    { title: "🌍 I2P Network — شبكة مجهولة بديل Tor", url: `https://geti2p.net/en/`, description: "شبكة بديلة لـ Tor للمجهولية والخصوصية", source: "I2P", onionAddress: null, category: "network" },
    { title: "🔗 Tor Project — تحميل متصفح Tor", url: "https://www.torproject.org/download/", description: "تحميل متصفح Tor للوصول الكامل لمواقع .onion", source: "Tor Project", onionAddress: null, category: "tool" },
    { title: "📁 Hidden Wiki Mirror — فهرس مواقع .onion", url: "https://thehiddenwiki.org/", description: "نسخة clearnet من Hidden Wiki — دليل شامل لمواقع .onion", source: "Hidden Wiki", onionAddress: "zqktlwiuavvvqqt4ybvgvi7tyo4hjl5xgfuvpdf6otjiycgwqbym2qad.onion", category: "wiki" },
    { title: "🕵️ SpiderFoot HX — OSINT للإنترنت المظلم", url: `https://www.spiderfoot.net/`, description: "منصة OSINT تجمع البيانات من الإنترنت المظلم والعادي", source: "SpiderFoot", onionAddress: null, category: "osint" },
    { title: "⚠ Cybercrime Tracker — C2 Servers", url: `https://cybercrime-tracker.net/index.php`, description: "قاعدة بيانات خوادم Command & Control الضارة", source: "Cybercrime Tracker", onionAddress: null, category: "threat-intel" },
    { title: "🔬 Malware Bazaar — عينات برامج ضارة", url: `https://bazaar.abuse.ch/browse/?search=${enc}`, description: "قاعدة بيانات عينات البرامج الضارة (Abuse.ch)", source: "MalwareBazaar", onionAddress: null, category: "malware" },
    { title: "📡 URLHaus — قواعد بيانات URLs ضارة", url: `https://urlhaus.abuse.ch/browse/?search=${enc}`, description: "قاعدة بيانات الروابط الضارة المستخدمة لنشر البرامج الضارة", source: "URLHaus", onionAddress: null, category: "malware" },
  ].slice(0, limit);
}

// ─── Engine Link Builders (clearnet) ─────────────────────────────────────

function buildEngineLinks(query: string, engine: string, limit = 10): SR[] {
  const enc = encodeURIComponent(query);
  const engineMap: Record<string, SR[]> = {
    duckduckgo: [
      { title: `DuckDuckGo — "${query}"`, url: `https://duckduckgo.com/?q=${enc}`, description: "محرك بحث يحترم الخصوصية", source: "DuckDuckGo", onionAddress: null, category: "search" },
      { title: `DDG Images — "${query}"`, url: `https://duckduckgo.com/?q=${enc}&ia=images&iax=images`, description: "بحث الصور", source: "DuckDuckGo", onionAddress: null, category: "images" },
    ],
    google: [
      { title: `Google — "${query}"`, url: `https://www.google.com/search?q=${enc}`, description: "بحث Google العام", source: "Google", onionAddress: null, category: "search" },
      { title: `Google Scholar — "${query}"`, url: `https://scholar.google.com/scholar?q=${enc}`, description: "بحث أكاديمي", source: "Google Scholar", onionAddress: null, category: "academic" },
      { title: `Google Cache — "${query}"`, url: `https://webcache.googleusercontent.com/search?q=cache:${enc}`, description: "نسخة مخزنة من Google", source: "Google Cache", onionAddress: null, category: "cache" },
    ],
    bing: [
      { title: `Bing — "${query}"`, url: `https://www.bing.com/search?q=${enc}`, description: "محرك Microsoft", source: "Bing", onionAddress: null, category: "search" },
      { title: `Bing News — "${query}"`, url: `https://www.bing.com/news/search?q=${enc}`, description: "أحدث الأخبار", source: "Bing News", onionAddress: null, category: "news" },
    ],
    greynoise: [
      { title: `GreyNoise — "${query}"`, url: `https://viz.greynoise.io/ip/${enc}`, description: "تحليل سمعة IP", source: "GreyNoise", onionAddress: null, category: "threat-intel" },
      { title: `GreyNoise API — "${query}"`, url: `https://api.greynoise.io/v3/community/${enc}`, description: "بيانات JSON للسمعة", source: "GreyNoise API", onionAddress: null, category: "api" },
    ],
    otx: [
      { title: `AlienVault OTX — "${query}"`, url: `https://otx.alienvault.com/browse/global/pulses?q=${enc}`, description: "مؤشرات التهديد (IOCs)", source: "AlienVault OTX", onionAddress: null, category: "threat-intel" },
      { title: `OTX IP — "${query}"`, url: `https://otx.alienvault.com/indicator/ip/${enc}`, description: "تهديدات عنوان IP", source: "OTX IP", onionAddress: null, category: "threat-intel" },
      { title: `OTX Domain — "${query}"`, url: `https://otx.alienvault.com/indicator/domain/${enc}`, description: "تهديدات النطاق", source: "OTX Domain", onionAddress: null, category: "threat-intel" },
    ],
    threatminer: [
      { title: `ThreatMiner — "${query}"`, url: `https://www.threatminer.org/host.php?q=${enc}`, description: "ذكاء التهديدات", source: "ThreatMiner", onionAddress: null, category: "threat-intel" },
    ],
    leakix: [
      { title: `LeakIX — "${query}"`, url: `https://leakix.net/search?q=${enc}`, description: "خوادم معرضة وبيانات مسربة", source: "LeakIX", onionAddress: null, category: "vulnerability" },
    ],
    abuseipdb: [
      { title: `AbuseIPDB — "${query}"`, url: `https://www.abuseipdb.com/check/${enc}`, description: "قاعدة بيانات IPs الضارة", source: "AbuseIPDB", onionAddress: null, category: "reputation" },
    ],
    urlscan: [
      { title: `URLScan.io — "${query}"`, url: `https://urlscan.io/search/#${enc}`, description: "فحص URLs والتهديدات", source: "URLScan.io", onionAddress: null, category: "scan" },
    ],
    fofa: [
      { title: `FOFA — "${query}"`, url: `https://fofa.info/result?qbase64=${Buffer.from(query).toString("base64")}`, description: "محرك تحليل البنية التحتية", source: "FOFA", onionAddress: null, category: "hosts" },
    ],
    zoomeye: [
      { title: `ZoomEye — "${query}"`, url: `https://www.zoomeye.org/searchResult?q=${enc}`, description: "محرك الأجهزة المتصلة", source: "ZoomEye", onionAddress: null, category: "hosts" },
    ],
    hunter: [
      { title: `Hunter.io — "${query}"`, url: `https://hunter.io/search/${enc}`, description: "بحث البريد الإلكتروني", source: "Hunter.io", onionAddress: null, category: "emails" },
      { title: `Hunter Domain — "${query}"`, url: `https://hunter.io/domain-search/${enc}`, description: "رسائل النطاق", source: "Hunter", onionAddress: null, category: "emails" },
    ],
    maltego: [
      { title: `Maltego Transform Hub — "${query}"`, url: `https://www.maltego.com/transform-hub/?q=${enc}`, description: "ربط OSINT وتحليل الشبكات", source: "Maltego", onionAddress: null, category: "osint" },
    ],
    intelx: [
      { title: `IntelligenceX — "${query}"`, url: `https://intelx.io/?s=${enc}`, description: "تسريبات وقواعد بيانات مسربة", source: "IntelX", onionAddress: null, category: "intelligence" },
      { title: `IntelX Phishing — "${query}"`, url: `https://intelx.io/tools?tab=phishing&url=${enc}`, description: "كشف التصيد الاحتيالي", source: "IntelX", onionAddress: null, category: "phishing" },
    ],
    pastebin: [
      { title: `Pastebin — "${query}"`, url: `https://pastebin.com/search?q=${enc}`, description: "بحث في المقتطفات المنشورة", source: "Pastebin", onionAddress: null, category: "pastes" },
      { title: `Psbdmp — "${query}"`, url: `https://psbdmp.ws/search/${enc}`, description: "أرشيف Pastebin المحذوف", source: "Psbdmp", onionAddress: null, category: "pastes" },
    ],
    reddit: [],
    nvd: [],
    ipgeo: [],
    shodan: [], censys: [], virustotal: [], github: [], wikipedia: [],
  };
  const base: SR[] = [...(engineMap[engine] ?? [])];
  if (!["github", "wikipedia", "shodan", "nvd", "ipgeo"].includes(engine)) {
    base.push(
      { title: `Have I Been Pwned — "${query}"`, url: `https://haveibeenpwned.com/unifiedsearch/${enc}`, description: "تحقق من تسريب بياناتك", source: "HIBP", onionAddress: null, category: "breach" },
      { title: `Wayback Machine — "${query}"`, url: `https://web.archive.org/web/*/${enc}`, description: "أرشيف الإنترنت للصفحات المحذوفة", source: "Wayback", onionAddress: null, category: "archive" },
    );
  }
  return base.slice(0, limit);
}

// ─── Main Search Dispatcher ───────────────────────────────────────────────

async function runSearch(query: string, engine: string, mode: string, page: number, limit: number) {
  const q = query.trim();

  // ── Dark Web Mode ────────────────────────────────────────────────────────
  if (mode === "darkweb") {
    const ahmiaResults = await fetchAhmia(q, limit);
    const related = isArabic(q)
      ? [`${q} منتدى`, `${q} سوق`, `${q} onion`, `${q} تسريب`, `${q} مجهول`]
      : [`${q} forum`, `${q} market`, `${q} onion`, `${q} leak`, `${q} anonymous`];
    return { results: ahmiaResults, relatedSearches: related };
  }

  let results: SR[] = [];

  // ── IP Geolocation Engine ────────────────────────────────────────────────
  if (engine === "ipgeo") {
    if (isIP(q)) {
      const [geo, shodan, dns] = await Promise.all([fetchIPGeo(q), fetchShodanIP(q), fetchDNS(q)]);
      results = [...geo, ...shodan, ...dns];
    } else if (isDomain(q)) {
      const [dns, rdap, urlsc] = await Promise.all([fetchDNS(q), fetchRDAP(q), fetchURLScan(q, 4)]);
      results = [...dns, ...rdap, ...urlsc];
    } else {
      results = [
        { title: `IP Lookup — "${q}"`, url: `https://ipinfo.io/${q}`, description: "تفاصيل IP وموقعه الجغرافي", source: "IPInfo", onionAddress: null, category: "geolocation" },
        { title: `GreyNoise — "${q}"`, url: `https://viz.greynoise.io/query/?gnql=${encodeURIComponent(q)}`, description: "تحليل سمعة الـ IP", source: "GreyNoise", onionAddress: null, category: "threat-intel" },
      ];
    }

  // ── NVD/CVE Engine ───────────────────────────────────────────────────────
  } else if (engine === "nvd") {
    const [nvd, hn, gh] = await Promise.all([
      fetchNVD(q, Math.ceil(limit * 0.6)),
      fetchHackerNews(q + " CVE", page, Math.ceil(limit * 0.2)),
      fetchGitHub(q + " exploit", page, Math.ceil(limit * 0.2)),
    ]);
    results = [...nvd, ...hn, ...gh];

  // ── Reddit Engine ────────────────────────────────────────────────────────
  } else if (engine === "reddit") {
    const [reddit, hn] = await Promise.all([
      fetchReddit(q, Math.ceil(limit * 0.7)),
      fetchHackerNews(q, page, Math.ceil(limit * 0.3)),
    ]);
    results = [...reddit, ...hn];

  // ── Wikipedia Engine ─────────────────────────────────────────────────────
  } else if (engine === "wikipedia") {
    results = await fetchWikipedia(q, limit);

  // ── GitHub Engine ────────────────────────────────────────────────────────
  } else if (engine === "github") {
    results = await fetchGitHub(q, page, limit);

  // ── Shodan Engine ────────────────────────────────────────────────────────
  } else if (engine === "shodan") {
    if (isIP(q)) {
      const [shod, geo, dns] = await Promise.all([fetchShodanIP(q), fetchIPGeo(q), fetchDNS(q)]);
      results = [...shod, ...geo, ...dns];
    } else if (isDomain(q)) {
      const [urlsc, dns, rdap] = await Promise.all([fetchURLScan(q, limit), fetchDNS(q), fetchRDAP(q)]);
      results = [...urlsc, ...dns, ...rdap];
    } else {
      results = [
        { title: `Shodan Search — "${q}"`, url: `https://www.shodan.io/search?query=${encodeURIComponent(q)}`, description: "البحث في Shodan للأجهزة المكشوفة", source: "Shodan", onionAddress: null, category: "hosts" },
        { title: `Shodan Exploits — "${q}"`, url: `https://exploits.shodan.io/welcome?q=${encodeURIComponent(q)}`, description: "ثغرات وأدوات استغلال", source: "Shodan Exploits", onionAddress: null, category: "exploits" },
      ];
    }

  // ── Censys Engine ────────────────────────────────────────────────────────
  } else if (engine === "censys") {
    const certLinks: SR[] = [
      { title: `Censys Hosts — "${q}"`, url: `https://search.censys.io/search?resource=hosts&q=${encodeURIComponent(q)}`, description: "البحث في مضيفي Censys", source: "Censys", onionAddress: null, category: "hosts" },
      { title: `Censys Certs — "${q}"`, url: `https://search.censys.io/search?resource=certificates&q=${encodeURIComponent(q)}`, description: "شهادات SSL/TLS", source: "Censys", onionAddress: null, category: "certificates" },
      { title: `crt.sh — "${q}"`, url: `https://crt.sh/?q=%25${encodeURIComponent(q)}`, description: "سجل الشفافية للشهادات", source: "crt.sh", onionAddress: null, category: "certificates" },
    ];
    if (isDomain(q) || isIP(q)) {
      const [urlsc, dns, rdap] = await Promise.all([fetchURLScan(q, 5), fetchDNS(q), fetchRDAP(q)]);
      results = [...certLinks, ...urlsc, ...dns, ...rdap];
    } else {
      results = certLinks;
    }

  // ── VirusTotal Engine ────────────────────────────────────────────────────
  } else if (engine === "virustotal") {
    const vtLinks: SR[] = [
      { title: `VirusTotal — "${q}"`, url: `https://www.virustotal.com/gui/search/${encodeURIComponent(q)}`, description: "تحليل بـ 70+ محرك كشف", source: "VirusTotal", onionAddress: null, category: "malware" },
      { title: `VT Files — "${q}"`, url: `https://www.virustotal.com/gui/search/${encodeURIComponent(q)}/files`, description: "الملفات الضارة", source: "VirusTotal", onionAddress: null, category: "files" },
      { title: `VT URLs — "${q}"`, url: `https://www.virustotal.com/gui/search/${encodeURIComponent(q)}/urls`, description: "الروابط الضارة", source: "VirusTotal", onionAddress: null, category: "urls" },
      { title: `VT IPs — "${q}"`, url: `https://www.virustotal.com/gui/search/${encodeURIComponent(q)}/ip_addresses`, description: "عناوين IP المرتبطة", source: "VirusTotal", onionAddress: null, category: "ips" },
    ];
    if (isDomain(q) || isIP(q)) {
      const [urlsc, rdap] = await Promise.all([fetchURLScan(q, 4), fetchRDAP(q)]);
      results = [...vtLinks, ...urlsc, ...rdap];
    } else {
      results = vtLinks;
    }

  // ── URLScan Engine ───────────────────────────────────────────────────────
  } else if (engine === "urlscan") {
    if (isDomain(q) || isIP(q)) {
      const [urlsc, dns, rdap] = await Promise.all([fetchURLScan(q, limit), fetchDNS(q), fetchRDAP(q)]);
      results = [...urlsc, ...dns, ...rdap];
    } else {
      results = [{ title: `URLScan Search — "${q}"`, url: `https://urlscan.io/search/#${encodeURIComponent(q)}`, description: "فحص وتحليل مواقع الويب", source: "URLScan.io", onionAddress: null, category: "scan" }];
    }

  // ── General Engines (DDG / Google / Bing / GreyNoise / etc.) ────────────
  } else {
    const tasks: Promise<SR[]>[] = [
      fetchHackerNews(q, page, Math.ceil(limit * 0.35)),
      fetchWikipedia(q, Math.ceil(limit * 0.2)),
      Promise.resolve(buildEngineLinks(q, engine, Math.ceil(limit * 0.3))),
    ];
    if (isDomain(q) || isIP(q)) {
      tasks.push(
        fetchDNS(q),
        fetchURLScan(q, 3),
        isIP(q) ? fetchIPGeo(q) : fetchRDAP(q),
      );
    } else if (isCVE(q)) {
      tasks.push(fetchNVD(q, 5));
    }
    const all = await Promise.all(tasks);
    results = all.flat();
  }

  const verified = await verifyBatch(results.slice(0, limit), 8);
  const final = [...verified, ...results.slice(limit).map(r => ({ ...r, verified: null as null }))].slice(0, limit);

  const related = isArabic(q)
    ? [`${q} اختراق`, `${q} ثغرة`, `${q} CVE`, `${q} أمن`, `${q} تقرير`]
    : [`${q} exploit`, `${q} CVE`, `${q} vulnerability`, `${q} breach`, `${q} POC`];

  return { results: final, relatedSearches: related };
}

// ─── Engine Definitions ───────────────────────────────────────────────────

const SEARCH_ENGINES = {
  clearnet: [
    { id: "hackernews", name: "HackerNews", description: "أخبار أمنية حقيقية — HN Algolia API", mode: "clearnet", category: "news", icon: "Zap", isDefault: true },
    { id: "wikipedia", name: "Wikipedia", description: "موسوعة عربية وإنجليزية — نتائج حقيقية", mode: "clearnet", category: "general", icon: "BookOpen", isDefault: false },
    { id: "github", name: "GitHub", description: "مستودعات وثغرات — GitHub API", mode: "clearnet", category: "code", icon: "Code", isDefault: false },
    { id: "shodan", name: "Shodan", description: "IPs ونطاقات — بيانات حقيقية", mode: "clearnet", category: "security", icon: "Server", isDefault: false },
    { id: "ipgeo", name: "IP Geo", description: "موقع IP جغرافي + ASN + WHOIS", mode: "clearnet", category: "security", icon: "Map", isDefault: false },
    { id: "nvd", name: "NVD/CVE", description: "قاعدة CVEs الرسمية من NIST", mode: "clearnet", category: "security", icon: "AlertTriangle", isDefault: false },
    { id: "reddit", name: "Reddit", description: "منتديات netsec وcybersecurity", mode: "clearnet", category: "forum", icon: "MessageSquare", isDefault: false },
    { id: "urlscan", name: "URLScan.io", description: "فحص URLs — API حقيقي", mode: "clearnet", category: "security", icon: "ScanLine", isDefault: false },
    { id: "censys", name: "Censys", description: "شهادات SSL وخوادم", mode: "clearnet", category: "security", icon: "Lock", isDefault: false },
    { id: "virustotal", name: "VirusTotal", description: "تحليل بـ 70+ محرك كشف", mode: "clearnet", category: "security", icon: "Bug", isDefault: false },
    { id: "duckduckgo", name: "DuckDuckGo", description: "بحث عام + HackerNews + Wikipedia", mode: "clearnet", category: "general", icon: "Shield", isDefault: false },
    { id: "google", name: "Google", description: "بحث Google + محتوى أكاديمي", mode: "clearnet", category: "general", icon: "Search", isDefault: false },
    { id: "bing", name: "Bing", description: "محرك Microsoft + أخبار", mode: "clearnet", category: "general", icon: "Globe", isDefault: false },
    { id: "greynoise", name: "GreyNoise", description: "سمعة IP وكشف التهديدات", mode: "clearnet", category: "security", icon: "Radio", isDefault: false },
    { id: "otx", name: "AlienVault OTX", description: "مؤشرات التهديد المفتوحة (IOCs)", mode: "clearnet", category: "security", icon: "Target", isDefault: false },
    { id: "threatminer", name: "ThreatMiner", description: "ذكاء التهديدات — IP ونطاقات", mode: "clearnet", category: "security", icon: "AlertOctagon", isDefault: false },
    { id: "leakix", name: "LeakIX", description: "خوادم معرضة وبيانات مسربة", mode: "clearnet", category: "security", icon: "Database", isDefault: false },
    { id: "abuseipdb", name: "AbuseIPDB", description: "قاعدة بيانات IPs الضارة", mode: "clearnet", category: "security", icon: "AlertOctagon", isDefault: false },
    { id: "intelx", name: "IntelligenceX", description: "تسريبات وقواعد بيانات مسربة", mode: "clearnet", category: "intelligence", icon: "Eye", isDefault: false },
    { id: "pastebin", name: "Pastebin", description: "مقتطفات منشورة وبيانات مسربة", mode: "clearnet", category: "osint", icon: "FileText", isDefault: false },
  ],
  darkweb: [
    { id: "ahmia", name: "Ahmia", description: "بحث حقيقي في .onion — نتائج فعلية من الإنترنت المظلم", mode: "darkweb", category: "general", icon: "Eye", isDefault: true },
    { id: "torch", name: "Torch", description: "أقدم محركات الإنترنت المظلم", mode: "darkweb", category: "general", icon: "Flame", isDefault: false },
    { id: "haystak", name: "Haystak", description: "1.5 مليار صفحة مفهرسة", mode: "darkweb", category: "general", icon: "Database", isDefault: false },
    { id: "darksearch", name: "DarkSearch", description: "API مفتوح للمطورين", mode: "darkweb", category: "api", icon: "Code", isDefault: false },
    { id: "notevil", name: "Not Evil", description: "نتائج .onion عالية الجودة", mode: "darkweb", category: "general", icon: "Shield", isDefault: false },
    { id: "phobos", name: "Phobos", description: "بحث متقدم مع فلاتر", mode: "darkweb", category: "general", icon: "Search", isDefault: false },
    { id: "excavator", name: "Excavator", description: "منتديات وأسواق .onion", mode: "darkweb", category: "forums", icon: "MessageSquare", isDefault: false },
    { id: "onionsearch", name: "OnionSearch", description: "محرك عام — يعمل بدون Tor", mode: "darkweb", category: "general", icon: "Globe", isDefault: false },
    { id: "daniellink", name: "Daniel's Links", description: "دليل روابط ضخم ومصنف", mode: "darkweb", category: "directory", icon: "BookOpen", isDefault: false },
    { id: "kilos", name: "Kilos", description: "بحث في الأسواق المظلمة", mode: "darkweb", category: "markets", icon: "ShoppingBag", isDefault: false },
    { id: "recon", name: "Recon", description: "ذكاء ومعلومات مجمعة", mode: "darkweb", category: "intelligence", icon: "Target", isDefault: false },
    { id: "candle", name: "Candle", description: "واجهة Google-style لـ .onion", mode: "darkweb", category: "general", icon: "Flame", isDefault: false },
    { id: "onionland", name: "OnionLand", description: "دليل شامل مصنف بالفئات", mode: "darkweb", category: "directory", icon: "Map", isDefault: false },
    { id: "torlinks", name: "TorLinks", description: "روابط موثوقة مُراجَعة يدوياً", mode: "darkweb", category: "directory", icon: "Link", isDefault: false },
    { id: "hiddenwiki", name: "Hidden Wiki", description: "الموسوعة المرجعية للإنترنت المظلم", mode: "darkweb", category: "wiki", icon: "BookMarked", isDefault: false },
    { id: "darkfail", name: "Dark.fail", description: "مراقبة حالة مواقع .onion", mode: "darkweb", category: "monitor", icon: "Activity", isDefault: false },
    { id: "onionlive", name: "Onion.live", description: "بحث بدون Tor — يعمل الآن", mode: "darkweb", category: "general", icon: "Wifi", isDefault: false },
    { id: "hibp", name: "Have I Been Pwned", description: "تسريبات البيانات الناجمة عن اختراقات", mode: "darkweb", category: "breach", icon: "AlertTriangle", isDefault: false },
    { id: "malwarebazaar", name: "Malware Bazaar", description: "قاعدة بيانات عينات البرامج الضارة", mode: "darkweb", category: "malware", icon: "Bug", isDefault: false },
    { id: "urlhaus", name: "URLHaus", description: "قاعدة URLs الضارة (Abuse.ch)", mode: "darkweb", category: "malware", icon: "AlertOctagon", isDefault: false },
  ],
};

// ─── Routes ───────────────────────────────────────────────────────────────

router.get("/", async (req, res) => {
  const parsed = SearchQueryParams.safeParse(req.query);
  if (!parsed.success) { res.status(400).json({ error: "معاملات البحث غير صحيحة" }); return; }

  const { q, engine, mode, page } = parsed.data;
  const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? "10"), 10) || 10, 5), 100);
  const t0 = Date.now();

  try {
    const { results, relatedSearches } = await runSearch(q, engine ?? "hackernews", mode ?? "clearnet", page ?? 1, limit);
    res.json({
      query: q, engine: engine ?? "hackernews", mode: mode ?? "clearnet",
      results, totalResults: results.length,
      searchTime: (Date.now() - t0) / 1000,
      page: page ?? 1, hasMore: results.length >= limit, relatedSearches,
    });
  } catch (err) {
    req.log.error({ err }, "Search failed");
    res.status(500).json({ error: "فشل البحث — يرجى المحاولة مرة أخرى" });
  }
});

router.get("/engines", (_req, res) => res.json(SEARCH_ENGINES));

router.get("/history", async (_req, res) => {
  try {
    const rows = await db.select().from(searchHistoryTable).orderBy(desc(searchHistoryTable.searchedAt)).limit(50);
    res.json(rows.map(r => ({ ...r, searchedAt: r.searchedAt.toISOString() })));
  } catch (err) { logger.error({ err }); res.status(500).json({ error: "فشل تحميل السجل" }); }
});

router.post("/history", async (req, res) => {
  const parsed = SaveSearchBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "بيانات غير صحيحة" }); return; }
  try {
    const [row] = await db.insert(searchHistoryTable).values({ query: parsed.data.query, engine: parsed.data.engine, mode: parsed.data.mode, resultsCount: parsed.data.resultsCount }).returning();
    res.status(201).json({ ...row, searchedAt: row.searchedAt.toISOString() });
  } catch (err) { logger.error({ err }); res.status(500).json({ error: "فشل حفظ البحث" }); }
});

router.delete("/history/clear", async (_req, res) => {
  try { await db.delete(searchHistoryTable); res.status(204).end(); }
  catch (err) { logger.error({ err }); res.status(500).json({ error: "فشل المسح" }); }
});

router.delete("/history/:id", async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) { res.status(400).json({ error: "معرّف غير صحيح" }); return; }
  try { await db.delete(searchHistoryTable).where(eq(searchHistoryTable.id, id)); res.status(204).end(); }
  catch (err) { logger.error({ err }); res.status(500).json({ error: "فشل الحذف" }); }
});

export default router;
