import {
  EditorState, StateField, Compartment, EditorView, Decoration, WidgetType, keymap, placeholder,
  syntaxTree, indentUnit, markdown, insertNewlineContinueMarkupCommand, deleteMarkupBackward,
  GFM, defaultKeymap, history, historyKeymap, indentMore, indentLess
} from "./vendor/codemirror.js";
import { renderMarkdown } from "./markdown.js";

const inlineClasses = {
  StrongEmphasis: "md-bold", Emphasis: "md-italic", Strikethrough: "md-strike",
  InlineCode: "md-inline-code", Link: "md-link", Highlight: "md-highlight", Underline: "md-underline"
};

function pairedSyntax(name, character) {
  const mark = name + "Mark";
  const delimiter = { resolve: name, mark };
  const code = character.charCodeAt(0);
  return {
    defineNodes: [name, mark],
    parseInline: [{
      name,
      parse(context, first, position) {
        if (first !== code || context.char(position + 1) !== code ||
            context.char(position - 1) === code || context.char(position + 2) === code) return -1;
        return context.addDelimiter(delimiter, position, position + 2, true, true);
      }
    }]
  };
}

const mathSyntax = {
  defineNodes: ["InlineMath"],
  parseInline: [{
    name: "InlineMath",
    parse(context, first, position) {
      if (first !== 36) return -1;
      const source = context.slice(position, context.end);
      const match = /^\$(?![\s$])(?:\\[^\n]|[^$\\\n])+?\$(?![\d$])/.exec(source);
      return match ? context.addElement(context.elt("InlineMath", position, position + match[0].length)) : -1;
    }
  }]
};

class TaskWidget extends WidgetType {
  constructor(position, checked) {
    super();
    this.position = position;
    this.checked = checked;
  }

  eq(other) { return this.position === other.position && this.checked === other.checked; }

  toDOM(view) {
    const checkbox = document.createElement("input");
    checkbox.className = "md-task-checkbox";
    checkbox.type = "checkbox";
    checkbox.checked = this.checked;
    checkbox.tabIndex = -1;
    checkbox.setAttribute("aria-label", this.checked ? "Mark task incomplete" : "Mark task complete");
    checkbox.addEventListener("mousedown", (event) => event.preventDefault());
    checkbox.addEventListener("change", () => {
      view.dispatch({ changes: { from: this.position + 1, to: this.position + 2, insert: checkbox.checked ? "x" : " " },
        userEvent: "input" });
    });
    return checkbox;
  }
}

class MarkdownWidget extends WidgetType {
  constructor(source, from, cells, inline) {
    super();
    this.source = source;
    this.from = from;
    this.cells = cells;
    this.inline = inline;
  }

  eq(other) { return this.source === other.source && this.from === other.from && this.inline === other.inline; }

  toDOM(view) {
    const element = document.createElement(this.inline ? "span" : "div");
    element.className = this.inline ? "md-rendered-inline" : "note-markdown-body md-rendered-block";
    renderMarkdown(element, this.source);
    element.addEventListener("mousedown", (event) => event.preventDefault());
    element.addEventListener("click", (event) => {
      event.preventDefault();
      const cell = event.target.closest("td, th");
      const index = Array.from(element.querySelectorAll("td, th")).indexOf(cell);
      view.dispatch({ selection: { anchor: this.cells[index] ?? this.from }, scrollIntoView: true });
      view.focus();
    });
    return element;
  }
}

const blockNodes = new Set(["Table", "FencedCode", "HorizontalRule", "SetextHeading1", "SetextHeading2"]);
const markerNodes = new Set(["HeaderMark", "EmphasisMark", "StrikethroughMark", "CodeMark",
  "LinkMark", "HighlightMark", "UnderlineMark", "QuoteMark"]);

