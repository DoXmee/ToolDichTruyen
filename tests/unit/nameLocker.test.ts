import { describe, expect, it } from 'vitest';
import {
  batchRenameInTranslation,
  deriveAutoShortNameAlias,
  enforceLockedEntities,
  inspectNameLocks,
  lockNamesInSource,
  unlockNamesInTranslation,
} from '../../src/core/nameLocker';

describe('nameLocker module', () => {
  it('locks names using longest match first to avoid partial replacement', () => {
    const source = '顾国强看着顾国强的大儿子顾谨书，对沈玉兰说了一句话。';
    const entities = [
      { chinese: '国强', vietnamese: 'Quốc Cường' },
      { chinese: '顾国强', vietnamese: 'Cố Quốc Cường' },
      { chinese: '顾谨书', vietnamese: 'Cố Cẩn Thư' },
      { chinese: '沈玉兰', vietnamese: 'Thẩm Ngọc Lan' },
    ];

    const result = lockNamesInSource(source, entities);

    // "顾国强" must be replaced with ⟦Cố Quốc Cường⟧, not 顾⟦Quốc Cường⟧
    expect(result.lockedSourceText).toBe(
      '⟦Cố Quốc Cường⟧看着⟦Cố Quốc Cường⟧的大儿子⟦Cố Cẩn Thư⟧，对⟦Thẩm Ngọc Lan⟧说了一句话。',
    );
    expect(result.lockedCount).toBe(4);
    expect(result.lockedEntities.map((e) => e.chinese)).toEqual([
      '顾国强',
      '顾谨书',
      '沈玉兰',
    ]);
  });

  it('skips ambiguous entities and keeps them as raw Chinese', () => {
    const source = '小强走了过来。';
    const entities = [
      { chinese: '小强', vietnamese: 'Tiểu Cường', ambiguous: true },
    ];

    const result = lockNamesInSource(source, entities);
    expect(result.lockedSourceText).toBe('小强走了过来。');
    expect(result.lockedCount).toBe(0);
  });

  it('unlocks bracketed names and trims accidental inner whitespace', () => {
    const translation =
      '⟦Cố Quốc Cường⟧ nhìn ⟦ Cố Cẩn Thư ⟧, sau đó nói với ⟦  Thẩm Ngọc Lan  ⟧ một câu.';
    const unlocked = unlockNamesInTranslation(translation);

    expect(unlocked).toBe(
      'Cố Quốc Cường nhìn Cố Cẩn Thư, sau đó nói với Thẩm Ngọc Lan một câu.',
    );
  });

  it('inspects translation for unclosed brackets', () => {
    const valid = '⟦Cố Quốc Cường⟧ và ⟦Thẩm Ngọc Lan⟧';
    const invalid = '⟦Cố Quốc Cường và ⟦Thẩm Ngọc Lan⟧';

    expect(inspectNameLocks(valid, ['⟦Cố Quốc Cường⟧', '⟦Thẩm Ngọc Lan⟧'])).toEqual([]);
    const issues = inspectNameLocks(invalid, ['⟦Cố Quốc Cường⟧', '⟦Thẩm Ngọc Lan⟧']);
    expect(issues.length).toBe(1);
    expect(issues[0]?.code).toBe('unclosed_lock');
  });

  it('batch renames old name to new name across already-translated text without re-translation', () => {
    const oldText = 'Cố Quốc Cường dẫn theo Cố Cẩn Thư đi làm.';
    const updated = batchRenameInTranslation(oldText, 'Cố Quốc Cường', 'Cố Đại Cường');

    expect(updated).toBe('Cố Đại Cường dẫn theo Cố Cẩn Thư đi làm.');
  });

  it('automatically locks Traditional Chinese names in source when entity registered in Simplified (and vice versa)', () => {
    // Entities registered in Simplified Chinese
    const entities = [
      { chinese: '陈翠英', vietnamese: 'Trần Thúy Anh' },
      { chinese: '邹芳芬', vietnamese: 'Trâu Phương Phân' },
      { chinese: '刘大户', vietnamese: 'Lưu Đại Hộ' },
    ];

    // Source novel has Traditional Chinese
    const traditionalSource = '“前面的熱鬧是怎麼回事？”鄒芳芬好奇地問。陳翠英伸長脖子看著劉大戶家。';
    const result = lockNamesInSource(traditionalSource, entities);

    expect(result.lockedSourceText).toBe(
      '“前面的熱鬧是怎麼回事？”⟦Trâu Phương Phân⟧好奇地問。⟦Trần Thúy Anh⟧伸長脖子看著⟦Lưu Đại Hộ⟧家。',
    );
    expect(result.lockedCount).toBe(3);
  });

  it('Safe Alias Guard prevents relationship sub-entities and teams from hijacking parent terms', () => {
    const source = '村長走進來，身後跟着村長妻子。另外，豐揚村的村民們也來了。';
    const entities = [
      {
        chinese: '村長妻子',
        vietnamese: 'Vợ Trưởng Thôn',
        aliases: ['村長'], // DANGEROUS ALIAS: drops relationship qualifier "妻子"
      },
      {
        chinese: '豐揚村小小孩分隊',
        vietnamese: 'Đội Trẻ Nhỏ Thôn Phong Dương',
        aliases: ['豐揚村'], // DANGEROUS ALIAS: drops team qualifier "小小孩分隊"
      },
    ];

    const result = lockNamesInSource(source, entities);

    // "村長" at the beginning must NOT be replaced with "Vợ Trưởng Thôn"
    // "豐揚村" must NOT be replaced with "Đội Trẻ Nhỏ"
    // Only exact matches "村長妻子" can be replaced
    expect(result.lockedSourceText).toBe(
      '村長走進來，身後跟着⟦Vợ Trưởng Thôn⟧。另外，豐揚村的村民們也來了。',
    );
    expect(result.lockedCount).toBe(1);
    expect(result.lockedEntities.map((e) => e.chinese)).toEqual(['村長妻子']);
  });

  it('unlocks bracketed names and automatically inserts word boundary space to prevent sticky words', () => {
    const rawAiOutput = 'Lúc này, Tống⟦Thư Thư⟧cũng bước tới và nói: "⟦Thư Thư⟧rất thích món này."';
    const unlocked = unlockNamesInTranslation(rawAiOutput);

    // "Tống⟦Thư Thư⟧" -> "Tống Thư Thư" (space between Tống and Thư)
    // "⟦Thư Thư⟧cũng" -> "Thư Thư cũng" (space between Thư and cũng)
    // "⟦Thư Thư⟧rất" -> "Thư Thư rất" (space between Thư and rất)
    expect(unlocked).toBe(
      'Lúc này, Tống Thư Thư cũng bước tới và nói: "Thư Thư rất thích món này."',
    );
  });

  it('correctly locks co-existing full Chinese names, shortened given names and nicknames without prefix collisions', () => {
    const source = '李學剛让剛子去见吳秀麗和秀麗，安然也跟着李安然一起。';
    const entities = [
      { chinese: '吳秀麗', vietnamese: 'Ngô Tú Lệ' },
      { chinese: '秀麗', vietnamese: 'Tú Lệ' },
      { chinese: '李學剛', vietnamese: 'Lý Học Cương' },
      { chinese: '剛子', vietnamese: 'Cương Tử' },
      { chinese: '李安然', vietnamese: 'Lý An Nhiên' },
      { chinese: '安然', vietnamese: 'An Nhiên' },
    ];

    const result = lockNamesInSource(source, entities);
    expect(result.lockedSourceText).toBe(
      '⟦Lý Học Cương⟧让⟦Cương Tử⟧去见⟦Ngô Tú Lệ⟧和⟦Tú Lệ⟧，⟦An Nhiên⟧也跟着⟦Lý An Nhiên⟧一起。',
    );
    expect(result.lockedCount).toBe(6);
  });

  it('correctly locks base names and aliases when entity has parenthetical annotations', () => {
    const source = '宁峥嵘走下车，他其实也是蓝鹤清，但他更习惯别人叫他宁峥嵘。';
    const entities = [
      {
        chinese: '宁峥嵘（蓝鹤清）',
        vietnamese: 'Ninh Tranh Vanh (Lam Hạc Thanh)',
      },
    ];

    const result = lockNamesInSource(source, entities);
    expect(result.lockedSourceText).toBe(
      '⟦Ninh Tranh Vanh⟧走下车，他其实也是⟦Lam Hạc Thanh⟧，但他更习惯别人叫他⟦Ninh Tranh Vanh⟧。',
    );
    expect(result.lockedCount).toBe(3);
  });

  it('skips single-character Chinese entities to prevent polluting common words', () => {
    const source = '单先生去买单，孤单地看着白小姐穿着白衣服。';
    const entities = [
      { chinese: '单', vietnamese: 'Thiện' },
      { chinese: '白', vietnamese: 'Bạch' },
      { chinese: '单先生', vietnamese: 'Thiện tiên sinh' },
      { chinese: '白小姐', vietnamese: 'Bạch tiểu thư' },
    ];

    const result = lockNamesInSource(source, entities);
    expect(result.lockedSourceText).toBe(
      '⟦Thiện tiên sinh⟧去买单，孤单地看着⟦Bạch tiểu thư⟧穿着白衣服。',
    );
    expect(result.lockedCount).toBe(2);
  });

  it('skips generic locations, directions, and clan terms (like 大院, 军区, 康家, 袁家) from being locked', () => {
    const source = '康家的人来到大院和军区，遇到了袁家的人。';
    const entities = [
      { chinese: '大院', vietnamese: 'Đại Viện' },
      { chinese: '军区', vietnamese: 'Quân Khu' },
      { chinese: '康家', vietnamese: 'Khang Gia' },
      { chinese: '袁家', vietnamese: 'Viên Gia' },
    ];

    const result = lockNamesInSource(source, entities);
    expect(result.lockedSourceText).toBe('康家的人来到大院和军区，遇到了袁家的人。');
    expect(result.lockedCount).toBe(0);
  });

  describe('enforceLockedEntities', () => {
    it('corrects hallucinated surname drift (e.g. Quách Quốc Xương -> Tống Quốc Xương)', () => {
      const translation = 'Quách Quốc Xương chậm chạp ngẩng đầu lên, còn ⟦Quách Quốc Xương⟧ thì thở dài.';
      const lockedEntities = [
        { chinese: '宋國昌', vietnamese: 'Tống Quốc Xương', category: 'character' },
        { chinese: '郭小霞', vietnamese: 'Quách Tiểu Hà', category: 'character' },
      ];
      const allCharacters = [
        { vi: 'Tống Quốc Xương' },
        { vi: 'Quách Tiểu Hà' },
      ];

      const fixed = enforceLockedEntities(translation, lockedEntities, allCharacters);

      expect(fixed).toBe('Tống Quốc Xương chậm chạp ngẩng đầu lên, còn ⟦Tống Quốc Xương⟧ thì thở dài.');
    });

    it('corrects English name slips (e.g. From Phi -> Từ Phi)', () => {
      const translation = 'Đúng lúc này, From Phi từ xa đi tới.';
      const lockedEntities = [
        { chinese: '从飞', vietnamese: 'Từ Phi', category: 'character' },
      ];

      const fixed = enforceLockedEntities(translation, lockedEntities);

      expect(fixed).toBe('Đúng lúc này, Từ Phi từ xa đi tới.');
    });

    it('corrects sensitive locations when locked (Kyoto -> Kinh Đô, Lan Châu -> Lan Thành)', () => {
      const translation = 'Đoàn đại biểu đến Kyoto rồi quay về Lan Châu tham dự triển lãm.';
      const lockedEntities = [
        { chinese: '京都', vietnamese: 'Kinh Đô', category: 'location' },
        { chinese: '蘭城', vietnamese: 'Lan Thành', category: 'location' },
      ];

      const fixed = enforceLockedEntities(translation, lockedEntities);

      expect(fixed).toBe('Đoàn đại biểu đến Kinh Đô rồi quay về Lan Thành tham dự triển lãm.');
    });

    it('fixes 2-word capitalized swap (Hạ Lâm -> Lâm Hạ) and bracketed 2-word surname drift unless colliding with another valid character', () => {
      const lockedEntities = [
        { chinese: '林夏', vietnamese: 'Lâm Hạ', category: 'character' },
      ];
      const textWithSwap = 'Nghe vậy, Hạ Lâm khẽ gật đầu rồi nhìn ⟦Trần Hạ⟧ mỉm cười.';
      expect(enforceLockedEntities(textWithSwap, lockedEntities, [{ vi: 'Lâm Hạ' }])).toBe(
        'Nghe vậy, Lâm Hạ khẽ gật đầu rồi nhìn ⟦Lâm Hạ⟧ mỉm cười.',
      );

      // Must NOT overwrite when "Hạ Lâm" is explicitly another valid character in the story
      expect(
        enforceLockedEntities('Hạ Lâm và ⟦Lâm Hạ⟧ nói chuyện.', lockedEntities, [
          { vi: 'Lâm Hạ' },
          { vi: 'Hạ Lâm' },
        ]),
      ).toBe('Hạ Lâm và ⟦Lâm Hạ⟧ nói chuyện.');
    });
    it('normalizes lookalike characters (淩->凌), blocks common facilities, and fixes mid-sentence casing & leftover reversed titles', () => {
      const lockRes = lockNamesInSource('淩天則去了運輸公司和倉庫。', [
        { chinese: '凌天则', vietnamese: 'Lăng Thiên Tắc', category: 'character' },
        { chinese: '運輸公司', vietnamese: 'Công ty Vận tải', category: 'location' },
        { chinese: '倉庫', vietnamese: 'Kho hàng', category: 'location' },
      ]);
      expect(lockRes.lockedSourceText).toBe('⟦Lăng Thiên Tắc⟧去了運輸公司和倉庫。');

      const unlocked = unlockNamesInTranslation(
        'Lúc này, Hồ khoa trưởng và Cô Sở đi vào Nhà máy gần Kho hàng ở Ngoại Ô Kinh Thành. Phó chủ nhiệm Thẩm nhìn Giang xử trưởng.',
      );
      expect(unlocked).toBe(
        'Lúc này, khoa trưởng Hồ và cô Sở đi vào nhà máy gần kho hàng ở ngoại ô Kinh Thành. Phó chủ nhiệm Thẩm nhìn xử trưởng Giang.',
      );
    });
  });

  describe('deriveAutoShortNameAlias', () => {
    it('derives 2-char short name alias for 3-char personal names and skips common nouns/titles', () => {
      expect(deriveAutoShortNameAlias('陆时淮', 'Lục Thời Hoài')).toEqual({
        shortZh: '时淮',
        shortVi: 'Thời Hoài',
      });
      expect(deriveAutoShortNameAlias('林同学', 'Lâm Đồng Học')).toBeNull();
      expect(deriveAutoShortNameAlias('小石头', 'Tiểu Thạch Đầu')).toBeNull();
      expect(deriveAutoShortNameAlias('李初夏', 'Lý Sơ Hạ')).toBeNull();
      expect(deriveAutoShortNameAlias('顾经理', 'Cố Kinh Lý')).toBeNull();
    });
  });
});
