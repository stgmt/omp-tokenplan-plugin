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
- Oh My Pi 19.8.15 or later. A manual installation also checks the host
  version and the provider refresh API before registering the extension.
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

## Model selection and thinking

Each model uses its own context window, output limit and input types from
`GET /v1/models`. OMP shows the model's declared reasoning levels and starts
with the gateway's `default_effort` unless the user has chosen another level.
The host labels `none` as `off`. A model with no reasoning support sends no
effort field. A model offering only `none` sends that exact value.

OMP can reuse a dynamic provider catalog for two hours. At session startup
the extension waits for OMP's background refresh, then requests an online
refresh scoped to `tokenplan`. A new chat picks up the server's new default.
An explicit `--thinking` selection or a saved chat keeps the chosen level
when the refreshed model supports it. Restart OMP after editing the server
catalog. The extension does not poll for changes during an active chat.

The extension declares the gateway's Chat Completions format explicitly.
This keeps OMP from probing the selected model with additional generation
requests before the user's first question.

Tokenplan model requests send the host's own conversation UUID in
`X-Tokenplan-Session-ID`. OMP supplies its native User-Agent. Continuing a
saved chat keeps its UUID. A new chat receives a different UUID. These
settings are scoped to the Tokenplan provider.

## Catalog validation

The extension advertises no models without a key. Both `/v1/models` and
`/api/client/usage` require Bearer authorization. A rejected request,
duplicate model ID, inconsistent reasoning policy or empty usable catalog
fails discovery. A bare ID without limits or an incompatible modality such
as audio only excludes that row. Other compatible models remain available.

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
bun run test:catalog  # Node and an installed omp, after building the extension
```

The catalog test starts an isolated OMP profile for each default and explicit
selection. One profile installs the local package with `omp plugin install`,
continues a saved chat in a fresh process, and starts a second chat. A loopback
fixture changes the catalog and then only the default without replacing the profile. The test
reads the active model, its default and the available levels through OMP RPC,
then verifies each new chat's outgoing request, including an explicit override.
The same server checks the native User-Agent and conversation UUID, model ID, exact
`reasoning_effort` or its absence, history, and one generation request per
question. Metadata GETs are counted separately. The synthetic catalog does
not measure live provider capabilities or charges.

`dist/extension.js` is committed because OMP installs the plugin straight from
the git repository and the bundle must load without a build step.

## License

MIT
