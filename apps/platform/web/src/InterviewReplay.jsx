import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiUrl } from './api.js';
import { Badge, Button, Icon } from './ui.jsx';
import {
  activeWordIndex,
  buildReplay,
  buildSignals,
  formatClock,
  parseTranscript,
  sentenceAt,
} from './lib/interviewReplay.js';

const SCORE_TONE = (score) => {
  if (!Number.isFinite(score)) return 'var(--muted)';
  if (score >= 85) return 'var(--success)';
  if (score >= 70) return 'var(--warning)';
  return 'var(--danger, #b91c1c)';
};

/**
 * One speaker turn. It is memoised so a moving playhead only re-renders the
 * turn being spoken, not every word in a long interview.
 */
const TranscriptTurn = memo(function TranscriptTurn({ turn, activeIndex, onSeek }) {
  return (
    <>
      <span className="caption-speaker">{turn.speaker}</span>
      {turn.words.map((word, index) => (
        <span
          key={word.index}
          role="button"
          tabIndex={-1}
          className={`caption-word${index === activeIndex ? ' active' : ''}`}
          onClick={() => onSeek(word.index)}
          title={`Jump to ${formatClock(word.start)}`}
        >
          {word.text}{' '}
        </span>
      ))}
    </>
  );
});

/**
 * The interview replay room.
 *
 * The recording is the source of truth for pace; the transcript is the source
 * of truth for what was said. The player estimates word timings from the
 * transcript so the current word is highlighted as the audio reaches it, and
 * the analysis rail reveals each graded dimension when its evidence is spoken.
 * Nothing here invents a second grade: the rail shows the report's own signals,
 * talk balance and pace as the operator listens.
 */
