import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

function createStampPngBytes(): Promise<Uint8Array> {
  const canvas = document.createElement('canvas');
  canvas.width = 240;
  canvas.height = 240;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 240, 240);

  ctx.strokeStyle = '#c81e1e';
  ctx.lineWidth = 8;
  ctx.beginPath();
  ctx.arc(120, 120, 102, 0, Math.PI * 2);
  ctx.stroke();

  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.arc(120, 120, 90, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = '#c81e1e';
  ctx.font = 'bold 26px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('SAMPLE SEAL', 120, 104);
  ctx.font = '600 18px sans-serif';
  ctx.fillText('CONFIDENTIAL', 120, 138);

  return new Promise((resolve) => {
    canvas.toBlob(async (blob) => {
      const buf = await blob!.arrayBuffer();
      resolve(new Uint8Array(buf));
    }, 'image/png');
  });
}

function createQrLikePngBytes(): Promise<Uint8Array> {
  const canvas = document.createElement('canvas');
  canvas.width = 160;
  canvas.height = 160;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 160, 160);
  ctx.fillStyle = '#111111';

  const cell = 10;
  const drawFinder = (ox: number, oy: number) => {
    ctx.fillRect(ox, oy, 7 * cell, 7 * cell);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(ox + cell, oy + cell, 5 * cell, 5 * cell);
    ctx.fillStyle = '#111111';
    ctx.fillRect(ox + 2 * cell, oy + 2 * cell, 3 * cell, 3 * cell);
  };
  drawFinder(10, 10);
  drawFinder(80, 10);
  drawFinder(10, 80);

  for (let y = 9; y < 15; y += 1) {
    for (let x = 9; x < 15; x += 1) {
      if ((x * 7 + y * 13) % 3 === 0 || (x + y) % 2 === 0) {
        ctx.fillRect(x * cell, y * cell, cell, cell);
      }
    }
  }
  for (let i = 1; i < 6; i += 2) {
    ctx.fillRect((8 + i) * cell, 80, cell, cell);
    ctx.fillRect(80, (8 + i) * cell, cell, cell);
  }

  return new Promise((resolve) => {
    canvas.toBlob(async (blob) => {
      const buf = await blob!.arrayBuffer();
      resolve(new Uint8Array(buf));
    }, 'image/png');
  });
}

/**
 * Generates a realistic 3-page sample PDF locally so users can immediately try
 * deleting a page, removing selectable text/image elements, drawing, and exporting.
 */
