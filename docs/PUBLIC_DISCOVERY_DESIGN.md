# Public discovery — design (not implemented)

**Status: design only.** Nothing in this document exists in the code. The server has no network code, no
provider module and no discovery tool, and this document is not a promise to build one. It records the design so
that an optional follow-up can start from it. It is not a gate for anything else.

Provider facts below were read from the providers' own documentation on 2026-11-27 and are marked **verified**.
Anything else is marked **to verify** and must be checked against the live service before implementation.

## 1. What this is and is not

- `search_papers` is and stays a **local corpus search**: it only sees the indexed text of the PDF folder. Zero hits
  mean "not in the local indexed text under this mode", never "the field has no such paper".
- Public discovery answers the other question — "which papers exist outside my folder?" — with **separate tools**
  that talk to public metadata services. `search_papers` is never changed into a network tool, and nothing is sent
  anywhere unless the user enables it.
- A discovered paper is a **candidate with metadata**, not full text. The tool never downloads a PDF, never claims
  that a paper was read, and never merges a candidate into the local index. The user obtains the PDF legally, puts it
  into the PDF folder, and the local tools take over.

Out of scope, permanently or for this design: automatic library downloads, uploading PDFs or page text, LLM summaries,
novelty or quality judgements, knowledge graphs, OCR, vector search, paywall bypass, any account or credential
handling other than the optional settings listed in section 6.

## 2. Tools

Both tools exist only when discovery is enabled (section 6). When it is not enabled they are either not registered
or answer with `status: "disabled"`; the choice is made at implementation time and documented in the tool description.

### `discover_public_papers`

Input:

| Field | Required | Meaning |
|---|---|---|
| `query` | yes | Free text, e.g. `"occlusion-robust multi-object tracking survey"`. This string is what leaves the machine. |
| `providers` | no | Subset of `arxiv`, `crossref`, `openalex`. Default: the enabled ones. |
| `year_from` / `year_to` | no | Publication-year window, passed to each provider that supports it; providers without the filter report `filtered_locally: true` |
| `limit` | no | Candidates per provider, at most 25 |
| `kind` | no | `preprint`, `published` or `any` (default `any`) |

Output (one JSON object, `structuredContent` plus the same text copy as the other tools):

```json
{
  "status": "ok | no_results | partial | failed",
  "query": { "raw": "…", "translated": { "crossref": "…", "arxiv": "all:… AND …" }, "kind": "any", "year_range": [2020, 2026] },
  "scope": { "providers_requested": ["crossref", "arxiv"], "providers_answered": 2, "limit": 25, "returned": 18,
             "note": "Metadata of the providers above only. Not covered by any provider: papers without DOI or arXiv id." },
  "candidates": [{ "…": "see below" }],
  "providers": [{ "name": "crossref", "status": "ok", "returned": 12, "ms": 840, "cache": "miss" }],
  "retrieved_at": "2026-11-27T10:00:00Z"
}
```

`status` describes the whole call: `ok` (every requested provider answered), `no_results` (every provider answered,
nothing found), `partial` (at least one provider failed; the candidates are what the others returned), `failed`
(nothing answered). A failed provider is never reported as "no results".

Candidate:

| Field | Meaning |
|---|---|
| `title`, `authors[]`, `year`, `venue` | As given by the provider; missing values stay `null`, nothing is inferred |
| `kind` | `preprint`, `published` or `unknown`, from provider type fields only |
| `ids` | `doi`, `arxiv`, `arxiv_version` — normalized (section 4); only what a provider stated |
| `sources[]` | `{ provider, provider_id, url, rank, score? }` — one per provider that returned this work |
| `urls` | `landing` (abstract or DOI page) and, when the provider declares one, `pdf` |
| `full_text` | `{ state: declared_open \| declared_closed \| unknown, url?, license?, basis: "provider metadata; nothing was fetched" }` |
| `verification` | Always `"unverified_metadata"` |

### `resolve_public_metadata`

Input: `doi` or `arxiv` (one required, exact), or `title` plus optional `authors[]` and `year` for a bibliographic
lookup. Output: `match: "exact" | "ambiguous" | "none"`, one `record` or a short `candidates[]`, and the same
`providers[]` status list. With an identifier the match is exact; a title lookup is always reported as a lookup with a
score, never as an identification.

