/* Offline PDF toolbox. Everything runs in the browser — no network. */
'use strict';

const { PDFDocument, StandardFonts, degrees, rgb } = PDFLib;
const pdfjsLib = window.pdfjsLib;

const MM = 72 / 25.4;
const PAGE_SIZES = { a4: [595.28, 841.89], letter: [612, 792], legal: [612, 1008], a3: [841.89, 1190.55], a5: [419.53, 595.28] };

/* ---------- PDF.js setup ---------- */

let pdfjsReady;
function ensurePdfjs() {
    if (!pdfjsReady) {
        pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
        if (location.protocol === 'file:') {
            // Browsers block Web Workers from file:// — load the worker code
            // into the page instead so PDF.js runs on the main thread.
            pdfjsReady = new Promise((resolve, reject) => {
                const s = document.createElement('script');
                s.src = 'vendor/pdf.worker.min.js';
                s.onload = resolve;
                s.onerror = () => reject(new Error('Could not load vendor/pdf.worker.min.js'));
                document.head.appendChild(s);
            });
        } else {
            pdfjsReady = Promise.resolve();
        }
    }
    return pdfjsReady;
}

// Shared getDocument() options. Eval stays off: it closes the PDF.js 3.x font-program
// code-execution hole (CVE-2024-4367), and nothing here needs it.
const PDFJS_OPTS = {
    isEvalSupported: false,
    cMapUrl: new URL('vendor/cmaps/', location.href).href,
    cMapPacked: true,
    standardFontDataUrl: new URL('vendor/standard_fonts/', location.href).href,
};

// Load with PDF.js, asking for a password when needed. Copies the bytes because
// PDF.js may transfer the buffer to its worker.
async function openPdfjs(file, onProgress) {
    await ensurePdfjs();
    const data = new Uint8Array(await file.arrayBuffer());
    const task = pdfjsLib.getDocument({ ...PDFJS_OPTS, data });
    task.onPassword = async (update, reason) => {
        const msg = reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD
            ? `Wrong password for ${file.name}. Try again:`
            : `${file.name} is password protected. Password:`;
        const pw = await UI.password(msg);
        if (pw === null) task.destroy(); else update(pw);
    };
    if (onProgress) task.onProgress = onProgress;
    return task.promise;
}

async function loadPdf(file, opts) {
    const bytes = await file.arrayBuffer();
    try {
        return await PDFDocument.load(bytes, opts);
    } catch (e) {
        if (/encrypt/i.test(e.message)) {
            throw new Error(`${file.name} is encrypted. Run it through "Compress / Unlock" (rasterize mode) first, then try again.`);
        }
        throw new Error(`${file.name}: ${e.message}`);
    }
}

async function renderToCanvas(page, scale, rotation = 0) {
    const viewport = page.getViewport({ scale, rotation: (page.rotate + rotation) % 360 });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    return canvas;
}

// Keep rendered canvases under what mobile Safari allows (~16.7 MP).
function safeScale(page, scale) {
    const v = page.getViewport({ scale: 1 });
    const max = Math.sqrt(16e6 / (v.width * v.height));
    return Math.min(scale, max);
}

function canvasToBlob(canvas, type, quality) {
    return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

/* ---------- helpers ---------- */

// "1-3, 5, 8-" -> zero-based indices. Empty/"all" -> every page. "5-1" counts down.
function parsePages(spec, total) {
    spec = (spec || '').trim().toLowerCase();
    if (!spec || spec === 'all') return [...Array(total).keys()];
    return spec.split(',').flatMap((part) => parseRange(part.trim(), total));
}

function parseRange(p, total) {
    if (!p) return [];
    let a, b;
    const m = p.match(/^(\d*|last)\s*-\s*(\d*|last)$/);
    if (m) {
        a = m[1] === 'last' ? total : m[1] ? +m[1] : 1;
        b = m[2] === 'last' ? total : m[2] ? +m[2] : total;
    } else if (/^\d+$/.test(p)) {
        a = b = +p;
    } else if (p === 'last') {
        a = b = total;
    } else {
        throw new Error(`Can't read page range "${p}"`);
    }
    if (a < 1 || b < 1 || a > total || b > total) throw new Error(`Range "${p}" is outside pages 1–${total}`);
    const out = [];
    const step = a <= b ? 1 : -1;
    for (let i = a; i !== b + step; i += step) out.push(i - 1);
    return out;
}

function baseName(file) {
    return file.name.replace(/\.[^.]+$/, '');
}

function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
}

function hexToRgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

async function copyPagesTo(out, src, indices) {
    const pages = await out.copyPages(src, indices);
    pages.forEach((p) => out.addPage(p));
}

async function subset(src, indices) {
    const out = await PDFDocument.create();
    await copyPagesTo(out, src, indices);
    return out.save();
}

const pdfOut = (name, data) => ({ name, data, type: 'application/pdf' });

/* Page geometry in "visual" space (what you see after /Rotate is applied).
   Lets us place stamps/numbers upright regardless of page rotation. */
function frame(page) {
    const box = page.getCropBox();
    const rot = ((page.getRotation().angle % 360) + 360) % 360;
    const W = box.width, H = box.height;
    const swap = rot === 90 || rot === 270;
    return {
        rot,
        vw: swap ? H : W,
        vh: swap ? W : H,
        toUser(vx, vy) {
            let x, y;
            if (rot === 90) [x, y] = [W - vy, vx];
            else if (rot === 180) [x, y] = [W - vx, H - vy];
            else if (rot === 270) [x, y] = [vy, H - vx];
            else [x, y] = [vx, vy];
            return { x: x + box.x, y: y + box.y };
        },
    };
}

