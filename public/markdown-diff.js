export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHref(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (/^(?:https?:\/\/|mailto:)/i.test(trimmed) && !/[\u0000-\u001f\s<>"]/.test(trimmed)) {
    return escapeHtml(trimmed);
  }
  return null;
}

function renderInline(rawText) {
  const tokens = [];
  const stash = html => {
    const idx = tokens.length;
    tokens.push(html);
    return `\u0000TOK${idx}\u0000`;
  };

  // Strip any NUL bytes so user text can never forge token placeholders.
  let text = String(rawText ?? '').replace(/\u0000/g, '');

  // 1. Inline code spans first (their contents are literal).
  text = text.replace(/(`+)([\s\S]*?)\1/g, (_, _ticks, code) => stash(`<code>${escapeHtml(code.trim() || code)}</code>`));

  // 2. Images -> safe static badge (tokenized before inline emphasis so URLs with ** or ~~ stay intact).
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_, alt, url) => {
    const href = safeHref(url);
    const label = escapeHtml(alt || 'image');
    return stash(
      href
        ? `<a href="${href}" target="_blank" rel="noopener noreferrer" class="md-image-link">[Image: ${label}]</a>`
        : `<span class="md-image-blocked">[Image: ${label}]</span>`,
    );
  });

  // 3. Links -> allow only http/https/mailto (tokenized so emphasis cannot corrupt href).
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_, label, url) => {
    const href = safeHref(url);
    const safeLabel = escapeHtml(label)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/~~([^~]+)~~/g, '<del>$1</del>')
      .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>');
    return stash(
      href
        ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${safeLabel}</a>`
        : `<span class="md-unsafe-link">${safeLabel}</span>`,
    );
  });

  let escaped = escapeHtml(text)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>');

  // Restore tokens (a link label may contain a code-span token, so restore up to 2 passes).
  for (let pass = 0; pass < 2 && escaped.includes('\u0000TOK'); pass += 1) {
    escaped = escaped.replace(/\u0000TOK(\d+)\u0000/g, (_, idx) => tokens[Number(idx)] ?? '');
  }
  return escaped;
}

function isTableDivider(line) {
  return /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*(?::?-{3,}:?\s*\|?)?\s*$/.test(line);
}

function splitTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map(cell => cell.trim());
}

const LIST_ITEM = /^(\s*)([-*+]|\d+\.)\s+(.+)$/;
const MAX_LIST_DEPTH = 6;

function listIndent(line) {
  return line.match(/^\s*/)[0].replace(/\t/g, '    ').length;
}

function renderListItem(text) {
  return renderInline(text)
    .replace(/^\[x\]\s+/i, '<span class="md-check checked">\u2611</span> ')
    .replace(/^\[\s\]\s+/, '<span class="md-check">\u2610</span> ');
}

// Renders consecutive list items at `indent`; deeper-indented items nest under the previous item.
function renderList(lines, start, indent, depth) {
  let i = start;
  let ordered;
  const items = [];
  while (i < lines.length) {
    const m = lines[i].match(LIST_ITEM);
    if (!m) break;
    const ind = listIndent(lines[i]);
    if (ind < indent) break;
    if (ind > indent && items.length && depth < MAX_LIST_DEPTH) {
      const [html, next] = renderList(lines, i, ind, depth + 1);
      items.at(-1).children += html;
      i = next;
      continue;
    }
    const isOrdered = /\d+\./.test(m[2]);
    if (ordered === undefined) ordered = isOrdered;
    else if (isOrdered !== ordered) break;
    items.push({ html: renderListItem(m[3]), children: '' });
    i += 1;
  }
  const tag = ordered ? 'ol' : 'ul';
  return [`<${tag}>${items.map(item => `<li>${item.html}${item.children}</li>`).join('')}</${tag}>`, i];
}

