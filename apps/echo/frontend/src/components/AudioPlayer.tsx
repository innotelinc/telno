import { useEffect, useRef, useState } from "react";
import { Pause, Play } from "lucide-react";
import { cls, formatTime } from "../lib/format";
import { Waveform } from "./Waveform";

interface AudioPlayerProps {
  src: string;
  peaks?: number[];
  duration?: number | null;
  compact?: boolean;
  tone?: "ink" | "accent";
  className?: string;
}

export function AudioPlayer({ src, peaks, duration, compact = false, tone = "ink", className }: AudioPlayerProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [total, setTotal] = useState(duration && duration > 0 ? duration : 0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const audio = audioRef.current;
    setPlaying(false);
    setCurrent(0);
    setTotal(duration && duration > 0 ? duration : 0);
    setFailed(false);
    if (audio) audio.load();
  }, [src, duration]);

  const toggle = async () => {
    const audio = audioRef.current;
    if (!audio || failed) return;
    if (!audio.paused) {
      audio.pause();
      return;
    }
    try {
      if (audio.ended || (total > 0 && audio.currentTime >= total - 0.02)) audio.currentTime = 0;
      await audio.play();
    } catch {
      setPlaying(false);
    }
  };

  const seek = (fraction: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const knownDuration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : total;
    if (knownDuration <= 0) return;
    const target = Math.max(0, Math.min(knownDuration - 0.04, fraction * knownDuration));
    audio.currentTime = target;
    setCurrent(target);
  };

  const progress = total > 0 ? Math.min(1, Math.max(0, current / total)) : 0;

  return (
    <div className={cls("player", compact && "player--compact", className)}>
      <button
        type="button"
        className="player__play"
        onClick={() => void toggle()}
        aria-label={failed ? "Audio unavailable" : playing ? "Pause recording" : "Play recording"}
        disabled={failed}
      >
        {playing ? (
          <Pause size={15} strokeWidth={2.4} fill="currentColor" aria-hidden="true" />
        ) : (
          <Play size={15} strokeWidth={2.4} fill="currentColor" aria-hidden="true" />
        )}
      </button>

      <div className="player__body">
        <Waveform
          peaks={peaks}
          progress={progress}
          height={compact ? 28 : 46}
          bars={compact ? 72 : 112}
          variant={tone === "accent" ? "accent" : "ink"}
          onSeek={seek}
          ariaLabel="Seek recording"
        />
        {!compact && (
          <div className="player__times">
            <span>{formatTime(current)}</span>
            <span>{formatTime(total)}</span>
          </div>
        )}
      </div>

      {compact && <span className="player__time-compact">{failed ? "Unavailable" : formatTime(total)}</span>}

      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          setCurrent(0);
          const audio = audioRef.current;
          if (audio) audio.currentTime = 0;
        }}
        onTimeUpdate={(event) => setCurrent(event.currentTarget.currentTime)}
        onLoadedMetadata={(event) => {
          const real = event.currentTarget.duration;
          if (Number.isFinite(real) && real > 0) setTotal(real);
        }}
        onError={() => {
          setPlaying(false);
          setFailed(true);
        }}
      />
    </div>
  );
}
