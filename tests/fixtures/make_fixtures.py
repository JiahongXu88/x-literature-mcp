#!/usr/bin/env python3
"""Generate small synthetic test PDFs (no third-party content).

  make_fixtures.py OUT                 basic set (below) directly in OUT
  make_fixtures.py OUT variant         rewrite 中文 样例 论文.pdf with different content
  make_fixtures.py OUT extended        extra edge-case / gold-set papers in OUT/extended

Basic set:
  中文 样例 论文.pdf      4 pages, Chinese, numbered headings, references [1]-[4], [3] crosses a page break
  english paper.pdf       2 pages, English, IEEE-style references
  sub/copy of english.pdf byte-identical duplicate of english paper.pdf
  blank.pdf               1 empty page, no references
  encrypted.pdf           password protected
  broken.pdf              not a PDF
  notes.txt               ignored (not .pdf)

Extended set (OUT/extended), all text written for these tests:
  gold tracking paper.pdf     5 pages, native bookmarks; known phrases per page (search gold set),
                              a line-break hyphen, a formula line, a table-like block, references with DOI / arXiv ids
  two column paper.pdf        2 pages in two columns (two_column_layout flag, reading-order warning)
  scanned page paper.pdf      page 2 is an image only (empty_text flag)
  overlong page.pdf           page 1 has ~60k characters (budget / continuation tests), quotes, tabs, backslashes, mixed scripts
  twelve pages paper.pdf      12 short pages (more than one read call may return)
  nopages.pdf                 a PDF with zero pages
  truncated.pdf               the first 60 % of a valid PDF (may or may not open)
  UPPER.PDF                   upper-case extension (copy of english paper.pdf)
"""

import os
import shutil
import sys

import pymupdf

CJK = "china-s"
LATIN = "helv"


def put(page, y, text, size=10, font=CJK):
    page.insert_text((60, y), text, fontsize=size, fontname=font)
    return y + size * 1.6


def chinese(path, variant=False):
    doc = pymupdf.open()
    p = doc.new_page()
    y = put(p, 80, "多目标跟踪合成测试论文" + ("（修订版）" if variant else ""), 18)
    y = put(p, y + 10, "摘要", 14)
    y = put(p, y, "本文提出一种用于测试的多目标跟踪方法，结合卡尔")
    y = put(p, y, "曼滤波与外观特征进行数据关联。")
    y = put(p, y + 10, "1 引言", 14)
    y = put(p, y, "多目标跟踪是计算机视觉中的基础问题[1]。")
    p = doc.new_page()
    y = put(p, 80, "2 方法", 14)
    y = put(p, y, "状态预测采用匀速模型 x(k+1) = F x(k) + w(k)。")
    y = put(p, y, "关联代价由马氏距离与余弦距离加权得到[2,3]。")
    y = put(p, y + 10, "3 实验", 14)
    y = put(p, y, "在合成数据集上 MOTA 达到 75.6，IDF1 达到 70.1。")
    for i in range(30):
        y = put(p, y, f"合成正文第{i + 1:02d}行，用于测试分页读取与截断续读。")
    p = doc.new_page()
    y = put(p, 80, "4 结论", 14)
    y = put(p, y, "本文方法在测试集上有效。")
    y = put(p, y + 10, "参考文献", 14)
    y = put(p, y, "[1] 张三, 李四. 基于检测的多目标跟踪综述[J]. 计算机学报, 2021, 44(3): 1-20.")
    y = put(p, y, "[2] 王五, 赵六. 卡尔曼滤波在车辆跟踪中的应用[J]. 自动化学报,")
    y = put(p, y, "2020, 46(12): 2690-2700.")
    y = put(p, 780, "[3] 陈七, 周八. 一种跨页的参考文献条目用于测试页码定位")
    p = doc.new_page()
    y = put(p, 80, "[J]. 软件学报, 2019, 30(5): 100-110.")
    y = put(p, y, "[4] 吴九. 多目标跟踪评价指标研究[D]. 北京: 某大学, 2018.")
    doc.save(path)


def english(path):
    doc = pymupdf.open()
    p = doc.new_page()
    y = put(p, 80, "A Synthetic Paper About Object Tracking", 18, LATIN)
    y = put(p, y + 10, "1 Introduction", 14, LATIN)
    y = put(p, y, "Tracking-by-detection with a Kalman filter is a strong baseline [1].", 10, LATIN)
    p = doc.new_page()
    y = put(p, 80, "References", 14, LATIN)
    y = put(p, y, '[1] A. Author and B. Writer, "Simple online tracking with a synthetic', 10, LATIN)
    y = put(p, y, 'baseline," in Proceedings of the Test Conference, 2016, pp. 1-5.', 10, LATIN)
    y = put(p, y, '[2] C. Person, "Another synthetic reference for testing purposes," IEEE', 10, LATIN)
    y = put(p, y, "Transactions on Testing, vol. 1, 2020. doi:10.1234/test.2020.01", 10, LATIN)
    doc.save(path)


