/**
 * robots.txt for Allo's two hosts, built from one policy: search may index, model training may not, except Google-Extended.
 * The repository's files are the whole policy (Cloudflare's managed robots.txt is off on allo.you).
 *
 * - `apiRobotsTxt`: api.allo.you (`app.ts`).
 * - `robotsTxt`: allo.you, which the web app's Worker asks this API for (`routes/webDocuments.ts`).
 */
import { SITE } from './edgeDocuments';

const CONTENT_SIGNALS_NOTICE = `# As a condition of accessing this website, you agree to abide by the following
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
# AND RELATED RIGHTS IN THE DIGITAL SINGLE MARKET.`;

const ALL_AGENTS = `User-agent: *
Content-Signal: search=yes,ai-train=no,use=reference
Allow: /`;

const TRAINING_CRAWLERS = `# Training crawlers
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
Disallow: /`;

export function apiRobotsTxt(): string {
  return `${CONTENT_SIGNALS_NOTICE}

${ALL_AGENTS}

${TRAINING_CRAWLERS}
`;
}

/**
 * allo.you's: the home and the public channels are its pages. Its `Allow: /` and `Disallow: /` are equally specific, so the
 * least restrictive wins (RFC 9309) and crawlers may fetch every page; the screens behind sign-in stay out of search because
 * they answer `noindex`.
 */
export function robotsTxt(): string {
  return `${CONTENT_SIGNALS_NOTICE}

# Allo's public pages are the home and the standard channels; everything else is behind sign-in.

${ALL_AGENTS}
Allow: /$
Allow: /ch/
Disallow: /

${TRAINING_CRAWLERS}

Sitemap: ${SITE}/sitemap.xml
`;
}
