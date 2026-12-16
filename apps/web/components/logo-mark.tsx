/**
 * The MyChiffre mark: a hexagon of navy and gold facets (source: design/logo/mychiffre-mark.svg).
 * Inline SVG so it stays crisp at every size; the navy lifts a little in dark mode to stay visible.
 */
export function LogoMark({ className = "size-7" }: { className?: string }) {
  return (
    <svg viewBox="0 0 100 100" aria-hidden="true" className={`shrink-0 ${className}`}>
      <g className="fill-[#e6a33c]">
        <polygon points="31,13 50,2.5 68,12.5 49,23" />
        <polygon points="9,67 66,15.5 77,25.5 24,78" />
        <polygon points="66,15.5 93,29.5 93,71 73,83 53,72 72,63 66,41 77,25.5" />
      </g>
      <g className="fill-[#1d3a6e] dark:fill-[#5b84d6]">
        <polygon points="7,28 26,17.5 43,27 25,43 20,40 17,45 21,48 8,61 7,60" />
        <polygon points="28,87 46,70 49,74 53,73 69,86 50,97.5" />
      </g>
    </svg>
  );
}

/** Logo + wordmark + tagline, as in the brand lockup. */
export function BrandLockup({ tagline = true, className = "" }: { tagline?: boolean; className?: string }) {
  return (
    <span className={`flex min-w-0 items-center gap-2.5 ${className}`}>
      <LogoMark className="size-8" />
      <span className="min-w-0 leading-tight">
        <span className="block truncate font-heading text-[17px] font-semibold tracking-tight text-foreground">MyChiffre</span>
        {tagline && <span className="block truncate text-[10.5px] text-muted-foreground">Smarter Numbers. Bigger Decisions.</span>}
      </span>
    </span>
  );
}