// Bottom-left corner of a w×h box placed at a 9-grid position.
function place(pos, vw, vh, w, h, margin) {
    const col = pos[1], row = pos[0];
    const x = col === 'l' ? margin : col === 'r' ? vw - w - margin : (vw - w) / 2;
    const y = row === 'b' ? margin : row === 't' ? vh - h - margin : (vh - h) / 2;
    return [x, y];
}

const POSITION_OPTIONS = `
    <option value="tl">Top left</option><option value="tc">Top center</option><option value="tr">Top right</option>
    <option value="ml">Middle left</option><option value="mc">Center</option><option value="mr">Middle right</option>
    <option value="bl">Bottom left</option><option value="bc">Bottom center</option><option value="br">Bottom right</option>`;

const PAGES_FIELD = (label = 'Pages', ph = 'all  (e.g. 1-3, 5, 8-)') =>
    `<label>${label}<input name="pages" placeholder="${ph}"></label>`;

/* ---------- images ---------- */

function jpegOrientation(buf) {
    try {
        const v = new DataView(buf);
        if (v.getUint16(0) !== 0xffd8) return 1;
        let off = 2;
        while (off + 4 < v.byteLength) {
            const marker = v.getUint16(off);
            const len = v.getUint16(off + 2);
            if (marker === 0xffe1 && v.getUint32(off + 4) === 0x45786966) {
                const tiff = off + 10;
                const le = v.getUint16(tiff) === 0x4949;
                const ifd = tiff + v.getUint32(tiff + 4, le);
                const n = v.getUint16(ifd, le);
                for (let i = 0; i < n; i++) {
                    const e = ifd + 2 + i * 12;
                    if (v.getUint16(e, le) === 0x0112) return v.getUint16(e + 8, le);
                }
                return 1;
            }
            if ((marker & 0xff00) !== 0xff00 || marker === 0xffda) break;
            off += 2 + len;
        }
    } catch (_) { /* malformed EXIF — treat as upright */ }
    return 1;
}

function loadImageEl(file) {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(`Can't read image ${file.name}`)); };
        img.src = url;
    });
}

// Embed any browser-readable image into a pdf-lib doc, honouring EXIF rotation.
async function embedImage(doc, file) {
    const buf = await file.arrayBuffer();
    const isJpg = /jpe?g$/i.test(file.type) || /\.jpe?g$/i.test(file.name);
    const isPng = /png$/i.test(file.type) || /\.png$/i.test(file.name);
    try {
        if (isJpg && jpegOrientation(buf) === 1) return await doc.embedJpg(buf);
        if (isPng) return await doc.embedPng(buf);
    } catch (_) { /* fall through to canvas re-encode */ }
    const img = await loadImageEl(file); // the browser applies EXIF orientation here
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    if (isJpg) { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); }
    ctx.drawImage(img, 0, 0);
    const blob = await canvasToBlob(c, isJpg ? 'image/jpeg' : 'image/png', 0.92);
    const bytes = await blob.arrayBuffer();
    return isJpg ? doc.embedJpg(bytes) : doc.embedPng(bytes);
}

/* ---------- tools ---------- */

