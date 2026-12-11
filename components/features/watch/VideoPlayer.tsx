"use client";

import { useState, useEffect, useRef, useMemo, createContext, useContext } from "react";
import type { ReactNode, Dispatch, SetStateAction, RefObject } from "react";
import Hls from "hls.js";
import { markEpisodeWatched, markEpisodeVisited } from "@/lib/utils/watchedHistory";
import { buildWatchUrl } from "@/lib/utils/watchUrl";

interface VideoPlayerProps {
  episodeId: string;
  server: string;
  category: string;
  episodeNumber?: number;
  animeTitle?: string;
  animePoster?: string;
  children?: ReactNode;
}

interface StreamingSource {
  url: string;
  isM3U8: boolean;
  quality?: string;
}

interface Track {
  url?: string;
  file?: string;
  lang?: string;
  label?: string;
  kind?: string;
  default?: boolean;
}

interface SegmentRange {
  start: number;
  end: number;
}

interface StreamingData {
  sources: StreamingSource[];
  tracks?: Track[];
  intro?: SegmentRange | null;
  outro?: SegmentRange | null;
  headers?: Record<string, string>;
  embedUrl?: string;
}

interface VideoPlayerContextValue {
  videoRef: RefObject<HTMLVideoElement | null>;
  isLoading: boolean;
  isSwitchingQuality: boolean;
  error: string | null;
  streamingData: StreamingData | null;
  useEmbed: boolean;
  setUseEmbed: Dispatch<SetStateAction<boolean>>;
  getEmbedUrl: () => string;
  captionBackground: string;
  captionFontScale: number;
  introRange: SegmentRange | null;
  outroRange: SegmentRange | null;
  showIntroPrompt: boolean;
  showOutroPrompt: boolean;
  handleSkip: (segment: "intro" | "outro") => void;
  autoSkipIntro: boolean;
  setAutoSkipIntro: Dispatch<SetStateAction<boolean>>;
  autoSkipOutro: boolean;
  setAutoSkipOutro: Dispatch<SetStateAction<boolean>>;
  availableQualities: string[];
  currentQuality: string;
  handleQualityChange: (quality: string) => void;
  subtitleTracks: Track[];
  selectedSubtitle: number | "off";
  handleSubtitleChange: (index: number | "off") => void;
  showFailoverPopup: boolean;
  failoverCountdown: number;
  failoverTargetServer: string;
  activeServer: string;
  showResumePrompt: boolean;
  savedPosition: number;
  handleResume: () => void;
  handleStartOver: () => void;
  handleRetry: () => void;
}

const VideoPlayerContext = createContext<VideoPlayerContextValue | null>(null);

const useVideoPlayerContext = () => {
  const context = useContext(VideoPlayerContext);
  if (!context) {
    throw new Error("useVideoPlayerContext must be used within VideoPlayer");
  }
  return context;
};

// Use Vercel's own API routes for proxying (no external dependency)
const STREAM_PROXY_BASE = "/api/proxy";

const hexToRgba = (hex: string, opacity: number) => {
  const sanitized = hex.replace("#", "");
  const bigint = Number.parseInt(sanitized, 16);
  if (Number.isNaN(bigint)) {
    return `rgba(255, 255, 255, ${opacity})`;
  }
  const r = (bigint >> 16) & 255;
  const g = (bigint >> 8) & 255;
  const b = bigint & 255;
  return `rgba(${r}, ${g}, ${b}, ${opacity})`;
};

const formatTime = (seconds: number): string => {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
  }
  return `${mins}:${secs.toString().padStart(2, "0")}`;
};

const DEFAULT_CAPTION_COLOR = "#000000";
const DEFAULT_CAPTION_OPACITY = 0.45;
const DEFAULT_CAPTION_SCALE = 1;

const normalizeQualityLabel = (quality?: string | null) => {
  if (!quality) return null;
  const trimmed = quality.trim().toLowerCase();
  const numericMatch = trimmed.match(/(\d{3,4})/);
  if (numericMatch) {
    return `${numericMatch[1]}p`;
  }
  if (trimmed === "auto" || trimmed === "source") {
    return trimmed;
  }
  return trimmed;
};

const getQualitySortValue = (quality: string) => {
  const numericMatch = quality.match(/(\d{3,4})/);
  if (numericMatch) {
    return Number(numericMatch[1]);
  }
  if (quality === "auto") return Number.MAX_SAFE_INTEGER;
  return -1;
};

const getPlaybackStorageKey = (epId: string) => `niganime_playback_${epId}`;

const saveSessionPlaybackPosition = (epId: string, time: number, autoResume = false) => {
  if (!Number.isFinite(time) || time <= 1) return;
  try {
    const existingRaw = sessionStorage.getItem(getPlaybackStorageKey(epId));
    const existing = existingRaw ? JSON.parse(existingRaw) : null;
    sessionStorage.setItem(
      getPlaybackStorageKey(epId),
      JSON.stringify({
        time,
        updatedAt: Date.now(),
        autoResume: autoResume || Boolean(existing?.autoResume),
      })
    );
  } catch {}
};

