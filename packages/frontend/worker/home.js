/**
 * What `https://allo.you/` says to a reader that does not run the app: the head
 * tags and the text written into the exported `index.html` for `/` only.
 *
 * The title, description, heading and lead are the app's own English strings, so
 * the page and the app (`components/SEO.tsx`, the welcome screen) cannot drift
 * apart. The sections restate `README.md`, this package's README and
 * `docs/platform/`: claim nothing here that those do not. After changing the
 * text, set the date in `public/sitemap.xml`.
 */
import { auth, seo } from '../locales/en.json';

const HOME_URL = 'https://allo.you/';
const REPOSITORY = 'https://github.com/OxyHQ/Allo';

const { title: TITLE, description: DESCRIPTION } = seo.home;

const SECTIONS = [
  [
    'Encrypted conversations',
    'Every conversation, direct or group, is one MLS group (RFC 9420). The app encrypts, decrypts and stores messages on the device. The server stores and relays ciphertext and never holds a key that opens it.',
  ],
  [
    'Your devices',
    'Each installation is a device with its own signing key. The first device of an account is active at once. Every later one waits until an already active device approves it, comparing a verification code.',
  ],
  [
    'Messaging',
    'Direct and group conversations with edits, deletes, reactions, replies, read receipts and delivery status. Pictures, videos, voice notes and documents are encrypted too. The app works offline with what the device already has, and queued messages are sent and retried when it can.',
  ],
  [
    'What encryption does not hide',
    'The server still sees who talks to whom, when and how much. In a web browser the keys live in IndexedDB, where any script running on allo.you can read them, and clearing site data revokes the device.',
  ],
  [
    'One app, three platforms',
    'Allo is one Expo codebase for iOS, Android and the web, in English, Spanish and Italian. You sign in with your Oxy account.',
  ],
];

const JSON_LD = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'Organization',
      '@id': `${HOME_URL}#organization`,
      name: 'Oxy',
      url: 'https://oxy.so',
    },
    {
      '@type': 'WebSite',
      '@id': `${HOME_URL}#website`,
      name: seo.siteName,
      url: HOME_URL,
      description: DESCRIPTION,
      publisher: { '@id': `${HOME_URL}#organization` },
    },
    {
      '@type': 'SoftwareApplication',
      '@id': `${HOME_URL}#app`,
      name: seo.siteName,
      url: HOME_URL,
      description: DESCRIPTION,
      applicationCategory: 'CommunicationApplication',
      operatingSystem: 'iOS, Android, Web',
      publisher: { '@id': `${HOME_URL}#organization` },
    },
  ],
};

const escapeHtml = (value) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// `data-rh` marks the tags `components/SEO.tsx` declares again once the app is
// up: its head manager takes them over instead of adding a second copy. The
// image tags are not here, `app/+html.tsx` already puts them on every page.
const meta = (attribute, name, content) =>
  `<meta data-rh="true" ${attribute}="${name}" content="${escapeHtml(content)}">`;

const HEAD = [
  meta('name', 'description', DESCRIPTION),
  `<link data-rh="true" rel="canonical" href="${HOME_URL}">`,
  meta('property', 'og:type', 'website'),
  meta('property', 'og:url', HOME_URL),
  meta('property', 'og:title', TITLE),
  meta('property', 'og:description', DESCRIPTION),
  meta('property', 'og:site_name', seo.siteName),
  '<meta property="og:locale" content="en_US">',
  meta('name', 'twitter:title', TITLE),
  meta('name', 'twitter:description', DESCRIPTION),
  `<script type="application/ld+json">${JSON.stringify(JSON_LD)}</script>`,
].join('');

// The export's reset stops the body scrolling, so this block scrolls itself.
// React replaces it when the app mounts.
const BODY = `<main id="home" data-seo-prerender>
<style>#home{flex:1;min-width:0;overflow-y:auto;padding:40px 24px;color-scheme:light dark;background:Canvas;color:CanvasText;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;line-height:1.6}#home>*{max-width:640px;margin:0 auto 12px}#home h1{font-size:32px;font-weight:700;line-height:1.2}#home h2{font-size:20px;font-weight:600;margin-top:28px;margin-bottom:4px}#home a{color:inherit;text-decoration:underline}</style>
<h1>${escapeHtml(auth.welcome.title)}</h1>
<p>${escapeHtml(auth.welcome.subtitle)}</p>
${SECTIONS.map(([heading, text]) => `<h2>${escapeHtml(heading)}</h2>\n<p>${escapeHtml(text)}</p>`).join('\n')}
<p><a href="${REPOSITORY}">Source code</a> · <a href="${REPOSITORY}/blob/main/docs/platform/threat-model.md">Threat model</a></p>
</main>`;

// Hide the prerender for JS-enabled browsers while keeping it visible for
// crawlers that render without JavaScript. The style appears before <body> so
// the browser never paints the prerendered text before the app shell loads.
const PRERENDER_STYLE =
  '<style id="seo-prerender-hide">[data-seo-prerender]{display:none!important}</style><noscript><style>[data-seo-prerender]{display:flex!important}</style></noscript>';

/** The exported shell as the home page. */
export function renderHome(shell) {
  const remove = { element: (element) => void element.remove() };
  return new globalThis.HTMLRewriter()
    .on('head > title', { element: (title) => void title.setInnerContent(TITLE) })
    .on('head > meta[property="og:type"]', remove)
    .on('head > meta[property="og:title"]', remove)
    .on('head', { element: (head) => void head.append(HEAD, { html: true }) })
    .on('head', { element: (head) => void head.append(PRERENDER_STYLE, { html: true }) })
    .on('#root', { element: (root) => void root.setInnerContent(BODY, { html: true }) })
    .on('body', {
      // The export asks React to hydrate its own markup, which `#root` no longer
      // holds. This runs before the deferred bundles and makes it render afresh.
      element: (body) =>
        void body.append('<script>globalThis.__EXPO_ROUTER_HYDRATE__=false</script>', {
          html: true,
        }),
    })
    .transform(shell);
}