export async function generateSamplePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle('Sample Redaction Contract');
  doc.setAuthor('Acme Demo Corp');
  doc.setSubject('Confidential Test Document');

  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const stampImg = await doc.embedPng(await createStampPngBytes());
  const qrImg = await doc.embedPng(await createQrLikePngBytes());

  // Page 1: Client info & payment table
  const p1 = doc.addPage([595.28, 841.89]);
  p1.drawRectangle({ x: 0, y: 742, width: 595.28, height: 100, color: rgb(0.96, 0.97, 0.97) });
  p1.drawText('CONFIDENTIAL SERVICE AGREEMENT', { x: 48, y: 794, size: 18, font: bold, color: rgb(0.1, 0.1, 0.1) });
  p1.drawText('Document No: SA-2026-08491   |   Issued: 2026-12-24', { x: 48, y: 766, size: 11, font, color: rgb(0.35, 0.35, 0.35) });

  p1.drawText('1. Party A (Sensitive Personal Data - Try Deleting Individual Items)', { x: 48, y: 696, size: 13, font: bold, color: rgb(0.1, 0.1, 0.1) });

  p1.drawRectangle({ x: 48, y: 540, width: 499, height: 138, color: rgb(0.975, 0.978, 0.98), borderColor: rgb(0.84, 0.85, 0.86), borderWidth: 1 });
  const rows: [string, string][] = [
    ['Full Name:', 'Zhang Wei (Alex Zhang)'],
    ['National ID:', '440305199008152319'],
    ['Phone Number:', '+86 138-0013-8421'],
    ['Email Address:', 'alex.zhang@example-private.cn'],
    ['Bank Account:', '6222 0219 3847 5610 229'],
  ];
  rows.forEach(([label, val], idx) => {
    const ry = 648 - idx * 24;
    p1.drawText(label, { x: 66, y: ry, size: 11, font: bold, color: rgb(0.25, 0.25, 0.25) });
    p1.drawText(val, { x: 186, y: ry, size: 11, font, color: rgb(0.1, 0.1, 0.1) });
  });

  p1.drawText('2. Summary & Payment Schedule', { x: 48, y: 494, size: 13, font: bold, color: rgb(0.1, 0.1, 0.1) });
  p1.drawText('Total Contract Amount: CNY 128,500.00 (Tax Inclusive)', { x: 48, y: 466, size: 11, font, color: rgb(0.18, 0.18, 0.18) });
  p1.drawText('Settlement Bank: Industrial Demo Bank, Shenzhen Branch', { x: 48, y: 444, size: 11, font, color: rgb(0.18, 0.18, 0.18) });
  p1.drawText('Billing Address: Room 1902, Tower B, Science Park, Nanshan', { x: 48, y: 422, size: 11, font, color: rgb(0.18, 0.18, 0.18) });

  p1.drawText('3. Authorized Stamp & Verification Code (Clickable Images)', { x: 48, y: 368, size: 13, font: bold, color: rgb(0.1, 0.1, 0.1) });
  p1.drawText('Switch to "Delete Element" tool and click the red seal or QR image.', { x: 48, y: 344, size: 10.5, font, color: rgb(0.42, 0.42, 0.42) });

  p1.drawImage(stampImg, { x: 72, y: 170, width: 132, height: 132 });
  p1.drawImage(qrImg, { x: 356, y: 184, width: 108, height: 108 });
  p1.drawText('Official Stamp (Image XObject)', { x: 64, y: 146, size: 10, font, color: rgb(0.4, 0.4, 0.4) });
  p1.drawText('Internal QR Code (Image XObject)', { x: 332, y: 146, size: 10, font, color: rgb(0.4, 0.4, 0.4) });

  p1.drawText('Page 1 of 3', { x: 270, y: 42, size: 10, font, color: rgb(0.5, 0.5, 0.5) });

  // Page 2: Notes for brushing / box redaction
  const p2 = doc.addPage([595.28, 841.89]);
  p2.drawText('INTERNAL REVIEW NOTES (PAGE 2)', { x: 48, y: 786, size: 16, font: bold, color: rgb(0.1, 0.1, 0.1) });
  p2.drawText('Try using Brush, Redaction Box, or Highlighter tools on this page.', { x: 48, y: 756, size: 11, font, color: rgb(0.35, 0.35, 0.35) });

  const notes = [
    'Access Token: sk_live_demo_9f8a7b6c5d4e3f2a1b0c',
    'Server Endpoint: https://internal.demo.local:8443/v2/export',
    'Admin Operator: li.ming@acme-demo.local',
    'VPN Gateway IP: 10.24.188.42',
    'Emergency Contact: +86 139-9988-7766',
  ];
  notes.forEach((line, idx) => {
    const ny = 696 - idx * 38;
    p2.drawRectangle({ x: 48, y: ny - 10, width: 499, height: 28, color: rgb(0.97, 0.97, 0.97) });
    p2.drawText(line, { x: 60, y: ny, size: 11, font, color: rgb(0.15, 0.15, 0.15) });
  });

  p2.drawText('Remarks:', { x: 48, y: 468, size: 12, font: bold, color: rgb(0.1, 0.1, 0.1) });
  p2.drawText('All fields above should be redacted before sharing externally.', { x: 48, y: 444, size: 11, font, color: rgb(0.25, 0.25, 0.25) });
  p2.drawText('Page 2 of 3', { x: 270, y: 42, size: 10, font, color: rgb(0.5, 0.5, 0.5) });

  // Page 3: Appendix intended to test page deletion
  const p3 = doc.addPage([595.28, 841.89]);
  p3.drawRectangle({ x: 48, y: 690, width: 499, height: 96, color: rgb(0.99, 0.95, 0.95), borderColor: rgb(0.88, 0.72, 0.72), borderWidth: 1 });
  p3.drawText('APPENDIX A - DO NOT DISTRIBUTE', { x: 68, y: 748, size: 16, font: bold, color: rgb(0.62, 0.14, 0.14) });
  p3.drawText('You can remove this entire page using the delete button in the left sidebar.', { x: 68, y: 718, size: 11, font, color: rgb(0.45, 0.18, 0.18) });
  p3.drawText('Internal Pricing Margin: 42.7%', { x: 68, y: 632, size: 12, font, color: rgb(0.2, 0.2, 0.2) });
  p3.drawText('Approval Signature ID: APP-99104-ZX', { x: 68, y: 604, size: 12, font, color: rgb(0.2, 0.2, 0.2) });
  p3.drawText('Page 3 of 3', { x: 270, y: 42, size: 10, font, color: rgb(0.5, 0.5, 0.5) });

  return doc.save();
}
