/**
 * A standard channel's public pages (ADR 0004, 4): `/ch/<handle>` and
 * `/ch/<handle>/<postId>`, rendered here from the API's public reads
 * (`/public/channels/…`), so they need no script, are indexable and unfurl as
 * link previews (Open Graph, Twitter, JSON-LD).
 *
 * Only a live standard channel has a page. The API answers 404 for a private or
 * missing channel and 410 for a deleted channel or post, and so does the page:
 * a private channel is never on the web. Mention's old post URLs 301 here
 * after its channel moves (ADR 0004, 8), so a post's URL is permanent.
 */

const API_ORIGIN = 'https://api.allo.you';
const SITE = 'https://allo.you';
const HANDLE = /^[a-z0-9_]{3,32}$/;
const POST_ID = /^[A-Za-z0-9_-]{8,64}$/;
const CURSOR = /^[A-Za-z0-9_-]{1,200}$/;

/** `{ handle, postId }` for a channel page's path, `null` for anything else. */
export function matchChannelPath(pathname) {
  const m = /^\/ch\/([^/]+)(?:\/([^/]+))?\/?$/.exec(pathname);
  if (!m) return null;
  const handle = m[1].toLowerCase();
  if (!HANDLE.test(handle) || (m[2] !== undefined && !POST_ID.test(m[2]))) return null;
  return { handle, postId: m[2] ?? null };
}

const html = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

/** Escaped text with its http(s) links made links, and line breaks kept. */
function richText(text) {
  return escape(text)
    .replace(
      /\bhttps?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g,
      (url) => `<a href="${url}" rel="nofollow ugc noopener">${url}</a>`,
    )
    .replace(/\n/g, '<br>');
}

