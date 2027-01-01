The IndexedDB adapters here are the unmodified TypeScript files from
OxyHQ/Bloom `6459cbb7cd2482bd95f67c55e42700c294c4889e` in `runtime/web/src`.
Allo uses their original database names, record layout, key identifiers and
wrapping operations so existing installations reopen in place. Their only
consumer is the isolated engine worker. Neither the app nor the engine depends
on a language compiler.
