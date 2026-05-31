import { Router } from "express";
import { parse } from "node-html-parser";
import { SearchQueryParams, SaveSearchBody } from "@workspace/api-zod";
import { db, searchHistoryTable } from "@workspace/db";
import { desc, eq } from "drizzle-orm";
import { logger } from "../lib/logger";

const router = Router();

// ─── Constants ─────────────────────────────────────────────────────────────

const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const FETCH_MS = 9000;

// Simple in-memory cache
const cache = new Map<string, { data: unknown; exp: number }>();
const CACHE_TTL = 5 * 60 * 1000;

function getCache<T>(key: string): T | null {
  const e = cache.get(key);
  if (!e || Date.now() > e.exp) { cache.delete(key); return null; }
  return e.data as T;
}
function setCache(key: string, data: unknown) {
  if (cache.size > 200) {
    const first = cache.keys().next().value;
    if (first) cache.delete(first);
  }
  cache.set(key, { data, exp: Date.now() + CACHE_TTL });
}

// ─── Types ─────────────────────────────────────────────────────────────────

interface SR {
  title: string;
  url: string;
  description: string;
  source: string;
  onionAddress: string | null;
  category: string | null;
  verified?: boolean | null;
}

// ─── Helpers ───────────────────────────────────────────────────────────────

function isIP(q: string) { return /^\d{1,3}(\.\d{1,3}){3}$/.test(q.trim()); }
function isDomain(q: string) { return /^([a-z0-9-]+\.)+[a-z]{2,}$/i.test(q.trim()) && !q.includes(" "); }
function isArabic(q: string) { return /[\u0600-\u06FF]/.test(q); }

async function timedFetch(url: string, opts: RequestInit = {}, ms = FETCH_MS) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { ...opts, signal: ctrl.signal });
    clearTimeout(t);
    return r;
  } catch (e) { clearTimeout(t); throw e; }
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
  return [...verified.filter(r => r.verified !== false), ...rest.map(r => ({ ...r, verified: null }))];
}

// ─── SOURCE 1: Wikipedia (Arabic + English) ───────────────────────────────

