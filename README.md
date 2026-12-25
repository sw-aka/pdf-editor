<div align="center">

# PDF Page Editor

**Reorder, sign and combine PDFs in your browser. Your files never leave your device.**

### [Open the app at pdf.alldeploy.com](https://pdf.alldeploy.com/)

Free · No account · No upload · Works offline

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/pages-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/pages-light.png">
  <img alt="PDF Page Editor with a combined document open: a grid of page previews, two of them selected, and buttons to rotate, duplicate, download or delete the selection." src="docs/screenshots/pages-light.png">
</picture>

## Use it

Go to **[pdf.alldeploy.com](https://pdf.alldeploy.com/)** on a computer, phone or tablet, and drop your files in. There is nothing to install.

To keep using it without a connection, turn on **Offline mode** at the bottom of the page. It stores the app itself in your browser, and the page then opens even with no internet.

## Move pages around

Drag pages into order, across as many documents as you like. Select several to rotate, duplicate or delete them together, or download only those pages as their own PDF. Every step can be undone.

![Dragging a page to a new position, then opening another page and signing it.](docs/screenshots/reorder-and-sign.webp)

## Write, sign and cover

Open any page to type on it, draw, or place a signature you saved earlier. Zoom in as far as five times for small form fields.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/editor-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/editor-light.png">
  <img alt="The page editor with a form open. Text has been typed into the fields and a handwritten signature sits on the signature line." src="docs/screenshots/editor-light.png">
</picture>

> [!WARNING]
> Whiteout only covers content. What is underneath stays in the exported PDF and can be recovered, so do not use it to hide confidential text. The same goes for parts of a page that were cropped away in another app.

## Works on a phone

The same editor adapts to touch: tap to select, press and drag to reorder, pinch to zoom.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/phone-pages-dark.png">
    <img alt="The page grid on a phone, two pages wide." src="docs/screenshots/phone-pages-light.png" width="300">
  </picture>
  &nbsp;&nbsp;
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/phone-editor-dark.png">
    <img alt="Signing a page on a phone." src="docs/screenshots/phone-editor-light.png" width="300">
  </picture>
</p>

## What it can open and make

| | |
|---|---|
| **Opens** | PDF (including password-protected), PNG, JPEG, WebP, GIF, BMP, AVIF, Word `.docx`, `.txt`, `.md` |
| **Saves** | One PDF in A3, A4 or A5, with optional page numbers, margins, title and author, and a password |
| **Also** | Extracts text, inserts blank pages, saves selected pages separately |

Good to know:

- Every page is fitted to the paper size you choose. Original page sizes are not kept.
- Word and text files become pictures of their pages, so their text cannot be selected afterwards. Complex Word layouts may look different.
- Existing PDF text cannot be edited in place. Cover it and type on top instead.
- Filled form fields and signatures from other apps are kept as they look, but can no longer be edited. The editor warns you if it cannot draw one. Links and bookmarks are not carried over.
- PDFs whose owner locked them against editing can be viewed but not included in a download.
- SVG images and old `.doc` files are not supported.

## Privacy

- Your documents are read, changed and saved inside your browser. The app has no server that receives them, no analytics and no third-party scripts.
- The site tells your browser to refuse connections to any other server (a [Content Security Policy](next.config.ts)), as a second safeguard if a file or a bug ever tried to load or send something.
- Location and camera details in JPEG photos you add are removed. In photos that are already inside a PDF they are removed too, with rare exceptions such as damaged pictures and JPEG 2000.
- A signature you choose to save, and the offline mode setting, are kept in your browser's storage on your device. Clearing the site's data in your browser removes them.
- Like any website, the server that delivers the page can see that your browser requested it, including your IP address.

To check for yourself, open your browser's developer tools, switch to the Network tab and edit a document. Or turn on offline mode, disconnect, and keep working.

## Run your own copy

You need [Node.js](https://nodejs.org/) 20.9 or later. Building needs an internet connection, because it downloads the packages and the Geist font. The running app does not.

```sh
git clone https://github.com/sw-aka/pdf-editor.git
cd pdf-editor
npm ci
npm run build
npm start
```

Then open <http://localhost:3000>. For development, use `npm run dev` instead of the last two commands.

To host it for others:

- Run `npm start` behind a web server that provides HTTPS. Browsers only allow offline mode on HTTPS or `localhost`. Use `npm start -- -p 8080` to change the port.
- Or import the repository into a host that supports Next.js, such as Vercel. It needs no settings, database or environment variables.
- Keep the response headers from [`next.config.ts`](next.config.ts). They are part of the privacy protection.
- If you change the code, the licence requires you to offer your users your version of the source. Set the address of the footer's **Source code** link when you build: `NEXT_PUBLIC_SOURCE_URL=https://example.com/my-source npm run build`.

**Updating:** `git pull`, then `npm ci`, `npm run build` and restart. People with offline mode on get the new version on their second visit.

**Removing:** stop the server and delete the folder. Nothing is stored anywhere else.

## Built with

[Next.js](https://nextjs.org/) and [React](https://react.dev/), [pdf.js](https://github.com/mozilla/pdf.js) for previews, [@cantoo/pdf-lib](https://github.com/cantoo-scribe/pdf-lib) for writing PDFs, [mammoth](https://github.com/mwilliamson/mammoth.js) and [html2canvas](https://github.com/niklasvh/html2canvas) for Word files, and [dnd-kit](https://dndkit.com/) for dragging.

## Licence

PDF Page Editor is free software under the [GNU Affero General Public License, version 3 only](LICENSE). It comes with no warranty. Licences of the included software and font are in [third-party-notices.txt](public/third-party-notices.txt).

The documents in the screenshots are invented.
