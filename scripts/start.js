// Production launcher for the adapter-node build (`npm start`). Every default below can be
// overridden by setting the env var explicitly. Must run before the handler module is evaluated.

// adapter-node caps request bodies at 512K by default — far too small for PDF proposals.
process.env.BODY_SIZE_LIMIT ??= '512M';

// No authentication: listen on loopback only unless told otherwise. (WSL2 forwards Windows
// localhost to it; set HOST=0.0.0.0 only if you understand the exposure.)
process.env.HOST ??= '127.0.0.1';
process.env.PORT ??= '3000';

// Without ORIGIN, adapter-node assumes https:// and SvelteKit's CSRF check rejects the browser's
// multipart uploads from http://localhost with 403.
process.env.ORIGIN ??= `http://localhost:${process.env.PORT}`;

// Resolved at runtime so type-checking does not require a build.
await import(new URL('../build/index.js', import.meta.url).href);
