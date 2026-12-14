# omp-tokenplan-plugin

Oh My Pi provider plugin for the **tokenplan** gateway
(`https://tokenplan.aipomogator.ru`). It registers a `tokenplan` provider
(OpenAI Chat Completions, Bearer auth), fetches the live model catalog from
`GET /v1/models`, uses the shared Tokenplan device login for `/login
tokenplan`, and shows weekly/monthly usage in `omp usage`.

`TOKENPLAN_BASE_URL` replaces the gateway address (tests, staging), for
example `TOKENPLAN_BASE_URL=http://127.0.0.1:3000/v1`. Unset or blank means
production. `TOKENPLAN_OMP_API_URL` overrides the API root used by the device
flow and usage endpoint; it defaults to the gateway origin.

## Requirements

- Network access to the official OMP installer (`https://omp.sh`); the installer
  installs or finds Oh My Pi and does not need administrator rights
- Oh My Pi (tested with OMP 19.4.8; no hard version pin)
- A Tokenplan subscription

## Install (one command)

```bash
bunx github:stgmt/omp-tokenplan-plugin
```

The installer:

1. installs Oh My Pi with the official `https://omp.sh` installer when `omp` is
   absent, then installs `github:stgmt/omp-tokenplan-plugin` if it is not
   registered yet (an existing installation is updated in place, not duplicated),
2. starts the same device login used by `/login tokenplan`, prints the URL,
   and waits for the Telegram/browser confirmation,
3. validates the issued key against `GET /v1/models` before storing it,
4. imports the key into OMP's auth store for `provider: tokenplan` — the same
   place OMP stores the result of `/login tokenplan`.

The key is never printed, put in a URL, or written to installer logs. The
temporary credential file is removed after import.

Manual fallback for CI/headless:

```bash
bunx github:stgmt/omp-tokenplan-plugin --token <api-key>
```

The manual path validates the key and imports it the same way. It does not
create a second provider or a second credential store.

## Login

In an OMP session use `/login tokenplan`. The plugin calls the shared
`POST /api/client/device/start`, `approve`, and `token` endpoints; the installer
uses the same backend. The Telegram session/cookie never enters OMP.

## Usage

`omp usage` (optionally `omp usage --provider tokenplan`) shows exactly two
rows: **Неделя** and **Месяц**. The weekly quota is 50% of the monthly quota;
percentages are account-wide and deduplicated by account, not per device.
No status bar and no `/tokenplan` command are registered.

## Fail-closed behavior

No key or an invalid/revoked key means the provider advertises no models and
makes **zero** model requests. A `/v1/models` failure produces an error rather
than stale or partial model metadata; `/v1/models` and `/api/client/usage`
require `Authorization: Bearer`.

## Layout

| Path | Role |
|---|---|
| `src/extension.ts` | OMP extension entry: `tokenplan` provider, oauth login, usage |
| `src/omp-api.ts` | Device-flow HTTP client and usage mapping |
| `src/model.ts` | `/v1/models` DTO → provider model mapping |
| `src/settings.ts` | Optional apiKey fallback (project override → global lock → env) |
| `bin/tokenplan-install.js` | installer: plugin install, device login, validation, auth import |
| `dist/extension.js` | bundled extension, committed for git installs |

## Build

```bash
bun run build    # bun build src/extension.ts → dist/extension.js
bun test         # unit tests; fetch reaches only 127.0.0.1
```

`dist/extension.js` is committed because OMP installs the plugin straight from
the git repository and the bundle must load without a build step.

## License

MIT
