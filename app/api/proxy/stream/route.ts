import { NextRequest, NextResponse } from "next/server";

// Use Node.js runtime - Edge was getting blocked by CDN
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// Dynamic referer detection based on CDN hostname
function getHeadersForUrl(targetUrl: string, customReferer?: string | null): { referer: string; origin: string | null } {
  if (customReferer) {
    return {
      referer: customReferer,
      origin: null,
    };
  }

  try {
    const urlObj = new URL(targetUrl);
    const hostname = urlObj.hostname.toLowerCase();
    
    // HiAnime/Megacloud rotating CDN domains
    // Patterns: stormshade84.live, lightningspark77.pro, fogtwist21.xyz, rainveil36.xyz, sunshinerays42.xyz, etc.
    if (
      hostname.match(/^[a-z]+\d+\.(live|pro|xyz|club|site|online)$/) ||
      hostname.includes('stormshade') ||
      hostname.includes('lightningspark') ||
      hostname.includes('fogtwist') ||
      hostname.includes('rainveil') ||
      hostname.includes('biananset') ||
      hostname.includes('sunshinerays') ||
      hostname.includes('haildrop') ||
      hostname.includes('kiwi') ||
      hostname.includes('listeamed') ||
      hostname.includes('akamaized') ||
      hostname.includes('cloudfront')
    ) {
      // Megacloud CDN - use the actual CDN domain as referer
      return {
        referer: `${urlObj.protocol}//${urlObj.host}/`,
        origin: null,
      };
    }

    // Megaplay / Hiddenvertex / Akirax / Shiora CDN
    if (
      hostname.includes('hiddenvertex') ||
      hostname.includes('megaplay') ||
      hostname.includes('akirax') ||
      hostname.includes('shiora')
    ) {
      return {
        referer: 'https://megaplay.buzz/',
        origin: 'https://megaplay.buzz',
      };
    }
    
    // Megacloud direct domains
    if (hostname.includes('megacloud') || hostname.includes('rapid-cloud')) {
      return {
        referer: 'https://megacloud.tv/',
        origin: null,
      };
    }
    
    // Rabbitstream/Vidcloud (HD-2 server)
    if (hostname.includes('rabbitstream') || hostname.includes('vidcloud') || hostname.includes('dokicloud')) {
      return {
        referer: 'https://rabbitstream.net/',
        origin: 'https://rabbitstream.net',
      };
    }
    
    // Gogoanime CDNs
    if (hostname.includes('gogocdn') || hostname.includes('playgo') || hostname.includes('gogoanime')) {
      return {
        referer: 'https://gogoanime3.co/',
        origin: 'https://gogoanime3.co',
      };
    }
    
    // Default: use target domain as referer
    return {
      referer: `${urlObj.protocol}//${urlObj.host}/`,
      origin: `${urlObj.protocol}//${urlObj.host}`,
    };
  } catch {
    return {
      referer: 'https://embed.megacloud.club/',
      origin: null,
    };
  }
}

function sanitizeReferer(rawReferer: string | null): string | null {
  if (!rawReferer) return null;
  try {
    const parsed = new URL(rawReferer);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

function resolvePlaylistUrl(rawUri: string, playlistUrl: string): string {
  try {
    return new URL(rawUri, playlistUrl).toString();
  } catch {
    const baseUrl = playlistUrl.substring(0, playlistUrl.lastIndexOf("/") + 1);
    return rawUri.startsWith("http") ? rawUri : baseUrl + rawUri;
  }
}

function buildProxyUrl(targetUrl: string, customReferer: string | null): string {
  const params = new URLSearchParams({ url: targetUrl });
  if (customReferer) {
    params.set("referer", customReferer);
  }
  return `/api/proxy/stream?${params.toString()}`;
}

// Retry fetch with exponential backoff for transient 403/5xx/network errors
async function fetchWithRetry(url: string, options: RequestInit, maxRetries = 3): Promise<Response> {
  let lastError: Error | null = null;
  
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const response = await fetch(url, {
        ...options,
        cache: 'no-store',
        signal: AbortSignal.timeout(15000),
      });
      
      if ((response.status === 403 || response.status >= 500) && attempt < maxRetries - 1) {
        console.log(`[Retry ${attempt + 1}] Got ${response.status}, waiting ${350 * (attempt + 1)}ms...`);
        await new Promise(resolve => setTimeout(resolve, 350 * (attempt + 1)));
        continue;
      }
      
      return response;
    } catch (error) {
      lastError = error as Error;
      if (attempt < maxRetries - 1) {
        console.log(`[Retry ${attempt + 1}] Error: ${lastError.message}`);
        await new Promise(resolve => setTimeout(resolve, 350 * (attempt + 1)));
      }
    }
  }
  
  throw lastError || new Error("Max retries reached");
}

