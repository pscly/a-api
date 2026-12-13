# a-api · AI Gateway

[![ci](https://github.com/pscly/a-api/actions/workflows/ci.yml/badge.svg)](https://github.com/pscly/a-api/actions/workflows/ci.yml)
[![license: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0--only-blue.svg)](LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](package.json)

Connect any **New API** relay to DeepSeek Harness. Sign in once with the site's own account, and the
plugin creates a working token, imports the model list with prices, and keeps quota, usage, recharge
and diagnostics in one panel.

![Models and prices](assets/screenshots/models.png)

## What it is for

Wiring a relay by hand means four chores: sign in, mint a token that actually works, copy the model
list into the picker, and remember how much credit is left. A hand-copied list goes stale, the token
you copy is masked, and prices plus context windows change every time the operator adds a channel.

This plugin turns those four chores into one sign-in:

- **It creates the token, and proves it works.** Since New API v1.0.0, `/api/token/` lists **masked**
  keys (`7XlB**********kg8B`); the plaintext comes only from `POST /api/token/:id/key`. Storing the
  listed `key` is the classic bug in plugins of this kind: the panel says "connected" and every
  message answers 401.
- **Prices and windows come from the site itself.** `/v1/models` returns ids only. Context window,
  vision/reasoning capability and the price per 1M tokens are derived from `/api/pricing`
  (`model_ratio`, `completion_ratio`, and `tags` such as `1M`, `识图`, `思考`).
- **Money is shown in the site's own currency.** `quota_display_type`, `usd_exchange_rate` and
  `quota_per_unit` from `/api/status` decide between `¥16.84`, `$2.31` and `8420000 额度`.
- **The login does not die after fifteen minutes.** The control plane takes a 15-minute JWT beside a
  30-day refresh cookie; the plugin renews two minutes before expiry and retries a 401 exactly once.

## Install

```sh
dsh plugin --profile <your-profile> add a-apis
```

To track `main` instead: `add github:pscly/a-api`. The settings section is labelled `AI Gateway`.

**This plugin signs in; it does not register for you.** New API signups usually require an invite code,
an email round-trip, or an admin — the plugin cannot guess which, and it will not try to open an account
with your password. Register on the site first, then come back and sign in. (The same author's
[dsh-sub2api](https://github.com/pscly/dsh-sub2api) does auto-register, because sub2api ships with open
registration on by default. The difference is the site's policy, not the plugin's mood.)

Then open Settings → **AI Gateway** → Account and press **Change** on the site row to enter your
relay address — no file edit and no restart. An unconfigured install asks for it on the sign-in
screen too.

You can also put it in the profile's `cordis.patch.yml`; both work, and an explicit value in the
patch wins.

> ⚠️ **Read this first**: a fresh profile ships that file with an empty-array marker, `[]`.
> **Delete the `[]` line** before adding the entry below — appending after `[]` makes the YAML
> invalid and DSH will not start (`YAMLException … a document separator is expected`).
> If the file already has entries, just append.

```yaml
- id: llm-dshapi
  config:
    apiBase: "https://relay.example.com"
```

Changing it **needs a DSH restart** (the config is read once, when the plugin loads).

> `id` is the entry id inside the package (`llm-dshapi`), not the package name and not the provider
> name. A wrong id is ignored **without an error** — if the panel's site address doesn't match, check
> that line first. Verify with:
>
> ```sh
> curl -s -b cookies.txt http://127.0.0.1:PORT/api/dshapi/status | jq .data.apiBase
> ```

## When signing in fails

The plugin never resets a password and never registers for you: a reset needs the confirmation email,
so it has to happen on the site.

- The sign-in screen has **Forgot your password? Reset on the site**, which opens the site's own
  reset page. Sign back in with the new password — **tokens you already created keep working**.
- If the site allows self-registration, the screen also offers **No account? Register**.
- Deployments put their reset page in different places; point `resetPasswordUrl` at yours.
  Left empty it falls back to `<site>/console`.

## Use

Settings → **AI Gateway** → sign in with the site account.

| Tab | What it does |
|---|---|
| Models | search and filter, toggle each model in or out of the picker, pin favourites, correct a context window |
| Account | login state and credential lifetime, reveal/copy/rebuild the token, delete the one the plugin created, sign out |
| Usage | 14-day consumption bars and the last 30 requests with model, tokens, cost and outcome |
| Recharge | open the site's own checkout, redeem a code, see the invitation code |
| Diagnostics | seven checks (login, access token, key, quota, catalogue, price table, inference endpoint), a real connectivity sweep, and the outcome of recent streams |
| Feedback | copy the environment summary, compose a mail |

![Account and token](assets/screenshots/account.png)

There is also an optional sidebar balance badge, a quota pill in the composer, and a first-run nudge
when the balance is zero.

The diagnostics tab splits "why is it broken" into seven checks that each verify something, plus a
real connectivity sweep (one `max_tokens=1` request per model) and the outcome of recent streams:

![Diagnostics](assets/screenshots/diagnose.png)

## Compatibility

| Item | Requirement |
|---|---|
| New API server | **v1.0.0 or newer** (bearer JWT + refresh cookie). The older cookie + `New-Api-User` control plane is not supported |
| DSH | `>=0.2.2-rc.1 <0.3.0` |
| Node | `>=22` |

Gateways of the same shape (newer one-api, self-hosted forks) work as long as the control plane
matches. For anything further away, replace `lib/gateways/` — the layers above it do not change.

## Security

- **The password is used once**: for the sign-in request only. It is never written to disk, never
  logged, and never echoed in an error message. A non-HTTPS site is refused (loopback excepted).
- **The token lives in DSH's credential store** (`$DSH_HOME/.credentials.yaml`, `0600`), scoped per
  profile, with a different credential reference for each profile.
- **Panel routes accept same-origin or local requests only.** A request carrying `Origin`/`Referer`
  must match the served origin, and the `Content-Type` must really be `application/json` — not
  merely contain those characters, which a cross-site form can spoof.
- **Error text is redacted first**: `sk-…`, `Bearer …`, `new_api_refresh=…`, JWTs and passwords in
  URLs are replaced before anything reaches a log or the panel.

See [docs/security.md](docs/security.md).

## Develop

```sh
npm install --ignore-scripts --legacy-peer-deps
node scripts/link-host.mjs      # link the host packages the tests need
npm test                        # offline: a fake site and a fake host, no network
```

The tests pin **behaviour**, not line count: a masked token is never stored, an expired token is
renewed and retried exactly once, `200 {success:false}` is not treated as success, a cross-site POST
is refused, and the panel survives a half-loaded answer.

`npm run check:all` additionally looks for unused imports, dead exports, broken relative links, and
files `npm pack` would drop.

Reference screenshots are generated, not hand-captured:

```sh
npm run shots:render                    # render to HTML (synthetic data)
python3 -m http.server 8099 --directory /tmp/dshapi-shot &
npm run shots:capture -- --base http://127.0.0.1:8099
```

More in [DEVELOPMENT.md](DEVELOPMENT.md).

## Layout

```
lib/
  index.js            plugin entry: wires host services to the layers
  routes.js           panel HTTP surface (guards, concurrency, error translation)
  adapter.js          LLM adapter (protocol work delegated to openai-compatible)
  catalog.js          model catalogue, context windows, visibility
  pricing.js          prices and capabilities derived from /api/pricing
  session.js          session and token: 15-minute token renewal, serialised
  panel-store.js      panel state (visibility, pins, window overrides)
  health.js           real connectivity probes
  config.js           configuration, re-read on every access
  schema.js           settings fields
  client.js           the browser panel
  gateways/
    interface.md      the gateway contract
    newapi/           the New API implementation
```

## License

GPL-3.0-only.

---

中文说明：[README.md](README.md)
