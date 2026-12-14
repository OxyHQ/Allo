/**
 * allo.you's document origin (Bloom ADR 0013; `services/web/edgeDocuments.ts` says what each page is). The web app's
 * Worker asks this API for every address of allo.you that is no file of its build, with `X-Bloom-Document: parts`;
 * only such a request is answered here, before anything else of the API (its session, its limits, the health check
 * at `/`), so no route of the API is reachable through allo.you. A request without the header goes on untouched.
 *
 * - `/ch/<handle>`, `/ch/<handle>/<postId>`: a live standard channel's page and a post's (the public reads of
 *   `publicChannelService`); 404 for a private or missing one, 410 for a deleted one.
 * - `/`: the home page. `/robots.txt` and `/sitemap.xml`: text and XML, which the Worker relays.
 * - Anything else: a screen of the app (`document: "app"`, `noindex`), whose status is the app's routes'.
 *
 * A page is public for a minute at the edge (served stale while it is asked again, and for a day while this API
 * fails); a 404 or 410 for a minute.
 */
import type { Request, RequestHandler, Response } from 'express';
import type { Channel } from '@allo/shared-types';
import { AlloHttpError } from '../utils/httpErrors';
import { discover } from '../services/channels/channelService';
import { publicPost, publicPosts } from '../services/channels/publicChannelService';
import {
  BLOOM_DOCUMENT_CONTENT_TYPE,
  BLOOM_DOCUMENT_HEADER,
  CURSOR,
  type EdgeDocument,
  appDocument,
  channelDocument,
  homeDocument,
  matchChannelPath,
  postDocument,
  sitemapXml,
  statusDocument,
} from '../services/web/edgeDocuments';
import { robotsTxt } from '../services/web/robots';

const PAGE_CACHE =
  'public, max-age=0, s-maxage=60, stale-while-revalidate=300, stale-if-error=86400';
const MISSING_CACHE = 'public, max-age=0, s-maxage=60';
/** Posts on a channel's page, as the Expo app's Worker asked for them. */
const CHANNEL_PAGE_POSTS = 20;
/** The most channels the sitemap lists (one file holds 50,000 addresses). */
const SITEMAP_CHANNELS = 10_000;
const SITEMAP_PAGE = 100;

/** The reads a page needs, replaceable in tests. */
export interface WebDocumentReads {
  posts: typeof publicPosts;
  post: typeof publicPost;
  channels: (
    cursor: string | undefined,
  ) => Promise<{ items: Channel[]; nextCursor: string | null }>;
}

const defaultReads: WebDocumentReads = {
  posts: publicPosts,
  post: publicPost,
  channels: (cursor) => discover(null, { cursor, limit: SITEMAP_PAGE }),
};

export function wantsDocumentParts(req: Request): boolean {
  return req.get(BLOOM_DOCUMENT_HEADER)?.trim().toLowerCase() === 'parts';
}

function send(
  res: Response,
  status: number,
  doc: EdgeDocument,
  cache: string,
  robots?: string,
): void {
  res.status(status);
  res.setHeader('Content-Type', BLOOM_DOCUMENT_CONTENT_TYPE);
  res.setHeader('Cache-Control', cache);
  res.vary(BLOOM_DOCUMENT_HEADER);
  if (robots) res.setHeader('X-Robots-Tag', robots);
  res.send(JSON.stringify(doc));
}

function sendText(res: Response, type: string, body: string): void {
  res.status(200);
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=3600, stale-if-error=86400');
  res.send(body);
}

/** A channel read's refusal as the page's status: `gone` is 410, anything else that says "not here" is 404. */
function missing(error: unknown): 404 | 410 | null {
  if (!(error instanceof AlloHttpError)) return null;
  if (error.code === 'gone') return 410;
  if (error.code === 'not_found' || error.code === 'validation_failed') return 404;
  return null;
}

async function allChannels(reads: WebDocumentReads): Promise<Channel[]> {
  const out: Channel[] = [];
  let cursor: string | undefined;
  while (out.length < SITEMAP_CHANNELS) {
    const page = await reads.channels(cursor);
    out.push(...page.items);
    if (!page.nextCursor || page.items.length === 0) break;
    cursor = page.nextCursor;
  }
  return out.slice(0, SITEMAP_CHANNELS);
}

export function createWebDocumentRoutes(reads: WebDocumentReads = defaultReads): RequestHandler {
  return async (req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || !wantsDocumentParts(req)) {
      next();
      return;
    }
    try {
      const path = req.path;
      if (path === '/robots.txt') {
        // The same address without the header is api.allo.you's own file (`app.ts`).
        res.vary(BLOOM_DOCUMENT_HEADER);
        sendText(res, 'text/plain; charset=utf-8', robotsTxt());
        return;
      }
      if (path === '/sitemap.xml') {
        sendText(res, 'application/xml; charset=utf-8', sitemapXml(await allChannels(reads)));
        return;
      }
      if (path === '/') {
        send(res, 200, homeDocument(), PAGE_CACHE);
        return;
      }
      const channel = matchChannelPath(path);
      if (path.startsWith('/ch/') && !channel) {
        send(res, 404, statusDocument(404, path), MISSING_CACHE, 'noindex');
        return;
      }
      if (channel) {
        try {
          if (channel.postId) {
            const { channel: found, post } = await reads.post(channel.handle, channel.postId);
            send(res, 200, postDocument(found, post), PAGE_CACHE);
          } else {
            const raw = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
            const cursor = raw && CURSOR.test(raw) ? raw : undefined;
            const page = await reads.posts(channel.handle, { cursor, limit: CHANNEL_PAGE_POSTS });
            send(res, 200, channelDocument(page.channel, page.items, page.nextCursor), PAGE_CACHE);
          }
        } catch (error) {
          const status = missing(error);
          if (!status) throw error;
          send(res, status, statusDocument(status, path), MISSING_CACHE, 'noindex');
        }
        return;
      }
      send(res, 200, appDocument(), 'no-store', 'noindex');
    } catch (error) {
      next(error);
    }
  };
}
