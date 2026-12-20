import { Document, Packer, Paragraph, TextRun, AlignmentType, Header, PageNumber, TabStopType, TabStopPosition } from "docx";
import { parseBody, BREAK_LINE } from "./format";

// Builds a submission manuscript in standard manuscript format (the
// Shunn format most magazines expect): contact block top left, word count
// top right, title and byline partway down page one, double-spaced body with
// indented paragraphs, "#" for scene breaks, a running header from page two
// and "END" at the close. Poems are single-spaced, one poem per page.

export interface Contact {
  legalName?: string;
  byline?: string;
  address?: string;
  phone?: string;
  email?: string;
  website?: string;
}

export interface Piece {
  title: string;
  // Parts in reading order (scenes for a story, the page for an essay/poem).
  parts: { body: string }[];
  words: number;
}

export function roundWords(n: number) {
  if (n < 1000) return Math.max(10, Math.round(n / 10) * 10);
  return Math.round(n / 100) * 100;
}

function surname(contact: Contact) {
  const name = (contact.byline || contact.legalName || "").trim();
  const bits = name.split(/\s+/);
  return bits[bits.length - 1] || "";
}

function shortTitle(title: string) {
  const words = title.trim().split(/\s+/);
  const t = words.length > 4 ? words.slice(0, 4).join(" ") : title.trim();
  return t.toUpperCase();
}

export async function buildSubmissionDocx(opts: {
  kind: "prose" | "poetry";
  pieces: Piece[];
  contact: Contact;
  blind: boolean;
  font?: "times" | "courier";
}): Promise<Buffer> {
  const font = opts.font === "courier" ? "Courier New" : "Times New Roman";
  const size = 24; // 12 pt
  const run = (text: string, extra: Record<string, unknown> = {}) => new TextRun({ text, font, size, ...extra });
  const c = opts.contact;
  const totalWords = opts.pieces.reduce((s, p) => s + p.words, 0);
  const poetry = opts.kind === "poetry";

  // Contact block (left) with word count (right) on the first line.
  const contactLines = opts.blind ? [] : [c.legalName, ...(c.address || "").split(/\r?\n/), c.phone, c.email, c.website]
    .map((x) => (x || "").trim()).filter(Boolean);
  const countText = poetry
    ? `${opts.pieces.length} poem${opts.pieces.length === 1 ? "" : "s"}`
    : `About ${roundWords(totalWords).toLocaleString("en-US")} words`;
  const tab = { tabStops: [{ type: TabStopType.RIGHT, position: TabStopPosition.MAX }] };
  const head: Paragraph[] = [];
  if (contactLines.length) {
    head.push(new Paragraph({ ...tab, children: [run(contactLines[0]), run("\t" + countText)] }));
    for (const l of contactLines.slice(1)) head.push(new Paragraph({ children: [run(l)] }));
  } else {
    head.push(new Paragraph({ alignment: AlignmentType.RIGHT, children: [run(countText)] }));
  }

  const byline = (c.byline || c.legalName || "").trim();
  const name = surname(c);
  const headerText = opts.blind
    ? (opts.pieces.length === 1 ? shortTitle(opts.pieces[0].title) + " / " : "")
    : poetry ? `${name} / ` : `${name} / ${shortTitle(opts.pieces[0]?.title || "")} / `;
  const header = new Header({
    children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [run(headerText), new TextRun({ children: [PageNumber.CURRENT], font, size })] })],
  });

  const children: Paragraph[] = [...head];

  if (!poetry) {
    const piece = opts.pieces[0];
    // Title about a third of the way down the first page.
    children.push(new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 3600, line: 480 }, children: [run(piece.title)] }));
    if (!opts.blind && byline) children.push(new Paragraph({ alignment: AlignmentType.CENTER, spacing: { line: 480, after: 480 }, children: [run(`by ${byline}`)] }));
    else children.push(new Paragraph({ spacing: { line: 480 }, children: [] }));
    const para = (runs: { text: string; b: boolean; i: boolean }[]) =>
      new Paragraph({ spacing: { line: 480 }, indent: { firstLine: 720 }, children: runs.map((r) => run(r.text, { bold: r.b, italics: r.i })) });
    const sceneBreak = () => new Paragraph({ alignment: AlignmentType.CENTER, spacing: { line: 480 }, children: [run("#")] });
    piece.parts.forEach((part, idx) => {
      if (idx > 0) children.push(sceneBreak());
      for (const runs of parseBody(part.body.replace(/^\n+|\n+$/g, ""))) {
        const plain = runs.map((r) => r.text).join("");
        if (!plain.trim()) continue; // double spacing already separates paragraphs
        if (BREAK_LINE.test(plain)) { children.push(sceneBreak()); continue; }
        children.push(para(runs.map((r, k) => (k === 0 ? { ...r, text: r.text.replace(/^\s+/, "") } : r))));
      }
    });
    children.push(new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 480, line: 480 }, children: [run("END")] }));
  } else {
    opts.pieces.forEach((poem, idx) => {
      children.push(new Paragraph({ pageBreakBefore: idx > 0, spacing: { before: idx === 0 ? 960 : 0, after: 360 }, children: [run(poem.title, { bold: false })] }));
      for (const part of poem.parts) {
        for (const runs of parseBody(part.body.replace(/^\n+|\n+$/g, ""))) {
          children.push(new Paragraph({ children: runs.map((r) => run(r.text, { bold: r.b, italics: r.i })) }));
        }
      }
    });
  }

  const doc = new Document({
    creator: opts.blind ? "" : byline,
    title: opts.pieces.map((p) => p.title).join(", "),
    styles: { default: { document: { run: { font, size } } } },
    sections: [{
      properties: { titlePage: true, page: { margin: { top: 1440, bottom: 1440, left: 1440, right: 1440 } } },
      headers: { default: header, first: new Header({ children: [] }) },
      children,
    }],
  });
  return Buffer.from(await Packer.toBuffer(doc));
}

export const DEFAULT_COVER_LETTER = `Dear Editors,

Please consider my {genre}, “{title}” ({words}), for publication in {venue}.

{bio}

{simultaneous}Thank you for your time and consideration.

Sincerely,
{name}
{email}`;

export function fillCoverLetter(template: string, v: Record<string, string>) {
  return template.replace(/\{(\w+)\}/g, (m, k) => (k in v ? v[k] : m)).replace(/\n{3,}/g, "\n\n").trim();
}
