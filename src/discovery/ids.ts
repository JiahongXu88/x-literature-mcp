/**
 * Identifier handling for public discovery: DOIs, arXiv ids (with and without version), OpenAlex ids,
 * ISSNs and the title key used for cross-source de-duplication.
 * Pure functions; nothing here touches the network or the disk.
 */

const DOI_PREFIX = /^(?:info:doi\/|https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/iu;
const DOI_SHAPE = /^10\.\d{4,9}\/\S+$/u;
/** new-style id (YYMM.NNNN[N]) and the pre-2007 id with a subject class (e.g. cs/0112017) */
const ARXIV_NEW = /\b(\d{4}\.\d{4,5})(v\d+)?\b/u;
const ARXIV_OLD = /\b([a-z-]+(?:\.[a-z]{2})?\/\d{7})(v\d+)?\b/iu;
const ARXIV_DOI = /^10\.48550\/arxiv\./iu;
const OPENALEX = /^[Ww]\d{1,12}$/u;

export interface ArxivRef {
  /** without version, e.g. "1602.00763" */
  id: string;
  /** version number when the reference carried one */
  version: number | null;
}

export type RefKind = "doi" | "arxiv" | "openalex" | "unknown";

export interface ParsedRef {
  kind: RefKind;
  doi: string | null;
  arxiv: ArxivRef | null;
  openalex: string | null;
}

/** Lower-case DOI without prefix; null when the text is not shaped like a DOI. */
export function normalizeDoi(input: string): string | null {
  let s = input.trim();
  if (!s) return null;
  s = s.replace(DOI_PREFIX, "");
  if (/^doi\s*[:=]\s*/iu.test(s)) s = s.replace(/^doi\s*[:=]\s*/iu, "");
  // a DOI quoted at the end of a sentence keeps its trailing punctuation
  s = s.replace(/[.,;:]+$/u, "");
  // "(10.1000/abc.123)" or "[10.1000/abc.123]": brackets that wrap the WHOLE reference go; a
  // bracket inside a DOI (old Wiley ids start with "(SICI)" after the slash) stays
  const wrapped = /^[(\[{<]"?(.+?)"?[)\]}>]$/u.exec(s);
  if (wrapped) s = wrapped[1]!;
  if (s.includes("%")) {
    try {
      s = decodeURIComponent(s);
    } catch {
      // keep the raw text
    }
  }
  s = s.replace(/\s+/gu, "");
  return DOI_SHAPE.test(s) ? s.toLowerCase() : null;
}

export const doiUrl = (doi: string): string => `https://doi.org/${doi}`;

/** The DataCite DOI that arXiv registers for every submission (versionless form). */
export const arxivDoi = (arxivId: string): string => `10.48550/arxiv.${arxivId}`;

export function arxivAbsUrl(arxivId: string, version?: number | null): string {
  return `https://arxiv.org/abs/${arxivId}${version ? `v${version}` : ""}`;
}

/** Accepts "1602.00763", "arXiv:1602.00763v2", abs/pdf URLs and 10.48550/arxiv.* DOIs. */
export function parseArxivRef(input: string): ArxivRef | null {
  let s = input.trim();
  if (!s) return null;
  s = s.replace(/[.,;:]+$/u, "");
  const doi = normalizeDoi(s);
  if (doi && ARXIV_DOI.test(doi)) s = doi.replace(ARXIV_DOI, "");
  else if (/^arxiv[:/\s.-]*\d/iu.test(s) || /^arxiv[:/\s.-]*[a-z]/iu.test(s)) s = s.replace(/^arxiv[:/\s.-]*/iu, "");
  const m = ARXIV_NEW.exec(s) ?? ARXIV_OLD.exec(s);
  if (!m) return null;
  const id = (m[1] as string).toLowerCase();
  const version = m[2] ? Number((m[2] as string).slice(1)) : null;
  if (version !== null && !(Number.isInteger(version) && version >= 1 && version <= 9999)) return null;
  return { id, version };
}

export function parseOpenAlexRef(input: string): string | null {
  const s = input.trim().replace(/[.,;:]+$/u, "").replace(/^https?:\/\/(?:api\.)?openalex\.org\/(?:works\/)?/iu, "");
  return OPENALEX.test(s) ? s.toUpperCase() : null;
}

/** Classifies one identifier reference (DOI, arXiv id or URL, OpenAlex id or URL). */
export function parseRef(input: string): ParsedRef {
  const base: ParsedRef = { kind: "unknown", doi: null, arxiv: null, openalex: null };
  const s = input.trim();
  if (!s) return base;
  const openalex = parseOpenAlexRef(s);
  if (openalex && !/^https?:\/\//iu.test(s)) return { ...base, kind: "openalex", openalex };
  const doi = normalizeDoi(s);
  if (doi && ARXIV_DOI.test(doi)) {
    const arxiv = parseArxivRef(doi);
    return arxiv ? { ...base, kind: "arxiv", doi, arxiv } : { ...base, kind: "doi", doi };
  }
  if (doi) return { ...base, kind: "doi", doi };
  const arxiv = parseArxivRef(s);
  if (arxiv) return { ...base, kind: "arxiv", arxiv };
  if (openalex) return { ...base, kind: "openalex", openalex };
  return base;
}

/** Digits and X only, upper-case: "1000-1234" -> "10001234". */
export function normalizeIssn(input: string | null | undefined): string | null {
  if (!input) return null;
  const s = input.replace(/[\s-]/gu, "").toUpperCase();
  return /^\d{7}[\dX]$/u.test(s) ? s : null;
}

const NOT_LETTER_OR_DIGIT = /[^\p{L}\p{N}]+/gu;
const COMBINING = /\p{M}+/gu;

/**
 * Title key for de-duplication: case-folded, diacritics folded, without punctuation or spaces.
 * Chinese and other scripts are kept as they are (no translation, no segmentation).
 */
export function titleKey(title: string | null | undefined): string {
  if (!title) return "";
  return title
    .normalize("NFKD")
    .replace(COMBINING, "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(NOT_LETTER_OR_DIGIT, "");
}

/** Four-digit year at the start of a date-like string ("2023", "2023-05", "2023-05-01T…"); null if none. */
export function yearOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) return value >= 1000 && value <= 3000 ? value : null;
  const m = typeof value === "string" ? /^\s*(\d{4})\b/u.exec(value) : null;
  return m ? Number(m[1]) : null;
}

export function hostOf(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase() || null;
  } catch {
    return null;
  }
}