const TOOLS = [
    {
        id: 'merge', icon: '⊕', name: 'Merge PDF',
        desc: 'Combine several PDFs into one. Use the arrows to set the order.',
        accept: '.pdf,application/pdf', multiple: true, min: 2,
        async run(files) {
            const out = await PDFDocument.create();
            for (const [i, f] of files.entries()) {
                status(`Adding ${f.name} (${i + 1}/${files.length})…`);
                const src = await loadPdf(f);
                await copyPagesTo(out, src, src.getPageIndices());
            }
            return [pdfOut('merged.pdf', await out.save())];
        },
    },
    {
        id: 'organize', icon: '▦', name: 'Organize pages',
        desc: 'Reorder (drag or arrows), rotate, delete pages and insert blanks. Add several PDFs to mix their pages.',
        accept: '.pdf,application/pdf', multiple: true, thumbnails: true,
        options: `
            <div class="full actions" style="margin:0">
                <button type="button" data-action="blank">+ Blank page</button>
                <button type="button" data-action="reverse">Reverse order</button>
                <button type="button" data-action="rotall">Rotate all ⟳</button>
                <button type="button" data-action="reset">Reset</button>
            </div>`,
        onAction(action) {
            if (action === 'blank') state.pages.push({ blank: true, rot: 0 });
            if (action === 'reverse') state.pages.reverse();
            if (action === 'rotall') state.pages.forEach((p) => (p.rot = (p.rot + 90) % 360));
            if (action === 'reset') return loadThumbnails();
            drawPages();
        },
        async run(files) {
            if (!state.pages.length) throw new Error('No pages left.');
            const srcs = [];
            for (const f of files) srcs.push(await loadPdf(f));
            // Copy each source's used pages in one go so shared fonts/images aren't duplicated.
            const copied = [];
            const out = await PDFDocument.create();
            for (const [si, src] of srcs.entries()) {
                const idx = [...new Set(state.pages.filter((p) => !p.blank && p.src === si).map((p) => p.idx))];
                const pages = await out.copyPages(src, idx);
                copied[si] = new Map(idx.map((n, k) => [n, pages[k]]));
            }
            let lastSize = PAGE_SIZES.a4;
            for (const p of state.pages) {
                if (p.blank) {
                    const blank = out.addPage(lastSize);
                    if (p.rot) blank.setRotation(degrees(p.rot));
                    continue;
                }
                const page = copied[p.src].get(p.idx);
                if (p.rot) page.setRotation(degrees((page.getRotation().angle + p.rot) % 360));
                out.addPage(page);
                lastSize = [page.getWidth(), page.getHeight()];
            }
            return [pdfOut(`${baseName(files[0])}-organized.pdf`, await out.save())];
        },
    },
    {
        id: 'split', icon: '✂', name: 'Split PDF',
        desc: 'Split one PDF into several files. Results are bundled into a ZIP.',
        accept: '.pdf,application/pdf',
        options: `
            <label>Split mode
                <select name="mode">
                    <option value="each">Every page into its own file</option>
                    <option value="every">Every N pages</option>
                    <option value="ranges">Custom ranges</option>
                </select>
            </label>
            <label>N (for "every N pages")<input type="number" name="n" value="2" min="1"></label>
            <label class="full">Ranges (each comma-separated item becomes one file)<input name="ranges" placeholder="1-3, 4-7, 8-"></label>`,
        async run([file], o) {
            const src = await loadPdf(file);
            const total = src.getPageCount();
            let groups;
            if (o.mode === 'each') groups = src.getPageIndices().map((i) => [i]);
            else if (o.mode === 'every') {
                const n = Math.max(1, o.n | 0);
                groups = [];
                for (let i = 0; i < total; i += n) groups.push([...Array(Math.min(n, total - i)).keys()].map((k) => i + k));
            } else {
                if (!o.ranges.trim()) throw new Error('Enter at least one range.');
                groups = o.ranges.split(',').map((r) => parseRange(r.trim(), total)).filter((g) => g.length);
            }
            const outs = [];
            for (const [i, g] of groups.entries()) {
                status(`Writing part ${i + 1}/${groups.length}…`);
                const label = g.length === 1 ? `p${g[0] + 1}` : `p${g[0] + 1}-${g[g.length - 1] + 1}`;
                outs.push(pdfOut(`${baseName(file)}-${label}.pdf`, await subset(src, g)));
            }
            return outs;
        },
    },
    {
        id: 'extract', icon: '⇱', name: 'Extract pages',
        desc: 'Pull selected pages out into a new PDF, in the order you list them.',
        accept: '.pdf,application/pdf',
        options: PAGES_FIELD('Pages to keep', 'e.g. 1-3, 7, 10-'),
        async run([file], o) {
            if (!o.pages.trim()) throw new Error('Enter the pages to extract.');
            const src = await loadPdf(file);
            return [pdfOut(`${baseName(file)}-extract.pdf`, await subset(src, parsePages(o.pages, src.getPageCount())))];
        },
    },
    {
        id: 'remove', icon: '⌫', name: 'Delete pages',
        desc: 'Remove pages from a PDF.',
        accept: '.pdf,application/pdf',
        options: PAGES_FIELD('Pages to delete', 'e.g. 2, 5-6, last'),
        async run([file], o) {
            if (!o.pages.trim()) throw new Error('Enter the pages to delete.');
            const src = await loadPdf(file);
            const drop = new Set(parsePages(o.pages, src.getPageCount()));
            const keep = src.getPageIndices().filter((i) => !drop.has(i));
            if (!keep.length) throw new Error('That would delete every page.');
            return [pdfOut(`${baseName(file)}-trimmed.pdf`, await subset(src, keep))];
        },
    },
    {
        id: 'rotate', icon: '⟳', name: 'Rotate PDF',
        desc: 'Rotate all or some pages.',
        accept: '.pdf,application/pdf', multiple: true,
        options: `
            <label>Rotation
                <select name="angle">
                    <option value="90">90° clockwise</option>
                    <option value="180">180°</option>
                    <option value="270">90° counter-clockwise</option>
                </select>
            </label>
            ${PAGES_FIELD()}`,
        async run(files, o) {
            const outs = [];
            for (const f of files) {
                const doc = await loadPdf(f);
                for (const i of parsePages(o.pages, doc.getPageCount())) {
                    const p = doc.getPage(i);
                    p.setRotation(degrees((p.getRotation().angle + +o.angle) % 360));
                }
                outs.push(pdfOut(`${baseName(f)}-rotated.pdf`, await doc.save()));
            }
            return outs;
        },
    },
    {
        id: 'img2pdf', icon: '🖼', name: 'Images to PDF',
        desc: 'Turn JPG, PNG, WebP, GIF or BMP images into a PDF — one image per page.',
        accept: 'image/*', multiple: true,
        options: `
            <label>Page size
                <select name="size">
                    <option value="fit">Same as image</option>
                    <option value="a4">A4</option>
                    <option value="letter">Letter</option>
                    <option value="legal">Legal</option>
                    <option value="a3">A3</option>
                    <option value="a5">A5</option>
                </select>
            </label>
            <label>Orientation
                <select name="orient">
                    <option value="auto">Auto (match image)</option>
                    <option value="portrait">Portrait</option>
                    <option value="landscape">Landscape</option>
                </select>
            </label>
            <label>Margin (mm)<input type="number" name="margin" value="0" min="0"></label>`,
        async run(files, o) {
            const doc = await PDFDocument.create();
            for (const [i, f] of files.entries()) {
                status(`Adding ${f.name} (${i + 1}/${files.length})…`);
                const img = await embedImage(doc, f);
                const iw = img.width * 0.75, ih = img.height * 0.75; // 96 dpi → points
                const m = (+o.margin || 0) * MM;
                let pw, ph;
                if (o.size === 'fit') [pw, ph] = [iw + 2 * m, ih + 2 * m];
                else {
                    [pw, ph] = PAGE_SIZES[o.size];
                    const land = o.orient === 'landscape' || (o.orient === 'auto' && iw > ih);
                    if (land) [pw, ph] = [ph, pw];
                }
                const s = Math.min((pw - 2 * m) / iw, (ph - 2 * m) / ih, o.size === 'fit' ? 1 : Infinity);
                const w = iw * s, h = ih * s;
                doc.addPage([pw, ph]).drawImage(img, { x: (pw - w) / 2, y: (ph - h) / 2, width: w, height: h });
            }
            return [pdfOut(files.length === 1 ? `${baseName(files[0])}.pdf` : 'images.pdf', await doc.save())];
        },
    },
    {
        id: 'pdf2img', icon: '⎙', name: 'PDF to images',
        desc: 'Save each page as a PNG or JPG image.',
        accept: '.pdf,application/pdf',
        options: `
            <label>Format
                <select name="format"><option value="png">PNG</option><option value="jpeg">JPG</option></select>
            </label>
            <label>Resolution (DPI)
                <select name="dpi">
                    <option value="72">72 (screen)</option>
                    <option value="150" selected>150 (standard)</option>
                    <option value="200">200</option>
                    <option value="300">300 (print)</option>
                </select>
            </label>
            <label>JPG quality (1–100)<input type="number" name="quality" value="90" min="1" max="100"></label>
            ${PAGES_FIELD()}`,
        async run([file], o) {
            const pdf = await openPdfjs(file);
            try {
                const idx = parsePages(o.pages, pdf.numPages);
                const ext = o.format === 'png' ? 'png' : 'jpg';
                const outs = [];
                for (const [k, i] of idx.entries()) {
                    status(`Rendering page ${i + 1} (${k + 1}/${idx.length})…`);
                    const page = await pdf.getPage(i + 1);
                    const canvas = await renderToCanvas(page, safeScale(page, o.dpi / 72));
                    const blob = await canvasToBlob(canvas, 'image/' + o.format, o.quality / 100);
                    outs.push({ name: `${baseName(file)}-p${i + 1}.${ext}`, data: blob, type: blob.type });
                    page.cleanup();
                }
                return outs;
            } finally {
                pdf.destroy();
            }
        },
    },
    {
        id: 'compress', icon: '⇲', name: 'Compress / Unlock',
        desc: 'Shrink a PDF. "Rasterize" turns pages into JPEG images: big savings on scans, and it also strips passwords and restrictions — but text is no longer selectable. "Lossless" just re-packs the file.',
        accept: '.pdf,application/pdf', multiple: true,
        options: `
            <label>Mode
                <select name="mode">
                    <option value="raster">Rasterize (strong)</option>
                    <option value="lossless">Lossless (light)</option>
                </select>
            </label>
            <label>Resolution (DPI)
                <select name="dpi">
                    <option value="72">72 (smallest)</option>
                    <option value="100">100</option>
                    <option value="150" selected>150 (balanced)</option>
                    <option value="200">200</option>
                    <option value="300">300 (high)</option>
                </select>
            </label>
            <label>JPG quality (1–100)<input type="number" name="quality" value="70" min="1" max="100"></label>
            <label class="check"><input type="checkbox" name="gray"> Grayscale</label>`,
        async run(files, o) {
            const outs = [];
            for (const f of files) {
                const data = o.mode === 'lossless' ? await (await loadPdf(f)).save({ useObjectStreams: true }) : await rasterize(f, o);
                const pct = Math.round((1 - data.byteLength / f.size) * 100);
                note(`${f.name}: ${fmtSize(f.size)} → ${fmtSize(data.byteLength)} (${pct >= 0 ? pct + '% smaller' : -pct + '% larger — keep the original'})`);
                outs.push(pdfOut(`${baseName(f)}-compressed.pdf`, data));
            }
            return outs;
        },
    },
    {
        id: 'numbers', icon: '#', name: 'Page numbers',
        desc: 'Stamp page numbers (or any header/footer text). Use {n} for the number and {total} for the page count.',
        accept: '.pdf,application/pdf',
        options: `
            <label>Text<input name="text" value="{n}"></label>
            <label>Position<select name="pos">${POSITION_OPTIONS}</select></label>
            <label>Start at<input type="number" name="start" value="1"></label>
            <label>Font size<input type="number" name="size" value="11" min="4"></label>
            <label>Margin (mm)<input type="number" name="margin" value="10" min="0"></label>
            <label>Color<input type="color" name="color" value="#000000"></label>
            <label>Font
                <select name="font">
                    <option value="Helvetica">Helvetica</option>
                    <option value="TimesRoman">Times</option>
                    <option value="Courier">Courier</option>
                    <option value="HelveticaBold">Helvetica Bold</option>
                </select>
            </label>
            ${PAGES_FIELD('Pages to number')}
            <label class="check"><input type="checkbox" name="skipFirst"> Skip first page</label>`,
        onLoad: () => ($('[name=pos]').value = 'bc'),
        async run([file], o) {
            const doc = await loadPdf(file);
            const font = await doc.embedFont(StandardFonts[o.font]);
            const total = doc.getPageCount();
            let idx = parsePages(o.pages, total);
            if (o.skipFirst) idx = idx.filter((i) => i !== 0);
            idx.forEach((i, k) => {
                const page = doc.getPage(i);
                const text = o.text.replaceAll('{n}', String(+o.start + k)).replaceAll('{total}', String(+o.start + idx.length - 1));
                const f = frame(page);
                const w = font.widthOfTextAtSize(text, +o.size);
                const h = font.heightAtSize(+o.size, { descender: false });
                const [vx, vy] = place(o.pos, f.vw, f.vh, w, h, o.margin * MM);
                const p = f.toUser(vx, vy);
                page.drawText(text, { x: p.x, y: p.y, size: +o.size, font, color: hexToRgb(o.color), rotate: degrees(f.rot) });
            });
            return [pdfOut(`${baseName(file)}-numbered.pdf`, await doc.save())];
        },
    },
    {
        id: 'watermark', icon: '◬', name: 'Watermark',
        desc: 'Add a text watermark across pages.',
        accept: '.pdf,application/pdf', multiple: true,
        options: `
            <label class="full">Text<input name="text" value="CONFIDENTIAL"></label>
            <label>Font size<input type="number" name="size" value="60" min="4"></label>
            <label>Angle (°)<input type="number" name="angle" value="45"></label>
            <label>Opacity (%)<input type="number" name="opacity" value="20" min="1" max="100"></label>
            <label>Color<input type="color" name="color" value="#cc0000"></label>
            <label>Layout
                <select name="layout"><option value="center">Once, centered</option><option value="tile">Tiled</option></select>
            </label>
            ${PAGES_FIELD()}`,
        async run(files, o) {
            if (!o.text.trim()) throw new Error('Enter watermark text.');
            const outs = [];
            for (const file of files) {
                const doc = await loadPdf(file);
                const font = await doc.embedFont(StandardFonts.HelveticaBold);
                const size = +o.size;
                const tw = font.widthOfTextAtSize(o.text, size);
                const th = font.heightAtSize(size, { descender: false });
                const a = (+o.angle * Math.PI) / 180;
                for (const i of parsePages(o.pages, doc.getPageCount())) {
                    const page = doc.getPage(i);
                    const f = frame(page);
                    const centers = [];
                    if (o.layout === 'tile') {
                        const sx = tw * 0.8 + size * 2, sy = size * 4;
                        for (let y = sy / 2; y < f.vh + sy; y += sy)
                            for (let x = ((y / sy) % 2) * sx / 2; x < f.vw + sx; x += sx) centers.push([x, y]);
                    } else centers.push([f.vw / 2, f.vh / 2]);
                    for (const [cx, cy] of centers) {
                        // shift from the text's centre back to its baseline origin, along the rotated axes
                        const vx = cx - (Math.cos(a) * tw) / 2 + (Math.sin(a) * th) / 2;
                        const vy = cy - (Math.sin(a) * tw) / 2 - (Math.cos(a) * th) / 2;
                        const p = f.toUser(vx, vy);
                        page.drawText(o.text, {
                            x: p.x, y: p.y, size, font, color: hexToRgb(o.color),
                            opacity: o.opacity / 100, rotate: degrees(+o.angle + f.rot),
                        });
                    }
                }
                outs.push(pdfOut(`${baseName(file)}-watermarked.pdf`, await doc.save()));
            }
            return outs;
        },
    },
    {
        id: 'stamp', icon: '✍', name: 'Add image / signature',
        desc: 'Place an image (signature, logo, stamp) onto pages. Add one PDF and one image. Transparent PNGs work best for signatures.',
        accept: '.pdf,application/pdf,image/*', multiple: true,
        options: `
            <label>Position<select name="pos">${POSITION_OPTIONS}</select></label>
            <label>Width (% of page)<input type="number" name="width" value="25" min="1" max="100"></label>
            <label>Margin (mm)<input type="number" name="margin" value="15" min="0"></label>
            <label>Opacity (%)<input type="number" name="opacity" value="100" min="1" max="100"></label>
            ${PAGES_FIELD('Pages', 'all  (e.g. last)')}`,
        onLoad: () => ($('[name=pos]').value = 'br'),
        async run(files, o) {
            const pdfFile = files.find(isPdf);
            const imgFile = files.find((f) => !isPdf(f));
            if (!pdfFile || !imgFile) throw new Error('Add one PDF and one image.');
            const doc = await loadPdf(pdfFile);
            const img = await embedImage(doc, imgFile);
            for (const i of parsePages(o.pages, doc.getPageCount())) {
                const page = doc.getPage(i);
                const f = frame(page);
                const w = (f.vw * o.width) / 100;
                const h = (w * img.height) / img.width;
                const [vx, vy] = place(o.pos, f.vw, f.vh, w, h, o.margin * MM);
                const p = f.toUser(vx, vy);
                page.drawImage(img, { x: p.x, y: p.y, width: w, height: h, opacity: o.opacity / 100, rotate: degrees(f.rot) });
            }
            return [pdfOut(`${baseName(pdfFile)}-stamped.pdf`, await doc.save())];
        },
    },
    {
        id: 'metadata', icon: 'ℹ', name: 'Edit metadata',
        desc: 'View and change title, author, subject and keywords.',
        accept: '.pdf,application/pdf',
        options: `
            <label class="full">Title<input name="title"></label>
            <label>Author<input name="author"></label>
            <label>Subject<input name="subject"></label>
            <label>Keywords (comma separated)<input name="keywords"></label>
            <label>Creator<input name="creator"></label>
            <label>Producer<input name="producer"></label>`,
        async onFiles([file]) {
            if (!file) return;
            const doc = await loadPdf(file, { updateMetadata: false });
            const set = (n, v) => ($(`#options [name=${n}]`).value = v || '');
            set('title', doc.getTitle());
            set('author', doc.getAuthor());
            set('subject', doc.getSubject());
            set('keywords', doc.getKeywords());
            set('creator', doc.getCreator());
            set('producer', doc.getProducer());
            status(`${doc.getPageCount()} pages · created ${doc.getCreationDate()?.toLocaleString() || 'unknown'} · modified ${doc.getModificationDate()?.toLocaleString() || 'unknown'}`, 'ok');
        },
        async run([file], o) {
            const doc = await loadPdf(file, { updateMetadata: false });
            doc.setTitle(o.title);
            doc.setAuthor(o.author);
            doc.setSubject(o.subject);
            doc.setKeywords(o.keywords.split(',').map((s) => s.trim()).filter(Boolean));
            doc.setCreator(o.creator);
            doc.setProducer(o.producer);
            doc.setModificationDate(new Date());
            return [pdfOut(`${baseName(file)}.pdf`, await doc.save({ updateFieldAppearances: false }))];
        },
    },
    {
        id: 'text', icon: '¶', name: 'Extract text',
        desc: 'Pull the text out of a PDF (does not OCR scanned images).',
        accept: '.pdf,application/pdf',
        options: PAGES_FIELD(),
        async run([file], o) {
            const pdf = await openPdfjs(file);
            try {
                const parts = [];
                for (const i of parsePages(o.pages, pdf.numPages)) {
                    status(`Reading page ${i + 1}…`);
                    const page = await pdf.getPage(i + 1);
                    const tc = await page.getTextContent();
                    parts.push(`--- Page ${i + 1} ---\n` + tc.items.map((it) => it.str + (it.hasEOL ? '\n' : '')).join(''));
                }
                const text = parts.join('\n\n');
                if (!text.replace(/--- Page \d+ ---/g, '').trim()) note('No text found — this PDF is probably scanned images.');
                showText(text);
                return [{ name: `${baseName(file)}.txt`, data: new Blob([text], { type: 'text/plain' }), type: 'text/plain' }];
            } finally {
                pdf.destroy();
            }
        },
    },
    {
        id: 'flatten', icon: '▤', name: 'Flatten forms',
        desc: 'Bake filled-in form fields into the page so they can no longer be edited.',
        accept: '.pdf,application/pdf', multiple: true,
        async run(files) {
            const outs = [];
            for (const f of files) {
                const doc = await loadPdf(f);
                const form = doc.getForm();
                const n = form.getFields().length;
                if (!n) note(`${f.name}: no form fields found.`);
                form.flatten();
                outs.push(pdfOut(`${baseName(f)}-flat.pdf`, await doc.save()));
            }
            return outs;
        },
    },
];