## 3. Provider abstraction

```ts
interface Provider {
  readonly id: "arxiv" | "crossref" | "openalex";
  search(q: SearchRequest, signal: AbortSignal): Promise<ProviderResult>;
  resolve(r: ResolveRequest, signal: AbortSignal): Promise<ProviderResult>;
}
// ProviderResult = { status: "ok", candidates: Candidate[], reportedTotal?: number }
//                | { status: "no_results" }
//                | { status: "http_error", httpStatus: number, retryAfterS?: number }
//                | { status: "rate_limited", retryAfterS?: number }
//                | { status: "timeout" } | { status: "not_covered", reason: string }
//                | { status: "invalid_query", reason: string } | { status: "disabled", reason: string }
```

- The core merges `ProviderResult` objects and never talks HTTP itself; each provider module is one file with no
  access to the local library, the PDF folder or the cache of extracted text.
- A `not_covered` result exists so that "this provider does not index that venue / year / identifier type" is a
  distinct answer from "no results". 403 is reported as `http_error` with the status; 429 as `rate_limited`; both
  carry `retry_after_s` when the service sends it.
- Acceptance of a provider module uses two suites: **mocked HTTP** (recorded or hand-written responses, including
  error responses) for the parsing and state logic, and **live calls** (a handful of real requests, made by hand
  during development) for schema drift. The live suite is never run in continuous integration.

### Providers

| | arXiv | Crossref | OpenAlex |
|---|---|---|---|
| Endpoint | `https://export.arxiv.org/api/query?search_query=…` (Atom 1.0) | `https://api.crossref.org/works?query.bibliographic=…`, `https://api.crossref.org/works/{doi}` | `https://api.openalex.org/works?…` |
| Account | none | none; optional `mailto` contact | API key required for real use (**verified**); free |
| Query scope | title, abstract, authors, comments, journal reference, category (`ti`, `abs`, `au`, `co`, `jr`, `cat`, `all`); `submittedDate` window (**verified**) | deposited Crossref metadata: bibliographic query over titles, authors, ISSNs, years (`query.bibliographic`); filters `type`, `from-pub-date`, `until-pub-date` (**verified**) | works with title, abstract, authors, topics, citations (**to verify** field list) |
| Rate limit | "no more than one request every three seconds, and … a single connection at a time", across all machines under the user's control (**verified**, Terms of Use) | Advertised in `X-Rate-Limit-Limit` / `X-Rate-Limit-Interval` (**verified**). Public pool without contact information, measured 2026-11-27: `x-rate-limit-limit: 1`, `x-rate-limit-interval: 1s`, `x-concurrency-limit: 1`. HTTPS plus a `mailto` contact is routed to a separate "polite pool" (**verified**); its limit is read from the same headers | Budget-based: without a key USD 0.01 per day (demos only), with a free key USD 1 per day; at most 100 requests per second for everyone; over budget → HTTP 429 (**verified**). Costs per request: singleton free, list 0.0001, search 0.001 (**verified**) — about 1,000 searches per day with a free key, about 10 without |
| Version / type | Versions `v1`, `v2`, … selectable with `id_list=…vN` (**verified**); every record is a preprint, optionally with `<arxiv:journal_ref>` and `<arxiv:doi>` (**verified**) | Work types such as journal article, proceedings article; preprint servers register `posted-content` (**to verify** against `/types`) | Types incl. preprint (**to verify**) |
| Licence of metadata | CC0 1.0 (**verified**) | No claim of ownership; items "may be cached and incorporated" (**verified**) | CC0 (**to verify**) |

Notes that shape the implementation:

- arXiv asks for a 3-second delay between consecutive calls and to cache results, because its results change once a
  day (**verified**). `max_results` is at most 2000 per request (**verified**). Errors also arrive as an Atom feed,
  with a single entry that represents the error (**verified**) — parsing must check for that entry instead of
  trusting the HTTP status, which is **to verify** for error cases.
- arXiv's terms forbid storing and serving e-prints and circumventing rate limits, and ask tools to link to the
  abstract page (**verified**). This design never fetches e-prints.
- Crossref: `rows` at most 1000, `offset` at most 10 000 (then `cursor=*`), `select` to trim responses,
  `/works/{doi}/agency` tells whether a DOI belongs to Crossref (other agencies → 404) (**verified**). The Crossref
  documentation in the public `rest-api-doc` repository is marked deprecated; the current documentation is served at
  `https://api.crossref.org/` (**verified**) and must be used for the remaining details.
