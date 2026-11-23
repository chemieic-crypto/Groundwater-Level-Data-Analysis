import 'dotenv/config';
import express from 'express';
import type { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type { Content, FunctionDeclaration } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const MODEL_NAME = 'gemini-4-hydrogen';

const AGENT_TOOLS: FunctionDeclaration[] = [
  {
    name: 'get_dataset_overview',
    description:
      'Inspects the currently uploaded groundwater monitoring dataset: total rows, total stations, active filter scope, available states, districts, year span, seasons, and validation summary.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'compute_regional_stats',
    description:
      'Computes exact depth-to-water-level (m bgl), depth-band distribution, seasonal Pre-to-Post monsoon fluctuation, decadal fluctuation, and deepest/shallowest stations from the uploaded dataset for a given geographic scope or the currently active filter.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        state: {
          type: Type.STRING,
          description: 'Optional State/UT name to filter by (case-insensitive partial match). Omit to use current active scope.',
        },
        district: {
          type: Type.STRING,
          description: 'Optional District name to filter by.',
        },
        block: {
          type: Type.STRING,
          description: 'Optional Block/Taluk name to filter by.',
        },
        aquifer: {
          type: Type.STRING,
          description: 'Optional aquifer filter: ALL, UNCONFINED, or CONFINED.',
        },
        year: {
          type: Type.NUMBER,
          description: 'Optional specific year (e.g. 2024). Omit to use latest available reading per station.',
        },
        season: {
          type: Type.STRING,
          description: 'Optional season name (e.g. Pre-Monsoon, Post-Monsoon). Omit to use latest available.',
        },
      },
    },
  },
  {
    name: 'rank_regions_by_metric',
    description:
      'Ranks States, Districts, or Blocks in the uploaded dataset by a chosen hydrogeological metric such as deepest average water level, highest percentage of falling wells, highest rising wells, or critical zones deeper than 20 m bgl.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        level: {
          type: Type.STRING,
          description: 'Administrative aggregation level: "state", "district", or "block".',
        },
        metric: {
          type: Type.STRING,
          description:
            'Metric to rank by: "deepest_avg_wl", "shallowest_avg_wl", "critical_over_20m_pct", "highest_decadal_fall_pct", "highest_decadal_rise_pct", or "station_count".',
        },
        state: {
          type: Type.STRING,
          description: 'Optional parent State/UT filter when ranking districts or blocks.',
        },
        district: {
          type: Type.STRING,
          description: 'Optional parent District filter when ranking blocks.',
        },
        limit: {
          type: Type.INTEGER,
          description: 'Maximum number of ranked entities to return (default 8, max 20).',
        },
      },
      required: ['level', 'metric'],
    },
  },
  {
    name: 'inspect_station_profile',
    description:
      'Searches for a specific observation well / monitoring station by well ID, location/village name, or block and returns its complete hydrogeological profile, coordinates, aquifer, latest water level vs Block/District/State averages, trend slope (m/yr), and time-series history.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'Well ID, village/location name, or partial text to match a monitoring station.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'apply_workspace_filters',
    description:
      'Actively updates the application UI filter dropdowns (State, District, Block, Observation Well, Aquifer) so all tables, KPI cards, charts, and GIS maps immediately focus on the requested area. Pass "ALL" to reset a filter.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        state: {
          type: Type.STRING,
          description: 'State/UT name or "ALL" to reset.',
        },
        district: {
          type: Type.STRING,
          description: 'District name or "ALL" to reset.',
        },
        block: {
          type: Type.STRING,
          description: 'Block/Taluk name or "ALL" to reset.',
        },
        location: {
          type: Type.STRING,
          description: 'Observation well / location name or "ALL".',
        },
        aquifer: {
          type: Type.STRING,
          description: 'Aquifer filter: "ALL", "UNCONFINED", or "CONFINED".',
        },
      },
    },
  },
  {
    name: 'navigate_to_tab',
    description:
      'Switches the active workspace tab in the Groundwater Level Analysis Interface.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        tab: {
          type: Type.STRING,
          description:
            'Target tab ID: "kpi" (KPI Analysis), "table" (Decadal Fluctuation), "seasonal" (Seasonal Fluctuation), "distribution" (Depth to Water), "availability" (Data Availability), "validation" (Validation), "matrix" (Matrix), "map" (GIS Mapping), "charts" (Charts), "location" (Well Profile), "summary" (Automated Summary), or "methodology" (Methodology).',
        },
      },
      required: ['tab'],
    },
  },
  {
    name: 'toggle_theme',
    description: 'Switches the GUI theme between Glossy Light HD and Obsidian Black HD.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        mode: {
          type: Type.STRING,
          description: 'Target theme mode: "dark" (Obsidian Black HD) or "light" (Glossy Light HD).',
        },
      },
      required: ['mode'],
    },
  },
];

