import { createClient } from '@vercel/kv';

// Keep numeric project names and dimension labels intact. Never retry quota failures.
export const reader = createClient({
  url: process.env.KV_REST_API_URL,
  token: process.env.KV_REST_API_TOKEN,
  automaticDeserialization: false,
  enableAutoPipelining: false,
  retry: false,
});

export const summaryKey = 'atlas:weekly:v1';

export function weekEnding(now) {
  return Array.from({ length: 7 }, (_, i) =>
    new Date(now - (6 - i) * 86400000).toISOString().slice(0, 10)
  );
}

// Store one compact row per project. The date anchor lets inactive rows age
// out of the chart without a nightly rewrite. Existing hashes stay authoritative.
const summarize = `
  local function summarize(project, totals, daily, dates)
    local total = redis.call('HGET', totals, 'total') or '0'
    local counts = redis.call('HMGET', daily, unpack(dates))
    for i = 1, 7 do counts[i] = counts[i] or '0' end
    local row = dates[7] .. '|' .. total .. '|' .. table.concat(counts, '|')
    redis.call('HSET', KEYS[1], project, row)
    return row
  end
`;

export const recordView = summarize + `
  local project = ARGV[1]
  local dates = {unpack(ARGV, 2, 8)}
  redis.call('SADD', KEYS[2], project)
  redis.call('HINCRBY', KEYS[3], 'total', 1)
  redis.call('HINCRBY', KEYS[4], dates[7], 1)
  redis.call('HINCRBY', KEYS[5], dates[7], 1)
  for i = 6, #KEYS do
    local field = ARGV[i + 3]
    if field ~= '' then redis.call('HINCRBY', KEYS[i], field, 1) end
  end
  summarize(project, KEYS[3], KEYS[4], dates)
  return 1
`;

// Fill only missing rows, in bounded batches. Re-read the source hashes
// inside the script so a concurrent pageview cannot be overwritten by old data.
const backfill = summarize + `
  local dates = {unpack(ARGV, 1, 7)}
  local rows = {}
  for i = 8, #ARGV do
    local offset = (i - 8) * 2
    rows[#rows + 1] = summarize(ARGV[i], KEYS[offset + 2], KEYS[offset + 3], dates)
  end
  return rows
`;

export async function overview(now) {
  const dates = weekEnding(now);
  // Read membership, materialized rows and daily counts at the same instant.
  const [names, saved, global] = await reader.eval(`
    return {
      redis.call('SMEMBERS', KEYS[1]),
      redis.call('HGETALL', KEYS[2]),
      redis.call('HMGET', KEYS[3], unpack(ARGV))
    }
  `, ['projects', summaryKey, 'pv:global:daily'], dates);
  const rows = new Map();
  for (let i = 0; i < saved.length; i += 2) rows.set(saved[i], saved[i + 1]);
  const missing = names.filter(name => !rows.has(name));
  for (let i = 0; i < missing.length; i += 64) {
    const batch = missing.slice(i, i + 64);
    const keys = batch.flatMap(name => [`pv:${name}`, `pv:${name}:daily`]);
    const values = await reader.eval(backfill, [summaryKey, ...keys], [...dates, ...batch]);
    batch.forEach((name, index) => rows.set(name, values[index]));
  }

  const projects = names.map(project => {
    const [end, total, ...counts] = rows.get(project).split('|');
    const offset = (Date.parse(dates[6]) - Date.parse(end)) / 86400000;
    const last7 = dates.map((date, index) => ({ date, views: Number(counts[index + offset] || 0) }));
    return { project, total: Number(total), today: last7[6].views, yesterday: last7[5].views, last7 };
  });
  projects.sort((a, b) => b.total - a.total);
  const globalDaily = dates.map((date, i) => ({ date, views: Number(global[i] || 0) }));
  return { projects, globalDaily, totalProjects: projects.length, asOf: now.toISOString() };
}
