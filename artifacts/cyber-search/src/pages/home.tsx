import { useState, useEffect, useCallback, useRef } from "react";
import {
  Search, Globe, Skull, ShieldAlert, FileText, Server, AlertCircle,
  Copy, ExternalLink, Check, Download, ChevronDown, ChevronUp,
  Zap, Shield, Code, Eye, Lock, Bug, Radio, AlertTriangle, Target,
  Database, Mail, Network, Activity, Link, ShoppingBag, Package,
  BookOpen, Map, Flame, Anchor, BookMarked, Wifi, Brain, ScanLine,
  MessageSquare, RefreshCw, X, Filter, Hash
} from "lucide-react";
import {
  useGetSearchEngines,
  useSearch,
  getSearchQueryKey,
  useSaveSearch
} from "@workspace/api-client-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

type SearchMode = "clearnet" | "darkweb";

const ICON_MAP: Record<string, React.ComponentType<{ className?: string }>> = {
  Shield, Search, Globe, Server, Lock, Bug, Code, Eye, AlertTriangle, Target,
  Database, Mail, Network, FileText, Radio, ScanLine, BookOpen, Flame, MessageSquare,
  ShoppingBag, Package, Map, Link, Anchor, BookMarked, Activity, Wifi, Brain, Zap,
  AlertOctagon: AlertCircle, Globe2: Globe,
};

const CATEGORY_COLORS: Record<string, string> = {
  "news": "text-blue-400 bg-blue-400/10 border-blue-400/30",
  "forum": "text-blue-300 bg-blue-300/10 border-blue-300/30",
  "code": "text-emerald-400 bg-emerald-400/10 border-emerald-400/30",
  "repository": "text-emerald-400 bg-emerald-400/10 border-emerald-400/30",
  "encyclopedia": "text-sky-400 bg-sky-400/10 border-sky-400/30",
  "vulnerability": "text-red-400 bg-red-400/10 border-red-400/30",
  "malicious": "text-red-500 bg-red-500/10 border-red-500/30",
  "threat-intel": "text-orange-400 bg-orange-400/10 border-orange-400/30",
  "host-intel": "text-purple-400 bg-purple-400/10 border-purple-400/30",
  "geolocation": "text-teal-400 bg-teal-400/10 border-teal-400/30",
  "scan": "text-cyan-400 bg-cyan-400/10 border-cyan-400/30",
  "breach": "text-red-400 bg-red-400/10 border-red-400/30",
  "search": "text-primary/80 bg-primary/10 border-primary/30",
  "darkweb": "text-destructive bg-destructive/10 border-destructive/30",
  "markets": "text-yellow-400 bg-yellow-400/10 border-yellow-400/30",
  "intelligence": "text-violet-400 bg-violet-400/10 border-violet-400/30",
  "directory": "text-indigo-400 bg-indigo-400/10 border-indigo-400/30",
  "dns": "text-cyan-300 bg-cyan-300/10 border-cyan-300/30",
  "domain": "text-sky-300 bg-sky-300/10 border-sky-300/30",
  "certificates": "text-green-400 bg-green-400/10 border-green-400/30",
  "reputation": "text-orange-300 bg-orange-300/10 border-orange-300/30",
  "archive": "text-stone-400 bg-stone-400/10 border-stone-400/30",
  "pastes": "text-pink-400 bg-pink-400/10 border-pink-400/30",
  "osint": "text-violet-300 bg-violet-300/10 border-violet-300/30",
  "gateway": "text-purple-300 bg-purple-300/10 border-purple-300/30",
  "api": "text-lime-400 bg-lime-400/10 border-lime-400/30",
  "emails": "text-pink-300 bg-pink-300/10 border-pink-300/30",
  "hosts": "text-amber-400 bg-amber-400/10 border-amber-400/30",
  "malware": "text-red-500 bg-red-500/10 border-red-500/30",
  "tool": "text-slate-400 bg-slate-400/10 border-slate-400/30",
};