async function rasterize(file, o) {
    const pdf = await openPdfjs(file);
    try {
        const out = await PDFDocument.create();
        for (let i = 1; i <= pdf.numPages; i++) {
            status(`${file.name}: page ${i}/${pdf.numPages}…`);
            const page = await pdf.getPage(i);
            const size = page.getViewport({ scale: 1 });
            const canvas = await renderToCanvas(page, safeScale(page, o.dpi / 72));
            if (o.gray) {
                const ctx = canvas.getContext('2d');
                const im = ctx.getImageData(0, 0, canvas.width, canvas.height);
                const d = im.data;
                for (let k = 0; k < d.length; k += 4) {
                    d[k] = d[k + 1] = d[k + 2] = 0.299 * d[k] + 0.587 * d[k + 1] + 0.114 * d[k + 2];
                }
                ctx.putImageData(im, 0, 0);
            }
            const blob = await canvasToBlob(canvas, 'image/jpeg', o.quality / 100);
            const img = await out.embedJpg(await blob.arrayBuffer());
            out.addPage([size.width, size.height]).drawImage(img, { x: 0, y: 0, width: size.width, height: size.height });
            page.cleanup();
        }
        return out.save();
    } finally {
        pdf.destroy();
    }
}


const isPdf = (f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);

/* ---------- tool panel ---------- */

