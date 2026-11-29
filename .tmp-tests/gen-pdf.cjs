// 生成测试用 test.pdf：内容流用 UTF-16BE 十六进制字符串承载中文。
const fs = require('fs');
const path = require('path');

const text = '这是来自PDF的第一句话。第二句带逗号，还有一个问号？';
const utf16 = Buffer.from(text, 'utf16le');
for (let i = 0; i < utf16.length; i += 2) {
  const tmp = utf16[i];
  utf16[i] = utf16[i + 1];
  utf16[i + 1] = tmp;
}
const hex = 'FEFF' + utf16.toString('hex').toUpperCase();

const contentStream = `BT /F1 14 Tf 72 720 Td <${hex}> Tj ET`;
const objects = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
  `<< /Length ${Buffer.byteLength(contentStream)} >>\nstream\n${contentStream}\nendstream`,
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
];

let pdf = '%PDF-1.4\n';
const offsets = [];
objects.forEach((body, index) => {
  offsets.push(Buffer.byteLength(pdf));
  pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
});
const xrefOffset = Buffer.byteLength(pdf);
pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
offsets.forEach(offset => {
  pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
});
pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

fs.writeFileSync(path.join(__dirname, 'test.pdf'), pdf, 'latin1');
console.log('test.pdf written, bytes =', Buffer.byteLength(pdf));