def gold(path):
    """Known phrases per page — the search gold set refers to these page numbers."""
    doc = pymupdf.open()
    p = doc.new_page()
    y = put(p, 80, "A Synthetic Study of Multi-Object Tracking Under Occlusion", 18, LATIN)
    y = put(p, y + 10, "Abstract", 14, LATIN)
    y = put(p, y, "Multi-object tracking is evaluated with synthetic data under adverse weather", 10, LATIN)
    y = put(p, y, "and heavy occlusion. We report identity switch statistics for every sequence.", 10, LATIN)
    y = put(p, y + 6, "1 Introduction", 14, LATIN)
    y = put(p, y, "We study multi-\nobject tracking with generated scenes.", 10, LATIN)  # line-break hyphen in the text layer
    y = put(p, y, "The phrase low-light appears only in the abstract region of another paper.", 10, LATIN)
    p = doc.new_page()
    y = put(p, 80, "2 Related Work", 14, LATIN)
    y = put(p, y, "Tracking-by-detection with a Kalman filter is a strong baseline [1].", 10, LATIN)
    y = put(p, y, "Identity switch errors increase in crowded scenes with similar appearances.", 10, LATIN)
    y = put(p, y + 10, "3 Problem Definition", 14, LATIN)
    y = put(p, y, "Long-term occlusion breaks the continuity of a tracklet association.", 10, LATIN)
    p = doc.new_page()
    y = put(p, 80, "4 Method", 14, LATIN)
    y = put(p, y, "The tracker supports track reactivation after a long absence from the scene.", 10, LATIN)
    y = put(p, y + 10, "4.1 Motion Model", 12, LATIN)
    y = put(p, y, "状态方程：x(k+1) = F x(k) + Γ ω(k)，代价 J = ∑ αᵢ ≤ εᵐᵃˣ ≈ 0.5，其中 θ ∈ [0, 2π]。", 11, CJK)
    y = put(p, y + 10, "遮挡情况下外观特征不可靠，运动预测承担主要关联作用。", 10, CJK)
    p = doc.new_page()
    y = put(p, 80, "5 Experiments", 14, LATIN)
    y = put(p, y, "Table 1. Synthetic results (MOTA / IDF1 / identity switch count).", 10, LATIN)
    y = put(p, y, "Sequence      MOTA      IDF1      IDs", 10, LATIN)
    y = put(p, y, "rainy-day     74.2      68.9      121", 10, LATIN)
    y = put(p, y, "night-01      71.5      66.0      143", 10, LATIN)
    y = put(p, y, "crowd-17      69.8      64.1      187", 10, LATIN)
    y = put(p, y + 10, "6 Conclusion", 14, LATIN)
    y = put(p, y, "The synthetic tracker reduces identity switch errors in adverse weather.", 10, LATIN)
    p = doc.new_page()
    y = put(p, 80, "References", 14, LATIN)
    y = put(p, y, '[1] A. Author, "Simple online tracking," in Proc. of the Test Conference, 2016, pp. 1-5. doi: 10.1000/xyz.123.', 10, LATIN)
    y = put(p, y, '[2] B. Writer and C. Person, "Tracking with occlusion awareness," arXiv:2203.01383v2, 2022.', 10, LATIN)
    y = put(p, y, "[3] D. Someone, \"An old-style preprint,\" arXiv:cs/0112017, 2001.", 10, LATIN)
    y = put(p, y, "[4] E. Fullwidth, \"A full-width identifier,\" Journal of Tests, 2020. https://doi.org/10.1234/ABC.DEF", 10, LATIN)
    y = put(p, y, "[5] F. Plain, \"No identifier at all,\" Workshop, 2019.", 10, LATIN)
    doc.set_toc(
        [
            [1, "Introduction", 1],
            [1, "Related Work", 2],
            [1, "Problem Definition", 2],
            [1, "Method", 3],
            [2, "Motion Model", 3],
            [1, "Experiments", 4],
            [1, "Conclusion", 4],
            [1, "References", 5],
        ]
    )
    doc.save(path)