function buildSystemInstruction(workspaceContext: Record<string, unknown> | undefined): string {
  const ctxJson = workspaceContext ? JSON.stringify(workspaceContext) : '{}';
  return [
    'You are the CGWB Hydrogeology AI Agent inside the Groundwater Data Analysis Interface.',
    'Role: Senior hydrogeologist & fast interactive analyst who queries the live dataset and controls the workspace via tools.',
    '',
    'HYDROGEOLOGY CONVENTIONS (CGWB):',
    '- Units: metres below ground level (m bgl). Smaller = shallower (better); Larger = deeper (worse).',
    '- RISE (+): baseline - current > 0 (shallower). FALL (-): baseline - current < 0 (deeper).',
    '- Depth Bands: 0–2m (very shallow), 2–5m (shallow), 5–10m (moderate), 10–20m (mod. deep), 20–40m (deep/stressed), >40m (critical).',
    '',
    'SPEED & ACCURACY RULES:',
    '1. If `activeScopeStats` in CURRENT WORKSPACE SNAPSHOT already answers the user\'s question about the current scope, answer DIRECTLY without unnecessary tool calls!',
    '2. When deeper regional stats, rankings, specific wells, or UI changes are needed, call ALL needed tools together in ONE parallel turn rather than sequentially.',
    '3. Never fabricate numbers. If `totalWells === 0`, invite the user to upload a CSV/Excel file while still answering general hydrogeology questions.',
    '4. Give concise, structured Markdown answers with exact units (`m bgl`, `m`, `%`) and brief practical recharge advice when diagnosing declining zones. Match English or Hindi/Hinglish to the user.',
    '',
    `CURRENT WORKSPACE SNAPSHOT: ${ctxJson}`,
  ].join('\n');
}

function resolveGeminiApiKey(): string | null {
  const raw = process.env.GEMINI_API_KEY;
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^['"]+|['"]+$/g, '').trim();
  if (
    !cleaned ||
    /^(MY_GEMINI_API_KEY|YOUR_GEMINI_API_KEY|YOUR_API_KEY|REPLACE_ME|PLACEHOLDER)$/i.test(cleaned)
  ) {
    return null;
  }
  return cleaned;
}

let cachedGenAIKey: string | null = null;
let cachedGenAIClient: GoogleGenAI | null = null;

function getGenAIClient(): GoogleGenAI | null {
  const apiKey = resolveGeminiApiKey();
  if (!apiKey) {
    return null;
  }
  if (cachedGenAIClient && cachedGenAIKey === apiKey) {
    return cachedGenAIClient;
  }
  cachedGenAIKey = apiKey;
  cachedGenAIClient = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  return cachedGenAIClient;
}

async function generateWithRetry(
  ai: GoogleGenAI,
  contents: Content[],
  systemInstruction: string,
  maxAttempts = 2
) {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await ai.models.generateContent({
        model: MODEL_NAME,
        contents,
        config: {
          systemInstruction,
          thinkingConfig: {
            thinkingLevel: ThinkingLevel.LOW,
          },
          tools: [{ functionDeclarations: AGENT_TOOLS }],
        },
      });
    } catch (err: unknown) {
      lastError = err;
      const status =
        typeof err === 'object' && err !== null && 'status' in err
          ? Number((err as { status?: unknown }).status)
          : 0;
      const isTransient = status === 500 || status === 502 || status === 503 || status === 504;
      if (!isTransient || attempt === maxAttempts) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
    }
  }
  throw lastError;
}