function markdownDecorations(state) {
  const { doc, selection } = state;
  const ranges = [];
  const lines = new Set();
  const selectedLines = selection.ranges.map(({ from, to }) => ({
    from: doc.lineAt(from).number, to: doc.lineAt(to > from ? to - 1 : to).number
  }));
  const active = (from, to) => {
    const first = doc.lineAt(from).number;
    const last = doc.lineAt(Math.max(from, to - 1)).number;
    return selectedLines.some((range) => range.from <= last && range.to >= first);
  };
  const lineClass = (position, name) => {
    const start = doc.lineAt(position).from;
    const key = start + ":" + name;
    if (lines.has(key)) return;
    lines.add(key);
    ranges.push(Decoration.line({ class: name }).range(start));
  };
  const hide = (from, to) => {
    if (from < to) ranges.push(Decoration.replace({}).range(from, to));
  };
  const mark = (from, to, name) => {
    if (from < to) ranges.push(Decoration.mark({ class: name }).range(from, to));
  };

  syntaxTree(state).iterate({
    enter({ name, from, to, node }) {
      const editing = active(from, to);
      const heading = /^(?:ATX|Setext)Heading([1-6])$/.exec(name);
      if (heading) lineClass(from, "md-heading md-h" + heading[1]);
      const displayMath = name === "Paragraph" && /^\$\$[\s\S]+\$\$[ \t]*$/.test(doc.sliceString(from, to));
      if ((blockNodes.has(name) || displayMath) && !editing) {
        const cells = [];
        if (name === "Table") {
          for (let row = node.firstChild; row; row = row.nextSibling) {
            for (const cell of row.getChildren("TableCell")) cells.push(cell.from);
          }
        }
        ranges.push(Decoration.replace({ block: true, widget: new MarkdownWidget(doc.sliceString(from, to), from, cells, false) })
          .range(from, to));
        return false;
      }
      if (name === "FencedCode" || name === "CodeBlock") {
        for (let line = doc.lineAt(from); line.from < to; line = doc.line(line.number + 1)) {
          lineClass(line.from, "md-code-line");
          if (line.to === doc.length) break;
        }
        return false;
      }
      if (name === "Image" || name === "InlineMath") {
        if (!editing) ranges.push(Decoration.replace({
          widget: new MarkdownWidget(doc.sliceString(from, to), from, [], true)
        }).range(from, to));
        return false;
      }
      if (name === "TaskMarker") {
        if (!editing) ranges.push(Decoration.replace({
          widget: new TaskWidget(from, /x/i.test(doc.sliceString(from, to)))
        }).range(from, to));
        else mark(from, to, "md-syntax");
        return;
      }
      if (name === "ListMark") {
        lineClass(from, "md-list-line");
        const marker = doc.sliceString(from, to);
        if (!editing && /^\s+\[[ xX]\](?:\s|$)/.test(doc.sliceString(to, doc.lineAt(to).to))) {
          hide(from, to + doc.sliceString(to, doc.lineAt(to).to).match(/^[ \t]+/)[0].length);
        } else if (!editing && /^[-+*]$/.test(marker)) mark(from, to, "md-bullet-marker");
        else mark(from, to, "md-syntax");
        return;
      }
      if (markerNodes.has(name) || name === "URL" && node.parent?.name === "Link") {
        if (editing) mark(from, to, "md-syntax");
        else {
          let end = to;
          if (name === "HeaderMark" || name === "QuoteMark") {
            end += doc.sliceString(to, doc.lineAt(to).to).match(/^[ \t]*/)[0].length;
          }
          hide(from, end);
          if (name === "QuoteMark") lineClass(from, "md-quote");
        }
        return false;
      }
      if (inlineClasses[name]) mark(from, to, inlineClasses[name]);
    }
  });
  return Decoration.set(ranges, true);
}

const liveFormatting = StateField.define({
  create: markdownDecorations,
  update(value, transaction) {
    return transaction.docChanged || transaction.selection ||
      syntaxTree(transaction.startState) !== syntaxTree(transaction.state)
      ? markdownDecorations(transaction.state) : value;
  },
  provide: (field) => EditorView.decorations.from(field)
});

const listPrefix = /^([ \t]*)(?:[-+*]|\d{1,9}[.)])([ \t]+|$)/;

function indentList(view, direction) {
  const { state } = view;
  const { doc, selection } = state;
  const range = selection.main;
  const start = doc.lineAt(range.from);
  const prefix = listPrefix.exec(start.text);
  if (!prefix || selection.ranges.length !== 1) return false;
  let item = syntaxTree(state).resolveInner(start.from + prefix[0].length, -1);
  while (item && item.name !== "ListItem") item = item.parent;
  if (item?.from < start.from) item = null;
  let amount = 0;
  if (direction > 0) {
    const previous = item?.prevSibling;
    const previousLine = previous ? doc.lineAt(previous.from) : start.number > 1 ? doc.line(start.number - 1) : null;
    const marker = previousLine && listPrefix.exec(previousLine.text);
    if (!marker || marker[1].length !== prefix[1].length) return true;
    amount = marker[0].length - prefix[1].length;
  } else {
    if (!prefix[1]) return true;
    let parent = item?.parent?.parent;
    while (parent && parent.name !== "ListItem") parent = parent.parent;
    const parentPrefix = parent && listPrefix.exec(doc.lineAt(parent.from).text);
    amount = -(prefix[1].length - (parentPrefix?.[1].length || 0));
  }
  if (!amount) return true;
  const lastSelected = doc.lineAt(Math.max(range.from, range.to - 1)).number;
  const last = Math.max(lastSelected, item ? doc.lineAt(Math.max(item.from, item.to - 1)).number : start.number);
  const edits = [];
  for (let number = start.number; number <= last; number++) {
    const line = doc.line(number);
    if (!line.text.trim()) continue;
    const leading = line.text.match(/^[ \t]*/)[0];
    edits.push(amount > 0 ? { from: line.from, insert: " ".repeat(amount) }
      : { from: line.from, to: line.from + Math.min(leading.length, -amount) });
  }
  const changes = state.changes(edits);
  view.dispatch({ changes, selection: range.map(changes, 1), scrollIntoView: true, userEvent: "input.indent" });
  return true;
}

