/**
 * Shared types of the optional public-discovery feature.
 *
 * Nothing in this folder reads the local PDF library: the network tools only send what the caller passes
 * to them (query text, identifiers). The only thing written locally is an open-access PDF that the
 * caller explicitly asked to download, into the directory the user named for that purpose.
 */

export type SourceName = "openalex" | "crossref" | "arxiv";

export const NETWORK_SOURCES = ["openalex", "crossref", "arxiv"] as const;

export type NetworkSource = (typeof NETWORK_SOURCES)[number];

/**
 * `ok` and `no_results` are answers; `not_covered` says the source cannot answer this question.
 * Everything else is a failure of the request, never an empty answer.
 */
export type ProviderState =
  | "ok"
  | "no_results"
  | "not_found"
  | "not_covered"
  | "disabled"
  | "invalid_query"
  | "http_error"
  | "rate_limited"
  | "timeout"
  | "network_error"
  | "forbidden"
  | "auth_error"
  | "invalid_response";

export interface SourceStatus {
  source: SourceName;
  status: ProviderState;
  /** one sentence; set unless the status is ok / no_results / not_covered */
  message?: string;
  /** seconds until a retry may succeed (rate limits) */
  retry_after_s?: number | null;
  http_status?: number | null;
  /** `hit` when the answer came from the local response cache, `miss` when it was fetched; absent after a failure */
  cache?: "hit" | "miss";
}

export interface AuthorRef {
  /** name as printed by the source */
  name: string;
  given?: string;
  family?: string;
}

export type ResourceKind = "code" | "model_weights" | "dataset" | "project_page" | "other";

export interface ResourceLink {
  kind: ResourceKind;
  url: string;
  host: string;
  /** where the link was stated: paper abstract, arXiv comment, title, or record metadata */
  declared_in: "abstract" | "comment" | "title" | "metadata";
}

/** A place where the source declares a lawful open-access copy; nothing here is downloaded. */
export interface OaSource {
  url: string | null;
  pdf_url: string | null;
  license: string | null;
  version: string | null;
  host: string | null;
  source: SourceName;
}

export interface RecordSource {
  source: SourceName;
  /** identifier of the record inside its source (W…, DOI, arXiv id) */
  id: string;
  url: string | null;
  /** type label exactly as the source gives it */
  raw_type: string | null;
}

/** One bibliographic record as returned by ONE source, before cross-source merging. */
export interface WorkRecord {
  key: string;
  title: string;
  year: number | null;
  /** as precise as the source gives it: YYYY, YYYY-MM or YYYY-MM-DD */
  date: string | null;
  /** type label of the source (article, preprint, proceedings-article, …) */
  type: string | null;
  authors: AuthorRef[];
  venue: string | null;
  volume: string | null;
  issue: string | null;
  pages: string | null;
  publisher: string | null;
  /** preferred (published) DOI, lower-case without prefix */
  doi: string | null;
  /** every DOI the source attaches to this record, lower-case */
  dois: string[];
  arxiv_id: string | null;
  arxiv_version: number | null;
  openalex_id: string | null;
  abstract: string | null;
  keywords: string[];
  language: string | null;
  cited_by_count: number | null;
  reference_count: number | null;
  is_retracted: boolean | null;
  oa: { is_oa: boolean | null; status: string | null };
  oa_sources: OaSource[];
  /** licence names or URLs as declared by the source, open or not */
  declared_licenses: string[];
  resources: ResourceLink[];
  landing_url: string | null;
  /** position inside the result list of its source (1-based); null when the list is not ranked */
  rank: number | null;
  /** relevance score of the source when it gives one */
  score: number | null;
  source: RecordSource;
  /** fields the source gives that the common shape does not map (arXiv categories and comment, …) */
  extra?: Record<string, string[]>;
}

/**
 * How several source records were recognised as the same paper. Every basis is a statement of a
 * source (the same DOI, the same arXiv submission, DOIs of one version family); title similarity is
 * never a basis, it only produces a cross-reference (`MergedWork.possible_same_work`).
 */
export type MatchBasis = "doi" | "arxiv_id" | "doi_version";

/** Another result that may be another version of the same paper (equal title, year and first author, but no identifier link). */
export interface PossibleSameWork {
  title: string;
  year: number | null;
  doi: string | null;
  arxiv_id: string | null;
  openalex_id: string | null;
  sources: RecordSource[];
}

export interface MergedWork {
  /** the richest source record */
  record: WorkRecord;
  sources: RecordSource[];
  dois: string[];
  /** every copy the member records declare open, in the order the sources list them */
  oa_sources: OaSource[];
  arxiv_id: string | null;
  arxiv_version: number | null;
  openalex_id: string | null;
  match_basis: MatchBasis[];
  /** results of the same answer that may be another version of this paper; they stay separate records */
  possible_same_work: PossibleSameWork[];
  /** ranks of the merged records inside their own source lists */
  ranks: { source: SourceName; rank: number | null }[];
}
