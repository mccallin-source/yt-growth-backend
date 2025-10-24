import express from 'express';
import morgan from 'morgan';
import cors from 'cors';
import dayjs from 'dayjs';
import 'dotenv/config';
import { google } from 'googleapis';

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(morgan('dev'));

const youtube = google.youtube({ version: 'v3', auth: process.env.YT_API_KEY });

const iso = (d) => dayjs(d).toISOString();
const hoursSince = (ts) => Math.max(1, dayjs().diff(dayjs(ts), 'hour', true));

function parseISODurationToSeconds(isoDur = 'PT0S') {
  // Handles formats like PT#M#S, PT#S, PT#M
  const m = /PT(?:(\d+)M)?(?:(\d+)S)?/.exec(isoDur) || [];
  const min = parseInt(m[1] || '0', 10);
  const sec = parseInt(m[2] || '0', 10);
  return min * 60 + sec;
}

// Health
app.get('/health', (_req, res) => res.json({ ok: true, time: new Date().toISOString() }));

/**
 * GET /search/shorts-insights?q=QUERY&region=US
 * Finds recent high-performing Shorts for a topic and ranks by views/hour (VPH).
 */
app.get('/search/shorts-insights', async (req, res) => {
  try {
    const q = (req.query.q || '').toString();
    if (!q) return res.status(400).json({ error: 'Missing q' });
    const region = (req.query.region || 'US').toString();

    const search = await youtube.search.list({
      part: 'snippet',
      q, type: 'video',
      videoDuration: 'short', // < 4 minutes; we'll filter further
      order: 'viewCount',
      publishedAfter: iso(dayjs().subtract(7, 'day')),
      maxResults: 50,
      regionCode: region
    });

    const ids = (search.data.items || [])
      .map(i => i.id?.videoId)
      .filter(Boolean);

    if (ids.length === 0) return res.json([]);

    const vids = await youtube.videos.list({
      part: 'snippet,statistics,contentDetails',
      id: ids.join(',')
    });

    const rows = (vids.data.items || [])
      .map(v => {
        const secs = parseISODurationToSeconds(v.contentDetails?.duration);
        const views = Number(v.statistics?.viewCount || 0);
        const ageHours = hoursSince(v.snippet?.publishedAt);
        const vph = Math.round(views / ageHours);
        return {
          id: v.id,
          title: v.snippet?.title,
          channelId: v.snippet?.channelId,
          channel: v.snippet?.channelTitle,
          publishedAt: v.snippet?.publishedAt,
          durationSec: secs,
          views, vph,
          url: `https://www.youtube.com/watch?v=${v.id}`
        };
      })
      .filter(x => x.durationSec <= 60)
      .sort((a,b) => b.vph - a.vph)
      .slice(0, 25);

    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'internal_error', detail: err?.message });
  }
});

/**
 * GET /channels/:id/overview
 * Basic channel info + last N uploads with simple velocity metric.
 */
app.get('/channels/:id/overview', async (req, res) => {
  try {
    const id = req.params.id;
    const ch = await youtube.channels.list({
      part: 'snippet,statistics,contentDetails',
      id
    });
    if (!ch.data.items?.length) return res.status(404).json({ error: 'channel_not_found' });
    const item = ch.data.items[0];

    // Fetch uploads playlist to get recent videos
    const uploadsPlaylist = item.contentDetails?.relatedPlaylists?.uploads;
    let videos = [];
    if (uploadsPlaylist) {
      const pl = await google.youtube('v3').playlistItems.list({
        part: 'snippet,contentDetails',
        playlistId: uploadsPlaylist,
        maxResults: 25,
        auth: process.env.YT_API_KEY
      });
      const ids = (pl.data.items || []).map(i => i.contentDetails?.videoId).filter(Boolean);
      if (ids.length) {
        const vids = await youtube.videos.list({
          part: 'snippet,statistics,contentDetails',
          id: ids.join(',')
        });
        videos = (vids.data.items || []).map(v => {
          const views = Number(v.statistics?.viewCount || 0);
          const vph = Math.round(views / hoursSince(v.snippet?.publishedAt));
          return {
            id: v.id,
            title: v.snippet?.title,
            publishedAt: v.snippet?.publishedAt,
            views, vph,
            url: `https://www.youtube.com/watch?v=${v.id}`
          };
        }).sort((a,b)=> b.publishedAt.localeCompare(a.publishedAt));
      }
    }

    res.json({
      channel: {
        id: item.id,
        title: item.snippet?.title,
        description: item.snippet?.description,
        country: item.snippet?.country,
        publishedAt: item.snippet?.publishedAt,
        stats: item.statistics
      },
      recentVideos: videos
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'internal_error', detail: err?.message });
  }
});

/**
 * GET /keywords/opportunity?q=QUERY&region=US
 * Placeholder "opportunity score" that uses result density + top VPH.
 * (Google Trends YouTube Search can be integrated later serverside.)
 */
app.get('/keywords/opportunity', async (req, res) => {
  try {
    const q = (req.query.q || '').toString();
    if (!q) return res.status(400).json({ error: 'Missing q' });
    const region = (req.query.region || 'US').toString();

    // Use searchDensity (#results) and top VPH as quick proxies
    const search = await youtube.search.list({
      part: 'id',
      q, type: 'video',
      maxResults: 50, regionCode: region
    });
    const resultCount = (search.data.items || []).length;

    // Reuse shorts-insights logic but smaller window & fewer results
    const search2 = await youtube.search.list({
      part: 'snippet',
      q, type: 'video',
      order: 'viewCount',
      publishedAfter: iso(dayjs().subtract(14, 'day')),
      maxResults: 25,
      regionCode: region
    });
    const ids = (search2.data.items || []).map(i => i.id?.videoId).filter(Boolean);
    let topVPH = 0;
    if (ids.length) {
      const vids = await youtube.videos.list({ part: 'snippet,statistics', id: ids.join(',') });
      const vphs = (vids.data.items || []).map(v => {
        const views = Number(v.statistics?.viewCount || 0);
        return Math.round(views / hoursSince(v.snippet?.publishedAt));
      }).sort((a,b)=>b-a);
      topVPH = vphs[0] || 0;
    }

    // Naive normalization
    const demand = Math.tanh(topVPH / 2000);               // 0..~1
    const competition = Math.min(1, resultCount / 50);      // 0..1
    const score = Math.round(100 * demand * (1 - competition));

    res.json({ query: q, region, proxies: { resultCount, topVPH }, score });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'internal_error', detail: err?.message });
  }
});

const port = process.env.PORT || 8080;
app.listen(port, () => {
  console.log(`yt-growth-backend listening on http://localhost:${port}`);
});
