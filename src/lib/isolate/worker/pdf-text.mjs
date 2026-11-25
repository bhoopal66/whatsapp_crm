import { getDocumentProxy } from 'unpdf';

/** Each page's raw text layer, or which limit the file passed. */
export async function run({ bytes, maxPages, maxChars }) {
  const pdf = await getDocumentProxy(bytes);
  if (pdf.numPages > maxPages)
    return { tooLong: 'pages', pageCount: pdf.numPages };
  const pages = [];
  let chars = 0;
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const content = await page.getTextContent();
    const text = content.items
      .map((item) =>
        'str' in item ? item.str + (item.hasEOL ? '\n' : '') : ''
      )
      .join('');
    chars += text.length + 1;
    if (chars > maxChars) return { tooLong: 'chars' };
    pages.push(text);
  }
  return { pages };
}
