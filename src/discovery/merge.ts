/**
 * Cross-source de-duplication. Records are joined ONLY when a source itself says they are the same
 * paper:
 *   - the same DOI (`doi`),
 *   - the same arXiv submission, whatever its version (`arxiv_id`),
 *   - DOIs of one version family, such as the version DOIs of a preprint (`doi_version`).
 *
 * Records that merely look alike (equal title, year and first author) are never joined and never
 * hidden: each stays its own result and names the other in `possible_same_work`, so an agent sees
 * both and can check. Nothing is merged by similarity score.
 */

import { titleKey } from "./ids.js";
import type { MatchBasis, MergedWork, PossibleSameWork, SourceName, WorkRecord } from "./types.js";

/** "10.21203/rs.3.rs-12345/v1" and "10.36227/techrxiv.1.v2" -> the DOI of the preprint itself */
export function doiStem(doi: string): { stem: string; versioned: boolean } {
  const m = /^(.*?)(?:[/.]v\d+)$/iu.exec(doi);
  return m ? { stem: m[1]!, versioned: true } : { stem: doi, versioned: false };
}

function familyKey(name: string | undefined): string {
  return titleKey(name ?? "");
}

function firstAuthorFamily(record: WorkRecord): string | null {
  const first = record.authors[0];
  if (!first) return null;
  if (first.family) return familyKey(first.family);
  const parts = first.name.trim().split(/\s+/u);
  return parts.length > 0 && parts[0] !== "" ? familyKey(parts[parts.length - 1]!) : null;
}

/**
 * Whether two records may be another version of one paper: the same normalized title (long enough to
 * mean something), the same year when both state one, and the same first-author surname when both
 * state one. This only produces a cross-reference; it is not evidence enough to merge.
 */
export function titleJoinable(a: WorkRecord, b: WorkRecord): boolean {
  if (a.source.source === b.source.source) return false;
  const key = titleKey(a.title);
  if (key.length < 12 || key !== titleKey(b.title)) return false;
  if (a.year !== null && b.year !== null && a.year !== b.year) return false;
  const fa = firstAuthorFamily(a);
  const fb = firstAuthorFamily(b);
  if (fa !== null && fb !== null && fa !== fb) return false;
  return true;
}

/** which record leads a merged group when several describe the same paper */
const PRIORITY: Record<SourceName, number> = { openalex: 0, crossref: 1, arxiv: 2 };

