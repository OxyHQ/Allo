import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'bun:test';
import type { Channel, ChannelPost } from '@allo/shared-types';
import { createWebDocumentRoutes, type WebDocumentReads } from '../../routes/webDocuments';
import { AlloHttpError, notFound } from '../../utils/httpErrors';

// allo.you's pages as the web app's Worker asks for them (Bloom ADR 0013): a public channel and a post are real
// pages (title, description, canonical, Open Graph, JSON-LD, the posts in the HTML), a private or missing one is a
// 404 and a deleted one a 410, every other screen is the app's and `noindex`, and nothing of the API answers
// through this door. Over fake reads: the reads themselves are channels.realdb.test.ts's.

const channel: Channel = {
  id: 'ch_1',
  handle: 'oxynews',
  name: 'Oxy <News>',
  description: 'What Oxy ships, every week. https://oxy.so/news',
  avatarUrl: 'https://cloud.oxy.so/a.png',
  kind: 'standard',
  ownerAccountId: '6a2f851751b784a86fd0e000',
  followerCount: 1234,
  state: 'live',
  lastPostAt: '2026-12-10T10:00:00.000Z',
  createdAt: '2026-11-01T10:00:00.000Z',
  url: 'https://allo.you/ch/oxynews',
};

const post: ChannelPost = {
  id: 'post_12345678',
  channelId: 'ch_1',
  text: 'Allo is on Bloom now. </script><script>alert(1)</script>',
  media: [
    {
      kind: 'image',
      url: 'https://cloud.oxy.so/p.png',
      mime: 'image/png',
      width: 800,
      height: 600,
    },
  ],
  publishedAt: '2026-12-10T10:00:00.000Z',
  editedAt: null,
  state: 'live',
  reactions: [{ emoji: '🎉', count: 3 }],
  myReaction: null,
  url: 'https://allo.you/ch/oxynews/post_12345678',
};

const reads: WebDocumentReads = {
  async posts(handle) {
    if (handle === 'oxynews') return { channel, items: [post], nextCursor: 'next_1' };
    if (handle === 'deleted') throw new AlloHttpError('gone', 'This channel was deleted');
    throw notFound('Channel not found');
  },
  async post(handle, postId) {
    if (handle === 'oxynews' && postId === post.id) return { channel, post };
    if (postId === 'gonepost_1') throw new AlloHttpError('gone', 'This post was deleted');
    throw notFound('Post not found');
  },
  async channels(cursor) {
    return cursor
      ? {
          items: [
            { ...channel, handle: 'second', url: 'https://allo.you/ch/second', lastPostAt: null },
          ],
          nextCursor: null,
        }
      : { items: [channel], nextCursor: 'more' };
  },
};

function app() {
  const server = express();
  server.use(createWebDocumentRoutes(reads));
  server.use((_req, res) => res.status(418).json({ api: true }));
  return server;
}

const parts = (path: string) => request(app()).get(path).set('X-Bloom-Document', 'parts');