const state = { tool: null, files: [], pages: [], docs: [], token: 0 };

/* Hooks the viewer fills in: the document it has open, and how to open a result. */
const toolHooks = { currentFile: async () => null, openResult: null };

function status(msg, cls = '') {
    const el = $('#status');
    el.textContent = msg;
    el.className = 'status ' + cls;
}

function note(msg) {
    const p = document.createElement('p');
    p.className = 'muted small';
    p.textContent = msg;
    $('#result').appendChild(p);
}

function showText(text) {
    const ta = document.createElement('textarea');
    ta.readOnly = true;
    ta.value = text;
    $('#result').appendChild(ta);
}

function resultRow(f) {
    const row = document.createElement('div');
    row.className = 'result-row';
    row.innerHTML = '<span class="name"></span><span class="size"></span>';
    row.querySelector('.name').textContent = f.name;
    row.querySelector('.size').textContent = fmtSize(f.blob.size);
    if (isPdf(f) && toolHooks.openResult) {
        row.appendChild(button('Open', 'View this file', () => {
            toolHooks.openResult(new File([f.blob], f.name, { type: 'application/pdf' }));
            closePanel();
        }, 'primary'));
    }
    row.appendChild(button(Platform.desktop ? 'Save…' : 'Download', 'Save this file', () => saveOutput(f)));
    return row;
}

