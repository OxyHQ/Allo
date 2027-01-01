// Use Zod's supported static parsers. Its optional code generation probe
// otherwise violates the site's Trusted Types policy even when caught.
import { config } from 'zod/v4/core';
config({ jitless: true });