export default function InterviewReplay({ report, className = '' }) {
  const turns = useMemo(() => parseTranscript(report?.transcript), [report?.transcript]);
  const [duration, setDuration] = useState(0);
  const timeline = useMemo(() => buildReplay(turns, duration), [turns, duration]);
  const signals = useMemo(() => buildSignals(report?.dimensions, timeline.turns), [report?.dimensions, timeline.turns]);

  const audioRef = useRef(null);
  const streamRef = useRef(null);
  const turnRefs = useRef([]);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [rate, setRate] = useState(1);
  const [follow, setFollow] = useState(true);
  const [error, setError] = useState('');

  // `playbackUrl` is the same file served by this platform: the stored link
  // points at Dograh's host, whose edge answers a browser with a sign-in page
  // and makes the player report "no supported sources".
  const audioSrc = report?.playbackUrl || report?.recordingUrl || '';
  const hasAudio = !!audioSrc;
  const totalDuration = duration || timeline.duration;
  const activeIndex = activeWordIndex(timeline.words, currentTime);
  const activeWord = activeIndex >= 0 ? timeline.words[activeIndex] : null;
  const activeTurnIndex = activeWord?.turnIndex ?? -1;
  const activeTurn = activeTurnIndex >= 0 ? timeline.turns[activeTurnIndex] : null;
  const activeWithinTurn = activeWord && activeTurn ? activeWord.index - activeTurn.wordStart : -1;
  const spokenWords = activeIndex >= 0 ? timeline.words.slice(0, activeIndex + 1) : [];

  let candidateWords = 0;
  let interviewerWords = 0;
  for (const word of spokenWords) {
    if (timeline.turns[word.turnIndex]?.speaker === 'Candidate') candidateWords += 1;
    else interviewerWords += 1;
  }
  const candidatePct = spokenWords.length ? Math.round((candidateWords / spokenWords.length) * 100) : 0;
  const pace = currentTime >= 10 ? Math.round(spokenWords.length / (currentTime / 60)) : null;
  const liveSignals = signals.filter((signal) => signal.time <= currentTime + 0.05);
  const focusSignal = liveSignals[liveSignals.length - 1] || null;
  const nextSignal = signals.find((signal) => signal.time > currentTime + 0.05) || null;
  const currentSentence = sentenceAt(activeTurn, activeWord);
  const ended = totalDuration > 0 && currentTime >= totalDuration - 0.25;

  useEffect(() => {
    if (!playing) return undefined;
    const timer = window.setInterval(() => {
      const audio = audioRef.current;
      if (audio) setCurrentTime(audio.currentTime);
    }, 120);
    return () => window.clearInterval(timer);
  }, [playing]);

  useEffect(() => {
    if (!follow || activeTurnIndex < 0) return;
    const box = streamRef.current;
    const turn = turnRefs.current[activeTurnIndex];
    if (!box || !turn) return;
    const top = turn.offsetTop - box.clientHeight / 2 + turn.clientHeight / 2;
    box.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  }, [activeTurnIndex, follow]);

  const seekTo = useCallback(
    (seconds) => {
      const target = Math.max(0, Math.min(Number(seconds) || 0, totalDuration || 0));
      const audio = audioRef.current;
      if (audio) audio.currentTime = target;
      setCurrentTime(target);
    },
    [totalDuration],
  );

  const seekToWord = useCallback(
    (wordIndex) => {
      const word = timeline.words[wordIndex];
      if (!word) return;
      seekTo(word.start);
      const audio = audioRef.current;
      if (audio?.paused) audio.play().catch(() => {});
    },
    [seekTo, timeline.words],
  );

  const toggle = useCallback(async () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) {
      try {
        await audio.play();
      } catch (err) {
        setError(err?.message || 'Playback was blocked by the browser.');
      }
    } else {
      audio.pause();
    }
  }, []);

  const changeRate = useCallback((value) => {
    const next = Number(value) || 1;
    setRate(next);
    if (audioRef.current) audioRef.current.playbackRate = next;
  }, []);

  return (
    <div className={`interview-replay ${className}`.trim()}>
      <div className="replay-stage">
        <div className="replay-stage-head">
          <div className="row" style={{ gap: 8, minWidth: 0 }}>
            <span className={`dot ${playing ? 'live' : ended ? 'warn' : 'neutral'}`} />
            <strong className="small">{hasAudio ? 'Interview audio' : 'Interview transcript'}</strong>
            <span className="tiny dim mono">
              {hasAudio ? `${formatClock(currentTime)} / ${formatClock(totalDuration)}` : `${timeline.words.length} words`}
            </span>
          </div>
          {hasAudio ? (
            <Button
              type="button"
              size="sm"
              variant={follow ? 'secondary' : 'ghost'}
              icon="headphones"
              onClick={() => setFollow((value) => !value)}
            >
              {follow ? 'Following' : 'Follow'}
            </Button>
          ) : null}
        </div>

        <div
          ref={streamRef}
          className="replay-stream"
          onWheel={() => setFollow(false)}
          aria-label="Interview transcript with the spoken word highlighted"
        >
          {timeline.turns.length ? (
            timeline.turns.map((turn, index) => (
              <div
                key={`${turn.speaker}-${index}`}
                ref={(element) => {
                  turnRefs.current[index] = element;
                }}
                className={`caption-turn${index === activeTurnIndex ? ' active' : ''}`}
                data-speaker={turn.speaker}
              >
                <TranscriptTurn
                  turn={turn}
                  activeIndex={index === activeTurnIndex ? activeWithinTurn : -1}
                  onSeek={seekToWord}
                />
              </div>
            ))
          ) : (
            <p className="tiny dim" style={{ margin: 0 }}>
              No transcript was stored for this interview.
            </p>
          )}
        </div>

        {hasAudio ? (
          <div className="replay-controls">
            <input
              className="replay-progress"
              type="range"
              min={0}
              max={Math.max(1, totalDuration)}
              step={0.05}
              value={Math.min(currentTime, totalDuration)}
              onChange={(event) => seekTo(Number(event.target.value))}
              aria-label="Seek the interview recording"
            />
            <div className="row wrap" style={{ gap: 6, alignItems: 'center' }}>
              <Button
                type="button"
                size="icon"
                variant="primary"
                icon={playing ? 'pause' : 'play'}
                onClick={toggle}
                aria-label={playing ? 'Pause interview' : 'Play interview'}
                title={playing ? 'Pause' : 'Play'}
              />
              <Button
                type="button"
                size="icon"
                variant="ghost"
                icon="rewind"
                onClick={() => seekTo(currentTime - 10)}
                aria-label="Back 10 seconds"
                title="Back 10 seconds"
              />
              <Button
                type="button"
                size="icon"
                variant="ghost"
                icon="forward"
                onClick={() => seekTo(currentTime + 10)}
                aria-label="Forward 10 seconds"
                title="Forward 10 seconds"
              />
              <span className="tiny mono dim" style={{ marginLeft: 2 }}>
                {formatClock(currentTime)} / {formatClock(totalDuration)}
              </span>
              <select
                className="input"
                value={rate}
                onChange={(event) => changeRate(event.target.value)}
                aria-label="Playback speed"
                style={{ width: 76, height: 30, padding: '0 6px', marginLeft: 'auto' }}
              >
                <option value="1">1×</option>
                <option value="1.25">1.25×</option>
                <option value="1.5">1.5×</option>
                <option value="2">2×</option>
              </select>
            </div>
            {error ? (
              <p className="tiny" style={{ margin: 0, color: 'var(--warning)' }}>
                {error} You can still read the captions.
              </p>
            ) : null}
            <audio
              ref={audioRef}
              src={apiUrl(audioSrc)}
              preload="metadata"
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onEnded={() => {
                setPlaying(false);
                setCurrentTime(totalDuration);
              }}
              onTimeUpdate={(event) => setCurrentTime(event.currentTarget.currentTime)}
              onLoadedMetadata={(event) => {
                const value = event.currentTarget.duration;
                if (Number.isFinite(value) && value > 0) setDuration(value);
              }}
              onDurationChange={(event) => {
                const value = event.currentTarget.duration;
                if (Number.isFinite(value) && value > 0) setDuration(value);
              }}
              onError={() => setError('The recording could not be loaded.')}
              style={{ display: 'none' }}
            />
          </div>
        ) : null}
      </div>

      <aside className="replay-analysis" aria-label="Live interview analysis">
        <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
          <div className="row" style={{ gap: 7 }}>
            <span className={`dot ${playing ? 'live' : 'neutral'}`} />
            <strong className="small">Live analysis</strong>
          </div>
          <Badge tone={playing ? 'info' : 'neutral'}>{playing ? 'Following audio' : ended ? 'Complete' : 'Paused'}</Badge>
        </div>
        <p className="tiny dim" style={{ margin: 0 }}>
          Signals from the graded interview, revealed as the audio reaches them.
        </p>

        <div className="analysis-block">
          <span className="analysis-label">Current speaker</span>
          <div className="row" style={{ gap: 8 }}>
            <Icon name="mic" size={14} style={{ color: activeTurn?.speaker === 'Candidate' ? 'var(--success)' : 'var(--accent)' }} />
            <strong className="small">{activeTurn?.speaker || '—'}</strong>
          </div>
          <p className="tiny" style={{ margin: 0, lineHeight: 1.45 }}>
            {currentSentence || (timeline.turns.length ? 'Waiting for the first words.' : 'No transcript to follow.')}
          </p>
        </div>

        <div className="analysis-block">
          <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
            <span className="analysis-label">Talk balance</span>
            <span className="tiny mono">{candidatePct}% candidate</span>
          </div>
          <div className="balance-bar" aria-hidden="true">
            <span style={{ width: `${candidatePct}%` }} />
          </div>
          <span className="tiny dim">
            {interviewerWords} interviewer words · {candidateWords} candidate words
          </span>
        </div>

        <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
          <div className="analysis-block" style={{ gap: 2 }}>
            <span className="analysis-label">Pace</span>
            <strong className="small">{pace ? `${pace} wpm` : '—'}</strong>
          </div>
          <div className="analysis-block" style={{ gap: 2, textAlign: 'right' }}>
            <span className="analysis-label">Elapsed</span>
            <strong className="small mono">{formatClock(currentTime)}</strong>
          </div>
        </div>

        <div className="analysis-block">
          <span className="analysis-label">Live signal</span>
          {focusSignal ? (
            <>
              <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
                <strong className="small" style={{ textTransform: 'capitalize' }}>{focusSignal.name}</strong>
                {focusSignal.score != null ? (
                  <span className="mono tiny" style={{ color: SCORE_TONE(focusSignal.score) }}>
                    {focusSignal.score}/100
                  </span>
                ) : null}
              </div>
              <p className="tiny dim" style={{ margin: 0, fontStyle: 'italic' }}>“{focusSignal.evidence}”</p>
            </>
          ) : (
            <p className="tiny dim" style={{ margin: 0 }}>
              {currentTime > 0 ? 'Listening for the first graded signal…' : 'Press play to follow the interview.'}
            </p>
          )}
          {nextSignal ? (
            <button type="button" className="signal-row" onClick={() => seekTo(nextSignal.time)}>
              <span className="tiny mono dim">{formatClock(nextSignal.time)}</span>
              <span className="signal-name">Next: {nextSignal.name}</span>
              <Icon name="chevron" size={12} className="dim" />
            </button>
          ) : null}
        </div>

        {signals.length ? (
          <div className="analysis-block">
            <span className="analysis-label">Graded signals</span>
            <div className="stack" style={{ gap: 1 }}>
              {signals.map((signal) => (
                <button
                  key={`${signal.name}-${signal.wordIndex}`}
                  type="button"
                  className={`signal-row${signal.time <= currentTime + 0.05 ? ' passed' : ''}`}
                  onClick={() => seekTo(signal.time)}
                  title={`Jump to ${formatClock(signal.time)}`}
                >
                  <span className="tiny mono dim">{formatClock(signal.time)}</span>
                  <span className="signal-name" style={{ textTransform: 'capitalize' }}>{signal.name}</span>
                  {signal.score != null ? (
                    <span className="mono tiny" style={{ color: SCORE_TONE(signal.score) }}>{signal.score}</span>
                  ) : (
                    <span />
                  )}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {ended && report?.summary ? (
          <div className="analysis-block">
            <span className="analysis-label">Final read</span>
            <p className="tiny" style={{ margin: 0, lineHeight: 1.45 }}>{report.summary}</p>
          </div>
        ) : null}
      </aside>
    </div>
  );
}
