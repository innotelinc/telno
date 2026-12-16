import type { CSSProperties, KeyboardEvent, MouseEvent } from "react";
import { cls } from "../lib/format";

interface WaveformProps {
  peaks?: number[];
  progress?: number;
  height?: number;
  bars?: number;
  variant?: "ink" | "accent" | "light" | "muted";
  onSeek?: (fraction: number) => void;
  animated?: boolean;
  ariaLabel?: string;
  className?: string;
}

function emptyPattern(count: number): number[] {
  return Array.from({ length: count }, (_, index) => {
    const wave =
      Math.abs(Math.sin(index * 0.43 + 0.7) * Math.cos(index * 0.17 + 0.4)) +
      0.24 * Math.abs(Math.sin(index * 0.09 + 1.2));
    return Math.min(0.92, Math.max(0.1, wave * 0.78 + 0.08));
  });
}

function resizePeaks(source: number[], count: number): number[] {
  if (source.length === 0) return emptyPattern(count);
  if (source.length === count) return source;
  if (source.length < count) {
    return Array.from({ length: count }, (_, index) => {
      const position = (index / count) * source.length;
      const left = Math.floor(position);
      const right = Math.min(source.length - 1, left + 1);
      const fraction = position - left;
      return source[left] * (1 - fraction) + source[right] * fraction;
    });
  }
  return Array.from({ length: count }, (_, index) => {
    const start = Math.floor((index / count) * source.length);
    const end = Math.max(start + 1, Math.floor(((index + 1) / count) * source.length));
    let peak = 0;
    for (let cursor = start; cursor < end && cursor < source.length; cursor += 1) {
      peak = Math.max(peak, source[cursor]);
    }
    return peak;
  });
}

export function Waveform({
  peaks,
  progress = 0,
  height = 44,
  bars = 96,
  variant = "ink",
  onSeek,
  animated = false,
  ariaLabel = "Audio waveform",
  className,
}: WaveformProps) {
  const hasAudio = Boolean(peaks && peaks.length > 0);
  const data = resizePeaks(peaks ?? [], bars);
  const clampedProgress = Math.max(0, Math.min(1, progress));
  const playedBars = Math.round(clampedProgress * bars);
  const seekable = Boolean(onSeek && hasAudio);

  const handleSeek = (event: MouseEvent<HTMLDivElement>) => {
    if (!seekable || !onSeek) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    onSeek(Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)));
  };

  const handleKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!seekable || !onSeek) return;
    if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      event.preventDefault();
      onSeek(Math.min(1, clampedProgress + 0.05));
    } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      event.preventDefault();
      onSeek(Math.max(0, clampedProgress - 0.05));
    } else if (event.key === "Home") {
      event.preventDefault();
      onSeek(0);
    } else if (event.key === "End") {
      event.preventDefault();
      onSeek(1);
    }
  };

  return (
    <div
      className={cls(
        "waveform",
        `waveform--${variant}`,
        !hasAudio && "is-placeholder",
        animated && "is-live",
        seekable && "is-seekable",
        className,
      )}
      style={{ height: `${height}px` }}
      onClick={seekable ? handleSeek : undefined}
      onKeyDown={seekable ? handleKey : undefined}
      role={seekable ? "slider" : undefined}
      tabIndex={seekable ? 0 : undefined}
      aria-label={seekable ? `${ariaLabel}. Use arrow keys to seek.` : ariaLabel}
      aria-valuemin={seekable ? 0 : undefined}
      aria-valuemax={seekable ? 100 : undefined}
      aria-valuenow={seekable ? Math.round(clampedProgress * 100) : undefined}
      aria-hidden={!seekable && !hasAudio ? true : undefined}
    >
      {data.map((peak, index) => {
        const barHeight = Math.max(7, Math.min(100, Math.round(peak * 100)));
        return (
          <span
            key={index}
            className={cls("wf-bar", index < playedBars && "is-played")}
            style={{ height: `${barHeight}%`, "--i": index } as CSSProperties}
          />
        );
      })}
    </div>
  );
}
