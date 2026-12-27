import {
  getDefaults,
  Lexer,
  type MarkedToken,
  type Token,
  Tokenizer,
  type Tokens,
  type TokensList,
} from "marked";
import { Fragment } from "react";
import { toast } from "sonner";
import { shareOfMarks } from "#components/thread/Prose";
import { CodeText } from "#components/ui/CodeText";
import { spellInvisibleInCode } from "#lib/display-escape";
import { isTauri } from "#lib/tauri";

/** How deep quotes, lists or emphasis may stand in each other. What is deeper is shown as it was written. */
const DEEPEST = 16;

/** The cells that any table may have. A larger one may have as many as it has letters. */
const FREE_CELLS = 400;

/**
 * Marked fills each row up to the width of the head, so a few thousand letters
 * can ask for millions of cells. Such a table has no head here, and is shown as
 * it was written.
 */
class BoundedTokenizer extends Tokenizer {
  override table(src: string): Tokens.Table | undefined {
    const found = this.rules.block.table.exec(src);
    if (found === null) return undefined;
    const [raw, head = "", , body = ""] = found;
    const count = head.split("|").length * body.split("\n").length;
    if (count <= Math.max(FREE_CELLS, raw.length)) return super.table(src);
    return { type: "table", raw, header: [], align: [], rows: [] };
  }
}

/**
 * Marked reads what is nested by calling itself, once for each level: a few
 * thousand quote signs or stars would end the stack or hold the page for
 * seconds. This one stops at `DEEPEST`.
 */
class ShallowLexer extends Lexer {
  #blocks = 0;
  #inlines = 0;

  constructor() {
    super({ ...getDefaults(), tokenizer: new BoundedTokenizer() });
  }

  override blockTokens(src: string, tokens?: Token[], lastParagraphClipped?: boolean): Token[];
  override blockTokens(
    src: string,
    tokens?: TokensList,
    lastParagraphClipped?: boolean,
  ): TokensList;
  override blockTokens(src: string, tokens: Token[] = [], lastParagraphClipped = false): Token[] {
    if (this.#blocks >= DEEPEST) {
      tokens.push({ type: "text", raw: src, text: src });
      return tokens;
    }
    this.#blocks += 1;
    try {
      return super.blockTokens(src, tokens, lastParagraphClipped);
    } finally {
      this.#blocks -= 1;
    }
  }

  override inlineTokens(src: string, tokens: Token[] = []): Token[] {
    if (this.#inlines >= DEEPEST) {
      tokens.push({ type: "text", raw: src, text: src });
      return tokens;
    }
    this.#inlines += 1;
    try {
      return super.inlineTokens(src, tokens);
    } finally {
      this.#inlines -= 1;
    }
  }
}

/** What marked gives up on, as it was written. */
const asWritten = (raw: string): Token => ({ type: "html", raw, text: raw });

interface Piece {
  readonly raw: string;
  /** The addresses that it names and another place of the text gives, as JSON. */
  readonly links: string;
}

/** What may name an address. Markdown lets a name have 999 letters. */
const NAMES = /\[((?:\\[\s\S]|[^[\]\\]){1,999})\]/g;
/** The letters of addresses that any text may write out in all. A longer one may write four times its own. */
const FREE_LETTERS = 20_000;

/** Cuts `text` into its blocks and reads no line of them yet. */
function cut(text: string): readonly Piece[] {
  try {
    const lexer = new ShallowLexer();
    const tokens = lexer.blockTokens(text.replaceAll(/\r\n?/g, "\n"), lexer.tokens);
    const { links } = lexer.tokens;
    let left = Math.max(FREE_LETTERS, 4 * text.length);
    // A name that would lead to more than is left stays as it was written.
    const named = (raw: string): string => {
      const own: Record<string, unknown> = Object.create(null);
      for (const [, name = ""] of raw.matchAll(NAMES)) {
        const label = name.replaceAll(/\s+/g, " ").toLowerCase();
        const to = Object.hasOwn(links, label) ? links[label] : undefined;
        if (to === undefined) continue;
        left -= to.href?.length ?? 0;
        if (left < 0) return "{}";
        own[label] = to;
      }
      return JSON.stringify(own);
    };
    return tokens
      .filter(({ type }) => type !== "space")
      .map(({ type, raw }) => ({ raw, links: type === "def" ? "{}" : named(raw) }));
  } catch {
    return [{ raw: text, links: "{}" }];
  }
}

function tokensOf(raw: string, links: string): readonly Token[] {
  try {
    const lexer = new ShallowLexer();
    Object.assign(lexer.tokens.links, JSON.parse(links));
    return lexer.lex(raw);
  } catch {
    return [asWritten(raw)];
  }
}

/** A token of marked's own. Only an extension makes another, and none is registered. */
const isMarked = (token: Token): token is MarkedToken => typeof token.type === "string";

interface Page {
  /** How many invisible characters may still be marked: the pieces of one block share what it may. */
  readonly marks: { left: number };
  /** How many words of code may still be kept whole. WebKit lays out a line of many boxes slowly. */
  readonly whole: { left: number };
  /** Whether these words are a link already: a link holds no other. */
  readonly linked: boolean;
}