async function fetchWikipedia(query: string, limit = 10): Promise<SR[]> {
  const ckey = `wiki:${query}`;
  const hit = getCache<SR[]>(ckey);
  if (hit) return hit;

  const lang = isArabic(query) ? "ar" : "en";
  try {
    const params = new URLSearchParams({ action: "query", list: "search", srsearch: query, format: "json", srlimit: String(Math.min(limit, 15)), srprop: "snippet|titlesnippet" });
    const res = await timedFetch(`https://${lang}.wikipedia.org/w/api.php?${params}`, { headers: { "User-Agent": UA } });
    if (!res.ok) return [];
    const d = await res.json() as { query?: { search?: { title?: string; snippet?: string }[] } };

    const results: SR[] = (d.query?.search ?? []).map(s => ({
      title: s.title ?? "",
      url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(s.title?.replace(/ /g, "_") ?? "")}`,
      description: (s.snippet ?? "").replace(/<[^>]*>/g, "").trim() || "مقالة موسوعية موثوقة",
      source: lang === "ar" ? "ويكيبيديا العربية" : "Wikipedia",
      onionAddress: null,
      category: "encyclopedia",
    }));

    setCache(ckey, results);
    return results;
  } catch { return []; }
}

// ─── SOURCE 2: HackerNews Algolia ─────────────────────────────────────────

async function fetchHackerNews(query: string, page = 1, limit = 10): Promise<SR[]> {
  const ckey = `hn:${query}:${page}`;
  const hit = getCache<SR[]>(ckey);
  if (hit) return hit;

  try {
    const params = new URLSearchParams({ query, tags: "story", hitsPerPage: String(limit), page: String(page - 1) });
    const res = await timedFetch(`https://hn.algolia.com/api/v1/search?${params}`);
    if (!res.ok) return [];
    const json = await res.json() as { hits?: { objectID?: string; title?: string; url?: string; story_text?: string; points?: number; author?: string }[] };

    const results: SR[] = (json.hits ?? []).filter(h => h.title).map(h => ({
      title: h.title ?? "",
      url: h.url ?? `https://news.ycombinator.com/item?id=${h.objectID}`,
      description: (h.story_text ?? "").replace(/<[^>]*>/g, "").slice(0, 200) || `${h.points ?? 0} نقطة | بقلم ${h.author ?? "مجهول"} — HackerNews`,
      source: "HackerNews",
      onionAddress: null,
      category: "news",
    }));

    setCache(ckey, results);
    return results;
  } catch { return []; }
}

// ─── SOURCE 3: GitHub API ─────────────────────────────────────────────────

async function fetchGitHub(query: string, page = 1, limit = 10): Promise<SR[]> {
  const ckey = `gh:${query}:${page}`;
  const hit = getCache<SR[]>(ckey);
  if (hit) return hit;

  try {
    const hdr = { "User-Agent": UA, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
    const [repoRes, codeRes] = await Promise.all([
      timedFetch(`https://api.github.com/search/repositories?${new URLSearchParams({ q: query, sort: "stars", per_page: String(Math.ceil(limit / 2)), page: String(page) })}`, { headers: hdr }),
      timedFetch(`https://api.github.com/search/code?${new URLSearchParams({ q: query, per_page: String(Math.floor(limit / 2)), page: String(page) })}`, { headers: hdr }),
    ]);

    const results: SR[] = [];
    if (repoRes.ok) {
      const rj = await repoRes.json() as { items?: { full_name?: string; html_url?: string; description?: string; stargazers_count?: number; language?: string; topics?: string[] }[] };
      (rj.items ?? []).slice(0, Math.ceil(limit / 2)).forEach(r => results.push({
        title: `⭐ ${r.full_name ?? ""}  (${r.stargazers_count?.toLocaleString() ?? 0} stars)`,
        url: r.html_url ?? "",
        description: r.description ?? `لغة: ${r.language ?? "—"} | المواضيع: ${r.topics?.join(", ") || "—"}`,
        source: "GitHub Repos",
        onionAddress: null,
        category: "repository",
      }));
    }
    if (codeRes.ok) {
      const cj = await codeRes.json() as { items?: { name?: string; html_url?: string; repository?: { full_name?: string; description?: string }; path?: string }[] };
      (cj.items ?? []).slice(0, Math.floor(limit / 2)).forEach(i => results.push({
        title: `📄 ${i.repository?.full_name ?? ""} / ${i.name ?? ""}`,
        url: i.html_url ?? "",
        description: i.repository?.description ?? `المسار: ${i.path ?? "—"}`,
        source: "GitHub Code",
        onionAddress: null,
        category: "code",
      }));
    }

    setCache(ckey, results);
    return results;
  } catch { return []; }
}

// ─── SOURCE 4: Shodan InternetDB ──────────────────────────────────────────

async function fetchShodanIP(ip: string): Promise<SR[]> {
  const ckey = `shodan-ip:${ip}`;
  const hit = getCache<SR[]>(ckey);
  if (hit) return hit;

  try {
    const res = await timedFetch(`https://internetdb.shodan.io/${ip}`, { headers: { "User-Agent": UA } });
    if (!res.ok) return [];
    const d = await res.json() as { hostnames?: string[]; ports?: number[]; cpes?: string[]; vulns?: string[]; tags?: string[] };

    const results: SR[] = [];
    const vulnCount = d.vulns?.length ?? 0;
    results.push({
      title: `🔍 Shodan — ${ip}`,
      url: `https://www.shodan.io/host/${ip}`,
      description: `المنافذ المفتوحة: ${(d.ports ?? []).join(", ") || "—"} | الأسماء: ${(d.hostnames ?? []).join(", ") || "—"} | الثغرات: ${vulnCount > 0 ? vulnCount + " ثغرة" : "لا ثغرات"}`,
      source: "Shodan InternetDB",
      onionAddress: null,
      category: "host-intel",
    });

    (d.vulns ?? []).slice(0, 5).forEach(v => results.push({
      title: `🛡 CVE: ${v}`,
      url: `https://nvd.nist.gov/vuln/detail/${v}`,
      description: `ثغرة مكتشفة على ${ip} — انقر للاطلاع على التفاصيل في NVD`,
      source: "NVD",
      onionAddress: null,
      category: "vulnerability",
    }));

    (d.cpes ?? []).slice(0, 3).forEach(c => results.push({
      title: `⚙ تقنية: ${c.split(":")[3] ?? c}`,
      url: `https://www.shodan.io/search?query=${encodeURIComponent(c)}`,
      description: `CPE: ${c}`,
      source: "Shodan CPE",
      onionAddress: null,
      category: "technology",
    }));

    setCache(ckey, results);
    return results;
  } catch { return []; }
}

// ─── SOURCE 5: URLScan.io ─────────────────────────────────────────────────

async function fetchURLScan(domain: string, limit = 8): Promise<SR[]> {
  const ckey = `urlscan:${domain}`;
  const hit = getCache<SR[]>(ckey);
  if (hit) return hit;

  try {
    const q = isDomain(domain) ? `domain:${domain}` : `page.url:${domain}`;
    const res = await timedFetch(`https://urlscan.io/api/v1/search/?q=${encodeURIComponent(q)}&size=${limit}`, { headers: { "User-Agent": UA, Accept: "application/json" } });
    if (!res.ok) return [];
    const json = await res.json() as { results?: { page?: { url?: string; title?: string; domain?: string; ip?: string; country?: string }; task?: { uuid?: string; time?: string }; verdicts?: { overall?: { malicious?: boolean; score?: number } } }[] };

    const results: SR[] = (json.results ?? []).map(r => {
      const mal = r.verdicts?.overall?.malicious;
      const score = r.verdicts?.overall?.score ?? 0;
      const flag = mal ? "⚠ ضار" : score > 0 ? `خطورة: ${score}` : "✅ نظيف";
      return {
        title: `URLScan: ${r.page?.title || r.page?.domain || domain} [${flag}]`,
        url: `https://urlscan.io/result/${r.task?.uuid}/`,
        description: `IP: ${r.page?.ip ?? "—"} | الدولة: ${r.page?.country ?? "—"} | ${r.task?.time?.slice(0, 10) ?? ""}`,
        source: "URLScan.io",
        onionAddress: null,
        category: mal ? "malicious" : "scan",
      };
    });

    setCache(ckey, results);
    return results;
  } catch { return []; }
}

// ─── SOURCE 6: DNS Lookup ─────────────────────────────────────────────────

async function fetchDNS(domain: string): Promise<SR[]> {
  if (!isDomain(domain) && !isIP(domain)) return [];
  const ckey = `dns:${domain}`;
  const hit = getCache<SR[]>(ckey);
  if (hit) return hit;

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
      const data = d.Answer.map(a => a.data ?? "").join(" | ").slice(0, 250);
      results.push({
        title: `🌐 DNS ${t}: ${domain}`,
        url: `https://mxtoolbox.com/SuperTool.aspx?action=${t.toLowerCase()}%3a${encodeURIComponent(domain)}`,
        description: data,
        source: "Google DNS",
        onionAddress: null,
        category: `dns-${t.toLowerCase()}`,
      });
    } catch { /* ignore */ }
  }));

  setCache(ckey, results);
  return results;
}

