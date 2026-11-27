/**
 * Bibliographic identifiers taken from a reference as printed. Deterministic rules
 * only: an identifier is reported when the text contains one, never inferred from a
 * title, an author or a year. `raw_text` always stays as printed; these are
 * normalized views of it.
 *
 * Nothing is repaired across line breaks or inner spaces. An identifier that the text
 * layer split may therefore be missing: a DOI that ends in a hyphen, or that is
 * followed by a letter or a digit after a space (which may be its cut-off tail), is
 * not reported at all. A reported identifier is thus either complete or at least not
 * visibly cut; `raw_text` remains the authority.
 */

const DOI_PATTERN = /(?:doi:|https?:\/\/doi\.org\/|doi:\s*)?(10\.\d{4,9}\/[^\s"<>[\]]+)/i;
const ARXIV_NEW = /arxiv(?:\.org)?[/:\s.]*(?:abs|pdf)?[/\s]?(\d{4}\.\d{4,5})(?:v(\d{1,3}))?/i;
const ARXIV_OLD = /arxiv(?:\.org)?[/:\s.]*(?:abs|pdf)?[/\s]?([a-z][a-z-]*(?:\.[a-z]{2})?\/\d{7})(?:v(\d{1,3}))?/i;
/**
 * a DOI normally ends at one of these: the "[13]" or "(2020)" of what follows, a
 * closing bracket or quote, sentence punctuation, or the end of the entry
 */
const DOI_RIGHT_DELIMITERS = new Set([... "\"'”’.,;:!?)([]{}"]);

export interface ReferenceIds {
  doi?: { value: string; url: string };
  arxiv?: { id: string; version: number | null; url: string };
}

function despace(text: string): string {
  return (
    text
      // "10. 1109/": spaces inside the registrant part
      .replace(/10\s*[.．]\s*\d{4,9}\s*[/／]/gu, (span) => span.replace(/\s+/gu, ""))
      // "arXiv 2203.01383": a space between the marker and the rest of the same line
      .replace(/\barxiv[ \t]+/giu, "arxiv")
  );
}

/** The first DOI-shaped string of the text, or undefined when there is none or it may be cut. */
function findDoi(text: string): string | undefined {
  const match = DOI_PATTERN.exec(text);
  const printed = match?.[1];
  if (match === null || printed === undefined) return undefined;
  const value = printed
    .replace(/[.,;)\]］」，；:：]+$/u, "")
    .trim()
    .toLowerCase();
  if (!/^10\.\d{4,9}\/\S+$/u.test(value) || value.endsWith("-")) return undefined;
  const after = text.slice(match.index + match[0].length).replace(/^\s+/u, "");
  if (after !== "" && !DOI_RIGHT_DELIMITERS.has(after[0]!)) return undefined;
  return value;
}

export function extractIdentifiers(rawText: string): ReferenceIds {
  const text = despace(rawText.normalize("NFKC"));
  const ids: ReferenceIds = {};
  const doi = findDoi(text);
  if (doi !== undefined) ids.doi = { value: doi, url: `https://doi.org/${doi}` };
  const arxiv = ARXIV_NEW.exec(text) ?? ARXIV_OLD.exec(text);
  if (arxiv !== null) {
    const id = (arxiv[1] ?? "").toLowerCase();
    const version = arxiv[2] !== undefined && arxiv[2] !== "" ? Number.parseInt(arxiv[2], 10) : null;
    const suffix = version === null ? "" : `v${version}`;
    if (/^\d{4}\.\d{4,5}$/u.test(id) || /^[a-z][a-z-]*(?:\.[a-z]{2})?\/\d{7}$/u.test(id)) {
      ids.arxiv = { id, version, url: `https://arxiv.org/abs/${id}${suffix}` };
    }
  }
  return ids;
}
