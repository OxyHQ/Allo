/**
 * allo.you's pages as the Bloom web app's edge Worker asks for them (Bloom ADR 0013): the app's Worker asks this API,
 * its document origin, for every address that is no file of the build, with `X-Bloom-Document: parts`, and merges
 * the answer into the build's own page. So a public channel is a real page again, as the Expo app's Worker rendered
 * it (`worker/channel.js` until 2026-12-11): its title, description, canonical, Open Graph and Twitter tags, JSON-LD,
 * its posts in the HTML for a reader with no JavaScript (and every crawler), a 404 for a private or missing channel
 * and a 410 for a deleted channel or post. The home page says what Allo is; every other screen of the app is behind
 * sign-in and `noindex`. robots.txt and the sitemap (the home and every live standard channel) are answered here too.
 *
 * Pure: these functions take the channel reads' answers and return the document; the route
 * (`routes/webDocuments.ts`) reads the data and sends them.
 */
import type { Channel, ChannelPost } from '@allo/shared-types';

export const SITE = 'https://allo.you';
export const BLOOM_DOCUMENT_HEADER = 'X-Bloom-Document';
export const BLOOM_DOCUMENT_CONTENT_TYPE = 'application/vnd.bloom.document+json; charset=utf-8';

/** What the Worker merges: the origin's page (`page`, its status the page's) or a screen of the app (`app`). */
export interface EdgeDocument {
  document: 'page' | 'app';
  head: string;
  body: string;
  lang: string;
}

const HANDLE = /^[a-z0-9_]{3,32}$/;
const POST_ID = /^[A-Za-z0-9_-]{8,64}$/;
export const CURSOR = /^[A-Za-z0-9_-]{1,200}$/;

/** `{ handle, postId }` for a channel page's path (`/ch/<handle>`, `/ch/<handle>/<postId>`), null for anything else. */
export function matchChannelPath(
  pathname: string,
): { handle: string; postId: string | null } | null {
  const m = /^\/ch\/([^/]+)(?:\/([^/]+))?\/?$/.exec(pathname);
  if (!m) return null;
  let handle: string;
  let postId: string | undefined;
  try {
    handle = decodeURIComponent(m[1] ?? '').toLowerCase();
    postId = m[2] === undefined ? undefined : decodeURIComponent(m[2]);
  } catch {
    return null;
  }
  if (!HANDLE.test(handle) || (postId !== undefined && !POST_ID.test(postId))) return null;
  return { handle, postId: postId ?? null };
}

export const html = (value: unknown): string =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  );

/** Escaped text with its http(s) links made links, and line breaks kept. */
export function richText(text: string): string {
  return html(text)
    .replace(
      /\bhttps?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g,
      (url) => `<a href="${url}" rel="nofollow ugc noopener">${url}</a>`,
    )
    .replace(/\n/g, '<br>');
}

export function excerpt(text: string | null | undefined, max = 200): string {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString('en', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });

const followers = (n: number) =>
  `${new Intl.NumberFormat('en').format(n)} ${n === 1 ? 'follower' : 'followers'}`;

/** JSON-LD as a script body: `<` escaped so no text of a post can close the element. */
const jsonLd = (value: unknown) =>
  `<script type="application/ld+json" data-bloom-head="server">${JSON.stringify(value).replace(/</g, '\\u003c')}</script>`;

/**
 * The page's first frame is for readers that run no script (and crawlers that read the HTML): a browser that runs the
 * app never paints it (the Expo app's home did the same).
 */
const FRAME_STYLE =
  '<style data-bloom-head="server">[data-allo-page]{display:none!important}</style>' +
  '<noscript><style>[data-allo-page]{display:flex!important;flex-direction:column;gap:16px;max-width:640px;margin:0 auto;padding:24px 16px;font:16px/1.5 system-ui,sans-serif}[data-allo-page] img{max-width:100%;height:auto}</style></noscript>';

interface HeadFields {
  title: string;
  description: string;
  canonical: string;
  type: 'website' | 'profile' | 'article';
  image?: string | null;
  robots?: string;
  structured?: unknown;
}

