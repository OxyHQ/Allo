// The compiled @allo/shared-types schemas load Zod through require. Use
// the same public export condition so Metro bundles just one parser.
const { config } = require('zod') as typeof import('zod');

// Use static parsers. The code generation probe otherwise violates the
// site's Trusted Types policy even when caught.
config({ jitless: true });