describe('allo.you document origin', () => {
  it('answers a public channel as a page: head, JSON-LD, the posts, cached at the edge', async () => {
    const res = await parts('/ch/OxyNews');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/vnd.bloom.document+json');
    expect(res.headers['cache-control']).toContain('s-maxage=60');
    expect(res.headers.vary).toContain('X-Bloom-Document');
    const doc = JSON.parse(res.text);
    expect(doc.document).toBe('page');
    expect(doc.lang).toBe('en');
    expect(doc.head).toContain(
      '<title data-bloom-head="server">Oxy &lt;News&gt; (@oxynews) · Allo channel</title>',
    );
    expect(doc.head).toContain(
      '<link rel="canonical" href="https://allo.you/ch/oxynews" data-bloom-head="server">',
    );
    expect(doc.head).toContain('property="og:image" content="https://cloud.oxy.so/a.png"');
    expect(doc.head).toContain('"@type":"ProfilePage"');
    expect(doc.head).not.toContain('noindex');
    expect(doc.body).toContain('<main data-allo-page>');
    expect(doc.body).toContain('Allo is on Bloom now. &lt;/script&gt;');
    expect(doc.body).toContain('href="https://allo.you/ch/oxynews?cursor=next_1" rel="next"');
    expect(doc.body).toContain('<a href="https://oxy.so/news" rel="nofollow ugc noopener">');
  });

  it('answers a post as an article, its text escaped in the JSON-LD', async () => {
    const doc = JSON.parse((await parts(`/ch/oxynews/${post.id}`)).text);
    expect(doc.head).toContain('"@type":"SocialMediaPosting"');
    expect(doc.head).toContain('href="https://allo.you/ch/oxynews/post_12345678"');
    expect(doc.head).not.toContain('</script><script>alert(1)');
    expect(doc.head).toContain('\\u003c/script>');
  });

  it('a private or missing channel is a 404 and a deleted one a 410, both noindex', async () => {
    const missing = await parts('/ch/secretclub');
    expect(missing.status).toBe(404);
    expect(missing.headers['x-robots-tag']).toBe('noindex');
    expect(JSON.parse(missing.text).head).toContain('content="noindex"');
    expect((await parts('/ch/deleted')).status).toBe(410);
    expect((await parts('/ch/oxynews/gonepost_1')).status).toBe(410);
    expect((await parts('/ch/oxynews/nopost_999')).status).toBe(404);
    expect((await parts('/ch/NO!')).status).toBe(404);
  });

  it('the home is a page, every other screen the app noindex, and no API route answers through it', async () => {
    const home = JSON.parse((await parts('/')).text);
    expect(home.document).toBe('page');
    expect(home.head).toContain('<link rel="canonical" href="https://allo.you/"');
    const screen = await parts('/api/profile/settings/me');
    expect(screen.status).toBe(200);
    expect(JSON.parse(screen.text).document).toBe('app');
    expect(screen.headers['x-robots-tag']).toBe('noindex');
  });

  it('the home page carries the ecosystem footer as plain anchors: Mention and Built by Oxy, once each, no nofollow', async () => {
    const home = JSON.parse((await parts('/')).text);
    const anchors = [...String(home.body).matchAll(/<a\b[^>]*>[^<]*<\/a>/g)].map((m) => m[0]);
    const footer = anchors.filter((anchor) => {
      const href = /href="([^"]*)"/.exec(anchor)?.[1];
      return href === 'https://mention.org/' || href === 'https://oxy.so/';
    });
    expect(footer).toEqual([
      '<a href="https://mention.org/">Mention</a>',
      '<a href="https://oxy.so/">Built by Oxy</a>',
    ]);
    expect(home.body).not.toContain('nofollow');
    expect(home.body).toMatch(
      /<footer>[\s\S]*<a href="https:\/\/oxy\.so\/">Built by Oxy<\/a>[\s\S]*<\/footer>/,
    );
  });

  it('robots.txt and the sitemap list the home and every public channel', async () => {
    const robots = await parts('/robots.txt');
    expect(robots.text).toContain('Allow: /ch/');
    expect(robots.text).toContain('Sitemap: https://allo.you/sitemap.xml');
    // One `*` group, and Google-Extended the one training crawler let in.
    expect(robots.text.match(/^User-agent: \*$/gm)).toHaveLength(1);
    expect(robots.text).toContain(
      'Content-Signal: search=yes,ai-train=no,use=reference\nAllow: /\n',
    );
    expect(robots.text).toContain('User-agent: Google-Extended\nAllow: /\n');
    expect(robots.text).toContain('User-agent: GPTBot\nDisallow: /\n');
    expect(robots.text.match(/^User-agent: Google-Extended$/gm)).toHaveLength(1);
    expect(robots.text).not.toMatch(/Baiduspider|PetalBot/);
    const sitemap = await parts('/sitemap.xml');
    expect(sitemap.headers['content-type']).toContain('application/xml');
    expect(sitemap.text).toContain('<loc>https://allo.you/</loc>');
    expect(sitemap.text).toContain('<loc>https://allo.you/ch/oxynews</loc>');
    expect(sitemap.text).toContain('<lastmod>2026-12-10</lastmod>');
    expect(sitemap.text).toContain('<loc>https://allo.you/ch/second</loc>');
  });

  it('a request without the header is not this route’s', async () => {
    const res = await request(app()).get('/ch/oxynews');
    expect(res.status).toBe(418);
  });
});