export function headHtml(f: HeadFields): string {
  const tag = (attribute: string, name: string, content: string) =>
    `<meta ${attribute}="${name}" content="${html(content)}" data-bloom-head="server">`;
  return [
    `<title data-bloom-head="server">${html(f.title)}</title>`,
    tag('name', 'description', f.description),
    f.robots ? tag('name', 'robots', f.robots) : '',
    `<link rel="canonical" href="${html(f.canonical)}" data-bloom-head="server">`,
    tag('property', 'og:site_name', 'Allo'),
    tag('property', 'og:type', f.type),
    tag('property', 'og:title', f.title),
    tag('property', 'og:description', f.description),
    tag('property', 'og:url', f.canonical),
    f.image ? tag('property', 'og:image', f.image) : '',
    tag('name', 'twitter:card', f.image ? 'summary_large_image' : 'summary'),
    tag('name', 'twitter:title', f.title),
    tag('name', 'twitter:description', f.description),
    f.image ? tag('name', 'twitter:image', f.image) : '',
    f.structured ? jsonLd(f.structured) : '',
    FRAME_STYLE,
  ].join('');
}

function frame(content: string): string {
  return `<main data-allo-page>${content}</main>`;
}

function postHtml(post: ChannelPost, permalink: boolean): string {
  const media = post.media
    .filter((m) => m.kind === 'image')
    .map(
      (m) =>
        `<img src="${html(m.url)}" alt="${html(m.alt ?? '')}" loading="lazy"${
          m.width && m.height ? ` width="${m.width}" height="${m.height}"` : ''
        }>`,
    )
    .join('');
  const others = post.media
    .filter((m) => m.kind !== 'image')
    .map((m) => `<a href="${html(m.url)}" rel="noopener">${html(m.kind)}: ${html(m.mime)}</a>`)
    .join('');
  const reactions = post.reactions.length
    ? `<p>${post.reactions.map((r) => `<span>${html(r.emoji)} ${r.count}</span>`).join(' ')}</p>`
    : '';
  const date = `<time datetime="${html(post.publishedAt)}">${formatDate(post.publishedAt)}</time>${
    post.editedAt ? ' · edited' : ''
  }`;
  const when = permalink || !post.url ? date : `<a href="${html(post.url)}">${date}</a>`;
  return `<article><p>${richText(post.text)}</p>${media ? `<div>${media}</div>` : ''}${others}${reactions}<p>${when}</p></article>`;
}

function headerHtml(channel: Channel): string {
  return `<header>${channel.avatarUrl ? `<img src="${html(channel.avatarUrl)}" alt="" width="64" height="64">` : ''}
<h1><a href="${html(channel.url)}">${html(channel.name)}</a></h1>
<p>@${html(channel.handle)} · ${followers(channel.followerCount)}</p>
${channel.description ? `<p>${richText(channel.description)}</p>` : ''}
<p><a href="${SITE}/">Follow in Allo</a></p>
</header>`;
}

/** A standard channel's page, `/ch/<handle>` (a page of its posts; `cursor` the older ones). */
export function channelDocument(
  channel: Channel,
  items: ChannelPost[],
  nextCursor: string | null,
): EdgeDocument {
  const url = channel.url ?? `${SITE}/ch/${channel.handle}`;
  const firstImage = items.flatMap((p) => p.media).find((m) => m.kind === 'image')?.url;
  const older = nextCursor
    ? `<p><a href="${html(url)}?cursor=${encodeURIComponent(nextCursor)}" rel="next">Older posts</a></p>`
    : '';
  const content = `${headerHtml(channel)}
${items.length ? items.map((p) => postHtml(p, false)).join('\n') : '<p>No posts yet.</p>'}
${older}`;
  return {
    document: 'page',
    lang: 'en',
    head: headHtml({
      title: `${channel.name} (@${channel.handle}) · Allo channel`,
      description:
        excerpt(channel.description) ||
        `${channel.name} on Allo. ${followers(channel.followerCount)}.`,
      canonical: url,
      image: channel.avatarUrl ?? firstImage,
      type: 'profile',
      structured: {
        '@context': 'https://schema.org',
        '@type': 'ProfilePage',
        url,
        mainEntity: {
          '@type': 'Organization',
          name: channel.name,
          alternateName: `@${channel.handle}`,
          description: channel.description || undefined,
          image: channel.avatarUrl || undefined,
          interactionStatistic: {
            '@type': 'InteractionCounter',
            interactionType: 'https://schema.org/FollowAction',
            userInteractionCount: channel.followerCount,
          },
        },
      },
    }),
    body: frame(content),
  };
}

