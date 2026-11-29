"use client";

import { expectedPosition, type PlaybackState } from "@watchalong/shared";
import {
  LoaderCircle,
  Lock,
  Captions,
  CaptionsOff,
  Maximize,
  Minimize,
  Pause,
  Play,
  SkipForward,
  Tv,
  Volume1,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatTime } from "@/lib/format";
import { cn } from "@/lib/utils";

// ---------- YouTube IFrame API loader ----------

let apiPromise: Promise<typeof YT> | null = null;
function loadYouTubeApi(): Promise<typeof YT> {
  if (typeof window === "undefined") return Promise.reject(new Error("no window"));
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (apiPromise) return apiPromise;
  apiPromise = new Promise((resolve) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prev?.();
      resolve(window.YT);
    };
    const s = document.createElement("script");
    s.src = "https://www.youtube.com/iframe_api";
    s.async = true;
    document.head.appendChild(s);
  });
  return apiPromise;
}

const PS = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 } as const;

/** Seconds of drift tolerated before we hard-seek to the room position. */
const DRIFT_PLAYING = 1.25;
const DRIFT_PAUSED = 0.5;
const SEEK_COOLDOWN_MS = 2000;
/** How far behind the live edge a viewer may fall before being pulled back. */
const LIVE_BEHIND_MAX = 20;

const VOLUME_KEY = "wa:volume";

/** YouTube's quality ids, shown the way people know them. */
const QUALITY_LABEL: Record<string, string> = {
  tiny: "144p",
  small: "240p",
  medium: "360p",
  large: "480p",
  hd720: "720p",
  hd1080: "1080p",
  hd1440: "1440p",
  hd2160: "4K",
  highres: "8K",
};
const qualityLabel = (q?: string | null) => (q ? (QUALITY_LABEL[q] ?? null) : null);
const isHd = (q: string | null) => q !== null && q !== "144p" && q !== "240p" && q !== "360p" && q !== "480p";

/**
 * Captions are a player "module". The calls are undocumented but stable, and they
 * are the only way to hide auto-captions that a viewer's YouTube settings turn on.
 */
type ModulePlayer = { loadModule?: (m: string) => void; unloadModule?: (m: string) => void };
function applyCaptions(p: YT.Player | null, on: boolean) {
  const mp = p as unknown as ModulePlayer | null;
  try {
    if (on) mp?.loadModule?.("captions");
    else mp?.unloadModule?.("captions");
  } catch {
    /* ignore */
  }
}

export interface PlayerProps {
  playback: PlaybackState;
  serverNow: () => number;
  canControl: boolean;
  onPlay: (position: number) => void;
  onPause: (position: number) => void;
  onSeek: (position: number) => void;
  onEnded: (loadId: number) => void;
  /** Report that the current video turned out to be a live stream. */
  onLive: (loadId: number) => void;
  onSkip: () => void;
  hasQueue: boolean;
}

