// Some PDFs look right but carry the wrong text underneath. Often, joined letters such as
// "ti" are labelled with an unrelated character, so "question" reads as "ques0on".
// This finds them so their text is not offered for reading or copying.

// One digit or symbol in the middle of a lowercase word.
const ODD_WORD = /(?<=\p{Ll}{2})[^\p{L}\p{M}\s@_\-\u00ad–—/&+=’'.,](?=\p{Ll}{2})/gu;
const UNREADABLE = /[\ufffd\ue000-\uf8ff\u0000-\u0008\u000e-\u001f]/gu;
const MIN_WORDS = 3;

function collect({ fnArray, argsArray }, OPS, fonts) {
  const stack = [];
  let font;
  fnArray.forEach((fn, index) => {
    const args = argsArray[index];
    if (fn === OPS.save || fn === OPS.paintFormXObjectBegin) stack.push(font);
    else if (fn === OPS.restore || fn === OPS.paintFormXObjectEnd) font = stack.pop() ?? font;
    else if (fn === OPS.setFont) [font] = args;
    else if (fn === OPS.showText) {
      if (!fonts.has(font)) fonts.set(font, { digits: new Map(), widths: new Set(), odd: new Map() });
      const { digits, widths, odd } = fonts.get(font);
      const glyphs = args[0].filter(glyph => glyph?.unicode);
      const letter = at => /^\p{Ll}/u.test(glyphs[at]?.unicode ?? '');
      glyphs.forEach(({ unicode, width }, at) => {
        widths.add(width);
        if (/^\d$/.test(unicode)) digits.set(unicode, width);
        if (!unicode.match(/^[^\p{L}\p{M}\s@_\-\u00ad–—/&+=’'.,]$/u)) return;
        if (![at - 2, at - 1, at + 1, at + 2].every(letter)) return;
        let from = at;
        let to = at;
        while (letter(from - 1)) from--;
        while (letter(to + 1)) to++;
        const use = odd.get(unicode) ?? { width, words: new Set() };
        use.words.add(glyphs.slice(from, to + 1).map(glyph => glyph.unicode).join(''));
        odd.set(unicode, use);
      });
    }
  });
}

// How many different words contain a wrongly labelled shape. Such a shape turns up in
// several words, and its width does not suit the character it claims to be.
function countWrong(fonts) {
  let count = 0;
  for (const { digits, widths, odd } of fonts.values()) {
    if (widths.size < 3) continue; // Typewriter fonts give everything one width.
    for (const [character, { width, words }] of odd) {
      if (words.size < MIN_WORDS) continue;
      const others = [...digits].filter(([digit]) => digit !== character).map(([, other]) => other);
      const fits = /\d/.test(character) ? others.some(other => Math.abs(other - width) < 5) : width < 420;
      if (!fits) count += words.size;
    }
  }
  return count;
}

export async function isGarbled(pdf, OPS) {
  let words = 0;
  let characters = 0;
  let unreadable = 0;
  const doubtful = [];
  for (let number = 1; number <= pdf.numPages; number++) {
    const page = await pdf.getPage(number);
    const { items } = await page.getTextContent();
    const text = items.map(({ str = '', hasEOL }) => str + (hasEOL ? '\n' : '')).join('');
    words += text.match(/\S+/gu)?.length ?? 0;
    characters += text.replace(/\s/gu, '').length;
    unreadable += text.match(UNREADABLE)?.length ?? 0;
    if (text.match(ODD_WORD)) doubtful.push(page);
  }
  if (unreadable > 20 && unreadable > characters * .15) return true;

  const limit = Math.max(MIN_WORDS, words * .003);
  const fonts = new Map();
  for (const page of doubtful) {
    collect(await page.getOperatorList(), OPS, fonts);
    if (countWrong(fonts) >= limit) return true;
  }
  return false;
}
