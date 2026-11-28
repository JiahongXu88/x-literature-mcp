/**
 * Reproducibility-resource links stated by a paper itself: code repositories, model weights,
 * datasets, project pages. They are only REGISTERED here, never fetched or judged:
 * a GitHub link in an abstract does not mean the work is open source or reproducible
 * (see the `resources` note every discovery result carries).
 */

import { hostOf } from "./ids.js";
import type { ResourceKind, ResourceLink } from "./types.js";

const CODE_HOSTS = new Set(["github.com", "gitlab.com", "bitbucket.org", "gitee.com", "codeberg.org", "sourceforge.net"]);
const HOSTS_HOSTS = new Set(["huggingface.co", "hf.co", "modelscope.cn"]);
const DATASET_HOSTS = new Set(["zenodo.org", "figshare.com", "osf.io", "dataverse.harvard.edu", "kaggle.com", "www.kaggle.com", "data.mendeley.com"]);
/** places that point at the paper, a publisher or a social network: not resources of the work */
const NON_RESOURCE_HOSTS = new Set([
  "doi.org",
  "dx.doi.org",
  "arxiv.org",
  "www.arxiv.org",
  "export.arxiv.org",
  "openreview.net",
  "ieeexplore.ieee.org",
  "ieeexplore.ieee.org",
  "sciencedirect.com",
  "www.sciencedirect.com",
  "link.springer.com",
  "springer.com",
  "dl.acm.org",
  "onlinelibrary.wiley.com",
  "tandfonline.com",
  "www.tandfonline.com",
  "nature.com",
  "www.nature.com",
  "cell.com",
  "www.cell.com",
  "plos.org",
  "journals.plos.org",
  "frontiersin.org",
  "www.frontiersin.org",
  "mdpi.com",
  "www.mdpi.com",
  "biorxiv.org",
  "www.biorxiv.org",
  "medrxiv.org",
  "pubmed.ncbi.nlm.nih.gov",
  "ncbi.nlm.nih.gov",
  "scholar.google.com",
  "orcid.org",
  "en.wikipedia.org",
  "wikipedia.org",
  "twitter.com",
  "x.com",
  "www.youtube.com",
  "youtube.com",
  "youtu.be",
  "www.facebook.com",
  "facebook.com",
  "www.linkedin.com",
  "linkedin.com",
  "patents.google.com",
  "creativecommons.org",
]);

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`　（）()（）\[\]{}]+/giu;
const MAX_PER_RECORD = 8;

function clean(raw: string): string | null {
  let url = raw.replace(/[.,;:!?'"]+$/u, "");
  // an unbalanced closing bracket belongs to the sentence, not to the address
  while (/[)\]}]$/u.test(url) && (url.match(/[([{]/gu)?.length ?? 0) < (url.match(/[)\]}]/gu)?.length ?? 0)) url = url.slice(0, -1);
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function sameResource(a: string, b: string): boolean {
  const norm = (u: string) => u.replace(/^https?:\/\//u, "https://").replace(/#.*$/u, "").replace(/\/+$/u, "").toLowerCase();
  return norm(a) === norm(b);
}

export function classifyUrl(url: string): ResourceKind | null {
  const host = (hostOf(url) ?? "").replace(/^www\./u, "");
  if (NON_RESOURCE_HOSTS.has(host) || host === "") return null;
  let path = "";
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  const parts = path.split("/").filter(Boolean);
  if (CODE_HOSTS.has(host)) return parts.length >= 2 ? "code" : null;
  if (HOSTS_HOSTS.has(host)) {
    if (parts[0] === "datasets") return "dataset";
    if (parts[0] === "spaces" || parts[0] === "docs") return "other";
    return parts.length >= 2 ? "model_weights" : null;
  }
  if (DATASET_HOSTS.has(host)) return "dataset";
  if (/(^|\.)github\.io$/u.test(host)) return "project_page";
  if (/bilibili\.com$|zhihu\.com$|weixin\.qq\.com$|mp\.weixin\.qq\.com$|mail\.com$|gmail\.com$/u.test(host)) return null;
  return "project_page";
}

export interface StatedText {
  text: string;
  declared_in: ResourceLink["declared_in"];
}

/** Every resource link stated in the given texts, classified and de-duplicated, most important first. */
export function extractResources(texts: StatedText[]): ResourceLink[] {
  const found: ResourceLink[] = [];
  for (const { text, declared_in } of texts) {
    for (const match of text.match(URL_PATTERN) ?? []) {
      const url = clean(match);
      if (url === null) continue;
      const kind = classifyUrl(url);
      if (kind === null) continue;
      const host = (hostOf(url) ?? "").replace(/^www\./u, "");
      if (found.some((r) => sameResource(r.url, url))) continue;
      found.push({ kind, url, host, declared_in });
    }
  }
  const order: Record<ResourceKind, number> = { code: 0, model_weights: 1, dataset: 2, project_page: 3, other: 4 };
  return found.sort((a, b) => order[a.kind] - order[b.kind]).slice(0, MAX_PER_RECORD);
}

/** Licence names or URLs that mean "open" in the sense of the major open licences. */
const OPEN_LICENSE = /creativecommons\.org\/(licenses|publicdomain)\/|creativecommons\.org\/publicdomain|\/licenses\/(by|cc-by|mit|apache|gpl|lgpl|bsd|mpl|agpl|cc0|open)[:./-]|opensource\.org\/licenses|apache\.org\/licenses|gnu\.org\/licenses|spdx\.org\/licenses|(^|[\s/:])cc[- ](by|zero|0)([- ][a-z]+)*([\s/,.]|$)|public domain|开放获取|open access/iu;

export function isOpenLicense(value: string | null | undefined): boolean {
  if (value === null || value === undefined || value === "") return false;
  return OPEN_LICENSE.test(value);
}

/** Turns JATS / HTML fragments of Crossref abstracts into plain text. */
export function stripMarkup(text: string | null | undefined): string | null {
  if (text === null || text === undefined || text === "") return null;
  const decoded = text
    .replace(/<jats:title>.*?<\/jats:title>/gu, " ")
    .replace(/<\/?(?:jats:)?(?:p|sec|title|italic|bold|sup|sub|i|b|sc|underline|list|list-item)[^>]*>/gu, " ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&apos;|&#39;/gu, "'")
    .replace(/&amp;/gu, "&")
    .replace(/&nbsp;/gu, " ")
    .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/gu, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/\s+/gu, " ")
    .trim();
  return decoded === "" ? null : decoded;
}