export function YouTubePlayer({
  playback,
  serverNow,
  canControl,
  onPlay,
  onPause,
  onSeek,
  onEnded,
  onLive,
  onSkip,
  hasQueue,
}: PlayerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mountRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<YT.Player | null>(null);
  const readyRef = useRef(false);
  const loadedRef = useRef<number>(-1);
  const lastSeekRef = useRef(0);
  const playAttemptRef = useRef<number | null>(null);
  const pbRef = useRef(playback);
  const endedRef = useRef(onEnded);
  const liveCbRef = useRef(onLive);
  /** loadId for which we already jumped to the live edge. */
  const liveEdgeDoneRef = useRef(-1);
  /** Consecutive ticks where the duration grew, a fallback signal for live streams. */
  const durGrowthRef = useRef({ last: 0, ticks: 0 });
  /**
   * For live streams YouTube's getDuration() can run well past what's actually
   * watchable (sometimes by about an hour), so it can't be used as the live edge.
   * Instead remember the smallest (duration - currentTime) gap seen while playing:
   * that's how far "duration" sits beyond the real edge.
   */
  const liveGapRef = useRef(Infinity);

  const [ready, setReady] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffering, setBuffering] = useState(false);
  const [isLive, setIsLive] = useState(false);
  const [blocked, setBlocked] = useState(false);
  /** YouTube's local player state; used to hide YouTube's own pause and end screens. */
  const [ytState, setYtState] = useState<number>(PS.UNSTARTED);
  const [captions, setCaptions] = useState(false);
  const captionsRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [quality, setQuality] = useState<string | null>(null);
  /** The player's layout box, scaled down to fit (see the ResizeObserver below). */
  const scaleRef = useRef<HTMLDivElement>(null);
  const [scrub, setScrub] = useState<number | null>(null);
  // This component only mounts after joining (client-side), so reading storage here is safe.
  const [volume, setVolume] = useState(() => {
    try {
      const raw = localStorage.getItem(VOLUME_KEY);
      const v = Number(raw);
      return raw !== null && Number.isFinite(v) && v >= 0 && v <= 100 ? v : 80;
    } catch {
      return 80;
    }
  });
  const [muted, setMuted] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isLiveRef = useRef(false);

  // Mirror the latest props into refs for the player callbacks and the sync loop.
  useLayoutEffect(() => {
    pbRef.current = playback;
    endedRef.current = onEnded;
    liveCbRef.current = onLive;
    isLiveRef.current = isLive;
  });

  /** Mark this video as live, tell the room once, and jump to the live edge once per video. */
  function goLive(p: YT.Player | null) {
    const pb = pbRef.current;
    setIsLive(true);
    isLiveRef.current = true;
    if (!pb.live) liveCbRef.current(pb.loadId);
    if (p && liveEdgeDoneRef.current !== pb.loadId) {
      liveEdgeDoneRef.current = pb.loadId;
      const d = p.getDuration() || 0;
      if (d > 0 && (p.getCurrentTime() || 0) < d - 10) {
        p.seekTo(d, true);
        lastSeekRef.current = Date.now();
      }
    }
  }

  // Create the player (again when switching YouTube's own controls on or off).
  useEffect(() => {
    let cancelled = false;
    const mount = mountRef.current;
    loadYouTubeApi().then((YTApi) => {
      if (cancelled || !mount) return;
      const el = document.createElement("div");
      mount.appendChild(el);
      playerRef.current = new YTApi.Player(el, {
        width: "100%",
        height: "100%",
        playerVars: {
          cc_load_policy: 0,
          controls: 0,
          disablekb: 1,
          fs: 0,
          iv_load_policy: 3,
          playsinline: 1,
          rel: 0,
          origin: window.location.origin,
        },
        events: {
          onReady: () => {
            readyRef.current = true;
            setReady(true);
          },
          onStateChange: (e) => {
            setBuffering(e.data === PS.BUFFERING);
            setYtState(e.data);
            if (e.data === PS.PLAYING) {
              playAttemptRef.current = null;
              setBlocked(false);
              setError(null);
              const p = playerRef.current;
              setDuration(p?.getDuration() ?? 0);
              // getVideoData is undocumented but widely available.
              const data = (p as unknown as { getVideoData?: () => { isLive?: boolean } })?.getVideoData?.();
              if (data?.isLive || pbRef.current.live) goLive(p);
              applyCaptions(p, captionsRef.current);
            }
            if (e.data === PS.ENDED) endedRef.current(pbRef.current.loadId);
          },
          onPlaybackQualityChange: (e) => setQuality(qualityLabel(e.data as unknown as string)),
          onError: (e) => {
            const code = e.data as number;
            setError(
              code === 101 || code === 150
                ? "The owner of this video doesn't allow it to be played on other sites."
                : code === 100
                  ? "This video was removed or is private."
                  : "YouTube couldn't play this video.",
            );
          },
        },
      });
    });
    return () => {
      cancelled = true;
      readyRef.current = false;
      setReady(false);
      setYtState(PS.UNSTARTED);
      // The next player starts empty, so the room's video gets loaded into it again.
      loadedRef.current = -1;
      try {
        playerRef.current?.destroy();
      } catch {}
      playerRef.current = null;
      if (mount) mount.innerHTML = "";
    };
  }, []);

  /**
   * YouTube picks the stream quality partly from how big the player is laid out, and
   * embeds can't ask for a quality any other way. So lay the player out at least at
   * 1080p size (720p on phones, bigger in a large full screen) and scale it down to
   * fit: YouTube then streams that quality whenever the viewer's connection allows.
   */
  useLayoutEffect(() => {
    const box = containerRef.current;
    const inner = scaleRef.current;
    if (!box || !inner) return;
    const fit = () => {
      const w = box.clientWidth;
      if (!w) return;
      // Phones get a 720p-size layout so mobile data isn't spent on 1080p.
      const base = w < 640 ? 1280 : 1920;
      const layoutW = Math.max(base, Math.round(w * (window.devicePixelRatio || 1)));
      inner.style.width = `${layoutW}px`;
      inner.style.height = `${Math.round((layoutW * 9) / 16)}px`;
      inner.style.transform = `scale(${w / layoutW})`;
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(box);
    return () => ro.disconnect();
  }, []);

  /** Bring the local player in line with the room state. */
  const reconcile = useCallback(() => {
    const p = playerRef.current;
    const pb = pbRef.current;
    if (!p || !readyRef.current) return;

    if (!pb.video) {
      if (loadedRef.current !== -1) {
        p.stopVideo();
        loadedRef.current = -1;
      }
      return;
    }

    const target = expectedPosition(pb, serverNow());

    if (loadedRef.current !== pb.loadId) {
      loadedRef.current = pb.loadId;
      setError(null);
      setIsLive(!!pb.live);
      isLiveRef.current = !!pb.live;
      durGrowthRef.current = { last: 0, ticks: 0 };
      liveGapRef.current = Infinity;
      setDuration(0);
      lastSeekRef.current = Date.now();
      // Known live streams start at the live edge (no startSeconds). Otherwise start at
      // the room position; a live stream detected later gets moved to the edge.
      const args = pb.live ? { videoId: pb.video.videoId } : { videoId: pb.video.videoId, startSeconds: target };
      if (pb.playing) {
        p.loadVideoById(args);
        playAttemptRef.current = Date.now();
      } else {
        p.cueVideoById(args);
      }
      return;
    }

    const state = p.getPlayerState();
    const current = p.getCurrentTime() || 0;
    const dur = p.getDuration() || 0;
    if (dur > 0) setDuration(dur);
    // Fallback live detection: a live stream's duration keeps growing while it plays.
    if (!isLiveRef.current && state === PS.PLAYING && dur > 0) {
      const g = durGrowthRef.current;
      g.ticks = g.last > 0 && dur - g.last > 0.2 ? g.ticks + 1 : 0;
      g.last = dur;
      if (g.ticks >= 4) goLive(p);
    }
    if (pb.live && !isLiveRef.current) goLive(p);
    const live = isLiveRef.current;
    const canSeek = Date.now() - lastSeekRef.current > SEEK_COOLDOWN_MS && state !== PS.BUFFERING;
    const nearEnd = dur > 0 && target > dur - 1;

    if (pb.playing) {
      if (state !== PS.PLAYING && state !== PS.BUFFERING && state !== PS.ENDED) {
        p.playVideo();
        if (playAttemptRef.current === null) playAttemptRef.current = Date.now();
      }
      // Browsers block autoplay with sound until the user interacts; fall back to muted.
      if (playAttemptRef.current !== null && Date.now() - playAttemptRef.current > 1800 && state !== PS.PLAYING) {
        if (!p.isMuted()) {
          p.mute();
          setMuted(true);
          setBlocked(true);
          p.playVideo();
          playAttemptRef.current = Date.now();
        }
      }
      if (!live && !nearEnd && canSeek && Math.abs(current - target) > DRIFT_PLAYING) {
        p.seekTo(target, true);
        lastSeekRef.current = Date.now();
      }
      // Live: everyone watches near the live edge, so pull back anyone who fell behind.
      // Seeking to the reported duration lands on the real edge (YouTube clamps it).
      if (live && canSeek && state === PS.PLAYING && dur > 0) {
        const gap = dur - current;
        if (gap < liveGapRef.current) liveGapRef.current = gap;
        if (gap - liveGapRef.current > LIVE_BEHIND_MAX) {
          p.seekTo(dur, true);
          lastSeekRef.current = Date.now();
        }
      }
    } else {
      playAttemptRef.current = null;
      if (state === PS.PLAYING || state === PS.BUFFERING) p.pauseVideo();
      if (!live && canSeek && Math.abs(current - target) > DRIFT_PAUSED) {
        p.seekTo(target, true);
        lastSeekRef.current = Date.now();
      }
    }
  }, [serverNow]);

  // Reconcile immediately on every room update, then on a steady tick.
  useEffect(() => {
    if (ready) reconcile();
  }, [ready, playback, reconcile]);

  useEffect(() => {
    if (!ready) return;
    const tick = setInterval(() => {
      reconcile();
      const p = playerRef.current;
      if (p && readyRef.current) {
        setTime(p.getCurrentTime() || 0);
        setQuality(qualityLabel(p.getPlaybackQuality?.()));
      }
    }, 500);
    return () => clearInterval(tick);
  }, [ready, reconcile]);

  // Volume
  useEffect(() => {
    const p = playerRef.current;
    if (!p || !ready) return;
    p.setVolume(volume);
    if (muted) p.mute();
    else p.unMute();
  }, [volume, muted, ready]);

  // Fullscreen tracking
  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === containerRef.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const currentPos = () => playerRef.current?.getCurrentTime() ?? 0;

  const togglePlay = useCallback(() => {
    if (!canControl || !playback.video) return;
    const pos = currentPos();
    if (playback.playing) {
      playerRef.current?.pauseVideo();
      onPause(pos);
    } else {
      playerRef.current?.playVideo();
      onPlay(pos);
    }
  }, [canControl, playback.video, playback.playing, onPause, onPlay]);

  const seekTo = useCallback(
    (pos: number) => {
      if (!canControl || isLive) return;
      const clamped = Math.max(0, duration ? Math.min(pos, duration - 0.5) : pos);
      playerRef.current?.seekTo(clamped, true);
      lastSeekRef.current = Date.now();
      setTime(clamped);
      onSeek(clamped);
    },
    [canControl, isLive, duration, onSeek],
  );

  const toggleFullscreen = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else el.requestFullscreen?.().catch(() => {});
  }, []);

  const changeVolume = (v: number) => {
    setVolume(v);
    setMuted(v === 0);
    setBlocked(false);
    try {
      localStorage.setItem(VOLUME_KEY, String(v));
    } catch {}
  };

  const toggleMute = () => {
    setBlocked(false);
    setMuted((m) => !m);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.target !== e.currentTarget) return;
    const k = e.key.toLowerCase();
    if (k === " " || k === "k") {
      e.preventDefault();
      togglePlay();
    } else if (k === "f") toggleFullscreen();
    else if (k === "m") toggleMute();
    else if (k === "arrowright") seekTo(currentPos() + 5);
    else if (k === "arrowleft") seekTo(currentPos() - 5);
  };

  const poke = () => {
    setControlsVisible(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setControlsVisible(false), 2800);
  };

  const shownTime = scrub ?? time;
  const VolumeIcon = muted || volume === 0 ? VolumeX : volume < 50 ? Volume1 : Volume2;
  const showControls = controlsVisible || !playback.playing;
  const remaining = Math.max(0, duration - shownTime);
  const glassBtn =
    "grid place-items-center rounded-full text-white transition-[background-color,transform] duration-200 ease-apple hover:bg-white/15 active:scale-90 disabled:opacity-40 disabled:pointer-events-none";

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onMouseMove={poke}
      onMouseLeave={() => playback.playing && setControlsVisible(false)}
      className={cn(
        "group/player relative aspect-video w-full overflow-hidden bg-black outline-none focus-visible:ring-4 focus-visible:ring-ring/40",
        fullscreen ? "rounded-none" : "rounded-2xl shadow-apple-lg",
        !showControls && "cursor-none",
      )}
    >
      <div ref={scaleRef} className="absolute top-0 left-0 origin-top-left">
        <div ref={mountRef} className="size-full [&_iframe]:size-full" />
      </div>

      {/*
        YouTube draws its own panels ("More videos", share, watch later, logo) when a
        video is paused or ends, and embeds can't turn them off. Frost the video in
        those states so only our controls show.
      */}
      {playback.video &&
        !error &&
        ((!playback.playing && (ytState === PS.PAUSED || ytState === PS.CUED)) || ytState === PS.ENDED) && (
        <div className="animate-in fade-in-0 pointer-events-none absolute inset-0 bg-black/45 backdrop-blur-2xl duration-300" aria-hidden />
      )}

      {/* Click shield: keeps clicks out of the iframe so every action goes through room sync. */}
      <div className="absolute inset-0" onClick={togglePlay} onDoubleClick={toggleFullscreen} aria-hidden />

      {!playback.video && (
        <div className="absolute inset-0 grid place-items-center bg-[radial-gradient(ellipse_at_top,#2c2c2e,#000_70%)] p-6 text-center">
          <div className="flex max-w-sm flex-col items-center gap-3">
            <div className="grid size-16 place-items-center rounded-[22%] bg-white/10 ring-1 ring-white/15">
              <Tv className="size-7 text-white/80" />
            </div>
            <p className="text-display mt-1 text-2xl text-white">Nothing Playing</p>
            <p className="text-[15px] text-white/60">
              {canControl
                ? "Paste a YouTube link below. Everyone in the room will see it instantly."
                : "The host will pick something to watch."}
            </p>
          </div>
        </div>
      )}

      {playback.video && buffering && !error && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center">
          <LoaderCircle className="size-9 animate-spin text-white/80" />
        </div>
      )}

      {error && (
        <div className="absolute inset-0 grid place-items-center bg-black/85 p-6 text-center">
          <div className="flex max-w-sm flex-col items-center gap-4">
            <p className="text-[15px] text-white/90">{error}</p>
            {canControl && (
              <Button size="sm" variant="secondary" className="bg-white/15 text-white hover:bg-white/25" onClick={onSkip}>
                <SkipForward /> {hasQueue ? "Play Next" : "Clear Video"}
              </Button>
            )}
          </div>
        </div>
      )}

      {blocked && (
        <button
          type="button"
          className="glass-dark absolute top-4 left-4 z-20 inline-flex items-center gap-2 rounded-full px-4 py-2 text-sm font-semibold text-white shadow-lg transition-transform active:scale-95"
          onClick={() => {
            setBlocked(false);
            setMuted(false);
          }}
        >
          <VolumeX className="size-4" /> Tap to Unmute
        </button>
      )}

      {playback.video && (
        <>
          {/* Center transport, Apple TV style */}
          <div
            className={cn(
              "pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-8 transition-opacity duration-300 ease-apple sm:gap-14",
              showControls && !error ? "opacity-100" : "opacity-0",
            )}
          >
            {canControl && !isLive && (
              <button
                type="button"
                aria-label="Back 10 seconds"
                onClick={() => seekTo(currentPos() - 10)}
                className={cn(glassBtn, "pointer-events-auto size-12 drop-shadow-lg", !showControls && "pointer-events-none")}
              >
                <SkipIcon dir="back" />
              </button>
            )}
            <button
              type="button"
              aria-label={playback.playing ? "Pause" : "Play"}
              onClick={togglePlay}
              disabled={!canControl}
              className={cn(
                glassBtn,
                "glass-dark pointer-events-auto size-16 shadow-xl sm:size-[72px]",
                !showControls && "pointer-events-none",
              )}
            >
              {playback.playing ? <Pause className="size-7 fill-current" /> : <Play className="ml-1 size-7 fill-current" />}
            </button>
            {canControl && !isLive && (
              <button
                type="button"
                aria-label="Forward 10 seconds"
                onClick={() => seekTo(currentPos() + 10)}
                className={cn(glassBtn, "pointer-events-auto size-12 drop-shadow-lg", !showControls && "pointer-events-none")}
              >
                <SkipIcon dir="forward" />
              </button>
            )}
          </div>

          {/* Soft fade behind the controls keeps them readable over bright video. */}
          <div
            aria-hidden
            className={cn(
              "pointer-events-none absolute inset-x-0 bottom-0 z-[5] h-2/5 bg-gradient-to-t from-black/70 via-black/25 to-transparent transition-opacity duration-300",
              showControls ? "opacity-100" : "opacity-0",
            )}
          />

          {/* Bottom glass panel */}
          <div
            className={cn(
              "glass-dark absolute inset-x-3 bottom-3 z-10 rounded-2xl px-3 text-white shadow-xl transition-[opacity,transform] duration-300 ease-apple sm:inset-x-5 sm:bottom-5 sm:px-4",
              // Live streams have no seek bar, so the panel is a single row.
              isLive ? "py-1.5" : "pt-2 pb-1.5",
              showControls ? "translate-y-0 opacity-100" : "pointer-events-none translate-y-2 opacity-0",
            )}
            onMouseMove={poke}
          >
            {!isLive && (
            <div className="flex items-center gap-3">
                <>
                  <span className="w-12 text-right font-mono text-[11px] text-white/80 tabular-nums">{formatTime(shownTime)}</span>
                  <Slider
                    aria-label="Seek"
                    value={[Math.min(shownTime, duration || shownTime)]}
                    max={Math.max(duration, 1)}
                    step={0.5}
                    disabled={!canControl || !duration}
                    onValueChange={([v]) => setScrub(v)}
                    onValueCommit={([v]) => {
                      setScrub(null);
                      seekTo(v);
                    }}
                    className="group/seek flex-1 py-2 [&_[data-slot=slider-range]]:bg-white [&_[data-slot=slider-thumb]]:size-3 [&_[data-slot=slider-thumb]]:border-0 [&_[data-slot=slider-thumb]]:bg-white [&_[data-slot=slider-thumb]]:opacity-0 [&_[data-slot=slider-thumb]]:shadow-md hover:[&_[data-slot=slider-thumb]]:opacity-100 [&_[data-slot=slider-track]]:h-1 [&_[data-slot=slider-track]]:bg-white/25 [&_[data-slot=slider-track]]:transition-[height] hover:[&_[data-slot=slider-track]]:h-1.5"
                  />
                  <span className="w-12 font-mono text-[11px] text-white/60 tabular-nums">-{formatTime(remaining)}</span>
                </>
            </div>
            )}
            <div className="flex items-center gap-1">
              <div className="group/vol flex items-center">
                <button type="button" onClick={toggleMute} aria-label={muted ? "Unmute" : "Mute"} className={cn(glassBtn, "size-8")}>
                  <VolumeIcon className="size-[18px]" />
                </button>
                <Slider
                  aria-label="Volume"
                  value={[muted ? 0 : volume]}
                  max={100}
                  step={1}
                  onValueChange={([v]) => changeVolume(v)}
                  className="w-0 opacity-0 transition-all duration-300 ease-apple group-focus-within/vol:mx-2 group-focus-within/vol:w-20 group-focus-within/vol:opacity-100 group-hover/vol:mx-2 group-hover/vol:w-20 group-hover/vol:opacity-100 [&_[data-slot=slider-range]]:bg-white [&_[data-slot=slider-thumb]]:size-3 [&_[data-slot=slider-thumb]]:border-0 [&_[data-slot=slider-thumb]]:bg-white [&_[data-slot=slider-track]]:h-1 [&_[data-slot=slider-track]]:bg-white/25"
                />
              </div>
              {isLive && (
                <span className="ml-1 inline-flex h-5 items-center gap-1.5 rounded-full bg-system-red px-2 text-[11px] leading-none font-bold tracking-wide">
                  <span className="size-1.5 animate-pulse rounded-full bg-white" /> LIVE
                </span>
              )}
              {!canControl && (
                <span className="ml-1 inline-flex items-center gap-1 text-[11px] font-medium text-white/70">
                  <Lock className="size-3" /> Host has the remote
                </span>
              )}
              <div className="ml-auto flex items-center">
                {quality && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span
                        aria-label={`Playing in ${quality}`}
                        className={cn(
                          "mr-1.5 inline-flex h-5 cursor-default items-center rounded-[5px] px-1.5 text-[11px] leading-none font-semibold tabular-nums tracking-wide",
                          isHd(quality) ? "bg-white text-black" : "bg-white/20 text-white",
                        )}
                      >
                        {quality}
                      </span>
                    </TooltipTrigger>
                    <TooltipContent>Plays in HD whenever your connection allows</TooltipContent>
                  </Tooltip>
                )}
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={() => {
                        const next = !captions;
                        captionsRef.current = next;
                        setCaptions(next);
                        applyCaptions(playerRef.current, next);
                      }}
                      aria-pressed={captions}
                      aria-label={captions ? "Turn captions off" : "Turn captions on"}
                      className={cn(glassBtn, "size-8")}
                    >
                      {captions ? <Captions className="size-[18px]" /> : <CaptionsOff className="size-[18px] opacity-80" />}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>{captions ? "Captions on" : "Captions off"}</TooltipContent>
                </Tooltip>
                {canControl && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button type="button" onClick={onSkip} aria-label="Next" className={cn(glassBtn, "size-8")}>
                        <SkipForward className="size-[18px] fill-current" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>{hasQueue ? "Play next" : "Stop"}</TooltipContent>
                  </Tooltip>
                )}
                <button
                  type="button"
                  onClick={toggleFullscreen}
                  aria-label={fullscreen ? "Exit full screen" : "Full screen"}
                  className={cn(glassBtn, "size-8")}
                >
                  {fullscreen ? <Minimize className="size-[18px]" /> : <Maximize className="size-[18px]" />}
                </button>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** Circular arrow with "10", like SF Symbols gobackward.10 / goforward.10. */
function SkipIcon({ dir }: { dir: "back" | "forward" }) {
  return (
    <svg viewBox="0 0 32 32" className="size-9" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <g transform={dir === "forward" ? "translate(32 0) scale(-1 1)" : undefined}>
        <path d="M9 9.5A10 10 0 1 1 6 16" />
        <path d="M9 4.5v5h5" />
      </g>
      <text x="16" y="20" textAnchor="middle" fontSize="9" fontWeight="700" fill="currentColor" stroke="none" fontFamily="system-ui">
        10
      </text>
    </svg>
  );
}