interface MusicTrack {
  videoId: string;
  title: string;
  author: string;
  thumbnail: string;
  url: string;
}

const MUSIC_CACHE = new Map<string, { fetchedAt: number; tracks: MusicTrack[] }>();
const MUSIC_CACHE_TTL_MS = 20 * 60 * 1000;

function extractYouTubeVideoId(input: string): string | null {
  const trimmed = input.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;
  const patterns = [
    /[?&]v=([a-zA-Z0-9_-]{11})/,
    /youtu\.be\/([a-zA-Z0-9_-]{11})/,
    /youtube\.com\/embed\/([a-zA-Z0-9_-]{11})/,
    /youtube\.com\/shorts\/([a-zA-Z0-9_-]{11})/,
  ];
  for (const re of patterns) {
    const m = trimmed.match(re);
    if (m && m[1]) return m[1];
  }
  return null;
}

async function fetchYouTubeOEmbed(videoId: string): Promise<MusicTrack | null> {
  try {
    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`;
    const resp = await fetch(oembedUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as {
      title?: string;
      author_name?: string;
      thumbnail_url?: string;
    };
    if (!data?.title) return null;
    return {
      videoId,
      title: data.title,
      author: data.author_name || 'YouTube Music',
      thumbnail: data.thumbnail_url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      url: watchUrl,
    };
  } catch {
    return null;
  }
}

async function discoverYouTubeMusicTracks(query: string, maxTracks = 10): Promise<MusicTrack[]> {
  const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
  const resp = await fetch(searchUrl, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      'Accept-Language': 'en-IN,en;q=0.9',
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) {
    throw new Error(`YouTube search returned HTTP ${resp.status}`);
  }
  const html = await resp.text();
  const idMatches = html.matchAll(/"videoId":"([a-zA-Z0-9_-]{11})"/g);
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const m of idMatches) {
    const id = m[1];
    if (id && !seen.has(id)) {
      seen.add(id);
      uniqueIds.push(id);
      if (uniqueIds.length >= 16) break;
    }
  }

  const verified = await Promise.all(uniqueIds.map((id) => fetchYouTubeOEmbed(id)));
  const tracks: MusicTrack[] = [];
  for (const item of verified) {
    if (item) {
      tracks.push(item);
      if (tracks.length >= maxTracks) break;
    }
  }
  return tracks;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '4mb' }));

  app.get('/api/agent/health', (_req: Request, res: Response) => {
    const hasKey = Boolean(resolveGeminiApiKey());
    res.json({ ok: true, model: MODEL_NAME, configured: hasKey });
  });

  app.get('/api/music/trending', async (req: Request, res: Response) => {
    try {
      const category = String(req.query.category || 'india').toLowerCase();
      const customQuery = String(req.query.q || '').trim();
      const forceRefresh = req.query.refresh === '1';

      const currentYear = new Date().getFullYear();
      const queryMap: Record<string, string> = {
        india: `trending hindi songs india official audio music ${currentYear}`,
        global: `trending top global pop songs official music ${currentYear}`,
        lofi: `lofi chill instrumental study focus music beats`,
        instrumental: `indian classical flute sitar calm instrumental focus music`,
      };

      const resolvedQuery =
        category === 'custom' && customQuery
          ? `${customQuery} official music`
          : queryMap[category] || queryMap.india;

      const cacheKey = `${category}::${resolvedQuery.toLowerCase()}`;
      const cached = MUSIC_CACHE.get(cacheKey);
      if (!forceRefresh && cached && Date.now() - cached.fetchedAt < MUSIC_CACHE_TTL_MS) {
        res.json({ category, query: resolvedQuery, cached: true, tracks: cached.tracks });
        return;
      }

      const tracks = await discoverYouTubeMusicTracks(resolvedQuery, 10);
      if (tracks.length > 0) {
        MUSIC_CACHE.set(cacheKey, { fetchedAt: Date.now(), tracks });
      }
      res.json({ category, query: resolvedQuery, cached: false, tracks });
    } catch (err: unknown) {
      console.error('[Music /api/music/trending error]', err);
      const msg = err instanceof Error ? err.message : 'Unable to fetch trending YouTube tracks.';
      res.status(502).json({ error: msg, tracks: [] });
    }
  });

  app.get('/api/music/resolve', async (req: Request, res: Response) => {
    try {
      const rawUrl = String(req.query.url || '').trim();
      const videoId = extractYouTubeVideoId(rawUrl);
      if (!videoId) {
        res.status(400).json({ error: 'Please enter a valid YouTube link or 11-character video ID.' });
        return;
      }
      const track = await fetchYouTubeOEmbed(videoId);
      if (!track) {
        res.status(404).json({ error: 'This YouTube video could not be verified or does not allow embedding.' });
        return;
      }
      res.json({ track });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Could not resolve YouTube video.';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/agent/chat', async (req: Request, res: Response) => {
    try {
      const ai = getGenAIClient();
      if (!ai) {
        res.status(500).json({
          error:
            'Gemini API key is not configured on the server. Please configure GEMINI_API_KEY in Settings > Secrets.',
        });
        return;
      }

      const body = req.body as {
        contents?: Content[];
        workspaceContext?: Record<string, unknown>;
      };

      if (!Array.isArray(body?.contents) || body.contents.length === 0) {
        res.status(400).json({ error: 'Request must include a non-empty conversation contents array.' });
        return;
      }

      const systemInstruction = buildSystemInstruction(body.workspaceContext);
      const response = await generateWithRetry(ai, body.contents, systemInstruction);

      const candidateContent = response.candidates?.[0]?.content ?? null;
      const functionCalls = response.functionCalls ?? [];
      const text = response.text ?? '';

      res.json({
        text,
        functionCalls,
        modelContent: candidateContent,
      });
    } catch (err: unknown) {
      const status =
        typeof err === 'object' && err !== null && 'status' in err
          ? Number((err as { status?: unknown }).status)
          : 500;
      const rawMessage = err instanceof Error ? err.message : 'Unexpected server error calling Gemini API.';
      const isInvalidKey =
        (status === 400 || status === 401) && /API_KEY_INVALID|API key not valid/i.test(rawMessage);
      const isPermissionDenied = status === 403 || /PERMISSION_DENIED/i.test(rawMessage);
      const isRateLimited = status === 429 || /RESOURCE_EXHAUSTED/i.test(rawMessage);

      let friendlyMessage = rawMessage;
      if (isInvalidKey) {
        friendlyMessage =
          'The configured Gemini API key is invalid. Please verify or select a valid GEMINI_API_KEY in Settings > Secrets.';
        console.warn('[HydroAgent /api/agent/chat] Gemini API key rejected (API_KEY_INVALID).');
      } else if (isPermissionDenied) {
        friendlyMessage =
          'Permission denied by the Gemini API. Please check your GEMINI_API_KEY in Settings > Secrets.';
        console.warn('[HydroAgent /api/agent/chat] Gemini API permission denied (403).');
      } else if (isRateLimited) {
        friendlyMessage =
          'Rate limit or quota reached on the Gemini API. Please wait a moment and try again, or select a billing-enabled key in Settings > Secrets.';
        console.warn('[HydroAgent /api/agent/chat] Gemini API quota/rate limit reached (429).');
      } else {
        console.error('[HydroAgent /api/agent/chat error]', err);
      }

      res.status(status >= 400 && status < 600 ? status : 500).json({
        error: friendlyMessage,
      });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Groundwater Level Analysis server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
