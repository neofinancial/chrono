module.exports = {
  '*': ['biome check --no-errors-on-unmatched'],
  'package.json': [() => 'pnpm i', 'git add pnpm-lock.yaml'],
  '*.{ts,js}': [() => 'pnpm run typecheck'],
};
