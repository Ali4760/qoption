import QRCode from 'qrcode';

/**
 * Synchronously generates a self-contained SVG data URI for a QR code so
 * payment addresses never leave the client.
 */
export function createQrDataUrl(value: string): string {
  const qr = QRCode.create(value, { errorCorrectionLevel: 'M' });
  const size = qr.modules.size;
  const margin = 2;
  const viewSize = size + margin * 2;
  const paths: string[] = [];
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (qr.modules.get(row, col)) {
        paths.push(`M${col + margin} ${row + margin}h1v1h-1z`);
      }
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#ffffff"/><path fill="#000000" d="${paths.join('')}"/></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
