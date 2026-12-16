import { cls } from "../lib/format";

export function LogoMark({ size = 36, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 36 36"
      role="img"
      aria-label="Echoform"
      className={cls("logo-mark", className)}
    >
      <rect width="36" height="36" rx="11" fill="#f05a36" />
      <rect x="8.5" y="15" width="3" height="6" rx="1.5" fill="#17130f" />
      <rect x="13" y="11" width="3" height="14" rx="1.5" fill="#17130f" />
      <rect x="17.5" y="7.5" width="3" height="21" rx="1.5" fill="#17130f" />
      <rect x="22" y="12.5" width="3" height="11" rx="1.5" fill="#17130f" />
      <rect x="26.5" y="15.5" width="3" height="5" rx="1.5" fill="#17130f" />
    </svg>
  );
}
