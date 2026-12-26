import {
  Component,
  memo,
  useCallback,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Check, Copy } from "lucide-react";
import { marked, type Token, type Tokens } from "marked";
import { call, native } from "./state";

const MAX_MARKDOWN_CHARS = 200_000;
const MAX_MARKDOWN_LINES = 4_000;
const MAX_HIGHLIGHT_CHARS = 65_536;
const MAX_RENDER_DEPTH = 48;
const PENDING_ERROR = Symbol();

function isFenceClose(trimmed: string, ch: string, minLen: number): boolean {
  let n = 0;
  while (n < trimmed.length && trimmed[n] === ch) n++;
  if (n < minLen) return false;
  for (let i = n; i < trimmed.length; i++) {
    const c = trimmed.charCodeAt(i);
    if (c !== 32 && c !== 9 && c !== 13) return false;
  }
  return true;
}

function exceedsLineLimit(text: string, limit: number): boolean {
  let lines = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
    if (++lines > limit) return true;
  }
  return false;
}

function isOversizedMarkdown(text: string): boolean {
  return (
    text.length > MAX_MARKDOWN_CHARS ||
    exceedsLineLimit(text, MAX_MARKDOWN_LINES)
  );
}

function parseMarkdown(text: string): Token[] | null {
  if (isOversizedMarkdown(text)) return null;
  try {
    return marked.lexer(text, { gfm: true, breaks: false });
  } catch {
    return null;
  }
}