function getCategoryStyle(cat: string | null | undefined) {
  if (!cat) return "text-primary/80 bg-primary/10 border-primary/30";
  return CATEGORY_COLORS[cat] ?? "text-primary/80 bg-primary/10 border-primary/30";
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { /* noop */ }
  };
  return (
    <button
      onClick={copy}
      title="نسخ الرابط"
      className={`flex items-center gap-1 px-2 py-1 rounded text-xs font-mono border transition-all duration-200 flex-shrink-0 ${
        copied
          ? "bg-emerald-400/10 border-emerald-400/30 text-emerald-400"
          : "bg-primary/8 border-primary/25 text-primary/60 hover:bg-primary/20 hover:text-primary hover:border-primary/50"
      }`}
    >
      {copied ? <><Check className="h-3 w-3" /> تم النسخ</> : <><Copy className="h-3 w-3" /> نسخ</>}
    </button>
  );
}

function VerifiedBadge({ verified }: { verified?: boolean | null }) {
  if (verified === true) return <span title="رابط متحقق منه" className="text-xs text-emerald-400 bg-emerald-400/10 border border-emerald-400/30 px-1.5 py-0.5 rounded font-mono">✓ LIVE</span>;
  if (verified === null) return <span title="لم يتم التحقق" className="text-xs text-muted-foreground bg-muted/10 border border-border px-1.5 py-0.5 rounded font-mono">— —</span>;
  return null;
}