// ─── DARK WEB: Return search links for all 20 engines ────────────────────

function buildDarkWebResults(query: string, limit = 20): SR[] {
  const enc = encodeURIComponent(query);
  const engines: SR[] = [
    { title: "Ahmia — محرك البحث الأشهر لمواقع .onion", url: `https://ahmia.fi/search/?q=${enc}`, description: "يفهرس آلاف مواقع الإنترنت المظلم — افتح في متصفح Tor للنتائج الكاملة", source: "Ahmia", onionAddress: "msydqstlz2kzerdg.onion", category: "general" },
    { title: "Torch — أقدم محركات البحث في الإنترنت المظلم", url: `http://torchdeedp3i2jigzjdmfpn5ttjhthh5wbmda2rr3jvqjg5p77c54dqd.onion.ly/?q=${enc}`, description: "يضم ملايين الصفحات المفهرسة — متاح عبر Tor2Web", source: "Torch", onionAddress: "torchdeedp3i2jigzjdmfpn5ttjhthh5wbmda2rr3jvqjg5p77c54dqd.onion", category: "general" },
    { title: "Haystak — بحث في ملايين صفحات .onion", url: `http://haystak5njsmn2hqkewecpaxetahtwhsbsa64jom2k22z5afxhnpxfid.onion.ly/?q=${enc}`, description: "يغطي أكثر من 1.5 مليار صفحة مفهرسة في الإنترنت المظلم", source: "Haystak", onionAddress: "haystak5njsmn2hqkewecpaxetahtwhsbsa64jom2k22z5afxhnpxfid.onion", category: "general" },
    { title: "DarkSearch — API مفتوح للإنترنت المظلم", url: `https://darksearch.io/api/search?query=${enc}`, description: "يعيد JSON مباشرة — مناسب للباحثين والمطورين", source: "DarkSearch", onionAddress: null, category: "api" },
    { title: "Not Evil — محرك .onion عبر Tor", url: `http://notevilmtxf25uw7tskqxj6njlpebyrmlrerfv5hc4tuq7c7hilbyiqd.onion.ly/search.php?q=${enc}`, description: "محرك بحث نظيف مخصص لمواقع .onion عالية الجودة", source: "Not Evil", onionAddress: "notevilmtxf25uw7tskqxj6njlpebyrmlrerfv5hc4tuq7c7hilbyiqd.onion", category: "general" },
    { title: "Phobos — بحث متقدم في الإنترنت المظلم", url: `http://phobosxilamwcg75xt22id7aywkzol6q6rfl2flipcqoc4e4ahima5id.onion.ly/search?query=${enc}`, description: "محرك بحث قوي مع تصفية وفرز النتائج", source: "Phobos", onionAddress: "phobosxilamwcg75xt22id7aywkzol6q6rfl2flipcqoc4e4ahima5id.onion", category: "general" },
    { title: "Excavator — بحث في الإنترنت المظلم", url: `http://2fd6cemt4gmccflhm6imvdfvli3nf7zn6rfrwpsy7uhxrgbypvwf5fad.onion.ly/search/`, description: "متخصص في فهرسة المنتديات والأسواق", source: "Excavator", onionAddress: "2fd6cemt4gmccflhm6imvdfvli3nf7zn6rfrwpsy7uhxrgbypvwf5fad.onion", category: "forums" },
    { title: "OnionSearch — بحث في مواقع .onion", url: `https://onionsearchengine.com/search.php?search=${enc}`, description: "محرك بحث عام يغطي الإنترنت المظلم بالكامل", source: "OnionSearch", onionAddress: null, category: "general" },
    { title: "Daniel's Links — دليل مواقع .onion", url: `http://danielas3rtn54uwmofdo3x2bsdifr47huasnmbgqzfrec5ubumfpwad.onion.ly/link.php?find=${enc}`, description: "قاعدة بيانات ضخمة للروابط المصنفة على الإنترنت المظلم", source: "Daniel's Links", onionAddress: "danielas3rtn54uwmofdo3x2bsdifr47huasnmbgqzfrec5ubumfpwad.onion", category: "directory" },
    { title: "Kilos — بحث في الأسواق والمنتديات", url: `http://mlyusr6htlxsyc7t2f4z53wdxh3win7q3qpxcrbam6jn3dmfamer37qd.onion.ly/search?q=${enc}`, description: "متخصص في البحث داخل الأسواق المظلمة والمنتديات", source: "Kilos", onionAddress: "mlyusr6htlxsyc7t2f4z53wdxh3win7q3qpxcrbam6jn3dmfamer37qd.onion", category: "markets" },
    { title: "Recon — ذكاء ومعلومات الإنترنت المظلم", url: `http://recon222tttn4ob7ujdhbn3s4gjre7netvzybuvbq2bcqwltkiqinhad.onion.ly/search?q=${enc}`, description: "يجمع بيانات الاستخبارات من الإنترنت المظلم", source: "Recon", onionAddress: "recon222tttn4ob7ujdhbn3s4gjre7netvzybuvbq2bcqwltkiqinhad.onion", category: "intelligence" },
    { title: "Candle — بحث بسيط وسريع في .onion", url: `http://candydrixie3bywx7reyh7o7ldesls3irqzefkuvyyd2pelm2uxevuid.onion.ly/?q=${enc}`, description: "واجهة نظيفة تشبه Google للبحث في الإنترنت المظلم", source: "Candle", onionAddress: "candydrixie3bywx7reyh7o7ldesls3irqzefkuvyyd2pelm2uxevuid.onion", category: "general" },
    { title: "OnionLand — دليل شامل للإنترنت المظلم", url: `https://onionlandbakyt3j7hd2wa5dn5e4scv2l7jkgz3cxvpwnbgz5ngkqd.onion.ly/search?q=${enc}`, description: "دليل صفحات مصنفة بالموضوع والفئة", source: "OnionLand", onionAddress: "onionlandbakyt3j7hd2wa5dn5e4scv2l7jkgz3cxvpwnbgz5ngkqd.onion", category: "directory" },
    { title: "TorLinks — دليل الروابط الموثوقة", url: `http://torlinksd6pdnihy.onion.ly/search?q=${enc}`, description: "دليل مُراجَع يدوياً لمواقع .onion الموثوقة", source: "TorLinks", onionAddress: "torlinksd6pdnihy.onion", category: "directory" },
    { title: "Kraken — بحث في الإنترنت المظلم", url: `http://krakenai2gmgwwqyo7bcklv7g72csbivmxnrzwplbki3ukqsxq2dmgid.onion.ly/`, description: "محرك بحث حديث مع نتائج مصنفة", source: "Kraken", onionAddress: "krakenai2gmgwwqyo7bcklv7g72csbivmxnrzwplbki3ukqsxq2dmgid.onion", category: "general" },
    { title: "Hidden Wiki — الموسوعة المرجعية للإنترنت المظلم", url: `http://zqktlwiuavvvqqt4ybvgvi7tyo4hjl5xgfuvpdf6otjiycgwqbym2qad.onion.ly/wiki/index.php/Main_Page`, description: "المرجع الأساسي لمواقع الإنترنت المظلم المصنفة بالفئات", source: "Hidden Wiki", onionAddress: "zqktlwiuavvvqqt4ybvgvi7tyo4hjl5xgfuvpdf6otjiycgwqbym2qad.onion", category: "wiki" },
    { title: "Dark.fail — حالة مواقع .onion", url: "https://dark.fail/", description: "يتتبع حالة المواقع المظلمة المعروفة ويُنبه عند انقطاعها", source: "Dark.fail", onionAddress: null, category: "monitor" },
    { title: "Onion.live — بحث في الإنترنت المظلم", url: `https://www.onion.live/?q=${enc}`, description: "محرك بحث مباشر عبر المتصفح بدون Tor", source: "Onion.live", onionAddress: null, category: "general" },
    { title: "Grams — بحث في الأسواق المظلمة", url: `http://grams7enufi7jmdl.onion.ly/search?q=${enc}`, description: "متخصص في البحث داخل الأسواق المظلمة (نمط Google)", source: "Grams", onionAddress: "grams7enufi7jmdl.onion", category: "markets" },
    { title: "DeepSearch — بحث متعمق في .onion", url: `https://deepsear.ch/?q=${enc}`, description: "محرك بحث يستخدم خوارزميات AI لفهرسة الإنترنت المظلم", source: "DeepSearch", onionAddress: null, category: "general" },
  ];

  return engines.slice(0, limit);
}

