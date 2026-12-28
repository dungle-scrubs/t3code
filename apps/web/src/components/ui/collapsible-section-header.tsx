import type { ComponentProps, ReactNode } from "react";
import { ChevronDownIcon } from "lucide-react";
import { cn } from "../../lib/utils";

// Hued tones keep the label on the sidebar foreground and carry the hue in the icon, rule and
// surface: hued text on its own tint falls below 4.5:1 in darker sidebar themes.
const tones = {
  muted: {
    label: "text-sidebar-muted-foreground",
    icon: "",
    line: "bg-sidebar-border/50",
    surface: "",
  },
  emphasized: {
    label: "text-sidebar-foreground/80",
    icon: "",
    line: "bg-sidebar-foreground/25",
    surface: "",
  },
  accent: { label: "text-primary", icon: "", line: "bg-primary/50", surface: "" },
  ready: {
    label: "text-sidebar-foreground",
    icon: "text-ready-foreground",
    line: "bg-ready-foreground/40",
    surface: "bg-ready-foreground/15",
  },
  info: {
    label: "text-sidebar-foreground",
    icon: "text-info-foreground",
    line: "bg-info-foreground/35",
    surface: "bg-info-foreground/10",
  },
  snoozed: {
    label: "text-sidebar-foreground",
    icon: "text-snoozed-foreground",
    line: "bg-snoozed-foreground/35",
    surface: "bg-snoozed-foreground/10",
  },
  success: {
    label: "text-sidebar-foreground",
    icon: "text-success-foreground",
    line: "bg-success-foreground/35",
    surface: "bg-success-foreground/10",
  },
} as const;

export function CollapsibleSectionHeader({
  children,
  expanded,
  tone = "muted",
  variant = "default",
  accessory,
  icon,
  ...buttonProps
}: Omit<ComponentProps<"button">, "className" | "style" | "aria-expanded"> & {
  expanded?: boolean | undefined;
  tone?: keyof typeof tones;
  variant?: "default" | "panel";
  accessory?: ReactNode;
  icon?: ReactNode;
}) {
  const className = cn(
    "flex h-8 w-full items-center gap-2 rounded-md text-left text-xs font-medium",
    expanded !== undefined
      ? "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      : "select-none",
    variant === "panel" ? "ps-2 pe-2.5" : "px-2",
    tones[tone].label,
    tones[tone].surface,
  );
  const content = (
    <>
      {icon ? <span className={cn("flex shrink-0", tones[tone].icon)}>{icon}</span> : null}
      <span className="min-w-0 truncate">{children}</span>
      <span
        aria-hidden
        // A header with a trailing count drops its rule so it doesn't read as a leader.
        className={cn("h-px min-w-2 flex-1", tones[tone].line, accessory && "invisible")}
      />
      {accessory}
      {expanded !== undefined ? (
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3 shrink-0 transition-transform", !expanded && "-rotate-90")}
        />
      ) : null}
    </>
  );
  if (expanded === undefined) {
    return <div className={className}>{content}</div>;
  }
  return (
    <button {...buttonProps} type="button" aria-expanded={expanded} className={className}>
      {content}
    </button>
  );
}

export function SectionHeaderStatus({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 text-3xs leading-none text-destructive-foreground">{children}</span>
  );
}
