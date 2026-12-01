import { ScrollViewStyleReset, useServerDocumentContext } from 'expo-router/html';
import type { PropsWithChildren } from 'react';

const SOCIAL_IMAGE = 'https://allo.you/og-image-editorial.jpg?v=2b765d6eca';
const SOCIAL_IMAGE_ALT = 'A child and an older adult lift a large green paper plane at a picnic.';

// Since SDK 58 the static render hands the page its scripts, stylesheets and
// React Native Web styles through the server document context; a custom root
// that does not render `headNodes` and `bodyNodes` exports HTML with no app.
export default function Root({ children }: PropsWithChildren) {
  const { htmlAttributes, bodyAttributes, headNodes, bodyNodes } = useServerDocumentContext();
  return (
    <html lang="en" {...htmlAttributes}>
      <head>
        <meta charSet="utf-8" />
        <meta httpEquiv="X-UA-Compatible" content="IE=edge" />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <title>Allo</title>
        <meta name="application-name" content="Allo" />
        <meta property="og:type" content="website" />
        <meta property="og:title" content="Allo" />
        <meta property="og:image" content={SOCIAL_IMAGE} />
        <meta property="og:image:type" content="image/jpeg" />
        <meta property="og:image:width" content="1200" />
        <meta property="og:image:height" content="630" />
        <meta property="og:image:alt" content={SOCIAL_IMAGE_ALT} />
        <meta name="twitter:card" content="summary_large_image" />
        <meta name="twitter:image" content={SOCIAL_IMAGE} />
        <meta name="twitter:image:alt" content={SOCIAL_IMAGE_ALT} />
        <ScrollViewStyleReset />
        {headNodes}
      </head>
      <body {...bodyAttributes}>
        {children}
        {bodyNodes}
      </body>
    </html>
  );
}