// ─── Curated Search Links Builders ────────────────────────────────────────

function buildEngineLinks(query: string, engine: string, limit = 10): SR[] {
  const enc = encodeURIComponent(query);
  const base: SR[] = [];

  const engineMap: Record<string, SR[]> = {
    duckduckgo: [
      { title: `DuckDuckGo — "${query}"`, url: `https://duckduckgo.com/?q=${enc}`, description: "محرك بحث يحترم الخصوصية — لا تتبع ولا إعلانات مستهدفة", source: "DuckDuckGo", onionAddress: null, category: "search" },
      { title: `DuckDuckGo Images — "${query}"`, url: `https://duckduckgo.com/?q=${enc}&ia=images&iax=images`, description: "بحث الصور عبر DuckDuckGo", source: "DuckDuckGo", onionAddress: null, category: "images" },
      { title: `DDG Tor (.onion)`, url: `https://duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion.ly/?q=${enc}`, description: "نسخة DuckDuckGo على شبكة Tor الرسمية", source: "DuckDuckGo Tor", onionAddress: "duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion", category: "privacy" },
    ],
    google: [
      { title: `Google — "${query}"`, url: `https://www.google.com/search?q=${enc}`, description: "أشهر محركات البحث في العالم", source: "Google", onionAddress: null, category: "search" },
      { title: `Google Scholar — "${query}"`, url: `https://scholar.google.com/scholar?q=${enc}`, description: "بحث في الأوراق البحثية والدراسات الأكاديمية", source: "Google Scholar", onionAddress: null, category: "academic" },
      { title: `Google Cache — "${query}"`, url: `https://webcache.googleusercontent.com/search?q=cache:${enc}`, description: "نسخة مخزنة من النتائج في ذاكرة Google", source: "Google Cache", onionAddress: null, category: "cache" },
    ],
    bing: [
      { title: `Bing — "${query}"`, url: `https://www.bing.com/search?q=${enc}`, description: "محرك بحث Microsoft — نتائج شاملة وصور AI", source: "Bing", onionAddress: null, category: "search" },
      { title: `Bing Images — "${query}"`, url: `https://www.bing.com/images/search?q=${enc}`, description: "بحث الصور بتقنية Microsoft AI", source: "Bing Images", onionAddress: null, category: "images" },
      { title: `Bing News — "${query}"`, url: `https://www.bing.com/news/search?q=${enc}`, description: "آخر الأخبار والتقارير المتعلقة بالاستعلام", source: "Bing News", onionAddress: null, category: "news" },
    ],
    greynoise: [
      { title: `GreyNoise — "${query}"`, url: `https://viz.greynoise.io/ip/${enc}`, description: "تحليل سمعة IP وكشف المسح العشوائي والتهديدات", source: "GreyNoise", onionAddress: null, category: "threat-intel" },
      { title: `GreyNoise Trends — "${query}"`, url: `https://viz.greynoise.io/trends`, description: "آخر اتجاهات التهديدات على الإنترنت", source: "GreyNoise Trends", onionAddress: null, category: "threat-intel" },
      { title: `GreyNoise Community API`, url: `https://api.greynoise.io/v3/community/${enc}`, description: "بيانات JSON مجانية عن سمعة IP", source: "GreyNoise API", onionAddress: null, category: "api" },
    ],
    otx: [
      { title: `AlienVault OTX — "${query}"`, url: `https://otx.alienvault.com/browse/global/pulses?q=${enc}`, description: "قاعدة بيانات مفتوحة لمؤشرات التهديد (IOCs)", source: "AlienVault OTX", onionAddress: null, category: "threat-intel" },
      { title: `OTX IPv4 — "${query}"`, url: `https://otx.alienvault.com/indicator/ip/${enc}`, description: "تفاصيل التهديدات لعنوان IP المحدد", source: "OTX IP", onionAddress: null, category: "threat-intel" },
      { title: `OTX Domain — "${query}"`, url: `https://otx.alienvault.com/indicator/domain/${enc}`, description: "تفاصيل التهديدات للنطاق المحدد", source: "OTX Domain", onionAddress: null, category: "threat-intel" },
    ],
    threatminer: [
      { title: `ThreatMiner — "${query}"`, url: `https://www.threatminer.org/host.php?q=${enc}`, description: "قاعدة بيانات ذكاء التهديدات — IP والنطاقات والعينات", source: "ThreatMiner", onionAddress: null, category: "threat-intel" },
      { title: `ThreatMiner Reports — "${query}"`, url: `https://www.threatminer.org/report.php?q=${enc}`, description: "تقارير التحليل والبحث في مجال التهديدات", source: "ThreatMiner Reports", onionAddress: null, category: "reports" },
    ],
    leakix: [
      { title: `LeakIX — "${query}"`, url: `https://leakix.net/search?q=${enc}`, description: "محرك بحث للخوادم المعرضة للخطر والبيانات المسربة", source: "LeakIX", onionAddress: null, category: "vulnerability" },
      { title: `LeakIX Domains — "${query}"`, url: `https://leakix.net/domain/${enc}`, description: "تفاصيل الثغرات والتسريبات للنطاق المحدد", source: "LeakIX Domain", onionAddress: null, category: "vulnerability" },
    ],
    abuseipdb: [
      { title: `AbuseIPDB — "${query}"`, url: `https://www.abuseipdb.com/check/${enc}`, description: "قاعدة بيانات مجتمعية للإبلاغ عن عناوين IP الضارة", source: "AbuseIPDB", onionAddress: null, category: "reputation" },
      { title: `AbuseIPDB Blacklist`, url: `https://www.abuseipdb.com/statistics`, description: "إحصائيات أكثر عناوين IP إساءةً على الإنترنت", source: "AbuseIPDB Stats", onionAddress: null, category: "reputation" },
    ],
    urlscan: [
      { title: `URLScan.io — "${query}"`, url: `https://urlscan.io/search/#${enc}`, description: "فحص وتحليل مواقع الويب بحثاً عن التهديدات", source: "URLScan.io", onionAddress: null, category: "scan" },
      { title: `URLScan DOM Search — "${query}"`, url: `https://urlscan.io/search/#dom:%22${enc}%22`, description: "البحث في DOM المواقع المفحوصة مسبقاً", source: "URLScan DOM", onionAddress: null, category: "scan" },
    ],
    fofa: [
      { title: `FOFA — "${query}"`, url: `https://fofa.info/result?qbase64=${Buffer.from(query).toString("base64")}`, description: "محرك بحث صيني لتحليل البنية التحتية للإنترنت", source: "FOFA", onionAddress: null, category: "hosts" },
      { title: `FOFA Statistics — "${query}"`, url: `https://fofa.info/stats?qbase64=${Buffer.from(query).toString("base64")}`, description: "إحصائيات وتوزيع النتائج على الخريطة", source: "FOFA Stats", onionAddress: null, category: "hosts" },
    ],
    zoomeye: [
      { title: `ZoomEye — "${query}"`, url: `https://www.zoomeye.org/searchResult?q=${enc}`, description: "محرك بحث صيني لتحليل الأجهزة والخوادم المتصلة بالإنترنت", source: "ZoomEye", onionAddress: null, category: "hosts" },
    ],
    hunter: [
      { title: `Hunter.io — "${query}"`, url: `https://hunter.io/search/${enc}`, description: "البحث عن عناوين البريد الإلكتروني المرتبطة بالنطاق", source: "Hunter.io", onionAddress: null, category: "emails" },
      { title: `Hunter Domain Search — "${query}"`, url: `https://hunter.io/domain-search/${enc}`, description: "جميع عناوين البريد المرتبطة بنطاق معين", source: "Hunter Domain", onionAddress: null, category: "emails" },
    ],
    maltego: [
      { title: `Maltego — "${query}"`, url: `https://www.maltego.com/transform-hub/?q=${enc}`, description: "أداة OSINT الأقوى للربط بين البيانات وتحليل الشبكات", source: "Maltego", onionAddress: null, category: "osint" },
    ],
    intelx: [
      { title: `IntelligenceX — "${query}"`, url: `https://intelx.io/?s=${enc}`, description: "محرك بحث في الإنترنت المظلم والتسريبات وقواعد البيانات المسربة", source: "IntelX", onionAddress: null, category: "intelligence" },
      { title: `IntelX Phishing — "${query}"`, url: `https://intelx.io/tools?tab=phishing&url=${enc}`, description: "أداة كشف الصيد الاحتيالي", source: "IntelX Phishing", onionAddress: null, category: "phishing" },
    ],
    pastebin: [
      { title: `Pastebin — "${query}"`, url: `https://pastebin.com/search?q=${enc}`, description: "البحث في المقتطفات المنشورة على Pastebin", source: "Pastebin", onionAddress: null, category: "pastes" },
      { title: `Google dork Pastebin: "${query}"`, url: `https://www.google.com/search?q=site%3Apastebin.com+${enc}`, description: "بحث Google في محتوى Pastebin", source: "Google Dork", onionAddress: null, category: "dork" },
      { title: `Psbdmp — "${query}"`, url: `https://psbdmp.ws/search/${enc}`, description: "أرشيف Pastebin المحذوف", source: "Psbdmp", onionAddress: null, category: "pastes" },
    ],
    shodan: [],
    censys: [],
    virustotal: [],
    github: [],
    wikipedia: [],
  };

  base.push(...(engineMap[engine] ?? []));

  // Add universal OSINT tools
  if (!["github", "wikipedia", "shodan"].includes(engine)) {
    base.push(
      { title: `Have I Been Pwned — "${query}"`, url: `https://haveibeenpwned.com/unifiedsearch/${enc}`, description: "تحقق من تسريب بياناتك في اختراقات البيانات", source: "HIBP", onionAddress: null, category: "breach" },
      { title: `Wayback Machine — "${query}"`, url: `https://web.archive.org/web/*/${enc}`, description: "أرشيف الإنترنت — استعادة الصفحات المحذوفة", source: "Wayback Machine", onionAddress: null, category: "archive" },
      { title: `WHOIS / RDAP — "${query}"`, url: `https://lookup.icann.org/en/lookup?name=${enc}`, description: "معلومات تسجيل النطاق عبر ICANN", source: "ICANN RDAP", onionAddress: null, category: "domain" },
    );
  }

  return base.slice(0, limit);
}

