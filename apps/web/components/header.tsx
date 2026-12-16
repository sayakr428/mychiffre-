"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { NAV_GROUPS, activeNavHref } from "@/lib/navigation";
import { Icons } from "@/components/icons";
import { LogoMark } from "@/components/logo-mark";
import { NewMenu } from "@/components/new-menu";
import { CPAModeToggle } from "@/components/cpa-mode-toggle";
import { ThemeToggle } from "@/components/theme-toggle";
import { useContext } from "react";
import { AgentPromptBar, AgentPromptContext } from "@/components/agent-prompt-bar";

/** "AI is working for you" — shown in the top bar while the AI chat is running a task. */
function AiWorkingIndicator() {
  const busy = useContext(AgentPromptContext)?.busy ?? false;
  if (!busy) return null;
  return (
    <span className="hidden items-center gap-2 rounded-full bg-primary/10 px-3 py-1 text-xs font-medium text-primary lg:flex" role="status">
      <span className="size-1.5 animate-pulse rounded-full bg-primary" />
      AI is working for you
    </span>
  );
}

/** ⌘K search. `wide` fills the top bar's middle on pages that don't show the Vita prompt there. */
function SearchButton({ onClick, wide = false }: { onClick: () => void; wide?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Search and commands"
      className={`group flex items-center gap-2 border border-border bg-card text-muted-foreground shadow-soft-sm transition-colors duration-150 hover:border-foreground/15 hover:text-foreground ${
        wide ? "h-9 w-full max-w-2xl rounded-xl px-3.5 text-sm" : "h-8 rounded-lg px-2.5 text-[13px] sm:w-56"
      }`}
    >
      <Icons.search className="size-4 shrink-0" />
      <span className="hidden flex-1 text-left sm:block">{wide ? "Search pages or create something…" : "Search or jump to…"}</span>
      <kbd className="hidden rounded border border-border px-1.5 font-mono text-[10.5px] text-muted-foreground/80 sm:block">⌘K</kbd>
    </button>
  );
}

function useBreadcrumb(pathname: string) {
  const href = activeNavHref(pathname);
  if (!href) return null;
  for (const group of NAV_GROUPS) {
    const item = group.items.find((i) => i.href === href);
    if (item) return { group: group.label, item, deeper: pathname !== href };
  }
  return null;
}

export function Header({ onOpenNav, onOpenSearch }: { onOpenNav: () => void; onOpenSearch: () => void }) {
  const pathname = usePathname();
  const crumb = useBreadcrumb(pathname);
  const aiHome = pathname === "/dashboard" || pathname === "/chats" || pathname.startsWith("/chats/");

  return (
    <header className="sticky top-0 z-30 flex h-14 shrink-0 items-center gap-3 border-b border-border bg-surface/85 px-3 backdrop-blur-xl backdrop-saturate-150 md:rounded-t-xl md:px-5">
      <button
        type="button"
        onClick={onOpenNav}
        aria-label="Open navigation"
        className="flex size-9 items-center justify-center rounded-lg text-foreground transition-colors duration-150 hover:bg-accent md:hidden"
      >
        <Icons.menu className="size-5" />
      </button>
      <Link href="/dashboard" aria-label="MyChiffre home" className="md:hidden">
        <LogoMark className="size-6" />
      </Link>

      <nav aria-label="Breadcrumb" className="hidden min-w-0 max-w-[30%] shrink items-center gap-1.5 text-[13px] md:flex">
        {crumb?.group && (
          <>
            <span className="text-muted-foreground">{crumb.group}</span>
            <Icons.chevronRight className="size-3.5 text-muted-foreground/60" />
          </>
        )}
        {crumb &&
          (crumb.deeper ? (
            <Link href={crumb.item.href} className="truncate text-muted-foreground transition-colors hover:text-foreground">
              {crumb.item.label}
            </Link>
          ) : (
            <span className="truncate font-medium text-foreground">{crumb.item.label}</span>
          ))}
      </nav>

      {/* Vita prompt — in the top bar on every page except the dashboard and the chat pages,
          which have their own big prompt. There the search bar takes its place instead. */}
      {aiHome ? (
        <div className="hidden min-w-0 flex-1 justify-center px-3 md:flex lg:px-6">
          <SearchButton onClick={onOpenSearch} wide />
        </div>
      ) : (
        <div className="hidden min-w-0 flex-1 px-3 md:flex lg:px-6">
          <AgentPromptBar compact />
        </div>
      )}

      <div className="ml-auto flex items-center gap-2">
        <AiWorkingIndicator />
        {aiHome ? (
          <span className="md:hidden">
            <SearchButton onClick={onOpenSearch} />
          </span>
        ) : (
          <SearchButton onClick={onOpenSearch} />
        )}
        <CPAModeToggle />
        <NewMenu />
        <ThemeToggle />
      </div>
    </header>
  );
}
