// Squash titles for this repo and every kit consumer: `type(scope): imperative subject`, one clause, the whole
// header under 72 characters (docs/pr-bodies.md#titles). The conventional type set stays as it ships; the issue-key
// rule is a review criterion, not a lint rule.
export default {
  extends: ['@commitlint/config-conventional'],
  rules: { 'header-max-length': [2, 'always', 72] },
};