// ─── Main Search Dispatcher ───────────────────────────────────────────────

async function runSearch(query: string, engine: string, mode: string, page: number, limit: number) {
  const q = query.trim();

  if (mode === "darkweb") {
    return {
      results: buildDarkWebResults(q, limit),
      relatedSearches: [`${q} forum`, `${q} market`, `${q} onion`, `${q} leak`, `${q} dark`],
    };
  }

  let results: SR[] = [];

  if (engine === "wikipedia") {
    results = await fetchWikipedia(q, limit);
  } else if (engine === "github") {
    results = await fetchGitHub(q, page, limit);
  } else if (engine === "shodan") {
    if (isIP(q)) {
      const [shod, dns] = await Promise.all([fetchShodanIP(q), fetchDNS(q)]);
      results = [...shod, ...dns];
    } else if (isDomain(q)) {
      const [urlsc, dns] = await Promise.all([fetchURLScan(q, limit), fetchDNS(q)]);
      results = [...urlsc, ...dns, ...buildEngineLinks(q, "shodan", 3)];
    } else {
      results = [
        { title: `Shodan Search — "${q}"`, url: `https://www.shodan.io/search?query=${encodeURIComponent(q)}`, description: "البحث في قاعدة بيانات Shodan للأجهزة المكشوفة", source: "Shodan", onionAddress: null, category: "hosts" },
        { title: `Shodan Exploits — "${q}"`, url: `https://exploits.shodan.io/welcome?q=${encodeURIComponent(q)}`, description: "ثغرات وأدوات استغلال مرتبطة", source: "Shodan Exploits", onionAddress: null, category: "exploits" },
      ];
    }
  } else if (engine === "censys") {
    if (isDomain(q) || isIP(q)) {
      const [urlsc, dns] = await Promise.all([fetchURLScan(q, limit), fetchDNS(q)]);
      results = [
        { title: `Censys Hosts — "${q}"`, url: `https://search.censys.io/search?resource=hosts&q=${encodeURIComponent(q)}`, description: "البحث في مضيفي Censys", source: "Censys", onionAddress: null, category: "hosts" },
        { title: `Censys Certs — "${q}"`, url: `https://search.censys.io/search?resource=certificates&q=${encodeURIComponent(q)}`, description: "شهادات SSL/TLS مرتبطة", source: "Censys Certs", onionAddress: null, category: "certificates" },
        { title: `crt.sh — "${q}"`, url: `https://crt.sh/?q=%25${encodeURIComponent(q)}`, description: "سجل الشفافية للشهادات", source: "crt.sh", onionAddress: null, category: "certificates" },
        ...urlsc, ...dns,
      ];
    } else {
      results = [
        { title: `Censys Search — "${q}"`, url: `https://search.censys.io/search?resource=hosts&q=${encodeURIComponent(q)}`, description: "بحث Censys العام", source: "Censys", onionAddress: null, category: "hosts" },
      ];
    }
  } else if (engine === "virustotal") {
    const vtLinks = [
      { title: `VirusTotal — "${q}"`, url: `https://www.virustotal.com/gui/search/${encodeURIComponent(q)}`, description: "تحليل بـ 70+ محرك كشف", source: "VirusTotal", onionAddress: null, category: "malware" },
      { title: `VT Files — "${q}"`, url: `https://www.virustotal.com/gui/search/${encodeURIComponent(q)}/files`, description: "الملفات الضارة المرتبطة", source: "VirusTotal Files", onionAddress: null, category: "files" },
      { title: `VT URLs — "${q}"`, url: `https://www.virustotal.com/gui/search/${encodeURIComponent(q)}/urls`, description: "الروابط الضارة المرتبطة", source: "VirusTotal URLs", onionAddress: null, category: "urls" },
      { title: `VT IPs — "${q}"`, url: `https://www.virustotal.com/gui/search/${encodeURIComponent(q)}/ip_addresses`, description: "عناوين IP المرتبطة", source: "VirusTotal IPs", onionAddress: null, category: "ips" },
    ];
    if (isDomain(q) || isIP(q)) {
      const urlsc = await fetchURLScan(q, Math.min(limit, 6));
      results = [...vtLinks, ...urlsc];
    } else {
      results = vtLinks;
    }
  } else if (engine === "urlscan") {
    if (isDomain(q) || isIP(q)) {
      const [urlsc, dns] = await Promise.all([fetchURLScan(q, limit), fetchDNS(q)]);
      results = [...urlsc, ...dns];
    } else {
      results = [{ title: `URLScan Search — "${q}"`, url: `https://urlscan.io/search/#${encodeURIComponent(q)}`, description: "فحص وتحليل مواقع الويب", source: "URLScan.io", onionAddress: null, category: "scan" }];
    }
  } else {
    // General engines (duckduckgo/google/bing/greynoise/otx/etc.)
    const [hn, wiki, extra, dnsRes] = await Promise.all([
      fetchHackerNews(q, page, Math.ceil(limit * 0.4)),
      fetchWikipedia(q, Math.ceil(limit * 0.2)),
      Promise.resolve(buildEngineLinks(q, engine, Math.ceil(limit * 0.4))),
      (isDomain(q) || isIP(q)) ? Promise.all([fetchDNS(q), fetchURLScan(q, 3)]).then(([a, b]) => [...a, ...b]) : Promise.resolve([]),
    ]);
    results = [...hn, ...wiki, ...extra, ...dnsRes];
  }

  const verified = await verifyBatch(results.slice(0, limit), 8);
  const final = [...verified, ...results.slice(limit).map(r => ({ ...r, verified: null as null }))].slice(0, limit);

  const related = isArabic(q)
    ? [`${q} اختراق`, `${q} ثغرة`, `${q} أمن`, `${q} تقرير`, `${q} CVE`]
    : [`${q} exploit`, `${q} CVE`, `${q} vulnerability`, `${q} breach`, `${q} POC`];

  return { results: final, relatedSearches: related };
}