/** Joins the records that a source identifies as the same paper; the input order is kept. */
export function mergeRecords(records: WorkRecord[]): MergedWork[] {
  const parent = records.map((_, i) => i);
  const find = (i: number): number => {
    let root = i;
    while (parent[root] !== root) root = parent[root]!;
    while (parent[i] !== i) {
      const next = parent[i]!;
      parent[i] = root;
      i = next;
    }
    return root;
  };
  const basis: MatchBasis[][] = records.map(() => []);
  const join = (i: number, j: number, why: MatchBasis): void => {
    const a = find(i);
    const b = find(j);
    if (a !== b) {
      parent[Math.max(a, b)] = Math.min(a, b);
    }
    const root = find(i);
    if (!basis[root]!.includes(why)) basis[root]!.push(why);
  };

  const byDoi = new Map<string, number[]>();
  const byStem = new Map<string, Array<{ index: number; versioned: boolean }>>();
  const byArxiv = new Map<string, number[]>();
  records.forEach((record, i) => {
    for (const doi of record.dois) {
      const list = byDoi.get(doi) ?? [];
      for (const other of list) join(i, other, "doi");
      list.push(i);
      byDoi.set(doi, list);
      // a version DOI (…/v1, …/v2) and the DOI of the preprint itself are one family
      const { stem, versioned } = doiStem(doi);
      const family = byStem.get(stem) ?? [];
      for (const other of family) if (other.versioned || versioned) join(i, other.index, "doi_version");
      family.push({ index: i, versioned });
      byStem.set(stem, family);
    }
    if (record.arxiv_id) {
      const list = byArxiv.get(record.arxiv_id) ?? [];
      for (const other of list) join(i, other, "arxiv_id");
      list.push(i);
      byArxiv.set(record.arxiv_id, list);
    }
  });

  const groupOf = records.map((_, i) => find(i));
  const groups = new Map<number, WorkRecord[]>();
  records.forEach((record, i) => {
    const list = groups.get(groupOf[i]!) ?? [];
    list.push(record);
    groups.set(groupOf[i]!, list);
  });

  const roots = [...groups.keys()].sort((a, b) => a - b);
  const merged: MergedWork[] = roots.map((root) => {
    // members in source-priority order (the sort is stable, so equals keep their input order)
    const members = [...groups.get(root)!].sort((a, b) => PRIORITY[a.source.source] - PRIORITY[b.source.source]);
    const primary = { ...members[0]! };
    for (const other of members.slice(1)) {
      if (primary.abstract === null && other.abstract !== null) primary.abstract = other.abstract;
      if (primary.keywords.length === 0 && other.keywords.length > 0) primary.keywords = other.keywords;
      if (primary.venue === null && other.venue !== null) primary.venue = other.venue;
      if (primary.authors.length === 0 && other.authors.length > 0) primary.authors = other.authors;
      if (primary.date === null && other.date !== null) primary.date = other.date;
      if (primary.year === null && other.year !== null) primary.year = other.year;
      if (primary.cited_by_count === null && other.cited_by_count !== null) primary.cited_by_count = other.cited_by_count;
      if (primary.reference_count === null && other.reference_count !== null) primary.reference_count = other.reference_count;
      if (primary.is_retracted === null && other.is_retracted !== null) primary.is_retracted = other.is_retracted;
      if (primary.oa.is_oa === null && other.oa.is_oa !== null) primary.oa = other.oa;
      if (primary.publisher === null && other.publisher !== null) primary.publisher = other.publisher;
    }
    const dois = [...new Set(members.flatMap((m) => m.dois))];
    // members are in source-priority order, so a copy the leading record declares comes first; the
    // key is the address the copy would be fetched from, so the same address is listed once
    const oaSources = [...new Map(members.flatMap((m) => m.oa_sources).map((copy) => [copy.pdf_url ?? copy.url, copy])).values()];
    const arxivMembers = members.filter((m) => m.arxiv_id);
    return {
      record: primary,
      sources: members.map((m) => m.source),
      dois,
      oa_sources: oaSources,
      arxiv_id: arxivMembers[0]?.arxiv_id ?? null,
      arxiv_version: Math.max(0, ...arxivMembers.map((m) => m.arxiv_version ?? 0)) || null,
      openalex_id: members.find((m) => m.openalex_id)?.openalex_id ?? null,
      match_basis: basis[root]!,
      possible_same_work: [],
      ranks: members.map((m) => ({ source: m.source.source, rank: m.rank })),
    };
  });

  // cross references between results that look alike (equal title, year and first author in two sources)
  const indexByRoot = new Map<number, number>(roots.map((root, i) => [root, i]));
  const byTitle = new Map<string, Array<{ group: number; record: WorkRecord }>>();
  records.forEach((record, i) => {
    const key = titleKey(record.title);
    if (key.length < 12) return;
    const mapKey = `${key}|${record.year ?? ""}`;
    const list = byTitle.get(mapKey) ?? [];
    list.push({ group: indexByRoot.get(groupOf[i]!)!, record });
    byTitle.set(mapKey, list);
  });
  const links = merged.map(() => new Set<number>());
  for (const list of byTitle.values()) {
    for (const a of list) {
      for (const b of list) {
        if (a.group === b.group) continue;
        if (titleJoinable(a.record, b.record)) links[a.group]!.add(b.group);
      }
    }
  }
  merged.forEach((m, i) => {
    m.possible_same_work = [...links[i]!].sort((x, y) => x - y).map((j) => {
      const other = merged[j]!;
      return { title: other.record.title, year: other.record.year, doi: other.record.doi, arxiv_id: other.arxiv_id, openalex_id: other.openalex_id, sources: other.sources } satisfies PossibleSameWork;
    });
  });
  return merged;
}
