import { Link, useLocation } from "wouter";
import { Shield, History, Terminal } from "lucide-react";

export function Layout({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();

  return (
    <div className="min-h-[100dvh] flex flex-col font-mono text-sm tracking-tight" dir="auto">
      <header className="sticky top-0 z-50 w-full border-b border-primary/20 bg-background/80 backdrop-blur-md">
        <div className="container mx-auto px-4 h-16 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <Terminal className="h-6 w-6 text-primary animate-pulse" />
            <span className="font-bold text-lg tracking-wider text-primary">
              CYBER<span className="text-foreground">SEARCH</span>
            </span>
            <span className="ml-2 px-2 py-0.5 rounded-full bg-primary/20 text-primary text-xs font-semibold uppercase border border-primary/30">
              OSINT v1.0
            </span>
          </div>

          <nav className="flex items-center gap-6">
            <Link
              href="/"
              className={`flex items-center gap-2 hover:text-primary transition-colors ${
                location === "/" ? "text-primary" : "text-muted-foreground"
              }`}
            >
              <Shield className="h-4 w-4" />
              Terminal
            </Link>
            <Link
              href="/history"
              className={`flex items-center gap-2 hover:text-primary transition-colors ${
                location === "/history" ? "text-primary" : "text-muted-foreground"
              }`}
            >
              <History className="h-4 w-4" />
              Logs
            </Link>
          </nav>
        </div>
      </header>

      <main className="flex-1 container mx-auto px-4 py-8">
        {children}
      </main>

      <footer className="border-t border-primary/20 bg-background/80 backdrop-blur-md py-6">
        <div className="container mx-auto px-4 text-center text-muted-foreground text-xs flex justify-between items-center">
          <span>SECURE CONNECTION ESTABLISHED</span>
          <span className="flex items-center gap-2">
            <span className="h-2 w-2 rounded-full bg-green-500 animate-pulse" />
            SYSTEM ONLINE
          </span>
        </div>
      </footer>
    </div>
  );
}
