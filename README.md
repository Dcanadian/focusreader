# FocusReader

Open a local PDF and tap a paragraph to dim everything around it. Tap it again, tap away, or press **Esc** to clear. Tap another paragraph to move focus, or use the **Up** and **Down** arrow keys.

**PDF** shows the original page. **Text** shows wrapped paragraphs and is the default on phones. Switching keeps your place and your focused paragraph.

## Zoom

- Pinch on a trackpad or touchscreen, or hold **Command** or **Control** and scroll. In Text view this changes the text size.
- Press **Command** with **+**, **-** or **0** (fit width).
- Use the toolbar buttons, or open the percentage menu for Fit width, Fit page and set sizes.

## Dark mode

Dark mode follows the device setting until you press the moon button. Light pages are inverted, photos keep their colours, and pages that are already dark are left alone. White scans and diagrams are inverted with the page.

The background colour, dark mode and text size are remembered in the browser. PDFs are not stored.

## Open on a Mac

Double-click **Open FocusReader.command** to start the reader and open it in your default browser. Leave its Terminal window open while reading. Press **Control+C** in that window to stop the local server.

From Terminal, you can also run these commands with Node.js 22.13 or newer.

```sh
npm ci
npm run build
npm start
```

Open the loopback URL printed by the server. Building downloads PDF.js and Tesseract.js from npm. Once built, the reader works offline and opens PDFs in memory. It has no PDF upload endpoint, analytics, or external runtime dependencies.

## Supported PDFs

The reader uses embedded PDF text and estimates paragraph boundaries from line position, spacing, and indentation.

Scanned pages are read with on-device text recognition (Tesseract, English). The engine is about 7 MB and is fetched from the site itself the first time a scan needs it. Handwriting and decorative fonts may not be recognised.

Pages without text are marked “No text detected” and do not respond to taps. A PDF with no readable text on any page is not opened. Open an unlocked copy of a password-protected PDF. PDFs whose hidden text does not match what the page shows open in PDF view only, without Text view or copying. PDFs can have up to 100 pages and be up to 50 MB.

## Publishing

Every push to `main` builds the site and deploys `site/` to GitHub Pages. PDFs are ignored by Git.
