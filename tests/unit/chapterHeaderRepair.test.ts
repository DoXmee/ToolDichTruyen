import { describe, expect, it } from 'vitest';
import {
  buildMissingChapterHeaderRepairPrompt,
  inspectMissingLeadingHeader,
  parseMissingChapterHeaderRepairResponse,
} from '../../src/core/chapterHeaderRepair';

describe('chapterHeaderRepair', () => {
  const sampleSource = [
    'Chương 248: 讓人震驚',
    '',
    '反正到了百貨大樓那邊，也會有人仔細檢查。',
    '他們做的都是長期生意，第一個就是質量要合格。',
    '這邊的嬸子都是實在人，遇到線頭不行的地方，都會主動返工，拆了重做。',
    '顧小玉把王嬸子做的衣服套袖拿過來，上面用布貼出小熊的圖案，看起來萌萌噠。',
  ].join('\n');

  const completeTranslation = [
    'Dù sao khi đưa tới bên Bách Hóa Đại Lâu, cũng sẽ có người kiểm tra rất cẩn thận từng chi tiết nhỏ.',
    'Họ đều là người làm ăn lâu dài, tiêu chí đầu tiên tất nhiên là chất lượng phải đạt chuẩn hoàn toàn.',
    'Các thím ở bên này ai nấy đều thật thà, hễ gặp chỗ đường chỉ chưa đẹp đều chủ động tháo ra may lại.',
    'Cố Tiểu Ngọc cầm chiếc ống tay áo do thím Vương vừa may xong mang tới, bên trên đính hình chú gấu nhỏ trông vô cùng đáng yêu.',
  ].join('\n\n');

  it('approves candidate only when opening paragraphs and opening entities are completely preserved', () => {
    const candidate = inspectMissingLeadingHeader(
      sampleSource,
      completeTranslation,
      { requireNoHan: true, minimumLengthRatio: 0.35 },
      [
        { source: '顧小玉', vi: 'Cố Tiểu Ngọc' },
        { source: '王嬸子', vi: 'Thím Vương' },
      ],
    );

    expect(candidate).not.toBeNull();
    expect(candidate?.chapterNumber).toBe(248);
    expect(candidate?.headerLine).toBe('Chương 248: 讓人震驚');

    const prompt = buildMissingChapterHeaderRepairPrompt(candidate!);
    expect(prompt).toContain('Chương 248: 讓人震驚');
    expect(prompt).toContain('openingComplete');

    const parsed = parseMissingChapterHeaderRepairResponse(
      '```json\n{"openingComplete": true, "translatedHeader": "Chương 248: Khiến người kinh ngạc"}\n```',
      248,
    );
    expect(parsed).toEqual({
      ok: true,
      headerLine: 'Chương 248: Khiến người kinh ngạc',
    });
  });

  it('rejects repair when AI skipped the opening paragraph (paragraph count drop)', () => {
    const missingOpeningParagraph = [
      'Họ đều là người làm ăn lâu dài, tiêu chí đầu tiên tất nhiên là chất lượng phải đạt chuẩn hoàn toàn.',
      'Các thím ở bên này ai nấy đều thật thà, hễ gặp chỗ đường chỉ chưa đẹp đều chủ động tháo ra may lại.',
      'Cố Tiểu Ngọc cầm chiếc ống tay áo do thím Vương vừa may xong mang tới, bên trên đính hình chú gấu nhỏ trông vô cùng đáng yêu.',
    ].join('\n\n');

    const candidate = inspectMissingLeadingHeader(
      sampleSource,
      missingOpeningParagraph,
      { requireNoHan: true, minimumLengthRatio: 0.35 },
    );
    expect(candidate).toBeNull();
  });

  it('rejects repair when an opening entity present in lines 1-2 of source body is absent in translation opening', () => {
    const longSource = [
      'Chương 248: 讓人震驚',
      '顧小玉拿來王嬸子縫好的衣服。',
      '林清月點頭誇讚手藝不錯。',
      ...Array.from({ length: 12 }, (_, idx) => `第${idx + 3}段說她們仔細清點每一包新做出來的貨品。`),
    ].join('\n');

    const translationMissingOpeningName = [
      ...Array.from(
        { length: 13 },
        (_, idx) => `Đoạn thứ ${idx + 1} kể rõ cả nhóm kiểm đếm từng kiện hàng mới làm xong rất cẩn thận.`,
      ),
      'Lâm Thanh Nguyệt gật đầu khen ngợi tay nghề khéo léo.',
    ].join('\n\n');

    const candidate = inspectMissingLeadingHeader(
      longSource,
      translationMissingOpeningName,
      { requireNoHan: true, minimumLengthRatio: 0.35 },
      [{ source: '顧小玉', vi: 'Cố Tiểu Ngọc' }],
    );
    expect(candidate).toBeNull();
  });

  it('rejects repair when AI opening completeness audit returns openingComplete: false or residual Han/wrong number', () => {
    expect(
      parseMissingChapterHeaderRepairResponse('{"openingComplete": false, "translatedHeader": "Chương 248: X"}', 248).ok,
    ).toBe(false);
    expect(
      parseMissingChapterHeaderRepairResponse('{"openingComplete": true, "translatedHeader": "Chương 248: 讓人"}', 248).ok,
    ).toBe(false);
    expect(
      parseMissingChapterHeaderRepairResponse('{"openingComplete": true, "translatedHeader": "Chương 364: Sai số"}', 248).ok,
    ).toBe(false);
  });
});
