// Tells which parts of an HTML body are never shown as writing, and which may be.

const SPACE = /[\t\n\f\r ]/;
const TAG = /<(\/?)([a-z][^\t\n\f\r />]*)/iy;
const NAME = /=?[^\t\n\f\r />=]*/y;
const SPACES = /[\t\n\f\r ]*/y;
const UNQUOTED = /[^\t\n\f\r >]*/y;
const COMMENT_END = /--!?>/g;
// Their contents are text up to the closing tag, whatever they look like.
const RAW = /^(?:style|title|textarea|xmp|iframe|noembed|noframes)$/i;
// These change how everything after them is read. From here on the answer is
// always "may be shown", which only ever leaves something in the HTML.
const GIVE_UP = /^(?:svg|math|script|noscript|plaintext|select)$/i;

// Tags that can stand inside a word. Any other tag separates two words.
const INLINE = /^(?:a|abbr|b|big|code|em|font|i|ins|mark|o:p|s|small|span|strike|strong|sub|sup|tt|u|wbr)$/i;

/**
 * The writing in a page, as one string. When in doubt it holds too much: what
 * follows a tag that is hard to follow comes back as it is, tags and all.
 */
export function visibleText(s: string): string {
  const out: string[] = [];
  hiddenEnds(s, (piece) => out.push(piece))(s.length);
  return out.join("");
}

/**
 * For positions asked in rising order: where the attribute value or <style>
 * block holding that position ends, or null when it may be visible writing.
 * It reads the page once, by the rules browsers use to split HTML into tags.
 */
export function hiddenEnds(s: string, see?: (writing: string) => void): (pos: number) => number | null {
  let i = 0;
  let inTag = false;
  let element = ""; // set while in the start tag of an element with raw contents
  let from = 0; // the last value or <style> block read
  let to = -1;

  const skip = (re: RegExp, at: number) => {
    re.lastIndex = at;
    return at + (re.exec(s)?.[0].length ?? 0);
  };
  const found = (index: number) => (index < 0 ? s.length : index);

  function attribute() {
    if (s[i] === "/" || SPACE.test(s[i])) return void i++;
    if (s[i] === ">") {
      i++;
      inTag = false;
      if (element) rawContents();
      return;
    }
    const name = i;
    i = skip(NAME, i);
    const isAlt = see && /^alt$/i.test(s.slice(name, Math.min(i, name + 4)));
    const equals = skip(SPACES, i);
    if (s[equals] !== "=") return;
    i = skip(SPACES, equals + 1);
    const quote = s[i];
    if (quote === '"' || quote === "'") {
      from = i + 1;
      to = found(s.indexOf(quote, from));
      i = to + 1;
    } else {
      from = i;
      i = to = skip(UNQUOTED, i);
    }
    if (isAlt) see?.(` ${s.slice(from, to)} `);
  }

  function rawContents() {
    const close = new RegExp(`</${element}(?=[\\t\\n\\f\\r />])`, "gi");
    close.lastIndex = i;
    const end = close.exec(s)?.index ?? s.length;
    if (/^style$/i.test(element)) [from, to] = [i, end];
    else see?.(` ${s.slice(i, end)} `);
    i = end;
    element = "";
  }

  function text() {
    const start = i;
    i = found(s.indexOf("<", i));
    see?.(s.slice(start, i));
    TAG.lastIndex = i;
    const tag = TAG.exec(s);
    if (tag) {
      i += tag[0].length;
      if (GIVE_UP.test(tag[2])) {
        see?.(` ${s.slice(i)}`);
        i = s.length;
      } else if (!INLINE.test(tag[2])) see?.(" ");
      inTag = true;
      element = !tag[1] && RAW.test(tag[2]) ? tag[2] : "";
    } else if (s.startsWith("<!--", i)) {
      // <!--> and <!---> are whole comments.
      const short = /^-?>/.exec(s.slice(i + 4, i + 6));
      COMMENT_END.lastIndex = i + 4;
      const end = short ? i + 4 + short[0].length : COMMENT_END.exec(s) && COMMENT_END.lastIndex;
      i = end || s.length;
    } else if (/^<[!?/]/.test(s.slice(i, i + 2))) {
      i = found(s.indexOf(">", i)) + 1;
    } else {
      see?.(s.slice(i, i + 1));
      i++;
    }
  }

  return (pos) => {
    while (i <= pos && i < s.length) (inTag ? attribute : text)();
    return pos >= from && pos < to ? to : null;
  };
}
