# Contributing

Thanks for helping out!

1. Fork and clone, then `npm install`.
2. Make your change. Keep logic in `src/core/` where it can be unit tested without Electron.
3. Add or update tests in `test/`, then run `npm test`.
4. Try the UI with `npm start`.
5. Open a pull request describing what changed and why.

## Ground rules

- Never commit real project IDs, hostnames, IP addresses or credentials. Use placeholders such as
  `my-project`, `bastion`, `10.0.0.5` in code, tests, docs and screenshots.
- Anything that becomes a `gcloud` argument must be validated in `src/core/config.js` with a strict pattern.
- UI code must render user data with `textContent` (use the `h()` helper), never `innerHTML`.
- Screenshots must use demo data only (fake projects, hosts and account). Never capture a real configuration.
