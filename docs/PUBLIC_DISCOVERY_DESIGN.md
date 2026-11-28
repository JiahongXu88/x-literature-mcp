# Public discovery — design, and what was built

**Status (2026-11-28): implemented in 0.4.0, off by default.** Sections 1–7 below are the design written on
2026-11-27, kept unchanged as a record of the plan. Where they differ from the code, the code and the
[README](../README.md#public-paper-discovery-optional-network) win; section 0 lists the differences.

Provider facts in sections 1–7 were read from the providers' own documentation on 2026-11-27 and are marked
**verified** there; **to verify** items were checked against the live services before and during implementation,
and the results are in section 0.

## 0. As built in 0.4.0

**Tools.** Four lookup tools exist, and only when `X_LIT_DISCOVERY` is set (otherwise they are not registered):
`discover_public_papers`, `count_public_papers`, `trace_public_citations` and `resolve_public_paper` (the design's
`resolve_public_metadata`). A fifth tool, `download_oa_pdf`, exists only when `X_LIT_OA_DOWNLOAD_DIR` is also set.
It was not in the design, which said the tools would never download; it downloads one PDF per explicit call from
an address a source declares open, under the rules in the README ("Open-access download"). It never fetches an
arXiv e-print source archive, and nothing is downloaded unless a call asks for it.

**Names.** The parameter is `sources` (not `providers`); results are `results[]` with `sources[]` next to them
(not `candidates[]` / `providers[]`), and the time stamp is `fetched_at`. Identifiers are top-level record fields
(`doi`, `dois`, `arxiv_id`, `arxiv_version`, `openalex_id`), not an `ids` object. There is no `verification` field:
the README states for every field that it is what a source declares.

**Search parameters.** Instead of `kind` and `limit`: `match` (`phrase`, `words`, `boolean`), `search_in`
(`default`, `title`, `fulltext`), `types`, `venue`, `oa_only`, `sort`, `limit_per_source` (1–25), `page`, and
`with_abstract`. The reason for each source's status is in `sources[].status`, one value per source; the tool's own
`status` summarises them and is `partial` when some sources failed.

**Two tools the design did not have.** `count_public_papers` (per-year indexing counts, reported per source and
never summed, with what the call cost OpenAlex) and `trace_public_citations` (references, and citing works where a
source lists them; Crossref answers `not_covered` for citing works).

**Joining.** Records are joined only by an identifier a source states: the same DOI, the same arXiv submission, or
DOIs of one version family (`match_basis`: `doi`, `arxiv_id`, `doi_version`). A look-alike record stays separate and
is listed as `possible_same_work`. `resolve_public_paper` with a `title` does a phrase search in titles and reports
`match.title_exact`; it is a lookup, never an identification.

**Enabling.** `X_LIT_DISCOVERY=openalex,crossref,arxiv` (any subset, or `all` / `1`); there is no
`X_LIT_DISCOVERY_PROVIDERS`. A wrong value in any optional setting is ignored with a warning on stderr; it never
stops the server. With the variable unset the server offers no discovery tool and makes no connection:
`tests/optional.e2e.test.ts` runs the seven local tools under a guard that records every connection attempt and
name resolution of the process (with positive controls that prove the guard sees a call when one is made), and
`tests/network-surface.test.ts` checks that only the metadata gateway and the PDF downloader can reach a network
module at all.

**Requests.** 20 seconds per request by default (`X_LIT_DISCOVERY_TIMEOUT_S`, 1–120), not 10. One automatic retry,
only for HTTP 500/502/503/504 and for 429 when the announced wait is at most 2.5 seconds. Minimum intervals:
OpenAlex 200 ms, Crossref 1 s, arXiv 3.2 s; one request in flight per source.

**Cache and pauses.** `<X_LIT_CACHE_DIR>/discovery/response/<two characters>/<key>.json` (or
`X_LIT_DISCOVERY_CACHE`; `0` switches the cache off). Only HTTP 200 bodies are cached: list answers for 6 hours,
single records for 24 hours, venue-name lookups for 7 days. An entry past its time is requested again; there is no
stale-if-error. After a 429 the source pauses for the announced time (between 5 seconds and 15 minutes), kept in
`discovery/cooldown/<source>.json` so that a new session respects it too.

**OpenAlex without a key.** Section 3 says a key is required and the keyless budget is USD 0.01 per day. Observed on
2026-11-28: OpenAlex answers without a key, with a budget of USD 0.10 per day per public IP address (a search costs
0.001, other list calls 0.0001); a free key raises the budget tenfold. So all three sources work with no account,
and `X_LIT_OPENALEX_KEY` is optional.

**Found by the live services, fixed before release.** Five request defects that simulated answers had not caught:
the Crossref list route rejects the `select` field list that was sent (HTTP 400); the Crossref single-work route
takes no `select` (HTTP 400); every Crossref failure was treated as "not found"; OpenAlex sort orders need the
`sort=` parameter (HTTP 400); OpenAlex reference lists need `referenced_works` to be requested (otherwise always 0).
`tests/discovery-live-shape.test.ts` pins the request shapes the live services accept, with recorded answers, and
runs in continuous integration. The live requests themselves (15 steps, small, by hand) are not part of the
repository's test run.

**Found by a real client, fixed before release.** In a headless Claude Code session a five-word topic was passed as
written (`match` is `phrase` by default): OpenAlex and arXiv had nothing for that exact phrase and Crossref answered
with three fuzzy matches — an agent could have taken that for "nothing exists". When a source answers `no_results`
for a phrase, the answer now says what `phrase` asked for and names `"match": "words"` (the same for a count of 0);
the `match` description of the tools says which mode is for a topic in the user's own words. Checked live afterwards:
with `match: words` the same query returned 11 OpenAlex records, the first a 2024 survey of multi-object tracking,
where `phrase` had returned none. The default stays `phrase`: it is the narrowest reading of what was typed, and
with the note the wider search is one more call away.

**Where the code is.** `src/discovery/providers/{openalex,crossref,arxiv}.ts` turn answers into records;
`src/discovery/http.ts` is the only code that requests metadata and `src/discovery/download.ts` the only code that
downloads; `src/optional.ts` registers the tools. None of them reads the PDF folder; only `src/discovery/ingest.ts`
touches the library, to index a downloaded file when the download folder is inside `X_LIT_PDF_ROOT` (it looks the
saved file up under its real path, because the library lists files from the real path of the folder; the first
continuous-integration run of the release caught that this was compared as configured, which fails for a folder
reached through a junction, a symbolic link or a short name).

**Not built, on purpose.** Everything section 1 lists as out of scope stays out: no automatic downloads of search
results, no uploading, no model, no crawling, no paywall or login bypass, no browser session, no CNKI.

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