/** Words as they were written, with what is invisible spelled. */
function words(text: string, { marks }: Page): React.ReactNode {
  const spelled = spellInvisibleInCode(text);
  if (spelled.runs.length === 0) return spelled.text;
  const maxMarked = Math.min(marks.left, spelled.runs.length);
  marks.left -= maxMarked;
  return <CodeText text={spelled} maxMarked={maxMarked} />;
}

/** The most words of one block that are kept whole. */
const WHOLE_WORDS = 400;
/** A word in which an engine may break a line, as after the dashes of `--station`. */
const BREAKS = /\S*[^\s\w.,:]\S*/g;
/**
 * The longest word that is kept whole: the line of a phone, also of one in a
 * list. The ground of the code is drawn behind lines of text, and only behind
 * one line of a box, so a word that may need more of them has no box.
 */
const WHOLE_LETTERS = 32;

/** Code in a line, which breaks at its spaces only, but for a long word (shell.css). */
function code(text: string, page: Page): React.ReactNode {
  const spelled = spellInvisibleInCode(text);
  if (spelled.runs.length > 0) return words(text, page);
  const parts: React.ReactNode[] = [];
  let at = 0;
  for (const { 0: word, index } of spelled.text.matchAll(BREAKS)) {
    if (page.whole.left === 0) break;
    if (word.length > WHOLE_LETTERS) continue;
    page.whole.left -= 1;
    parts.push(
      spelled.text.slice(at, index),
      <span key={index} className="whole">
        {word}
      </span>,
    );
    at = index + word.length;
  }
  parts.push(spelled.text.slice(at));
  return parts;
}

const LEADS_OUT: ReadonlySet<string> = new Set(["https:", "http:", "mailto:"]);

/** Where `href` leads, spelled as the browser reads it, in ASCII; null when it is not followed. */
function addressOf(href: string): string | null {
  const url = URL.parse(href);
  if (url === null || !LEADS_OUT.has(url.protocol)) return null;
  // Only the slash that the browser adds behind a bare host is left out.
  return url.href === `${href}/` ? href : url.href;
}

async function copyAddress(address: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(address);
    toast.success("Address Copied");
  } catch {
    toast.error("Could Not Copy The Address");
  }
}

/** The desktop app's opener opens compare pages and nothing else (`src-tauri/capabilities/default.json`). */
function follow(address: string): void {
  if (isTauri()) void copyAddress(address);
  else window.open(address, "_blank", "noopener,noreferrer");
}

/**
 * A link that a model wrote. In the desktop app it has no `href`, so that
 * neither a middle click, a drag nor the webview's own menu can take the
 * window to the page.
 */
function Address({
  address,
  children,
}: {
  readonly address: string;
  readonly children: React.ReactNode;
}): React.ReactElement {
  if (isTauri()) {
    return (
      // biome-ignore lint/a11y/useSemanticElements: an anchor with an address could take the app's window there
      <span
        role="link"
        tabIndex={0}
        className="link"
        onClick={() => follow(address)}
        onKeyDown={({ key, repeat }) => {
          if (key === "Enter" && !repeat) follow(address);
        }}
      >
        {children}
      </span>
    );
  }
  return (
    <a
      href={address}
      target="_blank"
      rel="noopener noreferrer"
      className="link"
      onClick={(event) => {
        event.preventDefault();
        follow(address);
      }}
    >
      {children}
    </a>
  );
}

/** Its words, and where it leads wherever they do not say it: no words can hide an address. */
function link({ href, text, tokens }: Tokens.Link | Tokens.Image, page: Page): React.ReactNode {
  const address = addressOf(href);
  const shown = address ?? href;
  // Marked puts a scheme before a bare mail address and before a bare `www.`: it is shown with it.
  const says = text === "" || ["", "mailto:", "http://"].some((before) => href === before + text);
  const inside = says ? (
    <bdi dir="ltr">{words(shown, page)}</bdi>
  ) : (
    <>
      {inline(tokens, { ...page, linked: true })}{" "}
      <bdi dir="ltr" className="to">
        ({words(shown, page)})
      </bdi>
    </>
  );
  return address === null || page.linked ? inside : <Address address={address}>{inside}</Address>;
}

const drawn = (
  tokens: readonly Token[],
  draw: (token: Token, index: number) => React.ReactNode,
): React.ReactNode[] =>
  tokens.map((token, index) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: tokens of one text never change places
    <Fragment key={index}>{draw(token, index)}</Fragment>
  ));

const inline = (tokens: readonly Token[], page: Page): React.ReactNode[] =>
  drawn(tokens, (token) => piece(token, page));

