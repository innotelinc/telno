import type { CSSProperties } from "react";

interface RangeControlProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
  format?: (value: number) => string;
  hint?: string;
  disabled?: boolean;
}

export function RangeControl({ label, value, min, max, step, onChange, format, hint, disabled }: RangeControlProps) {
  const clamped = Math.max(min, Math.min(max, value));
  const percent = max > min ? ((clamped - min) / (max - min)) * 100 : 0;
  const display = format ? format(clamped) : String(clamped);
  return (
    <label className="range-control">
      <span className="range-control__head">
        <span className="range-control__label">{label}</span>
        <output className="range-control__value">{display}</output>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={clamped}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value))}
        aria-label={label}
        style={{ "--pct": `${percent}%` } as CSSProperties}
      />
      {hint && <span className="range-control__hint">{hint}</span>}
    </label>
  );
}
