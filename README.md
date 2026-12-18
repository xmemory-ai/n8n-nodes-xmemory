# n8n-nodes-xmemory

**xmemory** is a memory interface with natural-language inputs and outputs, backed by schema under the hood.

Community n8n node for [xmemory](https://xmemory.ai) `read`, `write`, and `create instance` operations. [This overview](https://xmemory.ai/integration-overview/) gives detailed description of xmemory.

[n8n](https://n8n.io/) is a [fair-code licensed](https://docs.n8n.io/sustainable-use-license/) workflow automation platform.

## Installation

Check out [installation guide](https://xmemory.ai/n8n) and register your interest at [xmemory website](https://xmemory.ai) to get an API key.

## Operations

- `Create Instance`: Calls `POST /clusters/{cluster_id}/instances`. Pick a **Cluster** (from the list by name, or by ID), and provide an **Instance Name** and a valid XMD **Schema**, written as YAML or as JSON. A schema is required to create an instance. Under **Schema Format** JSON, text whose every top-level key is one an XMD schema has (`xmd_version`, `title`, `description`, `objects`, `relations`), with `xmd_version`, with `objects` whose values are objects, at least one of them with `fields`, or with both `objects` and `relations` given as objects, empty ones included, every value of `objects` an object, is sent as XMD, its text as it is, surrounding whitespace trimmed and a lone half of a surrogate pair written as its escape, so every decoded character and each number's own token are kept (`1.0` stays a float), and one whose names or strings hold an unpaired UTF-16 surrogate stops with an error before any request, since xmemory cannot take one; any other JSON, such as a JSON Schema, is sent as before and, on an n8n host that shows execution hints, shows a deprecation warning. Every object in the schema needs a `primary_key`, the fields that tell one of its records from another, and xmemory stores each key field as required: a schema with an object that has no `primary_key` is refused, and the error names that object. An older self-hosted xmemory API may still take an object with no key.
- `Write`: Calls `POST /instances/{instance_id}/write`. Writes text into memory using the instance schema. Optionally pass a **Trace ID**, and say how the text is read: its **Locale** (one of the tags xmemory takes, in any case: `de-DE`, `en-AU`, `en-CA`, `en-GB`, `en-US`, `es-ES`, `fr-FR`, `it-IT`, `ja-JP`, `nl-NL`, `pt-BR`, `pt-PT` or `zh-CN`, any other tag such as `en-NZ` or a bare `en` being refused; for all-digit dates, decimal marks and phone numbers) and its **Time Zone** (an IANA name such as `Europe/Paris`, for times given without one), both filling in only what the schema leaves open in fields whose schema declares a format (the schema decides first: a field's format, then a date order its description writes, then the schema's locale, so `03/04/2026` beside `DD/MM/YYYY` is 3 April under `en-US`), though the Time Zone also gives the day a write with no Reference Date is dated by, and its **Reference Date** (`YYYY-MM-DD`, the date it was written, for dates without a year and words such as "tomorrow"; an expression gives it as text, such as `{{ $now.toISODate() }}`, and an expression that gives no day for an item, as one reading a missing field or a date it cannot read does, stops that item with an error, as a date object, a number or a list does, since Reference Date takes a day written as text); an expression for Locale or Time Zone must give text, and a list or other value stops the item; Locale and Time Zone need an xmemory API that takes them, as the 0.13.0 entry of `CHANGELOG.md` says. If you run your own xmemory API, use a release from 30 November 2026 or later.
- `Read`: Calls `POST /instances/{instance_id}/read`. Queries memory using a free-form natural-language query. Supported modes: `single-answer` (short summary), `raw-tables` (structured SQL-like representation), `xresponse` (schema-based structured response). Optionally restrict the read to specific objects via **Scope Objects** (identified by their user-defined primary key) together with a **Relations Scope** (`no_relations` or `all_relations`), and pass a **Trace ID**.

Every operation returns the xmemory API payload directly: the response envelope (`{ids, items, errors, console_url}`) is unwrapped, so downstream nodes receive the operation result (read result, `write_id`, created instance, …). Errors are raised as node errors.

A write's result also carries its `changes` summary: the records the write created, updated and deleted, and, when there are any, the values a field could not store as given, each with the record, the field, the value given, what was stored for it and the reason.

When a `Read` query bundles several independent questions, the server may decompose it into sub-queries and answer each one. The read result keeps the combined `reader_result` and adds `reader_results` — one entry per sub-query (`{ sub_query, reader_result, error }`), so downstream nodes can consume each answer separately. A single-intent query yields one entry.

### How account errors surface

When the xmemory accounts API rejects a call, the node turns the structured error envelope (`errors[0].code` / `details`) into a readable node-error message rather than a bare HTTP status:

- **Quota exhausted** (`HTTP 402`, code `QUOTA_EXCEEDED`): the message notes the daily or monthly limit and, when the server provides one, a `retry after Ns` hint. This is **not** retried automatically — the tenant has used up its plan allowance.
- **Trial ended / subscription lapsed** (`HTTP 402`, code `TRIAL_ENDED`): the message hints to subscribe to continue. Not retryable.
- **Rate limited** (`HTTP 429`, code `RATE_LIMITED`): a genuine velocity limit; the message labels it as such. n8n's HTTP layer may itself retry `429`s, but the node adds no extra retry logic.

### How a rejected write surfaces

An xmemory API that checks writes, as api.xmemory.ai does from the release that refuses incomplete writes, refuses a write that leaves out part of a record's key, leaves out a required field that has no default on a record it creates, or would clear a required field: nothing of that write is stored, and its `rejection` details name each incomplete record and its fix, up to 100 records, with a count of any more (`more_incomplete_records`). Fix them and send the whole text again; with more than the listed records to fix, another refusal names the rest. An older self-hosted API may store part of such a write. When the API rejects a write (code `VALIDATION_ERROR`), the node error shows the API's message and, when the API sends them, its `rejection` details. With **Continue On Fail**, the output item carries them as `rejection`. A warning that a stored write comes back with is shown as an execution hint on an n8n host that shows them, once the node's run completes: when a later item stops the node, the error carries that item's own hints only.

If you enable workflow-level **Retry On Fail**, note that quota and trial errors are not transient and will keep failing until the underlying account state changes.

## Credentials

- `Base URL`: xmemory API base URL, for example `https://api.xmemory.ai`.
- `API Key`: API key used to authenticate against the xmemory API (sent as `Authorization: Bearer <key>`). Register your interest at [xmemory.ai](https://xmemory.ai); we will reach out to discuss your scenario and issue an API key.

Every request this node makes also carries `X-Xmemory-Client: n8n-nodes-xmemory/<version> (n8n)`, so xmemory can tell this node's traffic apart from generic HTTP clients. It is a dedicated header rather than `User-Agent`, which n8n and its HTTP stack set for themselves.

## Resources

- [tutorial for xmemory usage from n8n](https://xmemory.ai/n8n/)
- [xmemory documentation](https://xmemory.ai/integration-overview/)
- [n8n community nodes documentation](https://docs.n8n.io/integrations/#community-nodes)

## Compatibility

This package targets the current community-node API version (`n8nNodesApiVersion: 1`). Validate against the n8n version you run in your environment.

## Releasing

Releases are manual and version-driven:

1. Bump the `version` in `package.json` via a pull request and merge it to `main`. Keep it to three numeric components of at most three digits, without leading zeros (a prerelease or build suffix is fine) — the build fails otherwise, because the API records no version for anything else.
2. Follow `CLIENT-HEADER-VERIFY.md` to confirm the `X-Xmemory-Client` header this node sends actually reaches the API on all three request paths. Nothing in this repo can check that — the code that applies the credential's headers lives in the n8n runtime, which this package does not depend on. Do this before publishing; an npm version cannot be replaced once it is out.
3. Check that api.xmemory.ai runs any xmemory API release the version's `CHANGELOG.md` entry says it needs: 0.12.0 needs the one that extracts every text write the same way, live since 30 November 2026.
4. Run the **Publish** workflow (`Actions` → `Publish` → `Run workflow`, or `gh workflow run publish.yml`).

The workflow publishes the current `package.json` version to npm and then pushes a matching git tag (`X.Y.Z`). If a tag for that version already exists, the run fails — bump the version first.