export async function GET(request: NextRequest) {
  const url = request.nextUrl.searchParams.get("url");
  const customReferer = sanitizeReferer(request.nextUrl.searchParams.get("referer"));

  if (!url) {
    return NextResponse.json({ error: "URL is required" }, { status: 400 });
  }

  try {
    // Get dynamic headers based on target URL (preferring explicit upstream referer if provided)
    const { referer, origin } = getHeadersForUrl(url, customReferer);
    
    // Build headers dynamically
    const headers: Record<string, string> = {
      "User-Agent": USER_AGENT,
      "Referer": referer,
      "Accept": "*/*",
      "Accept-Language": "en-US,en;q=0.9",
      "Cache-Control": "no-cache",
      "Pragma": "no-cache",
      "Sec-Ch-Ua": '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
      "Sec-Ch-Ua-Mobile": "?0",
      "Sec-Ch-Ua-Platform": '"Windows"',
      "Sec-Fetch-Dest": "empty",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Site": "cross-site",
    };

    const rangeHeader = request.headers.get("range");
    if (rangeHeader) {
      headers["Range"] = rangeHeader;
    }
    
    // Only add Origin if specified (Megacloud works better without it)
    if (origin) {
      headers["Origin"] = origin;
    }
    
    const response = await fetchWithRetry(url, { 
      headers,
      redirect: 'follow',
    });

    if (!response.ok) {
      console.error(`[Proxy] Failed - Status: ${response.status}, URL: ${url.substring(0, 100)}`);
      return NextResponse.json(
        { error: `Failed to fetch: ${response.status}` },
        { status: response.status }
      );
    }

    const contentType = response.headers.get("content-type") || "application/octet-stream";
    const urlPath = url.split("?")[0].toLowerCase();
    const isPlaylist =
      contentType.toLowerCase().includes("mpegurl") ||
      contentType.toLowerCase().includes("m3u8") ||
      urlPath.endsWith(".m3u8");

    // For M3U8 playlists, rewrite segment, sub-playlist, key, and init map URIs through our proxy
    if (isPlaylist) {
      const text = await response.text();
      const lines = text.split(/\r?\n/);
      const rewrittenLines = lines.map(line => {
        const trimmed = line.trim();
        if (trimmed === '') {
          return line;
        }
        if (trimmed.startsWith('#')) {
          return line.replace(/URI="([^"]+)"/gi, (match, rawUri: string) => {
            const cleanUri = rawUri.trim();
            if (!cleanUri || cleanUri.startsWith("data:")) {
              return match;
            }
            const fullUrl = resolvePlaylistUrl(cleanUri, url);
            return `URI="${buildProxyUrl(fullUrl, customReferer)}"`;
          });
        }
        const fullUrl = resolvePlaylistUrl(trimmed, url);
        return buildProxyUrl(fullUrl, customReferer);
      });

      return new NextResponse(rewrittenLines.join('\n'), {
        headers: {
          "Content-Type": "application/vnd.apple.mpegurl",
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "*",
          "Cache-Control": "no-cache",
        },
      });
    }

    // Stream segment/media body directly without buffering the entire payload in memory
    const responseHeaders: Record<string, string> = {
      "Content-Type": contentType,
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*",
      "Cache-Control": "public, max-age=31536000",
    };

    const contentLength = response.headers.get("content-length");
    const contentRange = response.headers.get("content-range");
    const acceptRanges = response.headers.get("accept-ranges");
    if (contentLength) responseHeaders["Content-Length"] = contentLength;
    if (contentRange) responseHeaders["Content-Range"] = contentRange;
    if (acceptRanges) responseHeaders["Accept-Ranges"] = acceptRanges;

    return new NextResponse(response.body, {
      status: response.status,
      headers: responseHeaders,
    });
  } catch (error) {
    console.error("Proxy error:", error);
    return NextResponse.json(
      { error: "Failed to proxy request", details: String(error) },
      { status: 500 }
    );
  }
}

export async function OPTIONS() {
  return new NextResponse(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}
