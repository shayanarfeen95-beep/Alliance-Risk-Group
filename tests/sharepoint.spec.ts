/**
 * SharePoint: links are addressed through Graph's shares API, Word and Excel
 * files are read into something the assistant can use, and only registered
 * documents are ever visible to it.
 */
import { describe, expect, it, vi } from 'vitest';
import { strToU8, zipSync } from 'fflate';

vi.mock('@/lib/connectors/credentials', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/connectors/credentials')>()),
  loadCredential: async () => null,
}));

const { shareToken, readDocx, previewOf } = await import('@/lib/connectors/sharepoint');

describe('SharePoint', () => {
  it('addresses a sharing link the way Graph expects (u! + unpadded base64url)', () => {
    const url = 'https://contoso.sharepoint.com/:x:/s/Finance/EaBc?e=1';
    const token = shareToken(url);
    expect(token.startsWith('u!')).toBe(true);
    expect(token).not.toMatch(/[=+/]/);
    expect(Buffer.from(token.slice(2).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()).toBe(url);
  });

  it('reads the text of a Word document', () => {
    const docx = zipSync({
      'word/document.xml': strToU8(
        '<w:document><w:body><w:p><w:r><w:t>2027 plan</w:t></w:r></w:p><w:p><w:r><w:t>SHRC grows 12%</w:t></w:r></w:p></w:body></w:document>',
      ),
    });
    expect(readDocx(docx)).toBe('2027 plan\nSHRC grows 12%');
    expect(previewOf('Plan.docx', docx).summary).toMatch(/5 words/);
  });

  it('keeps a spreadsheet as rows the assistant can read', () => {
    const csv = strToU8('Year,Month,Division,Revenue\n2027,Jan,SHRC,100\n2027,Feb,SHRC,110\n');
    const read = previewOf('Budget 2027.csv', csv);
    expect(read.summary).toMatch(/3 rows × 4 columns/);
    expect((read.preview as { rows: string[][] }).rows[1]).toEqual(['2027', 'Jan', 'SHRC', '100']);
  });

  it('says plainly when SharePoint is not connected, and reads nothing', async () => {
    const { syncSharePoint } = await import('@/lib/connectors/sharepoint');
    const outcome = await syncSharePoint({} as never);
    expect(outcome.documents).toBe(0);
    expect(outcome.errors[0]).toMatch(/not connected/);
  });
});