export function safeUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function openExternalLink(url: string) {
  if (native) {
    call("open_link", { url }).catch(() => {});
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export function splitStreaming(text: string): {
  settled: string;
  tail: string;
} {
  if (!text) return { settled: "", tail: "" };
  const lines = text.split("\n");
  let fenceChar = "";
  let fenceLen = 0;
  let splitIdx = -1;
  let hasContent = false;

  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();
    if (!fenceChar) {
      const open = trimmed.match(/^(`{3,}|~{3,})/);
      if (open) {
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        hasContent = true;
      } else if (!trimmed) {
        if (hasContent) splitIdx = i;
      } else {
        hasContent = true;
      }
    } else {
      if (isFenceClose(trimmed, fenceChar, fenceLen)) {
        fenceChar = "";
        fenceLen = 0;
        splitIdx = i;
      }
    }
  }

  if (splitIdx < 0) return { settled: "", tail: text };
  return {
    settled: lines.slice(0, splitIdx + 1).join("\n"),
    tail: lines.slice(splitIdx + 1).join("\n"),
  };
}

type CodeToken = { kind: string; text: string };

const KEYWORDS = new Set([
  "abstract",
  "and",
  "as",
  "async",
  "await",
  "bool",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "crate",
  "def",
  "default",
  "del",
  "delete",
  "do",
  "elif",
  "else",
  "enum",
  "except",
  "export",
  "extends",
  "extern",
  "false",
  "False",
  "finally",
  "fn",
  "for",
  "from",
  "func",
  "function",
  "if",
  "impl",
  "import",
  "in",
  "interface",
  "is",
  "lambda",
  "let",
  "loop",
  "match",
  "mod",
  "move",
  "mut",
  "new",
  "nil",
  "none",
  "None",
  "not",
  "null",
  "or",
  "package",
  "pass",
  "private",
  "protected",
  "pub",
  "public",
  "raise",
  "readonly",
  "ref",
  "return",
  "select",
  "self",
  "Self",
  "static",
  "struct",
  "super",
  "switch",
  "this",
  "throw",
  "trait",
  "true",
  "True",
  "try",
  "type",
  "typeof",
  "undefined",
  "unsafe",
  "use",
  "using",
  "var",
  "void",
  "where",
  "while",
  "with",
  "yield",
  "SELECT",
  "FROM",
  "WHERE",
  "INSERT",
  "INTO",
  "UPDATE",
  "DELETE",
  "CREATE",
  "TABLE",
  "JOIN",
  "ON",
  "AND",
  "OR",
  "NOT",
  "NULL",
  "ORDER",
  "BY",
  "GROUP",
  "LIMIT",
  "VALUES",
  "SET",
]);

const TYPES = new Set([
  "Array",
  "Boolean",
  "Date",
  "Error",
  "Map",
  "Number",
  "Object",
  "Option",
  "Path",
  "PathBuf",
  "Promise",
  "Record",
  "Result",
  "Set",
  "String",
  "Vec",
  "any",
  "boolean",
  "dict",
  "f32",
  "f64",
  "float",
  "i32",
  "i64",
  "int",
  "isize",
  "list",
  "never",
  "number",
  "str",
  "string",
  "tuple",
  "u8",
  "u16",
  "u32",
  "u64",
  "unknown",
  "usize",
]);

const HASH_COMMENT_LANGS = new Set([
  "py",
  "python",
  "sh",
  "bash",
  "zsh",
  "shell",
  "powershell",
  "ps1",
  "pwsh",
  "yaml",
  "yml",
  "toml",
  "rb",
  "ruby",
  "r",
  "dockerfile",
  "makefile",
  "ini",
]);

const CODE_PATTERN =
  /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|--[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\b0x[0-9a-fA-F_]+\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

const HASH_PATTERN =
  /(#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\b0x[0-9a-fA-F_]+\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

export function tokenizeCode(code: string, lang: string): CodeToken[] {
  if (code.length > MAX_HIGHLIGHT_CHARS) {
    return [{ kind: "plain", text: code }];
  }
  const norm = lang.trim().toLowerCase().split(/\s+/)[0] || "";
  if (norm === "diff" || norm === "patch") {
    const out: CodeToken[] = [];
    for (const line of code.split("\n")) {
      const kind =
        line.startsWith("+") && !line.startsWith("+++")
          ? "add"
          : line.startsWith("-") && !line.startsWith("---")
            ? "del"
            : line.startsWith("@@") ||
                line.startsWith("diff ") ||
                line.startsWith("---") ||
                line.startsWith("+++")
              ? "kw"
              : "plain";
      out.push({ kind, text: line + "\n" });
    }
    if (out.length && !code.endsWith("\n")) {
      out[out.length - 1].text = out[out.length - 1].text.slice(0, -1);
    }
    return out;
  }
  if (!norm || norm === "text" || norm === "txt" || norm === "plain") {
    return [{ kind: "plain", text: code }];
  }

  try {
    const re = new RegExp(
      (HASH_COMMENT_LANGS.has(norm) ? HASH_PATTERN : CODE_PATTERN).source,
      "g",
    );
    const tokens: CodeToken[] = [];
    let cursor = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(code))) {
      if (match.index > cursor) {
        tokens.push({ kind: "plain", text: code.slice(cursor, match.index) });
      }
      const piece = match[0];
      let kind = "plain";
      if (
        piece.startsWith("//") ||
        piece.startsWith("/*") ||
        (piece.startsWith("#") && HASH_COMMENT_LANGS.has(norm)) ||
        (piece.startsWith("--") && norm === "sql")
      ) {
        kind = "com";
      } else if (
        piece.startsWith('"') ||
        piece.startsWith("'") ||
        piece.startsWith("`")
      ) {
        kind = "str";
      } else if (/^\d/.test(piece)) {
        kind = "num";
      } else if (KEYWORDS.has(piece)) {
        kind = "kw";
      } else if (TYPES.has(piece)) {
        kind = "typ";
      }
      tokens.push({ kind, text: piece });
      cursor = match.index + piece.length;
    }
    if (cursor < code.length) {
      tokens.push({ kind: "plain", text: code.slice(cursor) });
    }
    return tokens;
  } catch {
    return [{ kind: "plain", text: code }];
  }
}

function CodeBlock({
  text,
  lang,
  highlight,
}: {
  text: string;
  lang: string;
  highlight: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const label = lang.trim().split(/\s+/)[0] || "text";
  const tokens = useMemo(
    () => (highlight ? tokenizeCode(text, label) : [{ kind: "plain", text }]),
    [text, label, highlight],
  );
  function copy() {
    navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      },
      () => {},
    );
  }
  return (
    <div className="codeblock">
      <div className="between code-head">
        <span className="code-lang">{label}</span>
        <button
          type="button"
          className="code-copy"
          title="Copy code"
          aria-label={copied ? "Copied code" : "Copy code"}
          onClick={copy}
        >
          {copied ? <Check /> : <Copy />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre>
        <code>
          {tokens.map((tok, i) =>
            tok.kind === "plain" ? (
              tok.text
            ) : (
              <span key={i} className={"tok-" + tok.kind}>
                {tok.text}
              </span>
            ),
          )}
        </code>
      </pre>
    </div>
  );
}

export function isClosedFence(raw: string): boolean {
  const lines = raw.replace(/\r\n/g, "\n").trimEnd().split("\n");
  if (lines.length < 2) return false;
  const open = lines[0].trimStart().match(/^(`{3,}|~{3,})/);
  if (!open) return false;
  const ch = open[1][0];
  const len = open[1].length;
  const last = lines[lines.length - 1].trimStart();
  return isFenceClose(last, ch, len);
}

function splitTableRow(line: string): string[] {
  const s = line.trim();
  const cells: string[] = [];
  let cur = "";
  let backslashes = 0;
  let endedWithPipe = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\") {
      backslashes++;
      cur += ch;
      continue;
    }
    if (ch === "|" && backslashes % 2 === 0) {
      cells.push(cur);
      cur = "";
      endedWithPipe = i === s.length - 1;
    } else {
      cur += ch;
      endedWithPipe = false;
    }
    backslashes = 0;
  }
  cells.push(cur);
  if (s.startsWith("|") && cells.length && !cells[0]) cells.shift();
  if (endedWithPipe && cells.length && !cells[cells.length - 1]) cells.pop();
  return cells;
}

function tableHasOverflowCells(table: Tokens.Table): boolean {
  const lines = table.raw.replace(/\r\n/g, "\n").trim().split("\n");
  for (let i = 2; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    if (splitTableRow(lines[i]).length > table.header.length) return true;
  }
  return false;
}

function renderInline(
  tokens: Token[] | undefined,
  keyPrefix: string,
  depth = 0,
): ReactNode {
  if (!tokens?.length) return null;
  if (depth >= MAX_RENDER_DEPTH) {
    return tokens.map((t) => ("raw" in t ? String(t.raw) : "")).join("");
  }
  return tokens.map((token, i) => {
    const key = `${keyPrefix}-${i}`;
    switch (token.type) {
      case "text": {
        const t = token as Tokens.Text;
        return t.tokens?.length
          ? renderInline(t.tokens, key, depth + 1)
          : t.text;
      }
      case "escape":
        return (token as Tokens.Escape).text;
      case "strong":
        return (
          <strong key={key}>
            {renderInline((token as Tokens.Strong).tokens, key, depth + 1)}
          </strong>
        );
      case "em":
        return (
          <em key={key}>
            {renderInline((token as Tokens.Em).tokens, key, depth + 1)}
          </em>
        );
      case "del":
        return (
          <del key={key}>
            {renderInline((token as Tokens.Del).tokens, key, depth + 1)}
          </del>
        );
      case "codespan":
        return <code key={key}>{(token as Tokens.Codespan).text}</code>;
      case "br":
        return <br key={key} />;
      case "link": {
        const link = token as Tokens.Link;
        const url = safeUrl(link.href || "");
        if (!url) return link.raw;
        const label = (link.text || url).trim();
        const exactSame = safeUrl(label) === url;
        return (
          <a
            key={key}
            href={url}
            title={url}
            target="_blank"
            rel="noreferrer noopener"
            onClick={(e) => {
              e.preventDefault();
              openExternalLink(url);
            }}
          >
            {link.tokens?.length
              ? renderInline(link.tokens, key, depth + 1)
              : label}
            {!exactSame && <span className="link-host"> ({url})</span>}
          </a>
        );
      }
      case "image":
        return (token as Tokens.Image).raw;
      case "html":
        return (token as Tokens.HTML).raw;
      default:
        return "raw" in token ? String(token.raw) : null;
    }
  });
}

function renderHeading(
  depth: number,
  headingOffset: number,
  children: ReactNode,
  key: string,
) {
  const level = Math.min(6, Math.max(1, depth + headingOffset));
  if (level === 1) return <h1 key={key}>{children}</h1>;
  if (level === 2) return <h2 key={key}>{children}</h2>;
  if (level === 3) return <h3 key={key}>{children}</h3>;
  if (level === 4) return <h4 key={key}>{children}</h4>;
  if (level === 5) return <h5 key={key}>{children}</h5>;
  return <h6 key={key}>{children}</h6>;
}

function renderBlocks(
  tokens: Token[],
  headingOffset: number,
  keyPrefix: string,
  depth = 0,
): ReactNode {
  if (depth >= MAX_RENDER_DEPTH) {
    return (
      <div className="rich-tail">
        {tokens.map((t) => ("raw" in t ? String(t.raw) : "")).join("")}
      </div>
    );
  }
  return tokens.map((token, i) => {
    const key = `${keyPrefix}-${i}`;
    switch (token.type) {
      case "space":
      case "def":
        return null;
      case "heading": {
        const h = token as Tokens.Heading;
        return renderHeading(
          h.depth,
          headingOffset,
          renderInline(h.tokens, key, depth + 1),
          key,
        );
      }
      case "paragraph":
        return (
          <p key={key}>
            {renderInline((token as Tokens.Paragraph).tokens, key, depth + 1)}
          </p>
        );
      case "blockquote":
        return (
          <blockquote key={key}>
            {renderBlocks(
              (token as Tokens.Blockquote).tokens,
              headingOffset,
              key,
              depth + 1,
            )}
          </blockquote>
        );
      case "hr":
        return <hr key={key} />;
      case "code": {
        const c = token as Tokens.Code;
        return (
          <CodeBlock
            key={key}
            text={c.text}
            lang={c.lang || ""}
            highlight={isClosedFence(c.raw)}
          />
        );
      }
      case "list": {
        const list = token as Tokens.List;
        const items = list.items.map((item, j) => {
          const itemKey = `${key}-i${j}`;
          const inner = item.tokens.filter((t) => t.type !== "checkbox");
          const content = renderBlocks(
            inner,
            headingOffset,
            itemKey,
            depth + 1,
          );
          return (
            <li key={itemKey} className={item.task ? "task-item" : undefined}>
              {item.task && (
                <input
                  type="checkbox"
                  disabled
                  checked={!!item.checked}
                  tabIndex={-1}
                  aria-label={item.checked ? "Completed" : "Not completed"}
                />
              )}
              <div className="list-body">{content}</div>
            </li>
          );
        });
        const hasTask = list.items.some((it) => it.task);
        if (list.ordered) {
          const start =
            typeof list.start === "number" && list.start !== 1
              ? list.start
              : undefined;
          return (
            <ol key={key} start={start}>
              {items}
            </ol>
          );
        }
        return (
          <ul key={key} className={hasTask ? "task-list" : undefined}>
            {items}
          </ul>
        );
      }
      case "table": {
        const table = token as Tokens.Table;
        if (tableHasOverflowCells(table)) {
          return <p key={key}>{table.raw}</p>;
        }
        return (
          <div key={key} className="table-wrap">
            <table>
              <thead>
                <tr>
                  {table.header.map((cell, c) => (
                    <th
                      key={`${key}-h${c}`}
                      scope="col"
                      style={
                        table.align[c]
                          ? { textAlign: table.align[c]! }
                          : undefined
                      }
                    >
                      {renderInline(cell.tokens, `${key}-h${c}`, depth + 1)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {table.rows.map((row, r) => (
                  <tr key={`${key}-r${r}`}>
                    {row.map((cell, c) => (
                      <td
                        key={`${key}-r${r}-c${c}`}
                        style={
                          table.align[c]
                            ? { textAlign: table.align[c]! }
                            : undefined
                        }
                      >
                        {renderInline(
                          cell.tokens,
                          `${key}-r${r}-c${c}`,
                          depth + 1,
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }
      case "text": {
        const t = token as Tokens.Text;
        return (
          <span key={key}>
            {t.tokens?.length ? renderInline(t.tokens, key, depth + 1) : t.text}
          </span>
        );
      }
      case "html":
        return (
          <p key={key} className="raw-html">
            {(token as Tokens.HTML).raw}
          </p>
        );
      default:
        return "raw" in token ? <p key={key}>{String(token.raw)}</p> : null;
    }
  });
}

class RichBoundary extends Component<
  { text: string; onError?: (failed: string) => void; children: ReactNode },
  { failedText: string | typeof PENDING_ERROR | null }
> {
  state: { failedText: string | typeof PENDING_ERROR | null } = {
    failedText: null,
  };

  static getDerivedStateFromError(): {
    failedText: string | typeof PENDING_ERROR | null;
  } {
    return { failedText: PENDING_ERROR };
  }

  static getDerivedStateFromProps(
    props: { text: string },
    state: { failedText: string | typeof PENDING_ERROR | null },
  ): { failedText: string | typeof PENDING_ERROR | null } | null {
    if (state.failedText === PENDING_ERROR) {
      return { failedText: props.text };
    }
    if (state.failedText !== null && state.failedText !== props.text) {
      return { failedText: null };
    }
    return null;
  }

  componentDidCatch() {
    this.props.onError?.(this.props.text);
  }

  render() {
    if (this.state.failedText !== null) {
      return <div className="rich-tail">{this.props.text}</div>;
    }
    return this.props.children;
  }
}

const SettledBlocks = memo(function SettledBlocks({
  text,
  headingOffset,
  onFallback,
}: {
  text: string;
  headingOffset: number;
  onFallback?: (failed: string) => void;
}) {
  const tokens = useMemo(() => {
    const parsed = parseMarkdown(text);
    if (!parsed) onFallback?.(text);
    return parsed;
  }, [text, onFallback]);

  if (!tokens) return <div className="rich-tail">{text}</div>;

  try {
    return <>{renderBlocks(tokens, headingOffset, "b")}</>;
  } catch {
    onFallback?.(text);
    return <div className="rich-tail">{text}</div>;
  }
});

export const Rich = memo(function Rich({
  text,
  streaming = false,
  headingOffset = 2,
}: {
  text: string;
  streaming?: boolean;
  headingOffset?: number;
}) {
  const failedStreamPrefix = useRef<string | null>(null);
  const recordStreamFallback = useCallback((failed: string) => {
    failedStreamPrefix.current = failed;
  }, []);

  if (isOversizedMarkdown(text)) {
    failedStreamPrefix.current = null;
    return (
      <div className="rich">
        <div className="rich-tail">{text}</div>
      </div>
    );
  }

  if (streaming) {
    if (
      failedStreamPrefix.current !== null &&
      text.startsWith(failedStreamPrefix.current)
    ) {
      return (
        <div className="rich">
          <div className="rich-tail">{text}</div>
        </div>
      );
    }
    failedStreamPrefix.current = null;
    const { settled, tail } = splitStreaming(text);
    return (
      <div className="rich">
        <RichBoundary text={text} onError={recordStreamFallback}>
          {settled && (
            <SettledBlocks
              text={settled}
              headingOffset={headingOffset}
              onFallback={recordStreamFallback}
            />
          )}
          {tail && <div className="rich-tail">{tail}</div>}
        </RichBoundary>
      </div>
    );
  }

  failedStreamPrefix.current = null;
  return (
    <div className="rich">
      <RichBoundary text={text}>
        <SettledBlocks text={text} headingOffset={headingOffset} />
      </RichBoundary>
    </div>
  );
});
