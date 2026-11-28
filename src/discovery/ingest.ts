/**
 * Makes a downloaded PDF part of the local library.
 *
 * This only exists when the user placed the download folder INSIDE X_LIT_PDF_ROOT: that placement is
 * the explicit opt-in that says "downloaded papers belong to my library". With a download folder
 * outside the library nothing is indexed by the network tool; the user moves the file and calls
 * `refresh_index`.
 *
 * The network code never holds the Library; it gets the function returned here.
 */

import { realpath } from "node:fs/promises";
import { join, resolve as resolvePath } from "node:path";

import type { Library, View } from "../library.js";
import type { Ingest, IngestReport } from "./aggregate.js";
import { canonicalPath, isInside } from "./config.js";

/** What the host does with a saved PDF: rescan the library folder and parse that one file. */
async function ingestDownloadedPdf(library: Library, absolutePath: string): Promise<IngestReport> {
  let view: View;
  try {
    view = await library.view({ force: true });
  } catch (error) {
    return { indexed: false, paper_id: null, message: `the PDF folder could not be rescanned: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (view.stale) return { indexed: false, paper_id: null, message: `the PDF folder could not be rescanned (${view.staleReason ?? "rescan_failed"}): ${view.staleMessage ?? ""}` };
  const { snapshot } = view;
  // The library lists files from the real path of the PDF folder. The saved file is looked up under its real path
  // too: the path as configured may spell the folder differently (a junction, a symbolic link, a short name).
  let wanted = resolvePath(absolutePath);
  try {
    wanted = await realpath(wanted);
  } catch {
    // gone already: the lookup below reports that the file was not listed
  }
  const samePath = (a: string, b: string): boolean => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  const file = snapshot.files.find((f) => samePath(join(snapshot.realRoot, f.relPath), wanted));
  if (file === undefined) {
    return { indexed: false, paper_id: null, message: "the rescan did not list the downloaded file (it may be in a folder the library skips, such as a symlinked one); call refresh_index" };
  }
  const paper = snapshot.papers.get(`p${file.sha256.slice(0, 16)}`) ?? null;
  if (paper === null) return { indexed: false, paper_id: null, message: "the rescan did not list the downloaded file" };
  try {
    const { extraction } = await library.extraction(paper, snapshot, false);
    return {
      indexed: extraction.status !== "failed",
      paper_id: paper.paperId,
      rel_paths: paper.paths,
      index_status: extraction.status,
      page_count: extraction.pageCount,
      ...(extraction.status === "failed" ? { message: extraction.error?.message ?? "the PDF could not be parsed" } : {}),
      ...(extraction.status === "partial" ? { message: "the PDF was parsed only in part (no or garbled text on some pages, or a repaired file): see get_paper_structure" } : {}),
    };
  } catch (error) {
    return { indexed: false, paper_id: paper.paperId, rel_paths: paper.paths, message: error instanceof Error ? error.message : String(error) };
  }
}

/** The ingest function for a download folder, or null when the folder is not inside the library. */
export function createIngest(library: Library, downloadDir: string): Ingest | null {
  // both spelled as the file system names them, so that another spelling of the PDF folder is recognised as well
  if (!isInside(canonicalPath(library.config.pdfRoot), canonicalPath(downloadDir))) return null;
  return (absolutePath) => ingestDownloadedPdf(library, absolutePath);
}
