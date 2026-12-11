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

  it('needs no Microsoft sign-in: with none, registered links are read as shared links, and none means nothing', async () => {
    const { syncSharePoint } = await import('@/lib/connectors/sharepoint');
    const noLinks = { select: () => ({ from: async () => [] }) };
    const outcome = await syncSharePoint(noLinks as never);
    expect(outcome).toMatchObject({ sources: 0, documents: 0, errors: [] });
  });
});

describe('a link shared with "Anyone with the link", read with no Microsoft account', () => {
  const FILE_URL = 'https://westport.sharepoint.com/:x:/s/Finance/EaBcD123?e=xyz';

  it('follows SharePoint’s guest redirects with the cookie it sets, and reads the file', async () => {
    const { readSharedLink, downloadUrlFor } = await import('@/lib/connectors/sharepoint');
    expect(downloadUrlFor(FILE_URL)).toBe('https://westport.sharepoint.com/:x:/s/Finance/EaBcD123?e=xyz&download=1');
    const seen: Array<{ url: string; cookie: string | null }> = [];
    const fake = (async (input: string, init?: RequestInit) => {
      const cookie = (init?.headers as Record<string, string> | undefined)?.cookie ?? null;
      seen.push({ url: String(input), cookie });
      if (seen.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: '/sites/Finance/_layouts/15/download.aspx?share=EaBcD123', 'set-cookie': 'FedAuth=guest123; path=/; secure' },
        });
      }
      return new Response('Line,Jan\nRevenue,100\n', {
        status: 200,
        headers: { 'content-type': 'application/octet-stream', 'content-disposition': "attachment; filename*=UTF-8''2027%20Budget.csv" },
      });
    }) as unknown as typeof fetch;
    const file = await readSharedLink(FILE_URL, fake);
    expect(file.name).toBe('2027 Budget.csv');
    expect(new TextDecoder().decode(file.bytes)).toMatch(/Revenue,100/);
    expect(seen[1]).toEqual({
      url: 'https://westport.sharepoint.com/sites/Finance/_layouts/15/download.aspx?share=EaBcD123',
      cookie: 'FedAuth=guest123',
    });
    expect(file.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('says plainly when the link is not an "anyone" link', async () => {
    const { readSharedLink } = await import('@/lib/connectors/sharepoint');
    const toLogin = (async () =>
      new Response(null, { status: 302, headers: { location: 'https://login.microsoftonline.com/common/oauth2/authorize' } })) as unknown as typeof fetch;
    await expect(readSharedLink(FILE_URL, toLogin)).rejects.toThrow(/Anyone with the link/);
    const page = (async () => new Response('<html>Sign in</html>', { status: 200, headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch;
    await expect(readSharedLink(FILE_URL, page)).rejects.toThrow(/web page instead of the file/);
  });

  it('asks for each file’s own link rather than a folder', async () => {
    const { readSharedLink } = await import('@/lib/connectors/sharepoint');
    await expect(readSharedLink('https://westport.sharepoint.com/:f:/s/Finance/Folder1')).rejects.toThrow(/folder link/);
  });
});