// ─── Engine Definitions (20 per mode) ────────────────────────────────────

const SEARCH_ENGINES = {
  clearnet: [
    { id: "duckduckgo", name: "DuckDuckGo", description: "بحث عام + HackerNews + Wikipedia", mode: "clearnet", category: "general", icon: "Shield", isDefault: true },
    { id: "google", name: "Google", description: "بحث Google + محتوى أكاديمي", mode: "clearnet", category: "general", icon: "Search", isDefault: false },
    { id: "bing", name: "Bing", description: "محرك Microsoft + صور + أخبار", mode: "clearnet", category: "general", icon: "Globe", isDefault: false },
    { id: "wikipedia", name: "Wikipedia", description: "موسوعة عربية وإنجليزية — نتائج حقيقية", mode: "clearnet", category: "general", icon: "BookOpen", isDefault: false },
    { id: "shodan", name: "Shodan", description: "IPs ونطاقات — بيانات حقيقية", mode: "clearnet", category: "security", icon: "Server", isDefault: false },
    { id: "censys", name: "Censys", description: "شهادات SSL وخوادم", mode: "clearnet", category: "security", icon: "Lock", isDefault: false },
    { id: "virustotal", name: "VirusTotal", description: "تحليل بـ 70+ محرك كشف", mode: "clearnet", category: "security", icon: "Bug", isDefault: false },
    { id: "github", name: "GitHub", description: "كود وثغرات — GitHub API حقيقي", mode: "clearnet", category: "code", icon: "Code", isDefault: false },
    { id: "greynoise", name: "GreyNoise", description: "سمعة IP وكشف التهديدات", mode: "clearnet", category: "security", icon: "Radio", isDefault: false },
    { id: "otx", name: "AlienVault OTX", description: "مؤشرات التهديد المفتوحة (IOCs)", mode: "clearnet", category: "security", icon: "AlertTriangle", isDefault: false },
    { id: "threatminer", name: "ThreatMiner", description: "ذكاء التهديدات — IP ونطاقات وعينات", mode: "clearnet", category: "security", icon: "Target", isDefault: false },
    { id: "leakix", name: "LeakIX", description: "خوادم معرضة وبيانات مسربة", mode: "clearnet", category: "security", icon: "AlertOctagon", isDefault: false },
    { id: "abuseipdb", name: "AbuseIPDB", description: "قاعدة بيانات IPs الضارة", mode: "clearnet", category: "security", icon: "ShieldX", isDefault: false },
    { id: "urlscan", name: "URLScan.io", description: "فحص URLs — API حقيقي", mode: "clearnet", category: "security", icon: "ScanLine", isDefault: false },
    { id: "fofa", name: "FOFA", description: "محرك الصيني لتحليل الإنترنت", mode: "clearnet", category: "hosts", icon: "Globe2", isDefault: false },
    { id: "zoomeye", name: "ZoomEye", description: "محرك صيني للأجهزة المتصلة", mode: "clearnet", category: "hosts", icon: "Eye", isDefault: false },
    { id: "hunter", name: "Hunter.io", description: "بحث في عناوين البريد الإلكتروني", mode: "clearnet", category: "osint", icon: "Mail", isDefault: false },
    { id: "intelx", name: "IntelligenceX", description: "تسريبات وقواعد بيانات مسربة", mode: "clearnet", category: "intelligence", icon: "Database", isDefault: false },
    { id: "maltego", name: "Maltego", description: "ربط OSINT وتحليل الشبكات", mode: "clearnet", category: "osint", icon: "Network", isDefault: false },
    { id: "pastebin", name: "Pastebin", description: "مقتطفات منشورة وبيانات مسربة", mode: "clearnet", category: "osint", icon: "FileText", isDefault: false },
  ],
  darkweb: [
    { id: "ahmia", name: "Ahmia", description: "أشهر فهرس .onion", mode: "darkweb", category: "general", icon: "Eye", isDefault: true },
    { id: "torch", name: "Torch", description: "أقدم محركات الإنترنت المظلم", mode: "darkweb", category: "general", icon: "Flame", isDefault: false },
    { id: "haystak", name: "Haystak", description: "1.5 مليار صفحة مفهرسة", mode: "darkweb", category: "general", icon: "Database", isDefault: false },
    { id: "darksearch", name: "DarkSearch", description: "API مفتوح للمطورين", mode: "darkweb", category: "api", icon: "Code", isDefault: false },
    { id: "notevil", name: "Not Evil", description: "نتائج .onion عالية الجودة", mode: "darkweb", category: "general", icon: "Shield", isDefault: false },
    { id: "phobos", name: "Phobos", description: "بحث متقدم مع فلاتر", mode: "darkweb", category: "general", icon: "Search", isDefault: false },
    { id: "excavator", name: "Excavator", description: "منتديات وأسواق .onion", mode: "darkweb", category: "forums", icon: "MessageSquare", isDefault: false },
    { id: "onionsearch", name: "OnionSearch", description: "محرك عام عبر الويب العادي", mode: "darkweb", category: "general", icon: "Globe", isDefault: false },
    { id: "daniellink", name: "Daniel's Links", description: "دليل روابط ضخم ومصنف", mode: "darkweb", category: "directory", icon: "BookOpen", isDefault: false },
    { id: "kilos", name: "Kilos", description: "بحث في الأسواق المظلمة", mode: "darkweb", category: "markets", icon: "ShoppingBag", isDefault: false },
    { id: "recon", name: "Recon", description: "ذكاء ومعلومات مجمعة", mode: "darkweb", category: "intelligence", icon: "Target", isDefault: false },
    { id: "candle", name: "Candle", description: "واجهة Google-style لـ .onion", mode: "darkweb", category: "general", icon: "Flame", isDefault: false },
    { id: "onionland", name: "OnionLand", description: "دليل شامل مصنف بالفئات", mode: "darkweb", category: "directory", icon: "Map", isDefault: false },
    { id: "torlinks", name: "TorLinks", description: "روابط موثوقة مُراجَعة يدوياً", mode: "darkweb", category: "directory", icon: "Link", isDefault: false },
    { id: "kraken", name: "Kraken", description: "محرك حديث بنتائج مصنفة", mode: "darkweb", category: "general", icon: "Anchor", isDefault: false },
    { id: "hiddenwiki", name: "Hidden Wiki", description: "الموسوعة المرجعية للإنترنت المظلم", mode: "darkweb", category: "wiki", icon: "BookMarked", isDefault: false },
    { id: "darkfail", name: "Dark.fail", description: "مراقبة حالة مواقع .onion", mode: "darkweb", category: "monitor", icon: "Activity", isDefault: false },
    { id: "onionlive", name: "Onion.live", description: "بحث بدون Tor عبر المتصفح", mode: "darkweb", category: "general", icon: "Wifi", isDefault: false },
    { id: "grams", name: "Grams", description: "بحث في الأسواق المظلمة", mode: "darkweb", category: "markets", icon: "Package", isDefault: false },
    { id: "deepsearch", name: "DeepSearch", description: "فهرسة بـ AI للإنترنت المظلم", mode: "darkweb", category: "general", icon: "Brain", isDefault: false },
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
    const { results, relatedSearches } = await runSearch(q, engine ?? "duckduckgo", mode ?? "clearnet", page ?? 1, limit);
    res.json({
      query: q, engine: engine ?? "duckduckgo", mode: mode ?? "clearnet",
      results, totalResults: results.length,
      searchTime: (Date.now() - t0) / 1000,
      page: page ?? 1,
      hasMore: results.length >= limit,
      relatedSearches,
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