- Crossref's public pool answers one request at a time. A multi-provider query therefore runs providers **in
  sequence**, not in parallel, with the per-provider minimum interval in section 5.

## 4. Identifiers, versions, duplicates

- **DOI**: lower-case, strip an `https://doi.org/` / `http://dx.doi.org/` prefix and trailing `.,;)]`. The string as
  printed is kept in `raw`.
- **arXiv id**: new style `YYMM.NNNNN` and old style `arch-ive/NNNNNNN`, optional `vN`. `arxiv` is the unversioned id,
  `arxiv_version` the version the provider returned.
- **Same DOI → one candidate** with one entry in `sources[]` per provider. This is the only automatic merge.
- **Preprint and published version** are joined into one candidate only when provider metadata states the relation
  (arXiv `<arxiv:doi>`, Crossref `relation`, OpenAlex work ids — **to verify** the last two). Otherwise they remain
  two candidates, each with its own `kind`; title similarity may add `possible_same_work: { candidate_id, score }`
  but never merges or hides a record.
- Title similarity, when used at all, is a normalized exact-title comparison with equal first-author surnames; no
  fuzzy thresholds in the first milestone.

## 5. Requests, timeouts, caching

- Minimum interval per provider: arXiv 3 s (hard), Crossref taken from the response headers with a floor of 1 s,
  OpenAlex 100 ms ceiling but budget-driven. One request in flight at a time per provider, across all calls of the
  server process.
- Timeout 10 s per request by default (`X_LIT_DISCOVERY_TIMEOUT_S`, 1–60). A timed-out request is reported as
  `timeout`; there is no automatic retry. A `429` or `Retry-After` puts the provider into a local cool-down until the
  stated time; calls during the cool-down return `rate_limited` immediately.
- Responses are cached under `<X_LIT_CACHE_DIR>/discovery/<provider>/<sha256 of normalized request>.json` with
  `retrieved_at` and a TTL of 24 h for arXiv and Crossref (results change slowly) and 6 h for OpenAlex. A cache entry
  older than its TTL is used only when the refresh fails, and the result then carries `stale: true`. The folder is
  capped (1,000 entries, oldest first).
- Timeouts, 429/403/5xx and invalid queries are counted on stderr; nothing is logged elsewhere.

## 6. Enabling, settings, privacy

Discovery is **off by default**. It becomes available only when the user sets `X_LIT_DISCOVERY=1` (and names the
providers with `X_LIT_DISCOVERY_PROVIDERS=arxiv,crossref`; the default list is empty). Optional per-provider settings:
`X_LIT_DISCOVERY_MAILTO` (Crossref polite pool, an address the user chooses to send), `X_LIT_OPENALEX_KEY`.
Without these two, only arXiv and Crossref's public pool are used. Keys are read from the environment and never
written to disk, receipts or results.

What leaves the machine, per call: the `query` / identifier string, the usual HTTP request metadata (IP address,
`User-Agent: x-literature-mcp/<version>`), and the optional `mailto`. What never leaves the machine: local PDFs, file
names, the library listing, `paper_id`s, page text, search history, receipts, any research context. Discovery tools
take no local identifier and never read the PDF folder; a query has to be typed by the caller. Hosts that log tool
calls will see the query string there.

## 7. Milestones and acceptance

| Milestone | Content | Acceptance |
|---|---|---|
| D1 | Provider interface, arXiv + Crossref modules, `discover_public_papers`, disabled by default | Mocked suite: parse, merge, every failure state, cool-down, cache; live: 10 hand-run queries per provider return and parse |
| D2 | `resolve_public_metadata`, `not_covered`, preprint/published relation | Mocked suite incl. non-Crossref DOI → `not_covered`; ambiguous title lookup → `ambiguous` |
| D3 | OpenAlex module with key | Mocked suite with 429 and budget headers; live: 10 queries with and without key |

Each milestone ends with: no network code runs when `X_LIT_DISCOVERY` is unset (asserted by a test that fails on any
outbound socket), the existing seven tools unchanged (existing test suite green), and the README section "no network"
updated to say exactly what is different when discovery is enabled.
