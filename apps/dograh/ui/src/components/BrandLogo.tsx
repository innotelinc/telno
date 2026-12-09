import { cn } from "@/lib/utils";

// Telno wordmark. Theme-aware by default; pass `inverse` to force light
// lettering on an always-dark surface (e.g. the auth brand panel). Pass `mark`
// to render the square mark instead of the full wordmark (e.g. the app sidebar
// header). Height is controlled by the caller via className.
export function BrandLogo({
  className,
  inverse = false,
  mark = false,
}: {
  className?: string;
  inverse?: boolean;
  mark?: boolean;
}) {
  if (mark) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-sm font-bold text-primary-foreground select-none",
          className
        )}
      >
        T
      </span>
    );
  }
  return (
    <span
      className={cn(
        "select-none text-xl font-semibold tracking-tight",
        inverse ? "text-white" : "text-foreground",
        className
      )}
    >
      Telno
    </span>
  );
}