/** One post's page, `/ch/<handle>/<postId>`: a permanent address. */
export function postDocument(channel: Channel, post: ChannelPost): EdgeDocument {
  const channelUrl = channel.url ?? `${SITE}/ch/${channel.handle}`;
  const url = post.url ?? `${channelUrl}/${post.id}`;
  const image = post.media.find((m) => m.kind === 'image')?.url ?? channel.avatarUrl;
  const content = `${headerHtml(channel)}
${postHtml(post, true)}
<p><a href="${html(channelUrl)}">More from ${html(channel.name)}</a></p>`;
  return {
    document: 'page',
    lang: 'en',
    head: headHtml({
      title: `${excerpt(post.text, 70) || 'Post'} · ${channel.name}`,
      description: excerpt(post.text) || `A post by ${channel.name} on Allo.`,
      canonical: url,
      image,
      type: 'article',
      structured: {
        '@context': 'https://schema.org',
        '@type': 'SocialMediaPosting',
        url,
        headline: excerpt(post.text, 110) || undefined,
        articleBody: post.text || undefined,
        datePublished: post.publishedAt,
        dateModified: post.editedAt ?? undefined,
        image: image || undefined,
        author: { '@type': 'Organization', name: channel.name, url: channelUrl },
      },
    }),
    body: frame(content),
  };
}

const STATUS_TEXT: Record<404 | 410, [string, string]> = {
  404: ['Page not found', 'The page you’re looking for doesn’t exist.'],
  410: ['Gone', 'This was deleted.'],
};

/** A channel or post that is not on the web (404: private or missing; 410: deleted): `noindex`, its status the page's. */
export function statusDocument(status: 404 | 410, path: string): EdgeDocument {
  const [title, text] = STATUS_TEXT[status];
  const content = `<h1>${title}</h1><p>${text}</p><p><a href="${SITE}/">Go to Allo</a></p>`;
  return {
    document: 'page',
    lang: 'en',
    head: headHtml({
      title: `${title} · Allo`,
      description: text,
      canonical: `${SITE}${path}`,
      type: 'website',
      robots: 'noindex',
    }),
    body: frame(content),
  };
}

const HOME_TITLE = 'Allo - Chat';
const HOME_DESCRIPTION =
  'Chat on Allo with friends and family. Fast, private, and simple messaging.';
const REPOSITORY = 'https://github.com/OxyHQ/Allo';
const HOME_SECTIONS: [string, string][] = [
  [
    'Encrypted conversations',
    'Every conversation is an MLS group (RFC 9420). The app encrypts, decrypts and stores messages on the device; the server stores and relays ciphertext and never holds a key that opens it.',
  ],
  [
    'Every device you sign in to',
    'Each app where you sign in with your Oxy account (Allo, and Mention) is a device of your chats with its own keys, checked against a public Key Transparency log. A new device on your account is announced on your others, where you can remove it.',
  ],
  [
    'Channels',
    'Standard channels are public: anyone can read them here, and follow them in Allo. Private channels are end-to-end encrypted groups.',
  ],
  ['What encryption does not hide', 'The server still sees who talks to whom, when and how much.'],
];

/** The home page, `/`: what Allo is, for readers and search engines. */
export function homeDocument(): EdgeDocument {
  const url = `${SITE}/`;
  const content = `<h1>Welcome to Allo</h1>
<p>Private, end-to-end encrypted messaging. Sign in with your Oxy account to start.</p>
${HOME_SECTIONS.map(([heading, text]) => `<h2>${html(heading)}</h2>\n<p>${html(text)}</p>`).join('\n')}
<p><a href="${REPOSITORY}">Source code</a> · <a href="${REPOSITORY}/blob/main/docs/platform/threat-model.md">Threat model</a></p>`;
  return {
    document: 'page',
    lang: 'en',
    head: headHtml({
      title: HOME_TITLE,
      description: HOME_DESCRIPTION,
      canonical: url,
      type: 'website',
      structured: {
        '@context': 'https://schema.org',
        '@graph': [
          {
            '@type': 'Organization',
            '@id': `${url}#organization`,
            name: 'Oxy',
            url: 'https://oxy.so',
          },
          {
            '@type': 'WebSite',
            '@id': `${url}#website`,
            name: 'Allo',
            url,
            description: HOME_DESCRIPTION,
            publisher: { '@id': `${url}#organization` },
          },
          {
            '@type': 'SoftwareApplication',
            '@id': `${url}#app`,
            name: 'Allo',
            url,
            description: HOME_DESCRIPTION,
            applicationCategory: 'CommunicationApplication',
            operatingSystem: 'Android, Web',
            publisher: { '@id': `${url}#organization` },
          },
        ],
      },
    }),
    body: frame(content),
  };
}