const readSessionPlayback = (
  epId: string
): { time: number; updatedAt: number; autoResume?: boolean } | null => {
  try {
    const raw = sessionStorage.getItem(getPlaybackStorageKey(epId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed?.time === "number" && Number.isFinite(parsed.time)) {
      return parsed;
    }
  } catch {}
  return null;
};

export default function VideoPlayer({ episodeId, server, category, episodeNumber, animeTitle, animePoster, children }: VideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const subtitleTrackRefs = useRef<HTMLTrackElement[]>([]);
  const introSkippedRef = useRef(false);
  const outroSkippedRef = useRef(false);
  const hlsQualityMapRef = useRef<Record<string, number>>({});
  const watchedMarkedRef = useRef(false);
  const failoverAttemptedRef = useRef(false);
  const failoverIntervalRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const networkRetryTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stablePlaybackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const positionSaveIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const savedPositionRef = useRef<number>(0);
  const lastKnownTimeRef = useRef<number>(0);
  const pendingAutoSeekRef = useRef<number>(0);
  const lastSessionSaveAtRef = useRef<number>(0);
  const attemptedServersRef = useRef<Set<string>>(new Set());
  const sourceRefreshAttemptedRef = useRef(false);
  const mediaErrorRecoveryRef = useRef(0);
  const networkErrorRecoveryRef = useRef(0);
  const hasResumedRef = useRef(false);
  const wantToResumeRef = useRef(false);

  const [activeServer, setActiveServer] = useState(server);
  const [sourceRetryKey, setSourceRetryKey] = useState(0);
  const activeServerRef = useRef(activeServer);
  const capturePlaybackPositionRef = useRef<() => number>(() => 0);
  const triggerFailoverRef = useRef<(targetServer?: string) => void>(() => {});
  const [isLoading, setIsLoading] = useState(true);
  const [isSwitchingQuality, setIsSwitchingQuality] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [streamingData, setStreamingData] = useState<StreamingData | null>(null);
  const [currentQuality, setCurrentQuality] = useState<string>("auto");
  const [useEmbed, setUseEmbed] = useState(false);
  const [selectedSubtitle, setSelectedSubtitle] = useState<number | "off">("off");
  const [hlsQualityLabels, setHlsQualityLabels] = useState<string[]>([]);
  const currentQualityRef = useRef(currentQuality);
  const [autoSkipIntro, setAutoSkipIntro] = useState(true);
  const [autoSkipOutro, setAutoSkipOutro] = useState(false);
  const [showIntroPrompt, setShowIntroPrompt] = useState(false);
  const [showOutroPrompt, setShowOutroPrompt] = useState(false);
  const [showFailoverPopup, setShowFailoverPopup] = useState(false);
  const [failoverCountdown, setFailoverCountdown] = useState(0);
  const [failoverTargetServer, setFailoverTargetServer] = useState<string>("hd-1");
  const [showResumePrompt, setShowResumePrompt] = useState(false);

  const subtitleTracks = useMemo(() => {
    if (!streamingData?.tracks || !Array.isArray(streamingData.tracks)) return [];
    return streamingData.tracks.filter((track) => {
      const kind = (track.kind || "").toLowerCase();
      const label = (track.label || track.lang || "").toLowerCase();
      return kind !== "thumbnails" && label !== "thumbnails";
    });
  }, [streamingData]);

  const availableQualities = useMemo(() => {
    if (!streamingData?.sources || streamingData.sources.length === 0) return [];

    const hasHlsSource = streamingData.sources.some((source) => source.isM3U8);

    if (hlsQualityLabels.length > 0) {
      const sorted = [...hlsQualityLabels].sort((a, b) => getQualitySortValue(b) - getQualitySortValue(a));
      return ["auto", ...sorted.filter((label, index, self) => self.indexOf(label) === index)];
    }

    if (hasHlsSource) {
      return ["auto"];
    }

    const labels = streamingData.sources
      .map((source) => normalizeQualityLabel(source.quality) ?? (source.isM3U8 ? "auto" : "source"))
      .filter((label): label is string => Boolean(label));

    const unique = labels.filter((value, index, self) => self.indexOf(value) === index);
    return unique.sort((a, b) => getQualitySortValue(b) - getQualitySortValue(a));
  }, [hlsQualityLabels, streamingData]);

  const selectedSource = useMemo(() => {
    if (!streamingData?.sources || streamingData.sources.length === 0) return null;

    const hlsSource = streamingData.sources.find((src) => src.isM3U8);
    if (hlsSource) {
      return hlsSource;
    }

    if (currentQuality === "auto") {
      return streamingData.sources[0];
    }

    return (
      streamingData.sources.find((src) => normalizeQualityLabel(src.quality) === currentQuality) || streamingData.sources[0]
    );
  }, [streamingData, currentQuality]);

  const introRange =
    streamingData?.intro &&
    typeof streamingData.intro.start === "number" &&
    typeof streamingData.intro.end === "number" &&
    streamingData.intro.end > streamingData.intro.start
      ? streamingData.intro
      : null;
  const outroRange =
    streamingData?.outro &&
    typeof streamingData.outro.start === "number" &&
    typeof streamingData.outro.end === "number" &&
    streamingData.outro.end > streamingData.outro.start
      ? streamingData.outro
      : null;
  const captionFontScale = DEFAULT_CAPTION_SCALE;
  const captionBackground = hexToRgba(DEFAULT_CAPTION_COLOR, DEFAULT_CAPTION_OPACITY);

  useEffect(() => {
    if (availableQualities.length === 0) return;
    if (!availableQualities.includes(currentQuality)) {
      setCurrentQuality(availableQualities[0]);
    }
  }, [availableQualities, currentQuality]);

  useEffect(() => {
    setActiveServer(server);
  }, [episodeId, server]);

  useEffect(() => {
    activeServerRef.current = activeServer;
  }, [activeServer]);

  useEffect(() => {
    // reset per-episode marker so we only mark watch completion once per load
    watchedMarkedRef.current = false;
    hasResumedRef.current = false;
    wantToResumeRef.current = false;
    failoverAttemptedRef.current = false;
    savedPositionRef.current = 0;
    lastKnownTimeRef.current = 0;
    pendingAutoSeekRef.current = 0;
    attemptedServersRef.current.clear();
    sourceRefreshAttemptedRef.current = false;
    mediaErrorRecoveryRef.current = 0;
    networkErrorRecoveryRef.current = 0;
    setShowResumePrompt(false);
    setShowFailoverPopup(false);
    setUseEmbed(false);

    const sessionPlayback = readSessionPlayback(episodeId);
    if (
      sessionPlayback?.autoResume &&
      sessionPlayback.time > 1 &&
      Date.now() - sessionPlayback.updatedAt < 30 * 60 * 1000
    ) {
      pendingAutoSeekRef.current = sessionPlayback.time;
      lastKnownTimeRef.current = sessionPlayback.time;
      hasResumedRef.current = true;
      try {
        sessionStorage.setItem(
          getPlaybackStorageKey(episodeId),
          JSON.stringify({
            time: sessionPlayback.time,
            updatedAt: sessionPlayback.updatedAt,
            autoResume: false,
          })
        );
      } catch {}
    }
  }, [episodeId]);

  // Fetch saved playback position on mount
  useEffect(() => {
    const animeId = episodeId.split("?")[0];

    const fetchSavedPosition = async () => {
      if (pendingAutoSeekRef.current > 1) return;

      try {
        const response = await fetch(`/api/user/history?anime_id=${encodeURIComponent(animeId)}&episode_id=${encodeURIComponent(episodeId)}`);
        if (response.ok) {
          const result = await response.json();
          const historyEntry = result.data?.[0];
          if (historyEntry?.playback_position && historyEntry.playback_position > 10) {
            // Only show resume prompt if more than 10 seconds into the video
            // and not near the end (less than 90% watched)
            const duration = historyEntry.duration || 0;
            const position = historyEntry.playback_position;
            const progress = duration > 0 ? position / duration : 0;

            if (progress < 0.9) {
              savedPositionRef.current = position;
              setShowResumePrompt(true);
              return;
            }
          }
        }
      } catch {
        // Silently fail - user may not be logged in
      }

      const sessionPlayback = readSessionPlayback(episodeId);
      if (
        sessionPlayback &&
        sessionPlayback.time > 10 &&
        Date.now() - sessionPlayback.updatedAt < 24 * 60 * 60 * 1000 &&
        !pendingAutoSeekRef.current
      ) {
        savedPositionRef.current = sessionPlayback.time;
        setShowResumePrompt(true);
      }
    };

    fetchSavedPosition();
  }, [episodeId]);

  // Save playback position periodically and on unload
  useEffect(() => {
    const animeId = episodeId.split("?")[0];

    const savePosition = () => {
      const video = videoRef.current;
      const currentTime =
        video && Number.isFinite(video.currentTime) && video.currentTime > 0
          ? video.currentTime
          : lastKnownTimeRef.current;
      if (!Number.isFinite(currentTime) || currentTime < 5) return;

      saveSessionPlaybackPosition(episodeId, currentTime);

      fetch("/api/user/history", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        keepalive: true,
        body: JSON.stringify({
          anime_id: animeId,
          episode_id: episodeId,
          playback_position: currentTime,
          duration: video?.duration || 0,
        }),
      }).catch(() => {});
    };

    // Save position every 10 seconds
    positionSaveIntervalRef.current = setInterval(savePosition, 10000);

    // Save position when leaving page
    const handleBeforeUnload = () => savePosition();
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        savePosition();
      }
    };

    window.addEventListener("beforeunload", handleBeforeUnload);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      if (positionSaveIntervalRef.current) {
        clearInterval(positionSaveIntervalRef.current);
        positionSaveIntervalRef.current = null;
      }
      window.removeEventListener("beforeunload", handleBeforeUnload);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      savePosition(); // Save one last time on cleanup
    };
  }, [episodeId]);

  // Handle resume from saved position
  const handleResume = () => {
    const video = videoRef.current;
    wantToResumeRef.current = true;
    
    // Try to seek immediately if video is ready
    if (video && savedPositionRef.current > 0) {
      if (video.readyState >= 1) {
        // Video has metadata, can seek
        video.currentTime = savedPositionRef.current;
        hasResumedRef.current = true;
      }
      // If not ready yet, the seek will happen in applyResumePosition after video loads
    }
    setShowResumePrompt(false);
  };

  const handleStartOver = () => {
    wantToResumeRef.current = false;
    hasResumedRef.current = true;
    setShowResumePrompt(false);
  };

  // Apply resume position when video is ready
  const applyResumePosition = () => {
    const video = videoRef.current;
    if (!video || hasResumedRef.current) return;
    
    if (wantToResumeRef.current && savedPositionRef.current > 0) {
      video.currentTime = savedPositionRef.current;
      hasResumedRef.current = true;
    }
  };

  useEffect(() => {
    const animeId = episodeId.split("?")[0];

    markEpisodeVisited(animeId, {
      episodeId,
      episodeNumber: episodeNumber ?? 0,
      visitedAt: Date.now(),
    });

    // Sync to Supabase watch history (fire and forget)
    fetch("/api/user/history", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        anime_id: animeId,
        anime_title: animeTitle || "Unknown",
        anime_poster: animePoster || null,
        episode_id: episodeId,
        episode_number: episodeNumber ?? 1,
      }),
    }).catch(() => {}); // silently fail if not logged in
  }, [episodeId, episodeNumber, animeTitle, animePoster]);

  const getEmbedUrl = () => {
    if (streamingData?.embedUrl) {
      return streamingData.embedUrl;
    }
    const animeId = episodeId.split("?")[0];
    const epMatch = episodeId.match(/ep=(\d+)/);
    const epNum = epMatch ? epMatch[1] : "1";
    return `https://2anime.xyz/embed/${animeId}-episode-${epNum}`;
  };

  const capturePlaybackPosition = () => {
    const video = videoRef.current;
    const current =
      video && Number.isFinite(video.currentTime) && video.currentTime > 1
        ? video.currentTime
        : lastKnownTimeRef.current;
    if (current > 1) {
      lastKnownTimeRef.current = current;
      pendingAutoSeekRef.current = current;
      hasResumedRef.current = true;
      setShowResumePrompt(false);
      saveSessionPlaybackPosition(episodeId, current, true);
    }
    return current;
  };
  capturePlaybackPositionRef.current = capturePlaybackPosition;

  // In-place failover: refreshes expired stream URLs or switches server without losing playback time
  const triggerFailover = (targetServer?: string) => {
    if (failoverAttemptedRef.current) return;
    failoverAttemptedRef.current = true;

    capturePlaybackPositionRef.current();

    const currentNorm = (activeServer || "hd-1").toLowerCase();

    // First try refreshing the current server's stream URL (handles expired CDN tokens mid-episode)
    if (!sourceRefreshAttemptedRef.current) {
      sourceRefreshAttemptedRef.current = true;
      setFailoverTargetServer(currentNorm);
      setShowFailoverPopup(true);
      setFailoverCountdown(1);

      if (failoverIntervalRef.current) {
        clearTimeout(failoverIntervalRef.current);
      }

      failoverIntervalRef.current = setTimeout(() => {
        failoverIntervalRef.current = null;
        failoverAttemptedRef.current = false;
        setError(null);
        setShowFailoverPopup(false);
        setSourceRetryKey((prev) => prev + 1);
      }, 600);
      return;
    }

    const fallback = (targetServer || (currentNorm === "hd-2" ? "hd-1" : "hd-2")).toLowerCase();
    attemptedServersRef.current.add(currentNorm);

    if (attemptedServersRef.current.has(fallback)) {
      console.warn(`All failover servers attempted for episode ${episodeId}:`, Array.from(attemptedServersRef.current));
      setShowFailoverPopup(false);
      setError(`Server ${currentNorm.toUpperCase()} dan ${fallback.toUpperCase()} sedang bermasalah. Silakan coba Retry atau External Player.`);
      return;
    }

    attemptedServersRef.current.add(fallback);
    console.log(`Server ${activeServer} failed, switching in-place to ${fallback.toUpperCase()}...`);
    setFailoverTargetServer(fallback);
    setShowFailoverPopup(true);
    setFailoverCountdown(1);

    if (failoverIntervalRef.current) {
      clearTimeout(failoverIntervalRef.current);
    }

    failoverIntervalRef.current = setTimeout(() => {
      failoverIntervalRef.current = null;
      failoverAttemptedRef.current = false;
      sourceRefreshAttemptedRef.current = false;
      setError(null);
      setShowFailoverPopup(false);
      window.history.replaceState(
        null,
        "",
        buildWatchUrl(episodeId, { server: fallback, category })
      );
      setActiveServer(fallback);
    }, 800);
  };
  triggerFailoverRef.current = triggerFailover;

  useEffect(() => {
    const abortController = new AbortController();

    const fetchSources = async () => {
      setIsLoading(true);
      setError(null);
      setUseEmbed(false);

      if (!episodeId || !episodeId.includes("?ep=")) {
        console.error("Invalid episodeId format:", episodeId);
        setError("Invalid episode ID format. Please select an episode from the list.");
        setIsLoading(false);
        return;
      }

      try {
        const response = await fetch(
          `/api/watch/sources?episodeId=${encodeURIComponent(episodeId)}&server=${encodeURIComponent(activeServer)}&category=${encodeURIComponent(category)}`,
          { signal: abortController.signal }
        );

        const result = await response.json();

        if (!response.ok) {
          console.error("API Error:", result);
          throw new Error(result.error || `API error: ${response.status}`);
        }

        if (abortController.signal.aborted) return;

        const data = result.data || result;

        // If the API auto-recovered to a different server, sync browser URL quietly
        if (result.recovery?.applied?.server) {
          const appliedServer = result.recovery.applied.server;
          if (appliedServer.toLowerCase() !== activeServer.toLowerCase()) {
            console.log(`Auto-recovered to server ${appliedServer}`);
            window.history.replaceState(
              null,
              "",
              buildWatchUrl(episodeId, {
                server: appliedServer,
                category: result.recovery.applied.category || category,
              })
            );
          }
        }

        if (data?.sources && data.sources.length > 0) {
          setStreamingData(data);
          setCurrentQuality("auto");
          const hasHls = data.sources.some((s: StreamingSource & { type?: string }) => s.isM3U8);
          if (!hasHls && (data.embedUrl || data.sources[0]?.type === "iframe")) {
            setUseEmbed(true);
          }
        } else {
          console.error("No sources in response:", result);
          throw new Error("No streaming sources available. Try a different server.");
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        console.error("Error fetching sources:", err);
        const errorMessage = err instanceof Error ? err.message : "Failed to load video";

        // API sources fetch already failed for this server; switch directly to alternate server
        if (!failoverAttemptedRef.current) {
          sourceRefreshAttemptedRef.current = true;
          const nextServer = activeServer.toLowerCase() === "hd-2" ? "hd-1" : "hd-2";
          triggerFailoverRef.current(nextServer);
        } else {
          setError(errorMessage);
        }
      } finally {
        if (!abortController.signal.aborted) {
          setIsLoading(false);
          setIsSwitchingQuality(false);
        }
      }
    };

    fetchSources();

    return () => {
      abortController.abort();
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [episodeId, activeServer, category, sourceRetryKey]);

  const upstreamReferer = streamingData?.headers?.Referer || streamingData?.headers?.referer;

  useEffect(() => {
    if (!selectedSource || !videoRef.current) return;

    const video = videoRef.current;
    const cleanupFns: Array<() => void> = [];
    const resetHlsQualities = () => {
      setHlsQualityLabels([]);
      hlsQualityMapRef.current = {};
    };

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    mediaErrorRecoveryRef.current = 0;
    networkErrorRecoveryRef.current = 0;

    // Continuously track playback position so errors/failover never reset to 0:00
    const handleTrackTime = () => {
      if (!Number.isFinite(video.currentTime) || video.currentTime <= 1 || video.seeking) return;
      lastKnownTimeRef.current = video.currentTime;
      const now = Date.now();
      if (now - lastSessionSaveAtRef.current >= 2000) {
        lastSessionSaveAtRef.current = now;
        saveSessionPlaybackPosition(episodeId, video.currentTime);
      }
    };
    video.addEventListener("timeupdate", handleTrackTime);
    cleanupFns.push(() => video.removeEventListener("timeupdate", handleTrackTime));

    const applyPendingSeekOrResume = () => {
      const targetSeek = pendingAutoSeekRef.current;
      if (targetSeek > 1 && video.readyState >= 1) {
        if (Math.abs(video.currentTime - targetSeek) > 2) {
          video.currentTime = targetSeek;
        }
        pendingAutoSeekRef.current = 0;
        hasResumedRef.current = true;
        return;
      }
      applyResumePosition();
    };

    // Pass upstream Referer header if provided so CDN proxy uses the exact expected referer
    let proxyUrl = selectedSource.url;
    if (!proxyUrl.includes("/api/proxy")) {
      const proxyParams = new URLSearchParams({ url: selectedSource.url });
      if (upstreamReferer) {
        proxyParams.set("referer", upstreamReferer);
      }
      proxyUrl = `${STREAM_PROXY_BASE}/stream?${proxyParams.toString()}`;
    }

    if (selectedSource.isM3U8 && Hls.isSupported()) {
      resetHlsQualities();
      const initialStartPosition = pendingAutoSeekRef.current > 1 ? pendingAutoSeekRef.current : -1;
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        startPosition: initialStartPosition,
        maxBufferLength: 60,
        maxMaxBufferLength: 120,
        backBufferLength: 30,
        fragLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 15000,
            maxLoadTimeMs: 45000,
            timeoutRetry: {
              maxNumRetry: 4,
              retryDelayMs: 1000,
              maxRetryDelayMs: 4000,
            },
            errorRetry: {
              maxNumRetry: 4,
              retryDelayMs: 1000,
              maxRetryDelayMs: 4000,
            },
          },
        },
        keyLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 15000,
            maxLoadTimeMs: 20000,
            timeoutRetry: {
              maxNumRetry: 4,
              retryDelayMs: 1000,
              maxRetryDelayMs: 4000,
            },
            errorRetry: {
              maxNumRetry: 4,
              retryDelayMs: 1000,
              maxRetryDelayMs: 4000,
            },
          },
        },
        manifestLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 15000,
            maxLoadTimeMs: 20000,
            timeoutRetry: {
              maxNumRetry: 3,
              retryDelayMs: 1000,
              maxRetryDelayMs: 4000,
            },
            errorRetry: {
              maxNumRetry: 3,
              retryDelayMs: 1000,
              maxRetryDelayMs: 4000,
            },
          },
        },
        xhrSetup: (xhr) => {
          xhr.withCredentials = false;
        },
      });

      hlsRef.current = hls;
      hls.loadSource(proxyUrl);
      hls.attachMedia(video);

      const handleManifestParsed = () => {
        const qualityMap: Record<string, number> = {};
        const labels = hls.levels.map((level, index) => {
          const label = normalizeQualityLabel(level.height ? `${level.height}p` : level.name || `${index + 1}`) || `${index + 1}`;
          qualityMap[label] = index;
          return label;
        });
        const uniqueSorted = labels
          .filter((label, index, self) => self.indexOf(label) === index)
          .sort((a, b) => getQualitySortValue(b) - getQualitySortValue(a));
        hlsQualityMapRef.current = qualityMap;
        setHlsQualityLabels(uniqueSorted);

        const previouslySelectedQuality = currentQualityRef.current;
        if (previouslySelectedQuality !== "auto") {
          const targetLevel = qualityMap[previouslySelectedQuality];
          if (typeof targetLevel === "number") {
            hls.currentLevel = targetLevel;
          } else {
            hls.currentLevel = -1;
          }
        } else {
          hls.currentLevel = -1;
        }

        video.play().catch(() => {});
        setIsSwitchingQuality(false);
        applyPendingSeekOrResume();
      };

      const handleLoadedMetadata = () => {
        applyPendingSeekOrResume();
      };

      const handleFragBuffered = () => {
        mediaErrorRecoveryRef.current = 0;
        networkErrorRecoveryRef.current = 0;
        if (!stablePlaybackTimerRef.current) {
          stablePlaybackTimerRef.current = setTimeout(() => {
            stablePlaybackTimerRef.current = null;
            attemptedServersRef.current.clear();
            sourceRefreshAttemptedRef.current = false;
            failoverAttemptedRef.current = false;
          }, 15000);
        }
      };

      const handleLevelSwitched = () => setIsSwitchingQuality(false);

      hls.on(Hls.Events.ERROR, (_, data) => {
        if (!data.fatal) return;

        console.error("HLS Fatal Error:", data.type, data.details);
        capturePlaybackPositionRef.current();

        // Recover media errors in-place (keeps playback position intact)
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaErrorRecoveryRef.current < 2) {
          mediaErrorRecoveryRef.current += 1;
          console.warn(`Attempting in-place HLS media recovery (${mediaErrorRecoveryRef.current}/2)...`);
          if (mediaErrorRecoveryRef.current === 2) {
            hls.swapAudioCodec();
          }
          hls.recoverMediaError();
          video.play().catch(() => {});
          return;
        }

        // Retry network errors in-place before switching server
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkErrorRecoveryRef.current < 2) {
          networkErrorRecoveryRef.current += 1;
          const delayMs = 800 * networkErrorRecoveryRef.current;
          console.warn(`Attempting in-place HLS network recovery (${networkErrorRecoveryRef.current}/2) in ${delayMs}ms...`);
          if (networkRetryTimeoutRef.current) {
            clearTimeout(networkRetryTimeoutRef.current);
          }
          networkRetryTimeoutRef.current = setTimeout(() => {
            networkRetryTimeoutRef.current = null;
            if (hlsRef.current === hls) {
              hls.startLoad();
              video.play().catch(() => {});
            }
          }, delayMs);
          return;
        }

        // Unrecoverable error: refresh stream URL or failover in-place while preserving time
        if (!failoverAttemptedRef.current) {
          const nextServer = activeServerRef.current.toLowerCase() === "hd-2" ? "hd-1" : "hd-2";
          triggerFailoverRef.current(nextServer);
        } else {
          setError("Video playback error. Coba server lain atau gunakan External Player.");
        }
      });

      video.addEventListener("loadedmetadata", handleLoadedMetadata);
      hls.on(Hls.Events.MANIFEST_PARSED, handleManifestParsed);
      hls.on(Hls.Events.FRAG_BUFFERED, handleFragBuffered);
      hls.on(Hls.Events.LEVEL_SWITCHED, handleLevelSwitched);

      cleanupFns.push(() => {
        video.removeEventListener("loadedmetadata", handleLoadedMetadata);
        hls.off(Hls.Events.MANIFEST_PARSED, handleManifestParsed);
        hls.off(Hls.Events.FRAG_BUFFERED, handleFragBuffered);
        hls.off(Hls.Events.LEVEL_SWITCHED, handleLevelSwitched);
        resetHlsQualities();
      });
    } else if (selectedSource.isM3U8 && video.canPlayType("application/vnd.apple.mpegurl")) {
      resetHlsQualities();
      video.src = proxyUrl;
      const handleNativeLoaded = () => {
        applyPendingSeekOrResume();
        video.play().catch(() => {});
        setIsSwitchingQuality(false);
      };
      const handleNativeError = () => {
        capturePlaybackPositionRef.current();
        if (!failoverAttemptedRef.current) {
          const nextServer = activeServerRef.current.toLowerCase() === "hd-2" ? "hd-1" : "hd-2";
          triggerFailoverRef.current(nextServer);
        }
      };
      video.addEventListener("loadedmetadata", handleNativeLoaded, { once: true });
      video.addEventListener("error", handleNativeError);
      cleanupFns.push(() => {
        video.removeEventListener("loadedmetadata", handleNativeLoaded);
        video.removeEventListener("error", handleNativeError);
      });
    } else {
      resetHlsQualities();
      video.src = proxyUrl;
      video.load();
      const handleCanPlay = () => {
        setIsSwitchingQuality(false);
        applyPendingSeekOrResume();
      };
      const handleNativeError = () => {
        capturePlaybackPositionRef.current();
        if (!failoverAttemptedRef.current) {
          const nextServer = activeServerRef.current.toLowerCase() === "hd-2" ? "hd-1" : "hd-2";
          triggerFailoverRef.current(nextServer);
        }
      };
      video.addEventListener("canplay", handleCanPlay, { once: true });
      video.addEventListener("error", handleNativeError);
      cleanupFns.push(() => {
        video.removeEventListener("canplay", handleCanPlay);
        video.removeEventListener("error", handleNativeError);
      });
      video.play().catch(() => {});
    }

    introSkippedRef.current = false;
    outroSkippedRef.current = false;

    return () => {
      cleanupFns.forEach((fn) => fn());
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      if (networkRetryTimeoutRef.current) {
        clearTimeout(networkRetryTimeoutRef.current);
        networkRetryTimeoutRef.current = null;
      }
      if (stablePlaybackTimerRef.current) {
        clearTimeout(stablePlaybackTimerRef.current);
        stablePlaybackTimerRef.current = null;
      }
      // Clear failover timeout if exists
      if (failoverIntervalRef.current) {
        clearTimeout(failoverIntervalRef.current);
        failoverIntervalRef.current = null;
      }
    };
  }, [selectedSource, episodeId, upstreamReferer]);

  useEffect(() => {
    const handleKeyPress = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }

      if (!videoRef.current) return;
      const video = videoRef.current;

      if (e.key === "ArrowRight") {
        e.preventDefault();
        video.currentTime = Math.min(video.currentTime + 5, video.duration);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        video.currentTime = Math.max(video.currentTime - 5, 0);
      }
    };

    window.addEventListener("keydown", handleKeyPress);
    return () => window.removeEventListener("keydown", handleKeyPress);
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const animeId = episodeId.split("?")[0];
    const epNum = episodeNumber ?? 0;

    const markWatched = () => {
      if (watchedMarkedRef.current) return;
      if (!Number.isFinite(video.duration) || video.duration === 0) return;

      const progress = video.currentTime / video.duration;
      if (progress >= 0.9 || video.ended) {
        watchedMarkedRef.current = true;
        markEpisodeWatched(animeId, {
          episodeId,
          episodeNumber: epNum,
          watchedAt: Date.now(),
        });
      }
    };

    const handleEnded = () => {
      if (watchedMarkedRef.current) return;
      watchedMarkedRef.current = true;
      markEpisodeWatched(animeId, {
        episodeId,
        episodeNumber: epNum,
        watchedAt: Date.now(),
      });
    };

    video.addEventListener("timeupdate", markWatched);
    video.addEventListener("ended", handleEnded);

    return () => {
      video.removeEventListener("timeupdate", markWatched);
      video.removeEventListener("ended", handleEnded);
    };
  }, [episodeId]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    subtitleTrackRefs.current.forEach((track) => track.remove());
    subtitleTrackRefs.current = [];

    if (subtitleTracks.length === 0) {
      setSelectedSubtitle("off");
      return;
    }

    subtitleTracks.forEach((track) => {
      const trackUrl = track.file || track.url;
      if (!trackUrl) return;

      const trackLabel = track.label || track.lang || "Subtitles";
      const trackLang = (track.lang || track.label || "en").toLowerCase().slice(0, 2);

      const trackElement = document.createElement("track");
      trackElement.kind = track.kind === "captions" ? "captions" : "subtitles";
      // Use trackUrl directly if already proxied by backend API, otherwise route through local proxy
      const srcUrl = trackUrl.includes("/api/proxy/subtitle")
        ? trackUrl
        : `${STREAM_PROXY_BASE}/subtitle?url=${encodeURIComponent(trackUrl)}`;
      trackElement.src = srcUrl;
      trackElement.srclang = trackLang;
      trackElement.label = trackLabel;
      video.appendChild(trackElement);
      subtitleTrackRefs.current.push(trackElement);
    });

    const englishIndex = subtitleTracks.findIndex((track) => {
      const label = (track.label || track.lang || "").toLowerCase();
      return label.includes("english");
    });
    const defaultIndex = englishIndex >= 0 ? englishIndex : 0;
    setSelectedSubtitle(defaultIndex);

    return () => {
      subtitleTrackRefs.current.forEach((track) => track.remove());
      subtitleTrackRefs.current = [];
    };
  }, [subtitleTracks]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const tracks = video.textTracks;
    for (let i = 0; i < tracks.length; i += 1) {
      tracks[i].mode = selectedSubtitle === i ? "showing" : "disabled";
    }
    if (selectedSubtitle === "off") {
      for (let i = 0; i < tracks.length; i += 1) {
        tracks[i].mode = "disabled";
      }
    }
  }, [selectedSubtitle]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const handleTime = () => {
      const current = video.currentTime;

      if (introRange) {
        const withinIntro = current >= introRange.start && current < introRange.end - 0.25;
        setShowIntroPrompt(withinIntro && !autoSkipIntro);

        if (autoSkipIntro && withinIntro && !introSkippedRef.current) {
          video.currentTime = introRange.end + 0.1;
          introSkippedRef.current = true;
          setShowIntroPrompt(false);
        }

        if (current < introRange.start - 1) {
          introSkippedRef.current = false;
        }
      }

      if (outroRange) {
        const withinOutro = current >= outroRange.start && current < outroRange.end - 0.25;
        setShowOutroPrompt(withinOutro && !autoSkipOutro);

        if (autoSkipOutro && withinOutro && !outroSkippedRef.current) {
          video.currentTime = Math.min(outroRange.end + 0.1, video.duration - 0.2);
          outroSkippedRef.current = true;
          setShowOutroPrompt(false);
        }

        if (current < outroRange.start - 1) {
          outroSkippedRef.current = false;
        }
      }
    };

    video.addEventListener("timeupdate", handleTime);
    return () => video.removeEventListener("timeupdate", handleTime);
  }, [autoSkipIntro, autoSkipOutro, introRange, outroRange]);

  const handleSkip = (segment: "intro" | "outro") => {
    const video = videoRef.current;
    if (!video) return;

    if (segment === "intro" && introRange) {
      video.currentTime = introRange.end + 0.05;
      introSkippedRef.current = true;
      setShowIntroPrompt(false);
    }

    if (segment === "outro" && outroRange) {
      video.currentTime = Math.min(outroRange.end + 0.05, video.duration - 0.2);
      outroSkippedRef.current = true;
      setShowOutroPrompt(false);
    }
  };

  const handleQualityChange = (quality: string) => {
    if (quality === currentQuality) return;
    setCurrentQuality(quality);

    if (hlsRef.current && hlsQualityLabels.length > 0) {
      if (quality === "auto") {
        hlsRef.current.currentLevel = -1;
        setIsSwitchingQuality(false);
        return;
      }

      setIsSwitchingQuality(true);
      const levelIndex = hlsQualityMapRef.current[quality];
      if (typeof levelIndex === "number") {
        // If we are already on the requested level, avoid getting stuck in a loading state
        if (hlsRef.current.currentLevel === levelIndex) {
          setIsSwitchingQuality(false);
          return;
        }
        hlsRef.current.currentLevel = levelIndex;
      } else {
        setIsSwitchingQuality(false);
      }
      return;
    }

    setIsSwitchingQuality(true);
  };

  useEffect(() => {
    currentQualityRef.current = currentQuality;
  }, [currentQuality]);

  const handleSubtitleChange = (index: number | "off") => {
    setSelectedSubtitle(index);
  };

  const handleRetry = () => {
    attemptedServersRef.current.clear();
    sourceRefreshAttemptedRef.current = false;
    failoverAttemptedRef.current = false;
    mediaErrorRecoveryRef.current = 0;
    networkErrorRecoveryRef.current = 0;
    if (lastKnownTimeRef.current > 1) {
      pendingAutoSeekRef.current = lastKnownTimeRef.current;
    }
    setError(null);
    setSourceRetryKey((prev) => prev + 1);
  };

  const contextValue: VideoPlayerContextValue = {
    videoRef,
    isLoading,
    isSwitchingQuality,
    error,
    streamingData,
    useEmbed,
    setUseEmbed,
    getEmbedUrl,
    captionBackground,
    captionFontScale,
    introRange,
    outroRange,
    showIntroPrompt,
    showOutroPrompt,
    handleSkip,
    autoSkipIntro,
    setAutoSkipIntro,
    autoSkipOutro,
    setAutoSkipOutro,
    availableQualities,
    currentQuality,
    handleQualityChange,
    subtitleTracks,
    selectedSubtitle,
    handleSubtitleChange,
    showFailoverPopup,
    failoverCountdown,
    failoverTargetServer,
    activeServer,
    showResumePrompt,
    savedPosition: savedPositionRef.current,
    handleResume,
    handleStartOver,
    handleRetry,
  };

  return (
    <VideoPlayerContext.Provider value={contextValue}>
      {children ?? <DefaultVideoLayout />}
    </VideoPlayerContext.Provider>
  );
}