async function saveOutput(f) {
    try {
        const where = await Platform.saveAs(f.name, f.blob);
        if (typeof where === 'string') status(`Saved ${where}`, 'ok');
    } catch (e) {
        status(String(e.message || e), 'error');
    }
}

function button(label, title, fn, cls = '') {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.title = title;
    b.className = cls;
    b.onclick = fn;
    return b;
}

function clearResult() {
    $('#result').innerHTML = '';
    status('');
}

const panelOpen = () => !$('#tool-panel').hidden;

function openPanel(toolId) {
    $('#tool-panel').hidden = false;
    $('#scrim').hidden = false;
    const tool = TOOLS.find((t) => t.id === toolId);
    tool ? showTool(tool) : showHome();
}

function closePanel() {
    if (!panelOpen()) return;
    $('#tool-panel').hidden = true;
    $('#scrim').hidden = true;
    showHome();
    $('#viewerContainer').focus({ preventScroll: true });
}

function showHome() {
    $('#home').hidden = false;
    $('#tool').hidden = true;
    $('#tool-panel .back').hidden = true;
    $('#tool-title').textContent = 'Tools';
    state.tool = null;
    resetFiles();
}

async function showTool(tool) {
    state.tool = tool;
    $('#home').hidden = true;
    $('#tool').hidden = false;
    $('#tool-panel .back').hidden = false;
    $('#tool-title').textContent = `${tool.icon}  ${tool.name}`;
    $('#tool-desc').textContent = tool.desc;
    const input = $('#file-input');
    input.accept = tool.accept;
    input.multiple = !!tool.multiple;
    $('#drop-hint').textContent = tool.multiple ? 'You can add several files.' : 'One file.';
    $('#options').innerHTML = tool.options || '';
    resetFiles();
    tool.onLoad?.();
    $('#tool-panel .panel-body').scrollTop = 0;
    // Start from the document that's open in the viewer.
    if (tool.accept.includes('pdf')) {
        const doc = await toolHooks.currentFile();
        if (doc && state.tool === tool) addFiles([doc]);
    }
}

