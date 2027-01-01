// Expo Router rebuilds custom-scheme queries from decoded values. For Allo
// drafts that can turn text like "&to=..." into another route parameter.
// Pass the untouched query as a relative path on both cold and warm opens.
export function redirectSystemPath({ path }: { path: string; initial: boolean }) {
  return path.replace(/^allo:\/\/\/?(share|c\/[A-Za-z0-9_-]+)\?/, '/$1?');
}