/** Any other screen of the app: behind sign-in, so `noindex`; its status is the app's routes'. */
export function appDocument(): EdgeDocument {
  return {
    document: 'app',
    lang: 'en',
    head: '<meta name="robots" content="noindex" data-bloom-head="server">',
    body: '',
  };
}

/**
 * robots.txt, the whole policy of allo.you (Cloudflare's managed robots.txt stays off): search may index, model training may
 * not, except Google-Extended.
 *
 * `Allow: /` and `Disallow: /` are equally specific, so the least restrictive wins (RFC 9309) and crawlers may fetch every
 * page. The screens behind sign-in stay out of search because they answer `noindex`.
 */
export function robotsTxt(): string {
  return `# As a condition of accessing this website, you agree to abide by the following
# content signals:

# (a)  If a Content-Signal = yes, you may collect content for the corresponding
#      use.
# (b)  If a Content-Signal = no, you may not collect content for the
#      corresponding use.
# (c)  If the website operator does not include a Content-Signal for a
#      corresponding use, the website operator neither grants nor restricts
#      permission via Content-Signal with respect to the corresponding use.

# The content signals and their meanings are:

# search:   building a search index and providing search results (e.g., returning
#           hyperlinks and short excerpts from your website's contents). Search does not
#           include providing AI-generated search summaries.
# ai-input: inputting content into one or more AI models (e.g., retrieval
#           augmented generation, grounding, or other real-time taking of content for
#           generative AI search answers).
# ai-train: training or fine-tuning AI models.
# use:      how AI systems may consume the content (immediate, reference, or full).

# ANY RESTRICTIONS EXPRESSED VIA CONTENT SIGNALS ARE EXPRESS RESERVATIONS OF
# RIGHTS UNDER ARTICLE 4 OF THE EUROPEAN UNION DIRECTIVE 2019/790 ON COPYRIGHT
# AND RELATED RIGHTS IN THE DIGITAL SINGLE MARKET.

# Allo's public pages are the home and the standard channels; everything else is behind sign-in.

User-agent: *
Content-Signal: search=yes,ai-train=no,use=reference
Allow: /
Allow: /$
Allow: /ch/
Disallow: /

# Training crawlers
User-agent: Amazonbot
Disallow: /

User-agent: Applebot-Extended
Disallow: /

User-agent: Bytespider
Disallow: /

User-agent: CCBot
Disallow: /

User-agent: ClaudeBot
Disallow: /

User-agent: Diffbot
Disallow: /

User-agent: Google-Extended
Allow: /

User-agent: GPTBot
Disallow: /

User-agent: omgili
Disallow: /

User-agent: anthropic-ai
Disallow: /

User-agent: Claude-Web
Disallow: /

User-agent: cohere-ai
Disallow: /

User-agent: MistralAI-Training
Disallow: /

User-agent: meta-externalagent
Disallow: /

User-agent: GoogleOther
Disallow: /

User-agent: AwarioSmartBot
User-agent: AwarioRssBot
Disallow: /

User-agent: Google-CloudVertexBot
Disallow: /

User-agent: QualifiedBot
Disallow: /

User-agent: Cotoyogi
Disallow: /

User-agent: ICC-Crawler
Disallow: /

User-agent: atlassian-bot
Disallow: /

User-agent: FishBot
Disallow: /

User-agent: BorderxBot
Disallow: /

User-agent: NavuBot
Disallow: /

User-agent: SemrushBot-SWA
Disallow: /

User-agent: WARDBot
Disallow: /

User-agent: magpie-crawler
Disallow: /

User-agent: KimiBot
Disallow: /

User-agent: CitibotSiteCrawler
Disallow: /

Sitemap: ${SITE}/sitemap.xml
`;
}

/** The sitemap: the home, then every live standard channel (its page, with its last post's date). */
export function sitemapXml(channels: Pick<Channel, 'handle' | 'url' | 'lastPostAt'>[]): string {
  const url = (loc: string, lastmod?: string | null) =>
    `  <url>\n    <loc>${html(loc)}</loc>\n${lastmod ? `    <lastmod>${html(lastmod.slice(0, 10))}</lastmod>\n` : ''}  </url>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${[url(`${SITE}/`), ...channels.map((c) => url(c.url ?? `${SITE}/ch/${c.handle}`, c.lastPostAt))].join('\n')}
</urlset>
`;
}