function DefaultVideoLayout() {
  return (
    <div className="w-full max-w-[1100px] space-y-4">
      <VideoSurface />
      <div className="rounded-2xl bg-[#0f1729] border border-white/5 shadow-2xl p-4 text-white">
        <PlayerControlRow />
      </div>
    </div>
  );
}

export function VideoSurface() {
  const {
    videoRef,
    isLoading,
    isSwitchingQuality,
    error,
    streamingData,
    useEmbed,
    setUseEmbed,
    getEmbedUrl,
    captionBackground,
    captionFontScale,
    introRange,
    outroRange,
    showIntroPrompt,
    showOutroPrompt,
    handleSkip,
    showFailoverPopup,
    failoverCountdown,
    failoverTargetServer,
    activeServer,
    showResumePrompt,
    savedPosition,
    handleResume,
    handleStartOver,
    handleRetry,
  } = useVideoPlayerContext();

  // External embed player fallback
  if (useEmbed) {
    return (
      <div className="relative w-full bg-black aspect-video rounded-lg overflow-hidden">
        <iframe
          src={getEmbedUrl()}
          className="w-full h-full"
          allowFullScreen
          allow="autoplay; fullscreen; picture-in-picture"
          frameBorder="0"
        />
        <button
          onClick={() => setUseEmbed(false)}
          className="absolute top-2 right-2 px-3 py-1 bg-[#1a2332]/80 hover:bg-[#232d3f] text-white text-xs rounded transition-colors"
        >
          Try Native Player
        </button>
      </div>
    );
  }

  return (
    <div className="relative bg-black aspect-video rounded-2xl overflow-hidden shadow-2xl">
      {/* Failover Toast — compact notification at top */}
      {showFailoverPopup && (
        <div className="absolute top-0 left-0 right-0 z-50 flex justify-center p-3 animate-fade-in">
          <div className="bg-[#1a2332] border border-[#f5c518] rounded-xl px-5 py-3 shadow-2xl flex items-center gap-3">
            <div className="w-5 h-5 border-2 border-[#f5c518] border-t-transparent rounded-full animate-spin flex-shrink-0" />
            <span className="text-white text-sm font-medium">
              {failoverTargetServer.toLowerCase() === activeServer.toLowerCase()
                ? `Reconnecting ${failoverTargetServer.toUpperCase()} stream...`
                : `Server error — switching to ${failoverTargetServer.toUpperCase()}...`}
            </span>
          </div>
        </div>
      )}
      {(isLoading || isSwitchingQuality) && !showFailoverPopup && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-[#0f1729]">
          <div className="w-12 h-12 border-4 border-[#f5c518] border-t-transparent rounded-full animate-spin" />
          <p className="text-gray-400 text-sm mt-3">
            {isSwitchingQuality ? "Switching quality..." : "Loading video..."}
          </p>
        </div>
      )}

      {error && !showFailoverPopup && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#0f1729]">
          <div className="flex flex-col items-center gap-4 text-center px-4">
            <svg className="w-16 h-16 text-red-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
            </svg>
            <p className="text-white font-medium">{error}</p>
            <p className="text-gray-400 text-sm">The streaming source is currently unavailable.</p>
            <div className="flex flex-col sm:flex-row gap-2">
              <button
                onClick={() => setUseEmbed(true)}
                className="px-4 py-2 bg-[#f5c518] hover:bg-[#d4a817] text-black font-medium rounded-lg transition-colors"
              >
                Use External Player
              </button>
              <button
                onClick={handleRetry}
                className="px-4 py-2 bg-[#1a2332] hover:bg-[#232d3f] text-white font-medium rounded-lg transition-colors"
              >
                Retry
              </button>
            </div>
          </div>
        </div>
      )}

      {!error && streamingData && (
        <>
          <video
            ref={videoRef}
            className="h-full w-full bg-black"
            controls
            playsInline
            crossOrigin="anonymous"
            style={{ fontSize: "1rem" }}
          />

          <style jsx>{`
            :global(.player-shell video::cue) {
              background: ${captionBackground};
              font-size: ${captionFontScale}rem;
              color: #fff;
              text-shadow: 0 2px 6px rgba(0, 0, 0, 0.8);
              line-height: 1.4;
              padding: 0.2em 0.4em;
            }
          `}</style>

          <div className="player-shell absolute inset-0 pointer-events-none">
            {/* Resume Prompt */}
            {showResumePrompt && (
              <div className="pointer-events-auto absolute inset-0 flex items-center justify-center bg-black/70 z-10">
                <div className="bg-[#1a2332] rounded-xl p-6 max-w-sm mx-4 text-center shadow-2xl border border-[#2a3441]">
                  <svg className="w-12 h-12 mx-auto mb-4 text-[#f5c518]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  <h3 className="text-white text-lg font-semibold mb-2">Continue Watching?</h3>
                  <p className="text-gray-400 text-sm mb-4">
                    Resume from {formatTime(savedPosition)}
                  </p>
                  <div className="flex gap-3 justify-center">
                    <button
                      onClick={handleStartOver}
                      className="px-4 py-2 text-sm font-medium text-gray-300 hover:text-white bg-[#0f1729] hover:bg-[#232d3f] rounded-lg transition-colors"
                    >
                      Start Over
                    </button>
                    <button
                      onClick={handleResume}
                      className="px-4 py-2 text-sm font-semibold text-black bg-[#f5c518] hover:bg-[#d4a817] rounded-lg transition-colors"
                    >
                      Resume
                    </button>
                  </div>
                </div>
              </div>
            )}

            {showIntroPrompt && (
              <button
                onClick={() => handleSkip("intro")}
                className="pointer-events-auto absolute bottom-20 left-1/2 -translate-x-1/2 rounded-full bg-[#f5c518] px-5 py-2 text-sm font-semibold text-black shadow-lg"
              >
                Skip Opening
              </button>
            )}

            {showOutroPrompt && (
              <button
                onClick={() => handleSkip("outro")}
                className="pointer-events-auto absolute bottom-20 left-1/2 -translate-x-1/2 rounded-full bg-sky-400 px-5 py-2 text-sm font-semibold text-black shadow-lg"
              >
                Skip Ending
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export function PlayerControlRow({ className = "" }: { className?: string } = {}) {
  const {
    videoRef,
    introRange,
    outroRange,
    autoSkipIntro,
    setAutoSkipIntro,
    autoSkipOutro,
    setAutoSkipOutro,
    availableQualities,
    currentQuality,
    handleQualityChange,
    subtitleTracks,
    selectedSubtitle,
    handleSubtitleChange,
  } = useVideoPlayerContext();

  return (
    <div className={`flex flex-col md:flex-row items-stretch md:items-center gap-3 md:gap-4 ${className}`.trim()}>
      <div className="flex flex-wrap items-center gap-2">
        {introRange && (
          <button
            onClick={() => setAutoSkipIntro((prev) => !prev)}
            className={`rounded-lg px-4 py-2 text-sm font-semibold transition ${
              autoSkipIntro
                ? "bg-[#f5c518] text-black"
                : "bg-[#0f1729] text-gray-300 hover:bg-[#232d3f] hover:text-white"
            }`}
            style={{ minWidth: "140px" }}
          >
            Auto Skip OP: {autoSkipIntro ? "ON" : "OFF"}
          </button>
        )}
        {outroRange && (
          <button
            onClick={() => setAutoSkipOutro((prev) => !prev)}
            className={`rounded-lg px-4 py-2 text-sm font-semibold transition ${
              autoSkipOutro
                ? "bg-[#f5c518] text-black"
                : "bg-[#0f1729] text-gray-300 hover:bg-[#232d3f] hover:text-white"
            }`}
            style={{ minWidth: "140px" }}
          >
            Auto Skip ED: {autoSkipOutro ? "ON" : "OFF"}
          </button>
        )}
      </div>

      <div className="md:ml-auto flex flex-col sm:flex-row items-stretch sm:items-center gap-3 sm:gap-4 text-xs w-full md:w-auto">
        <label className="flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-2 w-full sm:w-auto">
          <span className="uppercase tracking-widest text-[10px] text-gray-400">Quality</span>
          <select
            className="rounded-xl bg-white/5 px-3 py-2 text-white text-sm focus:outline-none focus:ring-2 focus:ring-[#f5c518] w-full sm:w-[140px]"
            value={currentQuality}
            onChange={(e) => handleQualityChange(e.target.value)}
            disabled={availableQualities.length === 0}
          >
            {availableQualities.length === 0 ? (
              <option value={currentQuality} className="bg-[#0f1729] text-white">
                Loading...
              </option>
            ) : (
              availableQualities.map((quality) => (
                <option key={quality} value={quality} className="bg-[#0f1729] text-white">
                  {quality === "auto" ? "Auto" : quality.toUpperCase()}
                </option>
              ))
            )}
          </select>
        </label>

        <label className="flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-2 w-full sm:w-auto">
          <span className="uppercase tracking-widest text-[10px] text-gray-400">Subtitles</span>
          <select
            className="rounded-xl bg-white/5 px-3 py-2 text-white text-sm focus:outline-none focus:ring-2 focus:ring-[#f5c518] w-full sm:w-[180px]"
            value={selectedSubtitle === "off" ? "off" : String(selectedSubtitle)}
            onChange={(e) => {
              const value = e.target.value;
              handleSubtitleChange(value === "off" ? "off" : Number(value));
            }}
          >
            <option value="off" className="bg-[#0f1729] text-white">
              Off
            </option>
            {subtitleTracks.map((track, index) => {
              const label = track.label || track.lang || `Track ${index + 1}`;
              return (
                <option key={`${label}-${index}`} value={index} className="bg-[#0f1729] text-white">
                  {label}
                </option>
              );
            })}
          </select>
        </label>
      </div>
    </div>
  );
}