/** A token that stands in a line. */
function piece(token: Token, page: Page): React.ReactNode {
  if (!isMarked(token)) return words(token.raw, page);
  switch (token.type) {
    case "text":
      return token.tokens ? inline(token.tokens, page) : words(token.text, page);
    case "escape":
      return words(token.text, page);
    case "strong":
      return <strong>{inline(token.tokens, page)}</strong>;
    case "em":
      return <em>{inline(token.tokens, page)}</em>;
    case "del":
      return <del>{inline(token.tokens, page)}</del>;
    case "codespan":
      return <code dir="ltr">{code(token.text, page)}</code>;
    case "br":
      return <br />;
    case "link":
    case "image":
      return link(token, page);
    case "checkbox":
      return (
        <span
          role="img"
          aria-label={token.checked ? "Done" : "Open"}
          className="box"
          data-done={token.checked ? "" : undefined}
        />
      );
    default:
      // HTML among them: it is shown as the text it is.
      return words(token.raw, page);
  }
}

/**
 * The blocks of an answer, a quote or a list's item. The first paragraph of the
 * last two has no direction of its own (`first`), since `dir="auto"` of what
 * holds it reads no words of an element that has one.
 */
const blocks = (
  tokens: readonly Token[],
  page: Page,
  first?: "bare" | "plain",
): React.ReactNode[] =>
  drawn(tokens, (token, index) => block(token, page, index === 0 ? first : undefined));

function block(token: Token, page: Page, form?: "bare" | "plain"): React.ReactNode {
  if (!isMarked(token)) return words(token.raw, page);
  switch (token.type) {
    case "space":
      return null;
    case "paragraph": {
      const inside = inline(token.tokens, page);
      if (form === "bare") return inside;
      return <p dir={form === "plain" ? undefined : "auto"}>{inside}</p>;
    }
    case "heading":
      // Not a heading of the page: its outline is what was asked in the thread.
      return (
        <p dir="auto" className="head" data-depth={token.depth}>
          <strong>{inline(token.tokens, page)}</strong>
        </p>
      );
    case "code":
      return (
        // biome-ignore lint/a11y/useSemanticElements: a fieldset groups controls, and this is a text that scrolls
        <pre
          role="group"
          aria-label="Code"
          dir="ltr"
          // Nobody said that it is code, so its lines are read as words are.
          data-wraps={token.lang ? undefined : ""}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroller must take the focus so that it scrolls without a mouse (WCAG 2.1.1)
          tabIndex={0}
        >
          <code>{words(token.text, page)}</code>
        </pre>
      );
    case "blockquote":
      return <blockquote dir="auto">{blocks(token.tokens, page, "plain")}</blockquote>;
    case "hr":
      return <hr />;
    case "list":
      return list(token, page);
    case "table":
      return table(token, page);
    case "html":
    case "def":
      return raw(token.raw, page);
    default:
      return piece(token, page);
  }
}

function list({ ordered, start, items }: Tokens.List, page: Page): React.ReactNode {
  const rows = drawn(items, (item) =>
    item.type === "list_item" ? (
      <li data-task={item.task ? "" : undefined}>{blocks(item.tokens ?? [], page, "bare")}</li>
    ) : null,
  );
  if (!ordered) return <ul dir="auto">{rows}</ul>;
  return (
    <ol dir="auto" start={start === "" ? undefined : start}>
      {rows}
    </ol>
  );
}

function cells(row: readonly Tokens.TableCell[], page: Page): React.ReactNode[] {
  return row.map(({ header, align, tokens }, index) => {
    const Cell = header ? "th" : "td";
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: cells of one text never change places
      <Cell key={index} dir="auto" data-align={align ?? undefined}>
        {inline(tokens, page)}
      </Cell>
    );
  });
}

const raw = (text: string, page: Page): React.ReactElement => (
  <p dir="auto" className="raw">
    {words(text.trimEnd(), page)}
  </p>
);

function table({ raw: text, header, rows }: Tokens.Table, page: Page): React.ReactNode {
  if (header.length === 0) return raw(text, page);
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset groups controls, and this is a table that scrolls
    <div
      role="group"
      aria-label="Table"
      className="wide"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroller must take the focus so that it scrolls without a mouse (WCAG 2.1.1)
      tabIndex={0}
    >
      <table>
        <thead>
          <tr>{cells(header, page)}</tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows of one text never change places
            <tr key={index}>{cells(row, page)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * A component of its own that takes only strings and a number, so that an answer
 * that grows reads and draws its last block again and none before it.
 */
function Block({
  raw,
  links,
  marks,
}: {
  readonly raw: string;
  readonly links: string;
  readonly marks: number;
}): React.ReactElement {
  return (
    <>
      {blocks(tokensOf(raw, links), {
        marks: { left: marks },
        whole: { left: WHOLE_WORDS },
        linked: false,
      })}
    </>
  );
}

/**
 * What an agent said, in the shape it gave it. The text is untrusted: marked
 * only cuts it into tokens, each token becomes an element here, and what has
 * no element is shown as it was written. Nothing in it loads or acts by itself.
 */
export function Markdown({ text }: { readonly text: string }): React.ReactElement {
  const pieces = cut(text);
  const marks = shareOfMarks(pieces.length);
  return (
    <div className="md">
      {pieces.map(({ raw, links }, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of one text never change places
        <Block key={index} raw={raw} links={links} marks={marks} />
      ))}
    </div>
  );
}
