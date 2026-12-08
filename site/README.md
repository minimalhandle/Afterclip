# afterclip.app

The website: one page, `index.html`, with its pictures in `assets/`.

Run from the repository root with Node.js 20 or newer.

- `node site/build.mjs` assembles the static site in `site/dist/` from `index.html`, `404.html`, `assets/`, `_headers`, `_routes.json` and `LICENSE`. The Inter font in `assets/fonts/` is served from the site itself, under the licence beside it.
- `node site/build.mjs --serve` also serves it at http://127.0.0.1:8100/.

The build uses GitHub's published updater manifest to fill in the version badge. On Cloudflare Pages, the site's `/release` function checks the same manifest and caches it for two minutes, so the badge and installer links can pick up a new release between site deployments.

## Deploying

Cloudflare Pages builds and publishes the site by itself whenever a change to it reaches `main`. Each push also gets a preview address, and any earlier deploy can be rolled back from the dashboard. The project's own address is `afterclip-6nr.pages.dev`, which search engines are told not to index; `afterclip.pages.dev` belongs to someone else.

Set up once, in the Cloudflare dashboard under **Workers & Pages → Create → Pages → Connect to Git**:

| Setting | Value |
| --- | --- |
| Repository | `minimalhandle/Afterclip`, production branch `main` |
| Framework preset | None |
| Root directory | `site` |
| Build command | `node build.mjs` |
| Build output directory | `dist` |
| Build watch paths (Settings → Builds) | include `site/*` and `LICENSE`, so app-only commits don't rebuild the site |

Then **Custom domains → Set up a custom domain → afterclip.app** (and `www.afterclip.app` if you use it). Cloudflare replaces the domain's DNS record for the old web host. `.node-version` picks Node 22, and `_headers` sets the response headers. `/api/*` on the same domain stays with the user-count [usage Worker](../server/usage/README.md), deployed separately with Wrangler; Worker routes take priority over Pages, so the usage ping and stats dashboard keep working.

Keep the site in step with the README when features change.