function resetFiles() {
    state.files = [];
    state.pages = [];
    closeDocs();
    $('#file-input').value = '';
    $('#pages').innerHTML = '';
    clearResult();
    drawFiles();
}

function closeDocs() {
    state.token++;
    state.docs.forEach((d) => d.destroy());
    state.docs = [];
}

function accepts(tool, f) {
    return (tool.accept.includes('image/*') && f.type.startsWith('image/')) || (tool.accept.includes('pdf') && isPdf(f));
}

function addFiles(list) {
    const tool = state.tool;
    if (!tool) return;
    const accepted = [...list].filter((f) => accepts(tool, f));
    if (accepted.length < list.length) status(`Skipped ${list.length - accepted.length} file(s) of the wrong type.`, 'error');
    if (!accepted.length) return;
    state.files = tool.multiple ? state.files.concat(accepted) : [accepted[0]];
    filesChanged();
}

function filesChanged() {
    clearResult();
    drawFiles();
    if (state.tool.thumbnails) loadThumbnails();
    if (state.tool.onFiles) state.tool.onFiles(state.files).catch((e) => status(e.message, 'error'));
}

function drawFiles() {
    const ul = $('#file-list');
    ul.innerHTML = '';
    state.files.forEach((f, i) => {
        const li = document.createElement('li');
        li.innerHTML = `<span class="name"></span><span class="size">${fmtSize(f.size)}</span>`;
        li.querySelector('.name').textContent = f.name;
        const btn = (label, title, fn, disabled) => {
            const b = button(label, title, fn);
            b.disabled = disabled;
            li.appendChild(b);
        };
        if (state.tool.multiple) {
            btn('↑', 'Move up', () => moveFile(i, -1), i === 0);
            btn('↓', 'Move down', () => moveFile(i, 1), i === state.files.length - 1);
        }
        btn('✕', 'Remove', () => { state.files.splice(i, 1); filesChanged(); });
        ul.appendChild(li);
    });
    $('#run').disabled = state.files.length < (state.tool?.min || 1);
}

function moveFile(i, d) {
    const f = state.files;
    [f[i], f[i + d]] = [f[i + d], f[i]];
    filesChanged();
}

/* ---------- organize thumbnails ---------- */

async function loadThumbnails() {
    closeDocs();
    const token = state.token;
    state.pages = [];
    $('#pages').innerHTML = '';
    try {
        for (const [si, f] of state.files.entries()) {
            const pdf = await openPdfjs(f);
            if (token !== state.token) return pdf.destroy();
            state.docs.push(pdf);
            for (let i = 0; i < pdf.numPages; i++) state.pages.push({ src: si, idx: i, rot: 0, pdf });
        }
        drawPages();
        for (const p of [...state.pages]) {
            if (token !== state.token) return;
            const page = await p.pdf.getPage(p.idx + 1);
            const v = page.getViewport({ scale: 1 });
            const canvas = await renderToCanvas(page, Math.min(300 / v.height, 300 / v.width));
            page.cleanup();
            if (p.el) p.el.querySelector('.thumb').replaceChildren(canvas);
            p.canvas = canvas;
            setThumbRotation(p);
        }
    } catch (e) {
        status(e.message, 'error');
    }
}

let dragFrom = null;

