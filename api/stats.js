import { overview } from '../lib/overview.js';
import { kv } from '@vercel/kv';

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
    if (Date.now() < quotaRetryAt) return unavailable();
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
    if (!project) {
      const day = now.toISOString().slice(0, 10);
      if (!snapshot || snapshot.day !== day || snapshot.expires <= Date.now()) {
        const pending = overview(now).then(data => JSON.stringify(data));
        snapshot = { day, expires: Date.now() + 300000, pending };
        pending.catch(() => {
          if (snapshot?.pending === pending) snapshot = null;
        });
      }
      return new Response(await snapshot.pending, { headers });
    }

    // Detailed stats for a single project
    const days = recentKeys(now, 30, 86400000, 10);
    const hours = recentKeys(now, 48, 3600000, 13);
    const [pvData, dailyData, hourlyData, pages, refs, geo, device, lang] = await Promise.all([
      kv.hgetall(`pv:${project}`) || {},
      kv.hmget(`pv:${project}:daily`, ...days),
      kv.hmget(`pv:${project}:hourly`, ...hours),
      kv.hgetall(`pages:${project}`) || {},
      kv.hgetall(`ref:${project}`) || {},
      kv.hgetall(`geo:${project}`) || {},
      kv.hgetall(`device:${project}`) || {},
      kv.hgetall(`lang:${project}`) || {},
    ]);

    const daily = days.map(date => ({ date, views: Number(dailyData?.[date] || 0) }));
    const hourly = hours.map(hour => ({ hour, views: Number(hourlyData?.[hour] || 0) }));

    // Sort pages/refs/geo by count descending
    const sortObj = (obj) => Object.entries(obj || {})
      .map(([k, v]) => ({ name: k, count: Number(v) }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 20);

    const today = days[days.length - 1];

    return new Response(JSON.stringify({
      project,
      total: Number((pvData || {}).total || 0),
      today: Number((dailyData || {})[today] || 0),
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