def two_column(path):
    doc = pymupdf.open()
    for page_no in (1, 2):
        p = doc.new_page()
        put(p, 60, f"Two-Column Synthetic Paper, Page {page_no}", 14, LATIN)
        left = "\n".join(f"Left column line {i:02d}: occlusion handling in synthetic scenes keeps tracks alive." for i in range(14))
        right = "\n".join(f"Right column line {i:02d}: a Kalman filter predicts motion for data association." for i in range(14))
        p.insert_textbox(pymupdf.Rect(60, 80, 290, 800), left, fontsize=10, fontname=LATIN)
        p.insert_textbox(pymupdf.Rect(310, 80, 540, 800), right, fontsize=10, fontname=LATIN)
    doc.save(path)


def scanned(path):
    doc = pymupdf.open()
    put(doc.new_page(), 80, "A synthetic paper whose second page is an image without a text layer.", 12, LATIN)
    page = doc.new_page()
    pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 240, 160), 0)
    pix.clear_with(200)
    page.insert_image(pymupdf.Rect(100, 100, 500, 366), pixmap=pix)
    doc.save(path)


def overlong(path):
    doc = pymupdf.open()
    p = doc.new_page(width=595, height=20000)
    y = 80.0
    put(p, y, "Overlong Synthetic Page", 16, LATIN)
    y += 30
    for i in range(800):
        if i % 97 == 0:
            y = put(p, y, f'Line {i:05d}: "quoted \'text\' with a backslash \\ and a tab\tinside."', 9, LATIN)
        elif i % 101 == 0:
            y = put(p, y, f"Line {i:05d}: 中文“引号”与 English \"quotes\" 混排，包含 Ｆｕｌｌ－ｗｉｄｔｈ 字符。", 9, CJK)
        else:
            y = put(p, y, f"Line {i:05d}: lorem synthetic content for pagination and continuation tests 0123456789.", 9, LATIN)
    put(doc.new_page(), 80, "The end of the overlong synthetic paper.", 12, LATIN)
    doc.save(path)


def twelve(path):
    """More pages than one read_paper_pages call may return (10)."""
    doc = pymupdf.open()
    for page_no in range(1, 13):
        p = doc.new_page()
        put(p, 80, f"Twelve-Page Synthetic Paper, Page {page_no} of 12", 14, LATIN)
        put(p, 110, f"Page {page_no:02d}: synthetic text for the per-call page cap. The word capstone appears on this page only.", 10, LATIN)
    doc.save(path)


def nopages_pdf() -> bytes:
    """A structurally valid PDF whose page tree is empty (PyMuPDF refuses to save one)."""
    objects = [b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Count 0 /Kids [] >>"]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    for offset in offsets:
        out += f"{offset:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


def extended(out):
    os.makedirs(out, exist_ok=True)
    gold(os.path.join(out, "gold tracking paper.pdf"))
    two_column(os.path.join(out, "two column paper.pdf"))
    scanned(os.path.join(out, "scanned page paper.pdf"))
    overlong(os.path.join(out, "overlong page.pdf"))
    twelve(os.path.join(out, "twelve pages paper.pdf"))
    with open(os.path.join(out, "nopages.pdf"), "wb") as fh:
        fh.write(nopages_pdf())
    english_copy = os.path.join(out, "UPPER.PDF")
    english(english_copy)
    with open(english_copy, "rb") as fh:
        data = fh.read()
    with open(os.path.join(out, "truncated.pdf"), "wb") as fh:
        fh.write(data[: int(len(data) * 0.6)])


def main():
    out = sys.argv[1]
    os.makedirs(os.path.join(out, "sub"), exist_ok=True)
    if len(sys.argv) > 2 and sys.argv[2] == "variant":
        chinese(os.path.join(out, "中文 样例 论文.pdf"), variant=True)
        return
    if len(sys.argv) > 2 and sys.argv[2] == "extended":
        extended(os.path.join(out, "extended"))
        return
    chinese(os.path.join(out, "中文 样例 论文.pdf"))
    english(os.path.join(out, "english paper.pdf"))
    shutil.copyfile(os.path.join(out, "english paper.pdf"), os.path.join(out, "sub", "copy of english.pdf"))
    doc = pymupdf.open()
    doc.new_page()
    doc.save(os.path.join(out, "blank.pdf"))
    doc = pymupdf.open()
    put(doc.new_page(), 80, "secret", 12, LATIN)
    doc.save(os.path.join(out, "encrypted.pdf"), encryption=pymupdf.PDF_ENCRYPT_AES_256, user_pw="pw", owner_pw="pw2")
    with open(os.path.join(out, "broken.pdf"), "wb") as fh:
        fh.write(b"this is not a pdf at all\n" * 10)
    with open(os.path.join(out, "notes.txt"), "w", encoding="utf-8") as fh:
        fh.write("ignored")


if __name__ == "__main__":
    main()
