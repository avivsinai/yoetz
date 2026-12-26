// Read a rendered answer back as markdown. Shared by the ChatGPT, Claude and
// Gemini readers: each clones its answer node, removes its own site chrome by
// selector, and passes the detached clone. A detached node has no layout, so
// innerText equals textContent there and the structure must come from the tags.

const LINE_BLOCKS = new Set([
  "div", "section", "article", "details", "summary", "figure", "figcaption",
  "follow-up"
]);
const PARAGRAPH_BLOCKS = new Set(["p", "blockquote"]);

export function nodesToMarkdown(rootNode) {
  const parts = [];
  // Newlines owed before the next content; 0 while a line is open.
  let gap = 1;
  const breakLine = (newlines) => {
    gap = Math.max(gap, newlines);
  };
  const add = (text) => {
    if (gap) {
      const content = text.trimStart();
      if (!content) return;
      while (parts.length > 0) {
        const last = parts.pop().trimEnd();
        if (!last) continue;
        parts.push(last, "\n".repeat(gap));
        break;
      }
      gap = 0;
      parts.push(content);
      return;
    }
    parts.push(text);
  };
  const walkChildren = (node) => {
    for (const child of node.childNodes) walk(child);
  };
  const walk = (node) => {
    if (node.nodeType === 3) {
      // Markdown renderers put a newline after <br>; it is not a second break.
      const text = node.previousSibling?.nodeName === "BR"
        ? node.textContent.replace(/^[ \t]*\n/, "")
        : node.textContent;
      add(text
        .replace(/[ \t]{2,}/g, " ")
        .replace(/ ?\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n"));
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName.toLowerCase();
    if (tag === "br") {
      add("\n");
    } else if (tag === "code-block" || tag === "pre") {
      breakLine(2);
      add(fencedCode(node));
      breakLine(2);
    } else if (tag === "code") {
      add(`\`${node.textContent}\``);
    } else if (tag === "strong" || tag === "b") {
      add("**");
      walkChildren(node);
      add("**");
    } else if (/^h[1-6]$/.test(tag)) {
      breakLine(2);
      add(`${"#".repeat(Number(tag[1]))} `);
      walkChildren(node);
      breakLine(2);
    } else if (tag === "ul" || tag === "ol") {
      // A nested list stays tight under its item.
      const newlines = node.parentElement?.closest("li") ? 1 : 2;
      gap = newlines;
      let number = Number(node.getAttribute("start") || 1);
      for (const child of node.childNodes) {
        if (child.nodeType === 1 && child.tagName.toLowerCase() === "li") {
          breakLine(1);
          add(listItem(child, tag === "ol" ? `${number++}. ` : "- "));
          breakLine(1);
        } else {
          walk(child);
        }
      }
      gap = newlines;
    } else if (tag === "table") {
      breakLine(2);
      add(tableRows(node));
      breakLine(2);
    } else {
      const newlines = PARAGRAPH_BLOCKS.has(tag) ? 2 : LINE_BLOCKS.has(tag) ? 1 : 0;
      breakLine(newlines);
      walkChildren(node);
      breakLine(newlines);
    }
  };
  walkChildren(rootNode);
  return parts.join("").trim();
}

// The code element holds only the code: a toolbar next to it (language label,
// Copy button) stays out of the fence.
function fencedCode(node) {
  const code = node.querySelector("pre > code") ?? node.querySelector("code");
  const language = node.querySelector(".code-block-decoration span")?.textContent.trim().toLowerCase()
    || /(?:^|\s)language-(\S+)/.exec(code?.getAttribute("class") ?? "")?.[1]
    || "";
  const text = (code ?? node).textContent.replace(/\n$/, "");
  let fence = "```";
  while (text.includes(fence)) fence += "`";
  return `${fence}${language}\n${text}\n${fence}`;
}

function listItem(node, marker) {
  return marker + nodesToMarkdown(node).replace(/\n(?=[^\n])/g, `\n${" ".repeat(marker.length)}`);
}

function tableRows(table) {
  const rows = Array.from(table.querySelectorAll("tr"), (row) =>
    Array.from(row.querySelectorAll("th, td"), (cell) =>
      // A backslash before a pipe would cancel the escape of the pipe.
      cellText(cell).replace(/\s+/g, " ").trim().replace(/(\\*)\|/g, "$1$1\\|")));
  if (rows.length === 0) return "";
  rows.splice(1, 0, rows[0].map(() => "---"));
  return rows.map((cells) => `| ${cells.join(" | ")} |`).join("\n");
}

// Inline code and bold inside a cell stay plain text.
function cellText(node) {
  if (node.nodeType === 3) return node.textContent;
  if (node.nodeType !== 1) return "";
  const text = Array.from(node.childNodes, cellText).join("");
  return /^(br|p|div|li)$/i.test(node.tagName) ? ` ${text} ` : text;
}