const excerpt = (text, max = 200) => {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const formatDate = (iso) =>
  new Date(iso).toLocaleDateString('en', { year: 'numeric', month: 'long', day: 'numeric' });

const followers = (n) =>
  `${new Intl.NumberFormat('en').format(n)} ${n === 1 ? 'follower' : 'followers'}`;

function postHtml(channel, post, { permalink }) {
  const media = post.media
    .filter((m) => m.kind === 'image')
    .map(
      (m) =>
        `<img src="${escape(m.url)}" alt="${escape(m.alt ?? '')}" loading="lazy"${
          m.width && m.height ? ` width="${m.width}" height="${m.height}"` : ''
        }>`,
    )
    .join('');
  const others = post.media
    .filter((m) => m.kind !== 'image')
    .map(
      (m) =>
        `<a class="file" href="${escape(m.url)}" rel="noopener">${escape(m.kind)}: ${escape(m.mime)}</a>`,
    )
    .join('');
  const reactions = post.reactions.length
    ? `<p class="reactions">${post.reactions
        .map((r) => `<span>${escape(r.emoji)} ${r.count}</span>`)
        .join('')}</p>`
    : '';
  const date = `<time datetime="${escape(post.publishedAt)}">${formatDate(post.publishedAt)}</time>${
    post.editedAt ? ' · edited' : ''
  }`;
  return `<article>
<p class="text">${richText(post.text)}</p>${media ? `<div class="media">${media}</div>` : ''}${others}${reactions}
<p class="meta">${permalink ? date : `<a href="${escape(post.url)}">${date}</a>`}</p>
</article>`;
}

function page({ title, description, canonical, image, type, jsonLd, body }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<meta name="description" content="${escape(description)}">
<link rel="canonical" href="${escape(canonical)}">
<meta property="og:site_name" content="Allo">
<meta property="og:type" content="${type}">
<meta property="og:title" content="${escape(title)}">
<meta property="og:description" content="${escape(description)}">
<meta property="og:url" content="${escape(canonical)}">
${image ? `<meta property="og:image" content="${escape(image)}">` : ''}
<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">
<meta name="twitter:title" content="${escape(title)}">
<meta name="twitter:description" content="${escape(description)}">
${image ? `<meta name="twitter:image" content="${escape(image)}">` : ''}
<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>
<style>
:root{color-scheme:light dark}
body{margin:0;background:Canvas;color:CanvasText;font:16px/1.5 system-ui,sans-serif}
main{max-width:640px;margin:0 auto;padding:24px 16px;display:flex;flex-direction:column;gap:16px}
header{display:flex;flex-direction:column;gap:8px}
header .who{display:flex;align-items:center;gap:12px}
header img{width:64px;height:64px;border-radius:50%;object-fit:cover}
h1{font-size:1.5rem;margin:0}
.handle,.meta,.count{color:GrayText;margin:0}
.follow{align-self:flex-start;padding:8px 16px;border-radius:999px;background:CanvasText;color:Canvas;text-decoration:none;font-weight:600}
article{display:flex;flex-direction:column;gap:8px;padding:16px 0;border-top:1px solid color-mix(in srgb,CanvasText 15%,transparent)}
article p{margin:0}
.media{display:flex;flex-direction:column;gap:8px}
.media img{max-width:100%;height:auto;border-radius:12px}
.reactions{display:flex;flex-wrap:wrap;gap:8px}
.reactions span{padding:2px 8px;border-radius:999px;background:color-mix(in srgb,CanvasText 8%,transparent)}
a{color:LinkText}
</style>
</head><body><main>
${body}
</main></body></html>`;
}

function headerHtml(channel) {
  return `<header>
<div class="who">${channel.avatarUrl ? `<img src="${escape(channel.avatarUrl)}" alt="">` : ''}<div>
<h1><a href="${escape(channel.url)}" style="color:inherit;text-decoration:none">${escape(channel.name)}</a></h1>
<p class="handle">@${escape(channel.handle)} · <span class="count">${followers(channel.followerCount)}</span></p>
</div></div>
${channel.description ? `<p>${richText(channel.description)}</p>` : ''}
<a class="follow" href="${SITE}/">Follow in Allo</a>
</header>`;
}

function channelPage(channel, items, nextCursor) {
  const firstImage = items.flatMap((p) => p.media).find((m) => m.kind === 'image')?.url;
  const older = nextCursor
    ? `<p><a href="${escape(channel.url)}?cursor=${encodeURIComponent(nextCursor)}" rel="next">Older posts</a></p>`
    : '';
  return page({
    title: `${channel.name} (@${channel.handle}) · Allo channel`,
    description:
      excerpt(channel.description) ||
      `${channel.name} on Allo. ${followers(channel.followerCount)}.`,
    canonical: channel.url,
    image: channel.avatarUrl ?? firstImage,
    type: 'profile',
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'ProfilePage',
      url: channel.url,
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
    body: `${headerHtml(channel)}
${items.length ? items.map((p) => postHtml(channel, p, { permalink: false })).join('\n') : '<p class="meta">No posts yet.</p>'}
${older}`,
  });
}

function postPage(channel, post) {
  const image = post.media.find((m) => m.kind === 'image')?.url ?? channel.avatarUrl;
  return page({
    title: `${excerpt(post.text, 70) || 'Post'} · ${channel.name}`,
    description: excerpt(post.text) || `A post by ${channel.name} on Allo.`,
    canonical: post.url,
    image,
    type: 'article',
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'SocialMediaPosting',
      url: post.url,
      headline: excerpt(post.text, 110) || undefined,
      articleBody: post.text || undefined,
      datePublished: post.publishedAt,
      dateModified: post.editedAt ?? undefined,
      image: image || undefined,
      author: { '@type': 'Organization', name: channel.name, url: channel.url },
    },
    body: `${headerHtml(channel)}
${postHtml(channel, post, { permalink: true })}
<p><a href="${escape(channel.url)}">More from ${escape(channel.name)}</a></p>`,
  });
}

const STATUS_PAGE = {
  404: ['Page not found', 'The page you’re looking for doesn’t exist.'],
  410: ['Gone', 'This was deleted.'],
  502: ['Unavailable', 'This channel could not be loaded. Try again in a moment.'],
};

function statusPage(status) {
  const [title, text] = STATUS_PAGE[status];
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title} - Allo</title>
<style>body{color-scheme:light dark;background:Canvas;color:CanvasText;font-family:system-ui,sans-serif;text-align:center;padding:48px 24px}</style>
</head><body><h1>${title}</h1><p>${text}</p><p><a href="/">Go to Allo</a></p></body></html>`,
    {
      status,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': status === 502 ? 'no-store' : 'public, max-age=60',
        'X-Content-Type-Options': 'nosniff',
        'X-Robots-Tag': 'noindex',
      },
    },
  );
}

/** The channel page for `match` (from {@link matchChannelPath}). `env.ALLO_API_ORIGIN` and `env.ALLO_API_FETCH` are for tests. */
export async function renderChannel(request, env, match) {
  const origin = env.ALLO_API_ORIGIN || API_ORIGIN;
  const apiFetch = env.ALLO_API_FETCH ?? fetch;
  const cursor = new URL(request.url).searchParams.get('cursor');
  const path = match.postId
    ? `/public/channels/${match.handle}/posts/${encodeURIComponent(match.postId)}`
    : `/public/channels/${match.handle}/posts${cursor && CURSOR.test(cursor) ? `?cursor=${cursor}` : ''}`;
  let answer;
  try {
    answer = await apiFetch(`${origin}${path}`, {
      headers: { Accept: 'application/json' },
      cf: { cacheTtl: 60, cacheEverything: true },
    });
  } catch {
    return statusPage(502);
  }
  if (answer.status === 404 || answer.status === 400) return statusPage(404);
  if (answer.status === 410) return statusPage(410);
  if (!answer.ok) return statusPage(502);
  const data = await answer.json();
  const html = match.postId
    ? postPage(data.channel, data.post)
    : channelPage(data.channel, data.items, data.nextCursor);
  return new Response(request.method === 'HEAD' ? null : html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=60, stale-while-revalidate=300',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy':
        "default-src 'none'; img-src https:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  });
}