export default function Home() {
  const [query, setQuery] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [mode, setMode] = useState<SearchMode>("clearnet");
  const [engine, setEngine] = useState("");
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState("10");
  const [showAllEngines, setShowAllEngines] = useState(false);
  const [showRelated, setShowRelated] = useState(true);
  const [categoryFilter, setCategoryFilter] = useState<string | null>(null);
  const { toast } = useToast();
  const saveSearch = useSaveSearch();
  const saveSearchRef = useRef(saveSearch);
  saveSearchRef.current = saveSearch;

  const { data: enginesData, isLoading: isLoadingEngines } = useGetSearchEngines();
  const engines = mode === "clearnet" ? enginesData?.clearnet : enginesData?.darkweb;
  const visibleEngines = showAllEngines ? engines : engines?.slice(0, 8);

  useEffect(() => {
    if (engines?.length && (!engine || !engines.find(e => e.id === engine))) {
      setEngine(engines.find(e => e.isDefault)?.id ?? engines[0].id);
    }
  }, [engines]);

  const { data: searchData, isLoading: isSearching, error: searchError } = useSearch(
    { q: activeQuery, engine, mode, page, limit: parseInt(limit) } as Parameters<typeof useSearch>[0],
    { query: { enabled: !!activeQuery && !!engine, queryKey: getSearchQueryKey({ q: activeQuery, engine, mode, page }) } }
  );

  const handleSearch = useCallback((e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!query.trim()) return;
    setCategoryFilter(null);
    setActiveQuery(query.trim());
    setPage(1);
  }, [query]);

  const handleRelatedSearch = (rq: string) => {
    setQuery(rq);
    setActiveQuery(rq);
    setCategoryFilter(null);
    setPage(1);
  };

  useEffect(() => {
    if (searchData && activeQuery && !isSearching) {
      saveSearchRef.current.mutate({
        data: { query: activeQuery, engine, mode, resultsCount: searchData.totalResults ?? searchData.results.length ?? 0 }
      });
    }
  }, [searchData, activeQuery, engine, mode, isSearching]);

  const exportCSV = () => {
    if (!searchData?.results.length) return;
    const rows = [
      ["العنوان", "الرابط", "المصدر", "الفئة", "وصف"],
      ...searchData.results.map(r => [
        `"${(r.title ?? "").replace(/"/g, '""')}"`,
        r.url,
        r.source,
        r.category ?? "",
        `"${(r.description ?? "").replace(/"/g, '""').slice(0, 200)}"`,
      ])
    ].map(row => row.join(",")).join("\n");
    const blob = new Blob(["\uFEFF" + rows], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = `cybersearch-${activeQuery}-${Date.now()}.csv`;
    a.click(); URL.revokeObjectURL(url);
    toast({ title: "تم التصدير", description: `${searchData.results.length} نتيجة تم حفظها كـ CSV` });
  };

  const copyAllLinks = async () => {
    if (!searchData?.results.length) return;
    const text = searchData.results.map(r => `${r.title}\n${r.url}`).join("\n\n");
    await navigator.clipboard.writeText(text);
    toast({ title: "تم النسخ", description: "تم نسخ جميع الروابط إلى الحافظة" });
  };

  const allCategories = searchData ? [...new Set(searchData.results.map(r => r.category).filter(Boolean))] as string[] : [];
  const filteredResults = categoryFilter
    ? (searchData?.results ?? []).filter(r => r.category === categoryFilter)
    : (searchData?.results ?? []);

  return (
    <div className="max-w-5xl mx-auto space-y-6 animate-in fade-in zoom-in duration-500">

      {/* ── Mode Toggle + Title ───────────────────────────────── */}
      <div className="flex items-center justify-between flex-wrap gap-4">
        <div className="flex gap-1 p-1 glass rounded-xl w-fit">
          {(["clearnet", "darkweb"] as const).map(m => (
            <button key={m} onClick={() => { setMode(m); setEngine(""); setActiveQuery(""); setPage(1); setCategoryFilter(null); }}
              className={`flex items-center gap-2 px-5 py-2 rounded-lg font-bold text-sm transition-all duration-300 ${
                mode === m
                  ? m === "clearnet"
                    ? "bg-secondary/90 text-secondary-foreground shadow-[0_0_20px_rgba(6,182,212,0.4)]"
                    : "bg-destructive/90 text-destructive-foreground shadow-[0_0_20px_rgba(239,68,68,0.4)]"
                  : "text-muted-foreground hover:text-foreground hover:bg-muted/30"
              }`}
            >
              {m === "clearnet" ? <Globe className="h-4 w-4" /> : <Skull className="h-4 w-4" />}
              {m === "clearnet" ? "CLEARNET" : "DARK WEB"}
            </button>
          ))}
        </div>

        <div className="text-right">
          <h2 className="text-2xl font-black uppercase tracking-widest text-primary/80 glow-text">
            {activeQuery ? `🔍 ${activeQuery}` : "Target Acquired"}
          </h2>
          <p className="text-xs text-muted-foreground uppercase tracking-widest mt-0.5">
            {activeQuery ? `${engine} · ${mode}` : "Enter query to commence scan"}
          </p>
        </div>
      </div>

      {/* ── Search Bar ────────────────────────────────────────── */}
      <form onSubmit={handleSearch} className="relative group">
        <div className={`absolute -inset-0.5 bg-gradient-to-r rounded-xl blur opacity-30 group-hover:opacity-80 transition duration-700 ${mode === "clearnet" ? "from-primary to-secondary" : "from-destructive to-primary"}`} />
        <div className="relative flex items-center glass rounded-xl overflow-hidden">
          <div className="pl-4 text-primary flex-shrink-0">
            <Search className="h-5 w-5" />
          </div>
          <Input
            type="text"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder={mode === "clearnet" ? "ابحث عن IP, نطاق, كلمة مفتاحية..." : "ابحث في الإنترنت المظلم..."}
            dir="auto"
            className="border-0 bg-transparent text-base h-14 focus-visible:ring-0 focus-visible:ring-offset-0 placeholder:text-muted-foreground/50 flex-1"
          />

          {/* Results count select */}
          <div className="px-2 flex-shrink-0">
            <Select value={limit} onValueChange={setLimit}>
              <SelectTrigger className="w-20 h-9 bg-primary/10 border-primary/30 text-primary text-xs font-mono focus:ring-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="glass border-primary/20">
                {["5","10","20","50","100"].map(n => (
                  <SelectItem key={n} value={n} className="text-xs font-mono cursor-pointer">{n} نتيجة</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="pr-2 flex-shrink-0">
            <Button type="submit" size="sm"
              className={`font-bold tracking-widest h-9 px-5 ${mode === "clearnet" ? "bg-primary hover:bg-primary/80 shadow-[0_0_15px_rgba(168,85,247,0.5)]" : "bg-destructive hover:bg-destructive/80 shadow-[0_0_15px_rgba(239,68,68,0.5)]"}`}
            >
              {isSearching ? <RefreshCw className="h-4 w-4 animate-spin" /> : "EXECUTE"}
            </Button>
          </div>
        </div>
      </form>

      {/* ── Engine Pills ──────────────────────────────────────── */}
      {isLoadingEngines ? (
        <div className="flex gap-2 flex-wrap">
          {[1,2,3,4].map(i => <Skeleton key={i} className="h-9 w-24 rounded-full bg-primary/10" />)}
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-2">
            {visibleEngines?.map(e => {
              const Icon = ICON_MAP[e.icon] ?? Server;
              const isActive = engine === e.id;
              return (
                <button
                  key={e.id}
                  onClick={() => { setEngine(e.id); setActiveQuery(""); setPage(1); setCategoryFilter(null); }}
                  title={e.description}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold transition-all duration-200 border ${
                    isActive
                      ? mode === "clearnet"
                        ? "border-secondary bg-secondary/20 text-secondary shadow-[0_0_10px_rgba(6,182,212,0.3)]"
                        : "border-destructive bg-destructive/20 text-destructive shadow-[0_0_10px_rgba(239,68,68,0.3)]"
                      : "border-border bg-background/50 hover:bg-muted/40 text-muted-foreground hover:text-foreground hover:border-primary/40"
                  }`}
                >
                  <Icon className="h-3 w-3" />
                  {e.name}
                </button>
              );
            })}
            {(engines?.length ?? 0) > 8 && (
              <button
                onClick={() => setShowAllEngines(v => !v)}
                className="flex items-center gap-1 px-3 py-1.5 rounded-full text-xs font-semibold border border-dashed border-primary/40 text-primary/60 hover:text-primary hover:border-primary transition-colors"
              >
                {showAllEngines ? <><ChevronUp className="h-3 w-3" /> أقل</> : <><ChevronDown className="h-3 w-3" /> +{(engines?.length ?? 0) - 8} محرك</>}
              </button>
            )}
          </div>
          {engine && engines && (
            <p className="text-xs text-muted-foreground/60 font-mono">
              {engines.find(e => e.id === engine)?.description}
            </p>
          )}
        </div>
      )}

      {/* ── Results Area ──────────────────────────────────────── */}
      <div className="space-y-4">

        {/* Loading State */}
        {isSearching && (
          <div className="space-y-3">
            <div className="flex items-center gap-3 text-primary mb-4">
              <div className="flex gap-1">
                {[0,1,2].map(i => <div key={i} className="h-2 w-2 rounded-full bg-primary animate-bounce" style={{ animationDelay: `${i * 0.15}s` }} />)}
              </div>
              <span className="text-sm uppercase tracking-widest font-bold animate-pulse">Scanning nodes...</span>
            </div>
            {Array.from({ length: Math.min(parseInt(limit), 4) }).map((_, i) => (
              <div key={i} className="glass-card p-5 space-y-3" style={{ animationDelay: `${i * 0.05}s` }}>
                <Skeleton className="h-5 w-3/4 bg-primary/10" />
                <Skeleton className="h-4 w-full bg-primary/10" />
                <Skeleton className="h-4 w-2/3 bg-primary/10" />
                <div className="flex gap-2 pt-1">
                  <Skeleton className="h-5 w-16 bg-primary/10 rounded-full" />
                  <Skeleton className="h-5 w-20 bg-primary/10 rounded-full" />
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Error State */}
        {!isSearching && searchError && (
          <div className="glass-card p-10 border-destructive/30 flex flex-col items-center text-center space-y-4">
            <div className="relative">
              <ShieldAlert className="h-16 w-16 text-destructive" />
              <div className="absolute inset-0 animate-ping"><ShieldAlert className="h-16 w-16 text-destructive/20" /></div>
            </div>
            <h3 className="text-2xl font-black text-destructive tracking-widest">SCAN FAILED</h3>
            <p className="text-muted-foreground font-mono text-sm">{(searchError as { error?: string }).error ?? "خطأ غير معروف أثناء المسح"}</p>
          </div>
        )}

        {/* Empty State */}
        {!isSearching && !searchError && searchData && searchData.results.length === 0 && (
          <div className="glass-card p-16 flex flex-col items-center text-center space-y-4">
            <AlertCircle className="h-14 w-14 text-muted-foreground/50" />
            <h3 className="text-2xl font-black text-muted-foreground tracking-widest">NO TRACES FOUND</h3>
            <p className="text-sm text-muted-foreground/60">الهدف غير موجود في الفهرس المطلوب</p>
          </div>
        )}

        {/* Results */}
        {!isSearching && searchData && searchData.results.length > 0 && (
          <div className="space-y-5">

            {/* Stats Bar */}
            <div className="flex flex-wrap justify-between items-center gap-2 text-xs font-mono border-b border-primary/20 pb-3">
              <div className="flex items-center gap-3 text-muted-foreground">
                <span className="text-primary font-bold">FOUND: {searchData.totalResults ?? searchData.results.length}</span>
                <span>·</span>
                <span>TIME: {typeof searchData.searchTime === "number" ? searchData.searchTime.toFixed(2) : searchData.searchTime}s</span>
                <span>·</span>
                <span className={`uppercase font-bold ${mode === "clearnet" ? "text-secondary" : "text-destructive"}`}>{mode}</span>
                <span>·</span>
                <span>{engine}</span>
              </div>
              <div className="flex items-center gap-2">
                {allCategories.length > 1 && (
                  <div className="flex gap-1 flex-wrap">
                    {categoryFilter && (
                      <button onClick={() => setCategoryFilter(null)} className="flex items-center gap-1 px-2 py-1 rounded bg-destructive/10 text-destructive border border-destructive/20 text-xs hover:bg-destructive/20 transition-colors">
                        <X className="h-3 w-3" /> مسح الفلتر
                      </button>
                    )}
                    <button
                      onClick={() => {}}
                      className="flex items-center gap-1 px-2 py-1 rounded bg-primary/10 text-primary border border-primary/20 text-xs"
                      title="فلترة حسب الفئة"
                    >
                      <Filter className="h-3 w-3" />
                    </button>
                    {allCategories.slice(0, 4).map(cat => (
                      <button
                        key={cat}
                        onClick={() => setCategoryFilter(c => c === cat ? null : cat)}
                        className={`px-2 py-1 rounded text-xs border transition-colors ${categoryFilter === cat ? getCategoryStyle(cat) : "border-border text-muted-foreground hover:border-primary/40"}`}
                      >
                        {cat}
                      </button>
                    ))}
                  </div>
                )}
                <button onClick={copyAllLinks} title="نسخ كل الروابط" className="flex items-center gap-1 px-2.5 py-1 rounded bg-primary/10 text-primary border border-primary/20 hover:bg-primary/20 transition-colors">
                  <Copy className="h-3 w-3" /> نسخ الكل
                </button>
                <button onClick={exportCSV} title="تصدير كـ CSV" className="flex items-center gap-1 px-2.5 py-1 rounded bg-secondary/10 text-secondary border border-secondary/20 hover:bg-secondary/20 transition-colors">
                  <Download className="h-3 w-3" /> CSV
                </button>
              </div>
            </div>

            {/* Dark Web Note */}
            {mode === "darkweb" && (
              <div className="glass-card p-3 border-destructive/30 flex items-start gap-3 text-xs text-muted-foreground">
                <Skull className="h-4 w-4 text-destructive flex-shrink-0 mt-0.5" />
                <span>
                  <strong className="text-destructive">الإنترنت المظلم:</strong> النتائج مجلوبة مباشرةً من{" "}
                  <a href="https://ahmia.fi" target="_blank" rel="noopener noreferrer" className="text-destructive underline">Ahmia.fi</a>
                  {" "}— أكبر فهرس حقيقي لمواقع .onion. الروابط تحتاج{" "}
                  <a href="https://www.torproject.org/download/" target="_blank" rel="noopener noreferrer" className="text-destructive underline">متصفح Tor</a>
                  {" "}للوصول الكامل. المحركات الأخرى في القائمة تعمل مباشرةً من المتصفح العادي.
                </span>
              </div>
            )}

            {/* Result Cards */}
            <div className="grid gap-3">
              {filteredResults.map((result, idx) => (
                <div
                  key={idx}
                  className="glass-card p-5 flex flex-col gap-2.5 group relative overflow-hidden transition-all duration-200 hover:border-primary/30 hover:shadow-[0_0_20px_rgba(168,85,247,0.1)]"
                  style={{ animationDelay: `${idx * 30}ms` }}
                >
                  {/* Left accent bar */}
                  <div className={`absolute top-0 left-0 w-0.5 h-full transition-all duration-300 group-hover:w-1 ${mode === "clearnet" ? "bg-primary/40 group-hover:bg-primary" : "bg-destructive/40 group-hover:bg-destructive"}`} />

                  {/* Index number */}
                  <div className="absolute top-3 right-4 text-xs font-mono text-muted-foreground/30 font-bold select-none">
                    #{(idx + 1).toString().padStart(2, "0")}
                  </div>

                  {/* Header row */}
                  <div className="flex justify-between items-start gap-3 pr-8">
                    <a
                      href={result.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={`font-bold text-sm leading-snug hover:underline break-words transition-colors ${mode === "clearnet" ? "text-primary hover:text-primary/80" : "text-destructive hover:text-destructive/80"}`}
                    >
                      {result.title}
                    </a>
                    <Badge variant="outline" className="shrink-0 text-xs bg-primary/5 border-primary/20 text-primary/70 whitespace-nowrap">
                      {result.source}
                    </Badge>
                  </div>

                  {/* Description */}
                  <p className="text-xs text-muted-foreground leading-relaxed line-clamp-2" dir="auto">
                    {result.description}
                  </p>

                  {/* Footer row */}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {/* URL */}
                    <a href={result.url} target="_blank" rel="noopener noreferrer"
                      className="flex items-center gap-1 text-xs text-secondary/70 hover:text-secondary truncate max-w-[280px] transition-colors group/link"
                    >
                      <ExternalLink className="h-3 w-3 flex-shrink-0 opacity-0 group-hover/link:opacity-100 transition-opacity" />
                      <span className="truncate font-mono">{result.url.replace(/^https?:\/\//, "")}</span>
                    </a>

                    <div className="flex items-center gap-1.5 ml-auto">
                      {/* Category */}
                      {result.category && (
                        <button
                          onClick={() => setCategoryFilter(c => c === result.category ? null : result.category ?? null)}
                          className={`flex items-center gap-1 text-xs px-2 py-0.5 rounded-sm border transition-colors ${getCategoryStyle(result.category)}`}
                        >
                          <Hash className="h-2.5 w-2.5" />
                          {result.category}
                        </button>
                      )}

                      {/* Onion badge */}
                      {result.onionAddress && (
                        <div className="flex items-center gap-1 text-destructive/70 bg-destructive/10 px-2 py-0.5 rounded text-xs border border-destructive/20 font-mono">
                          <Skull className="h-2.5 w-2.5" />
                          <span className="truncate max-w-[140px]">{result.onionAddress}</span>
                        </div>
                      )}

                      {/* Verified badge */}
                      <VerifiedBadge verified={(result as { verified?: boolean | null }).verified} />

                      {/* Copy button */}
                      <CopyButton text={result.url} />
                    </div>
                  </div>
                </div>
              ))}
            </div>

            {/* Related Searches */}
            {searchData.relatedSearches && searchData.relatedSearches.length > 0 && (
              <div className="space-y-2 pt-2">
                <button
                  onClick={() => setShowRelated(v => !v)}
                  className="flex items-center gap-2 text-xs font-bold text-muted-foreground/60 uppercase tracking-widest hover:text-primary transition-colors"
                >
                  <Zap className="h-3 w-3" />
                  عمليات بحث مقترحة
                  {showRelated ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                </button>
                {showRelated && (
                  <div className="flex flex-wrap gap-2 animate-in fade-in slide-in-from-top-2 duration-200">
                    {searchData.relatedSearches.map((rq, i) => (
                      <button
                        key={i}
                        onClick={() => handleRelatedSearch(rq)}
                        dir="auto"
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs border border-primary/20 bg-primary/5 text-primary/70 hover:bg-primary/20 hover:text-primary hover:border-primary/50 transition-all font-mono"
                      >
                        <Search className="h-3 w-3 opacity-60" />
                        {rq}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Load More */}
            {searchData.hasMore && (
              <div className="flex justify-center pt-4">
                <Button
                  variant="outline"
                  onClick={() => setPage(p => p + 1)}
                  disabled={isSearching}
                  className={`glass font-bold tracking-widest px-8 ${mode === "clearnet" ? "border-primary/50 text-primary hover:bg-primary hover:text-primary-foreground" : "border-destructive/50 text-destructive hover:bg-destructive hover:text-destructive-foreground"}`}
                >
                  {isSearching ? <><RefreshCw className="h-4 w-4 mr-2 animate-spin" />جارٍ التحميل...</> : "LOAD MORE VECTORS"}
                </Button>
              </div>
            )}
          </div>
        )}

        {/* Initial State (no search yet) */}
        {!activeQuery && !isSearching && (
          <div className="space-y-6 pt-4">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {[
                { icon: Shield, title: "بحث آمن ومجهول", desc: "جميع عمليات البحث تتم عبر خوادم خاصة بدون تتبع", color: "text-secondary" },
                { icon: Zap, title: "مصادر حقيقية", desc: "بيانات من HackerNews وGitHub وWikipedia وShodan InternetDB", color: "text-primary" },
                { icon: Eye, title: "تحقق تلقائي", desc: "كل رابط يُفحص قبل العرض للتأكد من إمكانية الوصول", color: "text-purple-400" },
              ].map(({ icon: Icon, title, desc, color }, i) => (
                <div key={i} className="glass-card p-5 flex flex-col gap-2 group hover:border-primary/20 transition-colors cursor-default">
                  <Icon className={`h-7 w-7 ${color} group-hover:scale-110 transition-transform duration-200`} />
                  <h4 className="font-bold text-sm">{title}</h4>
                  <p className="text-xs text-muted-foreground leading-relaxed">{desc}</p>
                </div>
              ))}
            </div>

            <div className="glass-card p-4 border-primary/10">
              <p className="text-xs font-bold text-primary/70 mb-3 uppercase tracking-widest">أمثلة على الاستعلامات</p>
              <div className="flex flex-wrap gap-2">
                {(mode === "clearnet"
                  ? ["8.8.8.8", "google.com", "SQL injection", "ransomware CVE", "أدوات الاختراق", "network scanner"]
                  : ["hacking tools", "privacy forums", "أدوات قرصنة", "data breach", "security research"]
                ).map((ex, i) => (
                  <button
                    key={i}
                    onClick={() => { setQuery(ex); setActiveQuery(ex); setCategoryFilter(null); setPage(1); }}
                    dir="auto"
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs border border-primary/20 bg-primary/5 text-primary/70 hover:bg-primary/20 hover:text-primary hover:border-primary/50 transition-all font-mono"
                  >
                    <Search className="h-3 w-3 opacity-50" />
                    {ex}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
