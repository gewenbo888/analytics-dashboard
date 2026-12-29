import { overview, reader, weekEnding } from '../lib/overview.js';
import { BASELINE_PROJECTS } from '../lib/fallback-stats.js';
import { getCache } from '@vercel/functions';

export const config = { runtime: 'edge' };

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function recentKeys(now, count, interval, length) {
  return Array.from({ length: count }, (_, i) =>
    new Date(now - (count - 1 - i) * interval).toISOString().slice(0, length)
  );
}

let snapshot;
let quotaRetryAt = 0;
let lastGood;
const cache = getCache();
const cacheKey = 'atlas-overview-v2';

function fallbackOverview(now) {
  const dates = weekEnding(now);
  const zero7 = dates.map(date => ({ date, views: 0 }));
  const projects = BASELINE_PROJECTS.map(([project, total]) => ({
    project,
    total,
    today: 0,
    yesterday: 0,
    last7: zero7,
  }));
  return {
    projects,
    globalDaily: zero7,
    totalProjects: projects.length,
    asOf: now.toISOString(),
    stale: true,
    fallback: true,
  };
}

async function refresh(now, day) {
  // Runtime Cache is optional. A cold instance can reuse a regional snapshot.
  const saved = await cache.get(cacheKey).catch(() => null);
  if (saved?.projects?.length && saved.asOf?.startsWith(day)) {
    if (!lastGood || saved.asOf > lastGood.asOf) lastGood = saved;
    if (now - Date.parse(saved.asOf) < 900000) return saved;
  }
  try {
    const data = await overview(now);
    if (!data.projects.length) throw new Error('Empty overview');
    lastGood = data;
    await cache.set(cacheKey, data, { ttl: 86400 }).catch(() => {});
    return data;
  } catch (error) {
    const isQuota = /max requests limit exceeded/i.test(error?.message || '');
    if (isQuota) quotaRetryAt = Date.now() + 300000;
    else console.error('Stats refresh fallback:', error);
    if (lastGood?.projects?.length) return { ...lastGood, stale: true };
    if (saved?.projects?.length) return { ...saved, stale: true };
    return fallbackOverview(now);
  }
}

function cachedOverview(data, headers) {
  if (data.stale) {
    headers['Cache-Control'] = 'no-store';
    delete headers['Vercel-CDN-Cache-Control'];
  }
  return Response.json(data, { headers });
}

function unavailable() {
  return Response.json({ error: 'Statistics temporarily unavailable' }, {
    status: 503,
    headers: { ...CORS, 'Cache-Control': 'no-store', 'Retry-After': '300' },
  });
}

export default async function handler(req) {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS });
  }

  const url = new URL(req.url);
  const project = url.searchParams.get('project');
  const authHeader = url.searchParams.get('key');

  // Simple auth check — set ANALYTICS_KEY env var to protect dashboard
  const expectedKey = process.env.ANALYTICS_KEY;
  if (expectedKey && authHeader !== expectedKey) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
  }

  try {

    const now = new Date();
    const publicRequest = !expectedKey && !url.searchParams.has('key');
    const headers = {
      ...CORS,
      'Content-Type': 'application/json',
      'Cache-Control': publicRequest ? 'public, max-age=30' : 'private, no-store',
    };
    if (publicRequest) {
      const seconds = Math.max(1, Math.min(project ? 300 : 900, 86400 - Math.floor(now.getTime() / 1000) % 86400));
      headers['Vercel-CDN-Cache-Control'] = 'public, s-maxage=' + seconds;
    }
    if (Date.now() < quotaRetryAt) {
      if (!project) {
        const base = lastGood?.projects?.length ? lastGood : fallbackOverview(now);
        return cachedOverview({ ...base, stale: true }, headers);
      }
      return unavailable();
    }
    if (!project) {
      const day = now.toISOString().slice(0, 10);
      if (!snapshot || snapshot.day !== day || snapshot.expires <= Date.now()) {
        const pending = refresh(now, day);
        snapshot = { day, expires: Date.now() + 900000, pending };
        pending.catch(() => {
          if (snapshot?.pending === pending) snapshot = null;
        });
      }
      return cachedOverview(await snapshot.pending, headers);
    }

    // Detailed stats for a single project
    const days = recentKeys(now, 30, 86400000, 10);
    const hours = recentKeys(now, 48, 3600000, 13);
    // Read all dimensions in one round trip, with keys passed separately.
    const [total, dailyData, hourlyData, pages, refs, geo, device, lang] = await reader.eval(`
      local result = {
        redis.call('HGET', KEYS[1], 'total') or '0',
        redis.call('HMGET', KEYS[2], unpack(ARGV, 1, 30)),
        redis.call('HMGET', KEYS[3], unpack(ARGV, 31))
      }
      for i = 4, #KEYS do result[i] = redis.call('HGETALL', KEYS[i]) end
      return result
    `, [
      `pv:${project}`, `pv:${project}:daily`, `pv:${project}:hourly`,
      `pages:${project}`, `ref:${project}`, `geo:${project}`, `device:${project}`, `lang:${project}`,
    ], [...days, ...hours]);

    const daily = days.map((date, i) => ({ date, views: Number(dailyData[i] || 0) }));
    const hourly = hours.map((hour, i) => ({ hour, views: Number(hourlyData[i] || 0) }));
    function sortObj(fields) {
      const entries = [];
      for (let i = 0; i < fields.length; i += 2) {
        entries.push({ name: fields[i], count: Number(fields[i + 1]) });
      }
      return entries.sort((a, b) => b.count - a.count).slice(0, 20);
    }

    return new Response(JSON.stringify({
      project,
      total: Number(total),
      today: daily[daily.length - 1].views,
      daily,
      hourly,
      pages: sortObj(pages),
      referrers: sortObj(refs),
      countries: sortObj(geo),
      devices: sortObj(device),
      languages: sortObj(lang),
    }), {
      headers,
    });
  } catch (err) {
    if (/max requests limit exceeded/i.test(err.message)) quotaRetryAt = Date.now() + 300000;
    else console.error('Stats error:', err);
    return unavailable();
  }
}