const continueMarkup = insertNewlineContinueMarkupCommand({ nonTightLists: false });

function continueList(view) {
  const { state } = view;
  const { main } = state.selection;
  const line = state.doc.lineAt(main.head);
  const prefix = listPrefix.exec(line.text);
  const task = prefix && /^\[[ xX]\](?:[ \t]+|$)/.exec(line.text.slice(prefix[0].length));
  if (!task || !main.empty || state.selection.ranges.length !== 1 ||
      main.head < line.from + prefix[0].length + task[0].length) return continueMarkup(view);

  let syntax = syntaxTree(state).resolveInner(line.from + prefix[0].length, 1);
  while (syntax && syntax.name !== "ListItem") syntax = syntax.parent;
  if (!syntax) return continueMarkup(view);

  const taskStart = line.from + prefix[0].length;
  const taskEnd = taskStart + task[0].length;
  const empty = !line.text.slice(taskEnd - line.from).trim();
  const withoutTask = empty ? state.update({ changes: { from: taskStart, to: taskEnd }, selection: { anchor: taskStart } }) : null;
  return continueMarkup({
    state: withoutTask?.state || state,
    dispatch(transaction) {
      let changes = withoutTask ? withoutTask.changes.compose(transaction.changes) : transaction.changes;
      let selection = transaction.newSelection;
      if (!empty) {
        const next = transaction.newDoc.lineAt(selection.main.head);
        const marker = listPrefix.exec(next.text);
        if (marker && !/^\[[ xX]\](?:[ \t]+|$)/.test(next.text.slice(marker[0].length))) {
          const pos = next.from + marker[0].length;
          const check = transaction.state.changes({ from: pos, insert: "[ ] " });
          changes = changes.compose(check);
          selection = selection.map(check, 1);
        }
      }
      view.dispatch({ changes, selection, scrollIntoView: true, userEvent: "input" });
    }
  });
}

function toggleTask(view) {
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.head);
  const prefix = listPrefix.exec(line.text);
  if (!prefix) return false;
  const position = line.from + prefix[0].length;
  const marker = syntaxTree(state).resolveInner(position, 1);
  if (marker.name !== "TaskMarker") return false;
  const checked = /x/i.test(state.doc.sliceString(position, position + 3));
  view.dispatch({ changes: { from: position + 1, to: position + 2, insert: checked ? " " : "x" }, userEvent: "input" });
  return true;
}

export function createNoteEditor(parent) {
  const formatting = new Compartment();
  const extensions = [
    markdown({ extensions: [GFM, pairedSyntax("Highlight", "="), pairedSyntax("Underline", "+"), mathSyntax], addKeymap: false }),
    EditorView.lineWrapping, EditorState.tabSize.of(4), indentUnit.of("  "), history(),
    placeholder("Start writing…"),
    EditorView.contentAttributes.of({ "aria-label": "Markdown editor", spellcheck: "true" }),
    formatting.of(liveFormatting),
    keymap.of([
      { key: "Enter", run: continueList },
      { key: "Mod-Shift-Enter", run: toggleTask },
      { key: "Backspace", run: deleteMarkupBackward },
      { key: "Tab", run: (view) => indentList(view, 1) || indentMore(view) },
      { key: "Shift-Tab", run: (view) => indentList(view, -1) || indentLess(view) },
      ...historyKeymap, ...defaultKeymap
    ]),
    EditorView.updateListener.of((update) => {
      if (update.docChanged) parent.dispatchEvent(new Event("input"));
      if (update.selectionSet) parent.dispatchEvent(new Event("select"));
    })
  ];
  const view = new EditorView({ state: EditorState.create({ extensions }), parent });
  let sourceMode = false;
  return {
    get value() { return view.state.doc.toString(); },
    set value(value) {
      view.setState(EditorState.create({ doc: value, extensions }));
      sourceMode = false;
    },
    get selectionStart() { return view.state.selection.main.from; },
    get selectionEnd() { return view.state.selection.main.to; },
    contains: (element) => parent.contains(element),
    focus: () => view.focus(),
    addEventListener: (...args) => parent.addEventListener(...args),
    replace(edit) {
      view.dispatch({
        changes: { from: edit.start, to: edit.end, insert: edit.text },
        selection: { anchor: edit.selectionStart, head: edit.selectionEnd },
        scrollIntoView: true, userEvent: "input"
      });
      view.focus();
    },
    setSourceMode(enabled) {
      if (sourceMode === enabled) return;
      sourceMode = enabled;
      view.dispatch({ effects: formatting.reconfigure(enabled ? [] : liveFormatting) });
    }
  };
}