export function renderMarkdownSafe(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code blocks (3+ backticks or tildes)
    const fence = line.match(/^(\s*)(`{3,}|~{3,})([^\n]*)$/);
    if (fence) {
      const marker = fence[2][0];
      const len = fence[2].length;
      const lang = fence[3].trim().split(/\s+/)[0] ?? '';
      const codeLines = [];
      i += 1;
      const closeRe = new RegExp(`^\\s*${marker}{${len},}\\s*$`);
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const langAttr = lang ? ` data-lang="${escapeHtml(lang)}"` : '';
      const langHeader = lang ? `<div class="md-code-lang">${escapeHtml(lang)}</div>` : '';
      out.push(`<div class="md-code-wrap">${langHeader}<pre class="md-code"${langAttr}><code>${escapeHtml(codeLines.join('\n'))}</code></pre></div>`);
      continue;
    }

    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:-\s*){3,}$|^\s*(?:\*\s*){3,}$|^\s*(?:_\s*){3,}$/.test(line)) {
      out.push('<hr>');
      i += 1;
      continue;
    }

    // Headings
    const heading = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      i += 1;
      continue;
    }

    // Tables
    if (line.includes('|') && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        bodyRows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const thead = `<thead><tr>${headers.map(h => `<th>${renderInline(h)}</th>`).join('')}</tr></thead>`;
      const tbody = bodyRows.length
        ? `<tbody>${bodyRows.map(row => `<tr>${headers.map((_, col) => `<td>${renderInline(row[col] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody>`
        : '';
      out.push(`<div class="md-table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    // Blockquotes
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      out.push(`<blockquote>${renderMarkdownSafe(quoteLines.join('\n'))}</blockquote>`);
      continue;
    }

    // Lists (nested, ordered/unordered mixing)
    if (LIST_ITEM.test(line)) {
      const [html, next] = renderList(lines, i, listIndent(line), 0);
      out.push(html);
      i = next;
      continue;
    }

    // Paragraph
    const prevI = i;
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(\s*)(`{3,}|~{3,})/.test(lines[i]) &&
      !/^\s*(?:-\s*){3,}$|^\s*(?:\*\s*){3,}$|^\s*(?:_\s*){3,}$/.test(lines[i]) &&
      !/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !LIST_ITEM.test(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableDivider(lines[i + 1]))
    ) {
      para.push(lines[i].trim());
      i += 1;
    }
    if (i === prevI) {
      para.push(lines[i].trim());
      i += 1;
    }
    out.push(`<p>${renderInline(para.join(' '))}</p>`);
  }

  return out.join('\n');
}

function lcsDiffSlice(aLines, bLines, aOffset, bOffset) {
  const m = aLines.length;
  const n = bLines.length;
  if (m === 0) {
    return bLines.map((text, idx) => ({ type: 'add', newLine: bOffset + idx + 1, text }));
  }
  if (n === 0) {
    return aLines.map((text, idx) => ({ type: 'del', oldLine: aOffset + idx + 1, text }));
  }

  if (m * n > 2_200_000) {
    // Fallback for huge slices: match unique anchor lines, else emit del/add chunk
    const freqA = new Map();
    const freqB = new Map();
    aLines.forEach((l, idx) => freqA.set(l, freqA.has(l) ? -1 : idx));
    bLines.forEach((l, idx) => freqB.set(l, freqB.has(l) ? -1 : idx));
    let bestA = -1;
    let bestB = -1;
    let bestScore = Infinity;
    for (const [line, idxA] of freqA.entries()) {
      if (idxA < 0) continue;
      const idxB = freqB.get(line);
      if (idxB !== undefined && idxB >= 0) {
        const score = Math.abs(idxA - m / 2) + Math.abs(idxB - n / 2);
        if (score < bestScore) {
          bestScore = score;
          bestA = idxA;
          bestB = idxB;
        }
      }
    }
    if (bestA >= 0) {
      return [
        ...lcsDiffSlice(aLines.slice(0, bestA), bLines.slice(0, bestB), aOffset, bOffset),
        { type: 'same', oldLine: aOffset + bestA + 1, newLine: bOffset + bestB + 1, text: aLines[bestA] },
        ...lcsDiffSlice(aLines.slice(bestA + 1), bLines.slice(bestB + 1), aOffset + bestA + 1, bOffset + bestB + 1),
      ];
    }
    return [
      ...aLines.map((text, idx) => ({ type: 'del', oldLine: aOffset + idx + 1, text })),
      ...bLines.map((text, idx) => ({ type: 'add', newLine: bOffset + idx + 1, text })),
    ];
  }

  const width = n + 1;
  const dp = new Int32Array((m + 1) * width);
  for (let i = m - 1; i >= 0; i--) {
    const aLine = aLines[i];
    const row = i * width;
    const nextRow = (i + 1) * width;
    for (let j = n - 1; j >= 0; j--) {
      dp[row + j] = aLine === bLines[j]
        ? dp[nextRow + j + 1] + 1
        : Math.max(dp[nextRow + j], dp[row + j + 1]);
    }
  }

  const rows = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (aLines[i] === bLines[j]) {
      rows.push({ type: 'same', oldLine: aOffset + i + 1, newLine: bOffset + j + 1, text: aLines[i] });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      rows.push({ type: 'del', oldLine: aOffset + i + 1, text: aLines[i] });
      i += 1;
    } else {
      rows.push({ type: 'add', newLine: bOffset + j + 1, text: bLines[j] });
      j += 1;
    }
  }
  while (i < m) {
    rows.push({ type: 'del', oldLine: aOffset + i + 1, text: aLines[i] });
    i += 1;
  }
  while (j < n) {
    rows.push({ type: 'add', newLine: bOffset + j + 1, text: bLines[j] });
    j += 1;
  }
  return rows;
}

export function computeLineDiff(beforeText, afterText, { contextLines = 3 } = {}) {
  const a = String(beforeText ?? '').replace(/\r\n/g, '\n').split('\n');
  const b = String(afterText ?? '').replace(/\r\n/g, '\n').split('\n');

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;

  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const prefixRows = a.slice(0, prefix).map((text, idx) => ({
    type: 'same',
    oldLine: idx + 1,
    newLine: idx + 1,
    text,
  }));
  const middleRows = lcsDiffSlice(
    a.slice(prefix, a.length - suffix),
    b.slice(prefix, b.length - suffix),
    prefix,
    prefix,
  );
  const suffixRows = a.slice(a.length - suffix).map((text, idx) => ({
    type: 'same',
    oldLine: a.length - suffix + idx + 1,
    newLine: b.length - suffix + idx + 1,
    text,
  }));

  const allRows = [...prefixRows, ...middleRows, ...suffixRows];
  let added = 0;
  let removed = 0;
  let unchanged = 0;
  for (const r of allRows) {
    if (r.type === 'add') added += 1;
    else if (r.type === 'del') removed += 1;
    else unchanged += 1;
  }

  if (contextLines === Infinity || contextLines == null) {
    return { added, removed, unchanged, rows: allRows };
  }

  const keep = new Uint8Array(allRows.length);
  for (let idx = 0; idx < allRows.length; idx++) {
    if (allRows[idx].type !== 'same') {
      const start = Math.max(0, idx - contextLines);
      const end = Math.min(allRows.length - 1, idx + contextLines);
      for (let k = start; k <= end; k++) keep[k] = 1;
    }
  }

  const folded = [];
  let idx = 0;
  while (idx < allRows.length) {
    if (keep[idx]) {
      folded.push(allRows[idx]);
      idx += 1;
    } else {
      const start = idx;
      while (idx < allRows.length && !keep[idx]) idx += 1;
      folded.push({ type: 'fold', count: idx - start });
    }
  }

  return { added, removed, unchanged, rows: folded };
}