function drawPages() {
    const grid = $('#pages');
    grid.innerHTML = '';
    state.pages.forEach((p, i) => {
        const el = document.createElement('div');
        el.className = 'page';
        el.draggable = true;
        const label = p.blank ? 'blank' : `${state.files.length > 1 ? `#${p.src + 1} ` : ''}p${p.idx + 1}`;
        el.innerHTML = `<div class="thumb"></div><div>${i + 1} · ${label}</div><div class="ctrls"></div>`;
        const thumb = el.querySelector('.thumb');
        if (p.blank) thumb.innerHTML = '<div class="blank"></div>';
        else if (p.canvas) thumb.appendChild(p.canvas);
        else thumb.textContent = '…';
        const ctrls = el.querySelector('.ctrls');
        const btn = (label, title, fn, disabled = false) => {
            const b = button(label, title, () => { fn(); drawPages(); });
            b.disabled = disabled;
            ctrls.appendChild(b);
        };
        btn('◀', 'Move left', () => movePage(i, i - 1), i === 0);
        btn('⟲', 'Rotate left', () => (p.rot = (p.rot + 270) % 360));
        btn('⟳', 'Rotate right', () => (p.rot = (p.rot + 90) % 360));
        btn('✕', 'Delete', () => state.pages.splice(i, 1));
        btn('▶', 'Move right', () => movePage(i, i + 1), i === state.pages.length - 1);

        el.addEventListener('dragstart', () => { dragFrom = i; el.classList.add('dragging'); });
        el.addEventListener('dragend', () => el.classList.remove('dragging'));
        el.addEventListener('dragover', (e) => { e.preventDefault(); el.classList.add('drop-target'); });
        el.addEventListener('dragleave', () => el.classList.remove('drop-target'));
        el.addEventListener('drop', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (dragFrom !== null && dragFrom !== i) { movePage(dragFrom, i); drawPages(); }
            dragFrom = null;
        });
        p.el = el;
        setThumbRotation(p);
        grid.appendChild(el);
    });
    if (state.tool?.thumbnails) $('#run').disabled = !state.pages.length;
}

function movePage(from, to) {
    const [p] = state.pages.splice(from, 1);
    state.pages.splice(to, 0, p);
}

function setThumbRotation(p) {
    const target = p.blank ? p.el?.querySelector('.blank') : p.canvas;
    if (target) target.style.transform = `rotate(${p.rot}deg)${p.rot % 180 ? ' scale(0.75)' : ''}`;
}

/* ---------- run ---------- */

function readOptions() {
    const o = {};
    for (const el of $('#options').querySelectorAll('[name]')) {
        o[el.name] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value;
    }
    return o;
}

async function run() {
    const tool = state.tool;
    clearResult();
    $('#run').disabled = true;
    status('Working…');
    const t0 = performance.now();
    try {
        const outs = (await tool.run(state.files, readOptions())).map((f) => ({ name: f.name, blob: toBlob(f) }));
        const rows = document.createDocumentFragment();
        if (outs.length > 1) {
            const zipName = `${tool.id}-${state.files[0] ? baseName(state.files[0]) : 'files'}.zip`;
            const all = document.createElement('div');
            all.className = 'result-row';
            all.appendChild(button(Platform.desktop ? `Save all ${outs.length} to a folder…` : `Download all (${zipName})`, 'Save every file', async () => {
                try {
                    status(Platform.desktop ? 'Saving…' : 'Zipping…');
                    const where = await Platform.saveAll(outs, zipName);
                    status(typeof where === 'string' ? `Saved ${outs.length} files to ${where}` : '', 'ok');
                } catch (e) {
                    status(String(e.message || e), 'error');
                }
            }, 'primary'));
            rows.appendChild(all);
        }
        outs.slice(0, 12).forEach((f) => rows.appendChild(resultRow(f)));
        $('#result').prepend(rows);
        if (outs.length > 12) note(`…and ${outs.length - 12} more. Use "${Platform.desktop ? 'Save all' : 'Download all'}" to get every file.`);
        status(`Done in ${((performance.now() - t0) / 1000).toFixed(1)}s — ${outs.length} file(s).`, 'ok');
    } catch (e) {
        console.error(e);
        status(e.message || String(e), 'error');
    } finally {
        $('#run').disabled = false;
    }
}

const toBlob = (f) => (f.data instanceof Blob ? f.data : new Blob([f.data], { type: f.type }));

/* ---------- wiring ---------- */

function toolCards() {
    return TOOLS.map((t) =>
        `<button type="button" class="tool-card" data-tool="${t.id}"><div class="icon">${t.icon}</div><h3>${t.name}</h3><p>${t.desc.split('. ')[0].replace(/\.$/, '')}.</p></button>`
    ).join('');
}

function initTools() {
    $('#tool-grid').innerHTML = toolCards();
    $('#tool-grid').addEventListener('click', (e) => {
        const card = e.target.closest('[data-tool]');
        if (card) showTool(TOOLS.find((t) => t.id === card.dataset.tool));
    });
    $('#tool-panel .back').onclick = showHome;
    $('#panel-close').onclick = closePanel;
    $('#scrim').onclick = closePanel;
    $('#file-input').onchange = (e) => addFiles(e.target.files);
    $('#run').onclick = run;
    $('#clear').onclick = resetFiles;
    $('#options').addEventListener('submit', (e) => e.preventDefault());
    $('#options').addEventListener('click', (e) => {
        const a = e.target.dataset?.action;
        if (a) state.tool.onAction?.(a);
    });

    const drop = $('#drop');
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        drop.classList.remove('over');
        addFiles(e.dataTransfer.files);
    });
}
